import { Capacitor } from '@capacitor/core';
import {
  LocalNotifications,
  type LocalNotificationSchema,
} from '@capacitor/local-notifications';
import {
  CATCHUP_NOTIFICATION_ID,
  CHANNEL_ID,
  CHANNEL_NAME,
  HELPER_CYCLE_MS,
  HISTORY_RETENTION_MS,
  LATE_DELIVERY_WINDOW_MS,
  MIN_LEAD_MS,
  MISSED_GRACE_MS,
  SMALL_ICON,
  TEST_ALARM_ID,
  allocateUniqueId,
  classifyRecordsAtTime,
  formatClockHHMM,
  formatLateAlertBody,
  formatMissedCatchupSummary,
  getHelperAvailableTimestamp,
  getSlotNotificationId,
  isReservedAlarmId,
  planAlerts,
  planSyncNative,
  sanitizeUpgradeName,
  type AccountSnapshot,
  type AlarmRecordState,
  type AlertKind,
  type AlertSpec,
  type HelperSlotSnapshot,
  type LateClassification,
  type MissedAlertItem,
  type NativeAlarmRecord,
  type NativeLogEvent,
  type NativeSyncMeta,
  type NativeSyncPlan,
  type NativeSyncReport,
  type NotificationHealthSnapshot,
  type PerRecordSyncResult,
  type SyncMode,
  type UpgradeSlotSnapshot,
} from './notificationPlanner';

export {
  CATCHUP_NOTIFICATION_ID,
  CHANNEL_ID,
  CHANNEL_NAME,
  HELPER_CYCLE_MS,
  HISTORY_RETENTION_MS,
  LATE_DELIVERY_WINDOW_MS,
  MIN_LEAD_MS,
  MISSED_GRACE_MS,
  SMALL_ICON,
  TEST_ALARM_ID,
  allocateUniqueId,
  classifyRecordsAtTime,
  formatClockHHMM,
  formatLateAlertBody,
  formatMissedCatchupSummary,
  getHelperAvailableTimestamp,
  getSlotNotificationId,
  isReservedAlarmId,
  planAlerts,
  planSyncNative,
  sanitizeUpgradeName,
  type AccountSnapshot,
  type AlarmRecordState,
  type AlertKind,
  type AlertSpec,
  type HelperSlotSnapshot,
  type LateClassification,
  type MissedAlertItem,
  type NativeAlarmRecord,
  type NativeLogEvent,
  type NativeSyncMeta,
  type NativeSyncPlan,
  type NativeSyncReport,
  type NotificationHealthSnapshot,
  type PerRecordSyncResult,
  type SyncMode,
  type UpgradeSlotSnapshot,
};

const EXACT_ALARM_PROMPT_STORAGE_KEY = 'clash_planner_exact_alarm_prompt_ts_v1';
const LEGACY_CAP_CLEANUP_STORAGE_KEY = 'clash_planner_legacy_cap_alarms_cleaned_v1';
const EXACT_ALARM_PROMPT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const LAST_REPORT_STORAGE_KEY = 'clash_planner_notif_last_report_v1';
export const LAST_LAUNCH_REPORT_STORAGE_KEY = 'clash_planner_notif_last_launch_report_v1';

export type PermissionTriState = 'granted' | 'denied' | 'unknown';
export type NotificationDisplayStatus = PermissionTriState | 'blocked';

export interface NotificationPermissionResult {
  display: PermissionTriState;
  exact: PermissionTriState;
}

