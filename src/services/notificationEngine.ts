import { Capacitor } from '@capacitor/core';
import {
  LocalNotifications,
  type LocalNotificationSchema,
} from '@capacitor/local-notifications';

export const CHANNEL_ID = 'clash_alerts_v2';
export const CHANNEL_NAME = 'Upgrade Reminders';
export const SMALL_ICON = 'ic_stat_clash';
export const TEST_ALARM_ID = 900001;
export const MIN_LEAD_MS = 5000;
export const HELPER_CYCLE_MS = 24 * 60 * 60 * 1000;

const EXACT_ALARM_PROMPT_STORAGE_KEY = 'clash_planner_exact_alarm_prompt_ts_v1';
const EXACT_ALARM_PROMPT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const LAST_REPORT_STORAGE_KEY = 'clash_planner_notif_last_report_v1';

export type PermissionTriState = 'granted' | 'denied' | 'unknown';
export type NotificationDisplayStatus = PermissionTriState | 'blocked';

export interface NotificationPermissionResult {
  display: PermissionTriState;
  exact: PermissionTriState;
}

export interface UpgradeSlotSnapshot {
  slotIndex?: number;
  name?: string | null;
  targetLevel?: number | null;
  finishEpochMs?: number | null;
  remainingSeconds?: number | null;
  isActive?: boolean;
}

export interface HelperSlotSnapshot {
  assignedSlot?: number | 'main' | 'goblin' | null;
  cooldownEndTime?: number | null;
  recurrent?: boolean;
}

export interface AccountSnapshot {
  id: string;
  name: string;
  builders: UpgradeSlotSnapshot[];
  labMain?: UpgradeSlotSnapshot | null;
  labGoblin?: UpgradeSlotSnapshot | null;
  petMain?: UpgradeSlotSnapshot | null;
  builderBoostEndTime?: number | null;
  labBoostEndTime?: number | null;
  petBoostEndTime?: number | null;
  builderHelper?: HelperSlotSnapshot | null;
  labHelper?: HelperSlotSnapshot | null;
}

export interface NotificationSyncReport {
  at: number;
  scheduled: number;
  cancelled: number;
  failed: number;
  missing: number;
  cancelledVillages: string[];
  errors?: string[];
}

export interface NotificationStatusSnapshot {
  permission: NotificationDisplayStatus;
  exact: PermissionTriState;
  lastSyncAt: number | null;
  lastForcedRegisterAt: number | null;
  desiredCount: number;
  lastError: string | null;
  lastReport: NotificationSyncReport | null;
}

export interface DesiredNotificationItem {
  id: number;
  villageId: string;
  slotKey: string;
  title: string;
  body: string;
  finishEpochMs: number;
  sig: string;
}

export interface PendingNotificationLike {
  id: number;
  title?: string;
  extra?: Record<string, unknown> | null;
}

export interface SyncPlan {
  toSchedule: DesiredNotificationItem[];
  toCancel: number[];
}

export interface SyncNotificationOptions {
  force?: boolean;
  activeVillageId?: string | null;
  fullCleanup?: boolean;
}

export interface PlanSyncOptions extends SyncNotificationOptions {
  knownVillageIds?: Iterable<string> | null;
}

export interface LocalNotificationsAdapter {
  getPending(): Promise<{ notifications: PendingNotificationLike[] }>;
  schedule(options: { notifications: LocalNotificationSchema[] }): Promise<unknown>;
  cancel(options: { notifications: Array<{ id: number }> }): Promise<unknown>;
}

export interface ExecuteSyncResult {
  report: NotificationSyncReport;
  desiredCount: number;
  scheduledOk: boolean;
}

let cachedDisplayPermission: NotificationDisplayStatus = 'unknown';
let cachedExactPermission: PermissionTriState = 'unknown';
let lastSyncAt: number | null = null;
let lastForcedRegisterAt: number | null = null;
let lastDesiredCount = 0;
let lastError: string | null = null;
let lastSyncReport: NotificationSyncReport | null = null;
let hasLoadedReportFromStorage = false;
const knownVillageNamesById = new Map<string, string>();
let inFlightPermissionRequest: Promise<NotificationPermissionResult> | null = null;

let isSyncRunning = false;
let latestQueuedAccounts: AccountSnapshot[] | null = null;
let latestQueuedForce = false;
let latestQueuedFullCleanup = false;
let latestQueuedActiveVillageId: string | null | undefined = undefined;
let activeSyncPromise: Promise<void> | null = null;