export interface NotificationSyncReport {
  at: number;
  mode?: SyncMode;
  scheduled: number;
  cancelled: number;
  failed: number;
  missing: number;
  lateDelivered?: number;
  missedMarked?: number;
  suspiciousShrink?: boolean;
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
  lastLaunchReport: NotificationSyncReport | null;
  health: NotificationHealthSnapshot | null;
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
  mode?: SyncMode;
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

export interface ClashAlarmBridgeApi {
  syncAll?(specsJson: string, metaJson: string): string;
  getHealth?(): string;
  getMissed?(): string;
  ackMissed?(idsJson: string): string;
  getLog?(limit: number): string;
  scheduleTest?(): string;
  postCatchup?(title: string, body: string): string;
  cancelAll_legacy_migration?(): string;
  scheduleBatch(itemsJson: string): string;
  cancelBatch(idsJson: string): string | void;
  getPending(): string;
}

let cachedDisplayPermission: NotificationDisplayStatus = 'unknown';
let cachedExactPermission: PermissionTriState = 'unknown';
let lastSyncAt: number | null = null;
let lastForcedRegisterAt: number | null = null;
let lastDesiredCount = 0;
let lastError: string | null = null;
let lastSyncReport: NotificationSyncReport | null = null;
let lastLaunchReport: NotificationSyncReport | null = null;
let hasLoadedReportsFromStorage = false;
let cachedHealth: NotificationHealthSnapshot | null = null;
let recentMissedBannerItems: MissedAlertItem[] = [];
const knownVillageNamesById = new Map<string, string>();
let inFlightPermissionRequest: Promise<NotificationPermissionResult> | null = null;

let isSyncRunning = false;
let latestQueuedAccounts: AccountSnapshot[] | null = null;
let latestQueuedMode: SyncMode | null = null;
let latestQueuedActiveVillageId: string | null | undefined = undefined;
let activeSyncPromise: Promise<void> | null = null;
let hasCleanedLegacyCapacitorAlarms = false;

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

function getClashAlarmBridge(): ClashAlarmBridgeApi | null {
  if (!isNativeNotificationPlatform()) return null;
  if (typeof window === 'undefined') return null;
  const candidate = (window as unknown as { ClashAlarmBridge?: Partial<ClashAlarmBridgeApi> })
    .ClashAlarmBridge;
  if (
    candidate &&
    typeof candidate.scheduleBatch === 'function' &&
    typeof candidate.cancelBatch === 'function' &&
    typeof candidate.getPending === 'function'
  ) {
    return candidate as ClashAlarmBridgeApi;
  }
  return null;
}

/**
 * Ensures the Android high-importance notification channel exists.
 * Capacitor LocalNotifications is kept only for channel & permission calls.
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

/**
 * Adapter over Layer 1 planAlerts returning the legacy DesiredNotificationItem shape
 * used by existing tests in scripts/test-notification-plan.mjs.
 */
export function buildDesiredNotifications(
  accounts: AccountSnapshot[],
  now = Date.now()
): DesiredNotificationItem[] {
  return planAlerts(accounts, now).map((spec) => ({
    id: spec.id,
    villageId: spec.villageId,
    slotKey: spec.slotKey,
    title: spec.title,
    body: spec.body,
    finishEpochMs: spec.triggerAt,
    sig: spec.sig,
  }));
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

function parseExtraObject(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function createClashAlarmBridgeAdapter(
  bridge: ClashAlarmBridgeApi
): LocalNotificationsAdapter {
  return {
    async getPending() {
      const raw = bridge.getPending();
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(parsed)) {
        return { notifications: [] };
      }
      const notifications: PendingNotificationLike[] = [];
      for (const entry of parsed) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        const id = Number(rec.id);
        if (!Number.isFinite(id)) continue;
        notifications.push({
          id,
          title: typeof rec.title === 'string' ? rec.title : undefined,
          extra: parseExtraObject(rec.extra ?? rec.extraJson),
        });
      }
      return { notifications };
    },
    async schedule(options) {
      const list = Array.isArray(options?.notifications) ? options.notifications : [];
      if (list.length === 0) return;
      const payload = list.map((n) => {
        const at = n.schedule?.at;
        const triggerAtMs =
          at instanceof Date
            ? at.getTime()
            : typeof at === 'number' && Number.isFinite(at)
            ? at
            : Date.now();
        return {
          id: n.id,
          title: typeof n.title === 'string' ? n.title : '',
          body: typeof n.body === 'string' ? n.body : '',
          triggerAtMs: Math.trunc(triggerAtMs),
          extra: n.extra && typeof n.extra === 'object' ? n.extra : {},
        };
      });
      const result = bridge.scheduleBatch(JSON.stringify(payload));
      if (typeof result === 'string' && result !== 'OK') {
        throw new Error(result);
      }
    },
    async cancel(options) {
      const list = Array.isArray(options?.notifications) ? options.notifications : [];
      if (list.length === 0) return;
      const ids = list
        .map((n) => n?.id)
        .filter((id): id is number => typeof id === 'number' && Number.isFinite(id));
      if (ids.length === 0) return;
      const result = bridge.cancelBatch(JSON.stringify(ids));
      if (typeof result === 'string' && result !== 'OK') {
        throw new Error(result);
      }
    },
  };
}

/**
 * Layer 8 one-time migration: cancels any leftover Capacitor-scheduled alarms
 * once (guarded by localStorage flag) so only the native engine schedules alerts.
 */
async function cleanupLegacyCapacitorAlarmsOnce(bridge: ClashAlarmBridgeApi): Promise<void> {
  if (hasCleanedLegacyCapacitorAlarms) return;
  try {
    if (
      typeof localStorage !== 'undefined' &&
      localStorage.getItem(LEGACY_CAP_CLEANUP_STORAGE_KEY) === '1'
    ) {
      hasCleanedLegacyCapacitorAlarms = true;
      return;
    }
  } catch {
    // Ignore storage read errors
  }

  try {
    const legacyPending = await LocalNotifications.getPending();
    const legacyList = Array.isArray(legacyPending?.notifications)
      ? legacyPending.notifications
      : [];
    if (legacyList.length > 0) {
      await LocalNotifications.cancel({
        notifications: legacyList.map((n) => ({ id: n.id })),
      });
    }
    if (typeof bridge.cancelAll_legacy_migration === 'function') {
      bridge.cancelAll_legacy_migration();
    }
    hasCleanedLegacyCapacitorAlarms = true;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(LEGACY_CAP_CLEANUP_STORAGE_KEY, '1');
      }
    } catch {
      // Ignore storage write errors
    }
  } catch (err) {
    logError('legacy Capacitor alarm cleanup failed', err);
  }
}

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

function loadReportFromKey(storageKey: string): NotificationSyncReport | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(storageKey);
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
      ...(parsed.mode ? { mode: parsed.mode } : {}),
      scheduled: parsed.scheduled,
      cancelled: parsed.cancelled,
      failed: parsed.failed,
      missing: parsed.missing,
      ...(typeof parsed.lateDelivered === 'number' ? { lateDelivered: parsed.lateDelivered } : {}),
      ...(typeof parsed.missedMarked === 'number' ? { missedMarked: parsed.missedMarked } : {}),
      ...(typeof parsed.suspiciousShrink === 'boolean'
        ? { suspiciousShrink: parsed.suspiciousShrink }
        : {}),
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

function ensureReportsLoaded(): void {
  if (hasLoadedReportsFromStorage) return;
  hasLoadedReportsFromStorage = true;
  if (lastSyncReport === null) {
    lastSyncReport = loadReportFromKey(LAST_REPORT_STORAGE_KEY);
  }
  if (lastLaunchReport === null) {
    lastLaunchReport = loadReportFromKey(LAST_LAUNCH_REPORT_STORAGE_KEY);
  }
}

function saveLastReport(report: NotificationSyncReport): void {
  lastSyncReport = report;
  hasLoadedReportsFromStorage = true;
  if (report.mode === 'trusted_full') {
    lastLaunchReport = report;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LAST_REPORT_STORAGE_KEY, JSON.stringify(report));
      if (report.mode === 'trusted_full') {
        localStorage.setItem(LAST_LAUNCH_REPORT_STORAGE_KEY, JSON.stringify(report));
      }
    }
  } catch {
    // Best-effort only
  }
}