export function isNativeNotificationPlatform(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

function logError(context: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  lastError = `${context}: ${msg}`;
  console.error(`[NotificationEngine] ${context}`, err);
}

function normalizePermissionState(value: unknown): PermissionTriState {
  if (value === 'granted') return 'granted';
  if (value === 'denied') return 'denied';
  return 'unknown';
}

function canPromptExactAlarmSettingNow(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    const raw = localStorage.getItem(EXACT_ALARM_PROMPT_STORAGE_KEY);
    if (!raw) return true;
    const lastTs = Number(raw);
    if (!Number.isFinite(lastTs)) return true;
    return Date.now() - lastTs >= EXACT_ALARM_PROMPT_COOLDOWN_MS;
  } catch {
    return false;
  }
}

function recordExactAlarmPromptTimestamp(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(EXACT_ALARM_PROMPT_STORAGE_KEY, String(Date.now()));
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * Deterministic positive 32-bit integer ID in [1000, 1_999_990_999],
 * avoiding TEST_ALARM_ID.
 */
export function getSlotNotificationId(villageId: string, slotKey: string): number {
  const input = `${villageId}::${slotKey}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const unsigned = hash >>> 0;
  let id = 1000 + (unsigned % 1_999_990_000);
  if (id === TEST_ALARM_ID) {
    id += 1;
  }
  return id;
}

const GENERIC_PLACEHOLDER_PATTERNS: RegExp[] = [
  /^builder\s*\d*(\s+upgrade)?$/i,
  /^slot\s*\d+$/i,
  /^lab(\s+research|\s+upgrade)?$/i,
  /^goblin\s+(lab|research|builder)(\s+upgrade)?$/i,
  /^pet(\s+house)?(\s+upgrade)?$/i,
  /^upgrade\s*\d*$/i,
];

export function sanitizeUpgradeName(rawName: string | null | undefined): string | null {
  if (typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!trimmed) return null;
  for (const pattern of GENERIC_PLACEHOLDER_PATTERNS) {
    if (pattern.test(trimmed)) return null;
  }
  return trimmed;
}

/**
 * Resolves the timestamp when a Builder's Apprentice or Lab Assistant will truly
 * become free & ready to reassign. For recurrent helpers assigned to a multi-day
 * upgrade, projects forward in 24h cycles until after the assigned upgrade completes.
 */
export function getHelperAvailableTimestamp(
  helper: HelperSlotSnapshot | null | undefined,
  assignedUpgradeFinishTimestamp: number | null | undefined,
  now = Date.now()
): number | null {
  if (
    !helper ||
    typeof helper.cooldownEndTime !== 'number' ||
    !Number.isFinite(helper.cooldownEndTime)
  ) {
    return null;
  }

  let freeTs = Math.trunc(helper.cooldownEndTime);

  if (
    helper.recurrent === true &&
    typeof assignedUpgradeFinishTimestamp === 'number' &&
    Number.isFinite(assignedUpgradeFinishTimestamp) &&
    assignedUpgradeFinishTimestamp > freeTs
  ) {
    const cyclesToSkip = Math.ceil((assignedUpgradeFinishTimestamp - freeTs) / HELPER_CYCLE_MS);
    freeTs += cyclesToSkip * HELPER_CYCLE_MS;
  }

  if (freeTs <= now + MIN_LEAD_MS) {
    return null;
  }

  return freeTs;
}

/**
 * Ensures the Android high-importance notification channel exists.
 */
export async function ensureChannel(): Promise<void> {
  if (!isNativeNotificationPlatform()) return;
  try {
    await LocalNotifications.createChannel({
      id: CHANNEL_ID,
      name: CHANNEL_NAME,
      description: 'Clash of Clans builder, laboratory, pet house, boost, and helper alerts',
      importance: 4,
      visibility: 1,
      vibration: true,
    });
  } catch (err) {
    logError('ensureChannel failed', err);
  }
}

/**
 * Checks/requests notification display permission and inspects exact alarm permission.
 * Prompts for exact alarm setting at most once per 24 hours, non-blocking, never throws.
 */
export async function ensureNotificationPermissions(): Promise<NotificationPermissionResult> {
  if (!isNativeNotificationPlatform()) {
    return { display: 'unknown', exact: 'unknown' };
  }

  if (inFlightPermissionRequest) {
    return inFlightPermissionRequest;
  }

  inFlightPermissionRequest = (async (): Promise<NotificationPermissionResult> => {
    let display: PermissionTriState = 'unknown';
    let exact: PermissionTriState = 'unknown';

    try {
      const current = await LocalNotifications.checkPermissions();
      display = normalizePermissionState(current?.display);
      if (display !== 'granted') {
        const requested = await LocalNotifications.requestPermissions();
        display = normalizePermissionState(requested?.display);
      }
      if (display !== 'granted') {
        try {
          const enabled = await LocalNotifications.areEnabled();
          if (enabled?.value === true) {
            display = 'granted';
          }
        } catch {
          // Ignore areEnabled fallback errors
        }
      }
    } catch (err) {
      logError('display permission check failed', err);
    }

    try {
      const exactStatus = await LocalNotifications.checkExactNotificationSetting();
      exact = normalizePermissionState(exactStatus?.exact_alarm);
      if (exact !== 'granted' && canPromptExactAlarmSettingNow()) {
        recordExactAlarmPromptTimestamp();
        void LocalNotifications.changeExactNotificationSetting().catch((promptErr) => {
          logError('changeExactNotificationSetting failed', promptErr);
        });
      }
    } catch (err) {
      logError('exact alarm permission check failed', err);
    }

    cachedDisplayPermission = display === 'denied' ? 'blocked' : display;
    cachedExactPermission = exact;
    return { display, exact };
  })();

  try {
    return await inFlightPermissionRequest;
  } finally {
    inFlightPermissionRequest = null;
  }
}

function makeDesiredItem(
  villageId: string,
  slotKey: string,
  title: string,
  body: string,
  finishEpochMs: number
): DesiredNotificationItem {
  const truncatedFinish = Math.trunc(finishEpochMs);
  return {
    id: getSlotNotificationId(villageId, slotKey),
    villageId,
    slotKey,
    title,
    body,
    finishEpochMs: truncatedFinish,
    sig: `${truncatedFinish}|${title}|${body}`,
  };
}

function formatTargetLevelSuffix(targetLevel: number | null | undefined): string {
  if (typeof targetLevel === 'number' && Number.isFinite(targetLevel) && targetLevel > 0) {
    return ` (LVL ${Math.trunc(targetLevel)})`;
  }
  return '';
}

export function buildDesiredNotifications(
  accounts: AccountSnapshot[],
  now = Date.now()
): DesiredNotificationItem[] {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return [];
  }

  const desired: DesiredNotificationItem[] = [];
  const seenIds = new Set<number>();

  const pushUnique = (item: DesiredNotificationItem) => {
    if (!seenIds.has(item.id)) {
      seenIds.add(item.id);
      desired.push(item);
    }
  };

  for (const account of accounts) {
    if (!account || typeof account.id !== 'string' || !account.id.trim()) continue;
    const villageId = account.id.trim();
    const villageName =
      typeof account.name === 'string' && account.name.trim() ? account.name.trim() : 'Village';

    const builders = Array.isArray(account.builders) ? account.builders : [];
    for (let i = 0; i < builders.length; i++) {
      const slot = builders[i];
      if (!slot || slot.isActive === false) continue;
      if (typeof slot.finishEpochMs !== 'number' || !Number.isFinite(slot.finishEpochMs)) continue;
      if (slot.finishEpochMs <= now + MIN_LEAD_MS) continue;

      const slotIndex =
        typeof slot.slotIndex === 'number' && Number.isFinite(slot.slotIndex)
          ? Math.trunc(slot.slotIndex)
          : i;
      const cleanName = sanitizeUpgradeName(slot.name);
      const lvl = formatTargetLevelSuffix(slot.targetLevel);
      const title = `🔨 Builder Alert • ${villageName}`;
      const body = cleanName
        ? `${villageName}: ${cleanName}${lvl} upgrade completed! Builder is now free.`
        : `${villageName}: Builder ${slotIndex + 1} upgrade finished!`;

      pushUnique(makeDesiredItem(villageId, `builder_${slotIndex}`, title, body, slot.finishEpochMs));
    }

    if (
      account.labMain &&
      account.labMain.isActive !== false &&
      typeof account.labMain.finishEpochMs === 'number' &&
      Number.isFinite(account.labMain.finishEpochMs) &&
      account.labMain.finishEpochMs > now + MIN_LEAD_MS
    ) {
      const cleanName = sanitizeUpgradeName(account.labMain.name);
      const lvl = formatTargetLevelSuffix(account.labMain.targetLevel);
      const title = `⚗️ Laboratory Alert • ${villageName}`;
      const body = cleanName
        ? `${villageName}: ${cleanName}${lvl} research finished!`
        : `${villageName}: Laboratory research finished!`;
      pushUnique(
        makeDesiredItem(villageId, 'lab_main', title, body, account.labMain.finishEpochMs)
      );
    }

    if (
      account.labGoblin &&
      account.labGoblin.isActive !== false &&
      typeof account.labGoblin.finishEpochMs === 'number' &&
      Number.isFinite(account.labGoblin.finishEpochMs) &&
      account.labGoblin.finishEpochMs > now + MIN_LEAD_MS
    ) {
      const cleanName = sanitizeUpgradeName(account.labGoblin.name);
      const lvl = formatTargetLevelSuffix(account.labGoblin.targetLevel);
      const title = `👺 Goblin Research • ${villageName}`;
      const body = cleanName
        ? `${villageName}: ${cleanName}${lvl} goblin research finished!`
        : `${villageName}: Goblin researcher finished!`;
      pushUnique(
        makeDesiredItem(villageId, 'lab_goblin', title, body, account.labGoblin.finishEpochMs)
      );
    }

    if (
      account.petMain &&
      account.petMain.isActive !== false &&
      typeof account.petMain.finishEpochMs === 'number' &&
      Number.isFinite(account.petMain.finishEpochMs) &&
      account.petMain.finishEpochMs > now + MIN_LEAD_MS
    ) {
      const cleanName = sanitizeUpgradeName(account.petMain.name);
      const lvl = formatTargetLevelSuffix(account.petMain.targetLevel);
      const title = `🐾 Pet House Alert • ${villageName}`;
      const body = cleanName
        ? `${villageName}: ${cleanName}${lvl} upgrade finished!`
        : `${villageName}: Pet House upgrade finished!`;
      pushUnique(
        makeDesiredItem(villageId, 'pet_main', title, body, account.petMain.finishEpochMs)
      );
    }

    if (
      typeof account.builderBoostEndTime === 'number' &&
      Number.isFinite(account.builderBoostEndTime) &&
      account.builderBoostEndTime > now + MIN_LEAD_MS
    ) {
      pushUnique(
        makeDesiredItem(
          villageId,
          'boost_builder',
          `⚡ Builder Boost Ended • ${villageName}`,
          `${villageName}: Builder Potion boost has ended!`,
          account.builderBoostEndTime
        )
      );
    }

    if (
      typeof account.labBoostEndTime === 'number' &&
      Number.isFinite(account.labBoostEndTime) &&
      account.labBoostEndTime > now + MIN_LEAD_MS
    ) {
      pushUnique(
        makeDesiredItem(
          villageId,
          'boost_lab',
          `⚡ Research Boost Ended • ${villageName}`,
          `${villageName}: Research Potion boost has ended!`,
          account.labBoostEndTime
        )
      );
    }

    if (
      typeof account.petBoostEndTime === 'number' &&
      Number.isFinite(account.petBoostEndTime) &&
      account.petBoostEndTime > now + MIN_LEAD_MS
    ) {
      pushUnique(
        makeDesiredItem(
          villageId,
          'boost_pet',
          `⚡ Pet Boost Ended • ${villageName}`,
          `${villageName}: Pet Potion boost has ended!`,
          account.petBoostEndTime
        )
      );
    }

    if (account.builderHelper) {
      let assignedBuilderFinish: number | null = null;
      if (typeof account.builderHelper.assignedSlot === 'number') {
        const slotIdx = account.builderHelper.assignedSlot;
        const matchedBuilder =
          builders.find((b) => b?.slotIndex === slotIdx) ?? builders[slotIdx] ?? null;
        if (
          matchedBuilder &&
          typeof matchedBuilder.finishEpochMs === 'number' &&
          Number.isFinite(matchedBuilder.finishEpochMs)
        ) {
          assignedBuilderFinish = matchedBuilder.finishEpochMs;
        }
      }
      const builderHelperFreeTs = getHelperAvailableTimestamp(
        account.builderHelper,
        assignedBuilderFinish,
        now
      );
      if (builderHelperFreeTs !== null) {
        pushUnique(
          makeDesiredItem(
            villageId,
            'helper_builder',
            `🧑‍🔧 Builder's Apprentice Ready • ${villageName}`,
            `${villageName}: Builder's Apprentice is now free and ready to assign!`,
            builderHelperFreeTs
          )
        );
      }
    }

    if (account.labHelper) {
      let assignedLabFinish: number | null = null;
      if (account.labHelper.assignedSlot === 'goblin') {
        if (
          account.labGoblin &&
          typeof account.labGoblin.finishEpochMs === 'number' &&
          Number.isFinite(account.labGoblin.finishEpochMs)
        ) {
          assignedLabFinish = account.labGoblin.finishEpochMs;
        }
      } else if (account.labHelper.assignedSlot === 'main') {
        if (
          account.labMain &&
          typeof account.labMain.finishEpochMs === 'number' &&
          Number.isFinite(account.labMain.finishEpochMs)
        ) {
          assignedLabFinish = account.labMain.finishEpochMs;
        }
      }
      const labHelperFreeTs = getHelperAvailableTimestamp(
        account.labHelper,
        assignedLabFinish,
        now
      );
      if (labHelperFreeTs !== null) {
        pushUnique(
          makeDesiredItem(
            villageId,
            'helper_lab',
            `🧪 Lab Assistant Ready • ${villageName}`,
            `${villageName}: Lab Assistant is now free and ready to assign!`,
            labHelperFreeTs
          )
        );
      }
    }
  }

  return desired;
}