export function getLastSyncReport(): NotificationSyncReport | null {
  ensureReportsLoaded();
  return lastSyncReport;
}

export function getLastLaunchReport(): NotificationSyncReport | null {
  ensureReportsLoaded();
  return lastLaunchReport;
}

/**
 * Legacy-compatible diff planner (kept for scripts/test-notification-plan.mjs).
 */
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
      isReservedAlarmId(p.id)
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

function resolveSyncMode(options?: SyncNotificationOptions): SyncMode {
  if (options?.mode === 'trusted_full' || options?.mode === 'force' || options?.mode === 'normal') {
    return options.mode;
  }
  if (options?.fullCleanup === true) return 'trusted_full';
  if (options?.force === true) return 'force';
  return 'normal';
}

function mergeQueuedSyncMode(existing: SyncMode | null, incoming: SyncMode): SyncMode {
  if (!existing) return incoming;
  const rank: Record<SyncMode, number> = { normal: 0, force: 1, trusted_full: 2 };
  return rank[incoming] >= rank[existing] ? incoming : existing;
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
    logError('Alarm adapter schedule failed on first attempt, retrying once', firstErr);
    try {
      await adapter.schedule({ notifications: schemas });
      return {
        scheduledIds: items.map((i) => i.id),
        failedIds: [],
        errors: [],
      };
    } catch (retryErr) {
      logError(
        'Alarm adapter schedule failed on retry, falling back to one-by-one scheduling',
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
      logError(`Alarm adapter schedule failed for item id=${item.id}`, itemErr);
    }
  }

  return { scheduledIds, failedIds, errors };
}

export interface ExecuteSyncResult {
  report: NotificationSyncReport;
  desiredCount: number;
  scheduledOk: boolean;
}

/**
 * Injectable adapter runner (used by automated tests & bridge fallback). Never throws.
 */
export async function executeSyncPassWithAdapter(
  accounts: AccountSnapshot[],
  adapter: LocalNotificationsAdapter,
  options?: SyncNotificationOptions & { now?: number }
): Promise<ExecuteSyncResult | null> {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return null;
  }

  const mode = resolveSyncMode(options);
  const force = mode === 'force' || mode === 'trusted_full';
  const fullCleanup = mode === 'trusted_full';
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
    logError('adapter.getPending failed', err);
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
      logError('adapter.cancel orphans failed', cancelErr);
    }
  }

  const scheduledCount = Math.max(0, toSchedule.length - failedIdSet.size);
  const report: NotificationSyncReport = {
    at: Date.now(),
    mode,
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

function parseNativeSyncReport(raw: string, fallbackMode: SyncMode): NotificationSyncReport | null {
  try {
    const parsed = JSON.parse(raw) as Partial<NativeSyncReport> & { error?: string };
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.error === 'string' && typeof parsed.scheduled !== 'number') {
      lastError = parsed.error;
      return null;
    }
    return {
      at: typeof parsed.at === 'number' && Number.isFinite(parsed.at) ? parsed.at : Date.now(),
      mode: parsed.mode ?? fallbackMode,
      scheduled: typeof parsed.scheduled === 'number' ? parsed.scheduled : 0,
      cancelled: typeof parsed.cancelled === 'number' ? parsed.cancelled : 0,
      failed: typeof parsed.failed === 'number' ? parsed.failed : 0,
      missing: typeof parsed.missing === 'number' ? parsed.missing : 0,
      lateDelivered: typeof parsed.lateDelivered === 'number' ? parsed.lateDelivered : 0,
      missedMarked: typeof parsed.missedMarked === 'number' ? parsed.missedMarked : 0,
      suspiciousShrink: parsed.suspiciousShrink === true,
      cancelledVillages: Array.isArray(parsed.cancelledVillages)
        ? parsed.cancelledVillages.filter((v): v is string => typeof v === 'string')
        : [],
      ...(Array.isArray(parsed.errors) && parsed.errors.length > 0
        ? { errors: parsed.errors.filter((e): e is string => typeof e === 'string').slice(0, 3) }
        : {}),
    };
  } catch (err) {
    logError('parseNativeSyncReport failed', err);
    return null;
  }
}