function toNotificationSchema(item: DesiredNotificationItem): LocalNotificationSchema {
  return {
    id: item.id,
    title: item.title,
    body: item.body,
    schedule: {
      at: new Date(item.finishEpochMs),
      allowWhileIdle: true,
    },
    channelId: CHANNEL_ID,
    smallIcon: SMALL_ICON,
    extra: {
      sig: item.sig,
      villageId: item.villageId,
      slotKey: item.slotKey,
    },
  };
}

const defaultLocalNotificationsAdapter: LocalNotificationsAdapter = {
  getPending: () => LocalNotifications.getPending(),
  schedule: (options) => LocalNotifications.schedule(options),
  cancel: (options) => LocalNotifications.cancel(options),
};

function getPendingSignature(pending: PendingNotificationLike): string | null {
  const extra = pending.extra as Record<string, unknown> | null | undefined;
  if (extra && typeof extra.sig === 'string' && extra.sig.length > 0) {
    return extra.sig;
  }
  return null;
}

function getPendingVillageId(pending: PendingNotificationLike): string | null {
  const extra = pending.extra as Record<string, unknown> | null | undefined;
  if (extra && typeof extra.villageId === 'string') {
    const trimmed = extra.villageId.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

function extractVillageNameFromTitle(title: string | undefined): string | null {
  if (typeof title !== 'string') return null;
  const bulletIdx = title.lastIndexOf('•');
  if (bulletIdx >= 0) {
    const name = title.slice(bulletIdx + 1).trim();
    if (name.length > 0) return name;
  }
  return null;
}

function loadReportFromStorage(): NotificationSyncReport | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(LAST_REPORT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<NotificationSyncReport> | null;
    if (
      !parsed ||
      typeof parsed.at !== 'number' ||
      !Number.isFinite(parsed.at) ||
      typeof parsed.scheduled !== 'number' ||
      typeof parsed.cancelled !== 'number' ||
      typeof parsed.failed !== 'number' ||
      typeof parsed.missing !== 'number'
    ) {
      return null;
    }
    return {
      at: parsed.at,
      scheduled: parsed.scheduled,
      cancelled: parsed.cancelled,
      failed: parsed.failed,
      missing: parsed.missing,
      cancelledVillages: Array.isArray(parsed.cancelledVillages)
        ? parsed.cancelledVillages.filter((v): v is string => typeof v === 'string')
        : [],
      ...(Array.isArray(parsed.errors)
        ? { errors: parsed.errors.filter((e): e is string => typeof e === 'string').slice(0, 3) }
        : {}),
    };
  } catch {
    return null;
  }
}

function ensureReportLoaded(): void {
  if (hasLoadedReportFromStorage) return;
  hasLoadedReportFromStorage = true;
  if (lastSyncReport === null) {
    lastSyncReport = loadReportFromStorage();
  }
}

function saveLastReport(report: NotificationSyncReport): void {
  lastSyncReport = report;
  hasLoadedReportFromStorage = true;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LAST_REPORT_STORAGE_KEY, JSON.stringify(report));
    }
  } catch {
    // Best-effort only
  }
}