async function runSingleSyncPass(
  accounts: AccountSnapshot[],
  mode: SyncMode,
  activeVillageId: string | null | undefined
): Promise<void> {
  if (!isNativeNotificationPlatform()) return;
  if (!Array.isArray(accounts) || accounts.length === 0) return;

  const bridge = getClashAlarmBridge();
  if (!bridge) {
    logError('ClashAlarmBridge unavailable on native platform', 'bridge_missing');
    return;
  }

  try {
    await ensureChannel();
    const perms = await ensureNotificationPermissions();
    if (perms.display === 'denied') {
      cachedDisplayPermission = 'blocked';
      return;
    }

    // Layer 8 one-time migration cleanup
    await cleanupLegacyCapacitorAlarmsOnce(bridge);

    const now = Date.now();
    const specs: AlertSpec[] = planAlerts(accounts, now);
    const knownVillageIds = accounts
      .map((a) => (typeof a?.id === 'string' ? a.id.trim() : ''))
      .filter((id) => id.length > 0);

    let report: NotificationSyncReport | null = null;
    if (typeof bridge.syncAll === 'function') {
      const metaPayload = {
        mode,
        activeVillageId: activeVillageId ?? null,
        knownVillageIds,
      };
      const rawReport = bridge.syncAll(JSON.stringify(specs), JSON.stringify(metaPayload));
      report = parseNativeSyncReport(rawReport, mode);
    } else {
      const fallback = await executeSyncPassWithAdapter(
        accounts,
        createClashAlarmBridgeAdapter(bridge),
        { mode, activeVillageId }
      );
      report = fallback?.report ?? null;
    }

    if (!report) return;

    const nowTs = report.at;
    lastSyncAt = nowTs;
    lastDesiredCount = specs.length;
    if ((mode === 'force' || mode === 'trusted_full') && report.failed === 0) {
      lastForcedRegisterAt = nowTs;
    }
    saveLastReport(report);
    lastError = report.errors?.[0] ?? null;
    cachedHealth = getNotificationHealth();
  } catch (err) {
    logError('syncAllNotifications pass failed', err);
  }
}