export function getLastSyncReport(): NotificationSyncReport | null {
  ensureReportLoaded();
  return lastSyncReport;
}

export function planSync(
  desired: DesiredNotificationItem[],
  pending: PendingNotificationLike[],
  options?: PlanSyncOptions
): SyncPlan {
  const force = options?.force === true;
  const hasContext =
    options?.knownVillageIds !== undefined || options?.activeVillageId !== undefined;
  const fullCleanup =
    options?.fullCleanup !== undefined ? options.fullCleanup === true : !hasContext;

  const activeVillageId =
    typeof options?.activeVillageId === 'string' && options.activeVillageId.trim().length > 0
      ? options.activeVillageId.trim()
      : null;

  const knownIdsSet = new Set<string>();
  if (options?.knownVillageIds) {
    for (const id of options.knownVillageIds) {
      if (typeof id === 'string' && id.trim().length > 0) {
        knownIdsSet.add(id.trim());
      }
    }
  } else {
    for (const item of desired) {
      if (typeof item?.villageId === 'string' && item.villageId.trim().length > 0) {
        knownIdsSet.add(item.villageId.trim());
      }
    }
  }

  const pendingById = new Map<number, PendingNotificationLike>();
  for (const p of pending) {
    if (typeof p?.id === 'number' && Number.isFinite(p.id)) {
      pendingById.set(p.id, p);
    }
  }

  const desiredIds = new Set<number>();
  const toSchedule: DesiredNotificationItem[] = [];

  for (const item of desired) {
    desiredIds.add(item.id);
    if (force) {
      toSchedule.push(item);
      continue;
    }
    const existing = pendingById.get(item.id);
    if (!existing) {
      toSchedule.push(item);
      continue;
    }
    const existingSig = getPendingSignature(existing);
    if (existingSig !== item.sig) {
      toSchedule.push(item);
    }
  }

  const toCancel: number[] = [];
  for (const p of pending) {
    if (
      typeof p?.id !== 'number' ||
      !Number.isFinite(p.id) ||
      desiredIds.has(p.id) ||
      p.id === TEST_ALARM_ID
    ) {
      continue;
    }

    if (fullCleanup) {
      toCancel.push(p.id);
      continue;
    }

    const pendingVillageId = getPendingVillageId(p);
    if (pendingVillageId === null) {
      continue;
    }
    const isDeletedVillage = !knownIdsSet.has(pendingVillageId);
    const isActiveVillage = activeVillageId !== null && pendingVillageId === activeVillageId;
    if (isDeletedVillage || isActiveVillage) {
      toCancel.push(p.id);
    }
  }

  return { toSchedule, toCancel };
}

export function mergeQueuedForceFlag(existingForce: boolean, incomingForce?: boolean): boolean {
  return existingForce || incomingForce === true;
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface ScheduleWithFallbackResult {
  scheduledIds: number[];
  failedIds: number[];
  errors: string[];
}

async function scheduleWithFallback(
  items: DesiredNotificationItem[],
  adapter: LocalNotificationsAdapter
): Promise<ScheduleWithFallbackResult> {
  if (items.length === 0) {
    return { scheduledIds: [], failedIds: [], errors: [] };
  }

  const schemas = items.map(toNotificationSchema);
  try {
    await adapter.schedule({ notifications: schemas });
    return {
      scheduledIds: items.map((i) => i.id),
      failedIds: [],
      errors: [],
    };
  } catch (firstErr) {
    logError('LocalNotifications.schedule failed on first attempt, retrying once', firstErr);
    try {
      await adapter.schedule({ notifications: schemas });
      return {
        scheduledIds: items.map((i) => i.id),
        failedIds: [],
        errors: [],
      };
    } catch (retryErr) {
      logError(
        'LocalNotifications.schedule failed on retry, falling back to one-by-one scheduling',
        retryErr
      );
    }
  }

  const scheduledIds: number[] = [];
  const failedIds: number[] = [];
  const errors: string[] = [];

  for (const item of items) {
    try {
      await adapter.schedule({ notifications: [toNotificationSchema(item)] });
      scheduledIds.push(item.id);
    } catch (itemErr) {
      failedIds.push(item.id);
      if (errors.length < 3) {
        errors.push(`id=${item.id}: ${formatErrorMessage(itemErr)}`);
      }
      logError(`LocalNotifications.schedule failed for item id=${item.id}`, itemErr);
    }
  }

  return { scheduledIds, failedIds, errors };
}

export async function executeSyncPassWithAdapter(
  accounts: AccountSnapshot[],
  adapter: LocalNotificationsAdapter,
  options?: SyncNotificationOptions & { now?: number }
): Promise<ExecuteSyncResult | null> {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return null;
  }

  const force = options?.force === true;
  const fullCleanup = options?.fullCleanup === true;
  const activeVillageId = options?.activeVillageId ?? null;
  const now = typeof options?.now === 'number' ? options.now : Date.now();

  const knownVillageIds = new Set<string>();
  const villageNameById = new Map<string, string>();
  for (const acc of accounts) {
    if (acc && typeof acc.id === 'string' && acc.id.trim().length > 0) {
      const vid = acc.id.trim();
      knownVillageIds.add(vid);
      const vname = typeof acc.name === 'string' && acc.name.trim() ? acc.name.trim() : vid;
      villageNameById.set(vid, vname);
      knownVillageNamesById.set(vid, vname);
    }
  }

  let pending: PendingNotificationLike[] = [];
  try {
    const pendingResult = await adapter.getPending();
    pending = Array.isArray(pendingResult?.notifications) ? pendingResult.notifications : [];
  } catch (err) {
    logError('LocalNotifications.getPending failed', err);
    return null;
  }

  const pendingById = new Map<number, PendingNotificationLike>();
  for (const p of pending) {
    if (typeof p?.id === 'number' && Number.isFinite(p.id)) {
      pendingById.set(p.id, p);
    }
  }

  const desired = buildDesiredNotifications(accounts, now);

  const { toSchedule, toCancel } = planSync(desired, pending, {
    force,
    activeVillageId,
    knownVillageIds,
    fullCleanup,
  });

  const itemById = new Map<number, DesiredNotificationItem>();
  for (const item of toSchedule) {
    itemById.set(item.id, item);
  }

  const scheduleResult = await scheduleWithFallback(toSchedule, adapter);
  const failedIdSet = new Set<number>(scheduleResult.failedIds);
  const errors = [...scheduleResult.errors];

  let missingCount = 0;
  if (scheduleResult.scheduledIds.length > 0) {
    try {
      const verifyResult = await adapter.getPending();
      const verifyList = Array.isArray(verifyResult?.notifications)
        ? verifyResult.notifications
        : [];
      const presentIds = new Set<number>();
      for (const p of verifyList) {
        if (typeof p?.id === 'number' && Number.isFinite(p.id)) {
          presentIds.add(p.id);
        }
      }

      const missingIds = scheduleResult.scheduledIds.filter((id) => !presentIds.has(id));
      missingCount = missingIds.length;

      for (const missingId of missingIds) {
        const missingItem = itemById.get(missingId);
        if (!missingItem) continue;
        try {
          await adapter.schedule({ notifications: [toNotificationSchema(missingItem)] });
        } catch (verifyErr) {
          failedIdSet.add(missingId);
          if (errors.length < 3) {
            errors.push(`verify id=${missingId}: ${formatErrorMessage(verifyErr)}`);
          }
          logError(`Verification re-schedule failed for id=${missingId}`, verifyErr);
        }
      }
    } catch (verifyGetErr) {
      logError('Verification getPending failed', verifyGetErr);
    }
  }

  let cancelledCount = 0;
  const cancelledVillages: string[] = [];
  const cancelledVillageSet = new Set<string>();

  if (toCancel.length > 0) {
    try {
      await adapter.cancel({
        notifications: toCancel.map((id) => ({ id })),
      });
      cancelledCount = toCancel.length;
      for (const id of toCancel) {
        const p = pendingById.get(id);
        const vid = p ? getPendingVillageId(p) : null;
        const resolvedName =
          (vid ? villageNameById.get(vid) || knownVillageNamesById.get(vid) : null) ||
          extractVillageNameFromTitle(p?.title) ||
          vid ||
          'Legacy';
        if (!cancelledVillageSet.has(resolvedName)) {
          cancelledVillageSet.add(resolvedName);
          cancelledVillages.push(resolvedName);
        }
      }
    } catch (cancelErr) {
      logError('LocalNotifications.cancel orphans failed', cancelErr);
    }
  }

  const scheduledCount = Math.max(0, toSchedule.length - failedIdSet.size);
  const report: NotificationSyncReport = {
    at: Date.now(),
    scheduled: scheduledCount,
    cancelled: cancelledCount,
    failed: failedIdSet.size,
    missing: missingCount,
    cancelledVillages,
    ...(errors.length > 0 ? { errors: errors.slice(0, 3) } : {}),
  };

  return {
    report,
    desiredCount: desired.length,
    scheduledOk: failedIdSet.size === 0,
  };
}