/**
 * Latest-wins serialized sync:
 * At most one run executes at a time; concurrent calls store the newest snapshot
 * and merge mode by priority (trusted_full > force > normal).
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

  const incomingMode = resolveSyncMode(options);
  latestQueuedAccounts = accounts;
  latestQueuedMode = mergeQueuedSyncMode(latestQueuedMode, incomingMode);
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
        const nextMode: SyncMode = latestQueuedMode ?? 'normal';
        const nextActiveVillageId = latestQueuedActiveVillageId;
        latestQueuedAccounts = null;
        latestQueuedMode = null;
        latestQueuedActiveVillageId = undefined;
        await runSingleSyncPass(nextAccounts, nextMode, nextActiveVillageId);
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

export function getNotificationHealth(): NotificationHealthSnapshot | null {
  if (!isNativeNotificationPlatform()) return null;
  const bridge = getClashAlarmBridge();
  if (!bridge || typeof bridge.getHealth !== 'function') return cachedHealth;
  try {
    const raw = bridge.getHealth();
    const parsed = JSON.parse(raw) as Partial<NotificationHealthSnapshot>;
    const health: NotificationHealthSnapshot = {
      scheduledCount: typeof parsed.scheduledCount === 'number' ? parsed.scheduledCount : 0,
      droppedCount: typeof parsed.droppedCount === 'number' ? parsed.droppedCount : 0,
      missedCount: typeof parsed.missedCount === 'number' ? parsed.missedCount : 0,
      lastRearmAt:
        typeof parsed.lastRearmAt === 'number' && Number.isFinite(parsed.lastRearmAt)
          ? parsed.lastRearmAt
          : null,
      lastExitReason:
        typeof parsed.lastExitReason === 'string' && parsed.lastExitReason.trim().length > 0
          ? parsed.lastExitReason.trim()
          : null,
      exactOk: parsed.exactOk === true,
    };
    cachedHealth = health;
    return health;
  } catch (err) {
    logError('getNotificationHealth failed', err);
    return cachedHealth;
  }
}

export function getMissedAlerts(): MissedAlertItem[] {
  if (!isNativeNotificationPlatform()) return [];
  const bridge = getClashAlarmBridge();
  if (!bridge || typeof bridge.getMissed !== 'function') return [];
  try {
    const raw = bridge.getMissed();
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const items: MissedAlertItem[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const id = Number(rec.id);
      const triggerAt = Number(rec.triggerAt);
      if (!Number.isFinite(id) || !Number.isFinite(triggerAt)) continue;
      items.push({
        id,
        villageId: typeof rec.villageId === 'string' ? rec.villageId : '',
        villageName: typeof rec.villageName === 'string' ? rec.villageName : 'Village',
        slotKey: typeof rec.slotKey === 'string' ? rec.slotKey : '',
        kind: (typeof rec.kind === 'string' ? rec.kind : 'builder') as AlertKind,
        triggerAt,
        title: typeof rec.title === 'string' ? rec.title : '',
        body: typeof rec.body === 'string' ? rec.body : '',
      });
    }
    return items;
  } catch (err) {
    logError('getMissedAlerts failed', err);
    return [];
  }
}

export function ackMissedAlerts(ids: number[]): boolean {
  if (!isNativeNotificationPlatform()) return false;
  const bridge = getClashAlarmBridge();
  if (!bridge || typeof bridge.ackMissed !== 'function') return false;
  try {
    const cleanIds = ids.filter((id) => typeof id === 'number' && Number.isFinite(id));
    if (cleanIds.length === 0) return true;
    const res = bridge.ackMissed(JSON.stringify(cleanIds));
    const idSet = new Set(cleanIds);
    recentMissedBannerItems = recentMissedBannerItems.filter((item) => !idSet.has(item.id));
    cachedHealth = getNotificationHealth();
    return res === 'OK';
  } catch (err) {
    logError('ackMissedAlerts failed', err);
    return false;
  }
}

export function getRecentMissedForSettings(): MissedAlertItem[] {
  const liveUnacked = getMissedAlerts();
  const byId = new Map<number, MissedAlertItem>();
  for (const item of recentMissedBannerItems) {
    byId.set(item.id, item);
  }
  for (const item of liveUnacked) {
    byId.set(item.id, item);
  }
  return Array.from(byId.values());
}

export function clearMissedAlertsInSettings(): void {
  const all = getRecentMissedForSettings();
  if (all.length > 0) {
    ackMissedAlerts(all.map((m) => m.id));
  }
  recentMissedBannerItems = [];
  cachedHealth = getNotificationHealth();
}

/**
 * Layer 6 missed-alert handling:
 * Called on launch and resume. Fetches unacknowledged missed alerts, posts ONE
 * catch-up notification (id 900002, max 5 lines), acknowledges them so they are
 * not repeated, and returns a single toast string for the UI.
 */