async function runSingleSyncPass(
  accounts: AccountSnapshot[],
  force: boolean,
  fullCleanup: boolean,
  activeVillageId: string | null | undefined
): Promise<void> {
  if (!isNativeNotificationPlatform()) return;
  if (!Array.isArray(accounts) || accounts.length === 0) return;

  try {
    await ensureChannel();
    const perms = await ensureNotificationPermissions();
    if (perms.display === 'denied') {
      cachedDisplayPermission = 'blocked';
      return;
    }

    const result = await executeSyncPassWithAdapter(accounts, defaultLocalNotificationsAdapter, {
      force,
      fullCleanup,
      activeVillageId,
    });
    if (!result) return;

    const nowTs = result.report.at;
    lastSyncAt = nowTs;
    lastDesiredCount = result.desiredCount;
    if (force && result.scheduledOk) {
      lastForcedRegisterAt = nowTs;
    }
    saveLastReport(result.report);
    lastError = result.report.errors?.[0] ?? null;
  } catch (err) {
    logError('syncAllNotifications pass failed', err);
  }
}

/**
 * Latest-wins serialized sync:
 * At most one run executes at a time; concurrent calls store the newest snapshot
 * and merge force/fullCleanup with OR so forced runs are never dropped.
 */
export function syncAllNotifications(
  accounts: AccountSnapshot[],
  options?: SyncNotificationOptions
): Promise<void> {
  if (!isNativeNotificationPlatform()) {
    return Promise.resolve();
  }
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return Promise.resolve();
  }

  latestQueuedAccounts = accounts;
  latestQueuedForce = mergeQueuedForceFlag(latestQueuedForce, options?.force);
  latestQueuedFullCleanup = latestQueuedFullCleanup || options?.fullCleanup === true;
  if (options?.activeVillageId !== undefined) {
    latestQueuedActiveVillageId = options.activeVillageId;
  }

  if (isSyncRunning && activeSyncPromise) {
    return activeSyncPromise;
  }

  isSyncRunning = true;
  activeSyncPromise = (async () => {
    try {
      while (latestQueuedAccounts !== null) {
        const nextAccounts = latestQueuedAccounts;
        const nextForce = latestQueuedForce;
        const nextFullCleanup = latestQueuedFullCleanup;
        const nextActiveVillageId = latestQueuedActiveVillageId;
        latestQueuedAccounts = null;
        latestQueuedForce = false;
        latestQueuedFullCleanup = false;
        latestQueuedActiveVillageId = undefined;
        await runSingleSyncPass(nextAccounts, nextForce, nextFullCleanup, nextActiveVillageId);
      }
    } catch (err) {
      logError('sync queue loop error', err);
    } finally {
      isSyncRunning = false;
      activeSyncPromise = null;
    }
  })();

  return activeSyncPromise;
}

export async function getPendingAlarmCount(): Promise<number> {
  if (!isNativeNotificationPlatform()) return 0;
  try {
    const res = await LocalNotifications.getPending();
    return Array.isArray(res?.notifications) ? res.notifications.length : 0;
  } catch (err) {
    logError('getPendingAlarmCount failed', err);
    return 0;
  }
}

export async function scheduleTestAlarm(): Promise<Date | null> {
  if (!isNativeNotificationPlatform()) return null;
  try {
    await ensureChannel();
    const perms = await ensureNotificationPermissions();
    if (perms.display === 'denied') {
      cachedDisplayPermission = 'blocked';
      return null;
    }

    const triggerEpochMs = Date.now() + 60_000;
    const title = 'Test alarm';
    const body = 'Clash Planner test notification arrived!';
    const testItem: DesiredNotificationItem = {
      id: TEST_ALARM_ID,
      villageId: '__test__',
      slotKey: 'test_alarm',
      title,
      body,
      finishEpochMs: triggerEpochMs,
      sig: `${triggerEpochMs}|${title}|${body}`,
    };

    const result = await scheduleWithFallback([testItem], defaultLocalNotificationsAdapter);
    if (result.failedIds.length > 0) return null;
    return new Date(triggerEpochMs);
  } catch (err) {
    logError('scheduleTestAlarm failed', err);
    return null;
  }
}

export function getNotificationStatus(): NotificationStatusSnapshot {
  ensureReportLoaded();
  return {
    permission: cachedDisplayPermission,
    exact: cachedExactPermission,
    lastSyncAt,
    lastForcedRegisterAt,
    desiredCount: lastDesiredCount,
    lastError,
    lastReport: lastSyncReport,
  };
}