export async function checkAndNotifyMissedAlerts(): Promise<{
  missed: MissedAlertItem[];
  toast: string | null;
}> {
  if (!isNativeNotificationPlatform()) {
    return { missed: [], toast: null };
  }
  const bridge = getClashAlarmBridge();
  if (!bridge) {
    return { missed: [], toast: null };
  }

  const missed = getMissedAlerts();
  if (missed.length === 0) {
    return { missed: [], toast: null };
  }

  const summary = formatMissedCatchupSummary(missed);
  try {
    if (typeof bridge.postCatchup === 'function') {
      bridge.postCatchup(summary.title, summary.body);
    }
  } catch (err) {
    logError('postCatchup failed', err);
  }

  // Keep in Settings list until user clicks Clear, while acking natively so toast/catchup never repeat
  const existingIds = new Set(recentMissedBannerItems.map((m) => m.id));
  for (const item of missed) {
    if (!existingIds.has(item.id)) {
      recentMissedBannerItems.push(item);
      existingIds.add(item.id);
    }
  }

  try {
    if (typeof bridge.ackMissed === 'function') {
      bridge.ackMissed(JSON.stringify(missed.map((m) => m.id)));
    }
  } catch (err) {
    logError('ackMissed after catchup failed', err);
  }

  cachedHealth = getNotificationHealth();
  return { missed, toast: summary.toast };
}

export function getNotificationLog(limit = 10): NativeLogEvent[] {
  if (!isNativeNotificationPlatform()) return [];
  const bridge = getClashAlarmBridge();
  if (!bridge || typeof bridge.getLog !== 'function') return [];
  try {
    const raw = bridge.getLog(limit);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const events: NativeLogEvent[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const ts = Number(rec.ts);
      if (!Number.isFinite(ts)) continue;
      events.push({
        ts,
        type: typeof rec.type === 'string' ? rec.type : 'event',
        detail: typeof rec.detail === 'string' ? rec.detail : '',
      });
    }
    return events;
  } catch (err) {
    logError('getNotificationLog failed', err);
    return [];
  }
}

export async function getPendingAlarmCount(): Promise<number> {
  if (!isNativeNotificationPlatform()) return 0;
  const health = getNotificationHealth();
  if (health) {
    return health.scheduledCount;
  }
  const bridge = getClashAlarmBridge();
  if (!bridge) return 0;
  try {
    const res = await createClashAlarmBridgeAdapter(bridge).getPending();
    return Array.isArray(res?.notifications) ? res.notifications.length : 0;
  } catch (err) {
    logError('getPendingAlarmCount failed', err);
    return 0;
  }
}

export async function scheduleTestAlarm(): Promise<Date | null> {
  if (!isNativeNotificationPlatform()) return null;
  const bridge = getClashAlarmBridge();
  if (!bridge) return null;
  try {
    await ensureChannel();
    const perms = await ensureNotificationPermissions();
    if (perms.display === 'denied') {
      cachedDisplayPermission = 'blocked';
      return null;
    }

    if (typeof bridge.scheduleTest === 'function') {
      const raw = bridge.scheduleTest();
      const parsed = JSON.parse(raw) as { ok?: boolean; triggerAt?: number; error?: string };
      cachedHealth = getNotificationHealth();
      if (parsed?.ok && typeof parsed.triggerAt === 'number' && Number.isFinite(parsed.triggerAt)) {
        return new Date(parsed.triggerAt);
      }
      if (parsed?.error) {
        logError('scheduleTestAlarm bridge returned error', parsed.error);
      }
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

    const result = await scheduleWithFallback([testItem], createClashAlarmBridgeAdapter(bridge));
    if (result.failedIds.length > 0) return null;
    return new Date(triggerEpochMs);
  } catch (err) {
    logError('scheduleTestAlarm failed', err);
    return null;
  }
}

export function getNotificationStatus(): NotificationStatusSnapshot {
  ensureReportsLoaded();
  return {
    permission: cachedDisplayPermission,
    exact: cachedExactPermission,
    lastSyncAt,
    lastForcedRegisterAt,
    desiredCount: lastDesiredCount,
    lastError,
    lastReport: lastSyncReport,
    lastLaunchReport,
    health: cachedHealth,
  };
}
