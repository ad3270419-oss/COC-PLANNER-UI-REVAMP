// Layer 1: Pure notification planner & sync decision logic.
// No Capacitor, no React, no DOM, no storage access.

export const CHANNEL_ID = 'clash_alerts_v2';
export const CHANNEL_NAME = 'Upgrade Reminders';
export const SMALL_ICON = 'ic_stat_clash';
export const TEST_ALARM_ID = 900001;
export const CATCHUP_NOTIFICATION_ID = 900002;
export const MIN_LEAD_MS = 5000;
export const HELPER_CYCLE_MS = 24 * 60 * 60 * 1000;
export const MISSED_GRACE_MS = 60 * 1000;
export const LATE_DELIVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export const MIN_SLOT_ID = 1000;
export const MAX_SLOT_ID = 1999990999;
const SLOT_ID_RANGE = MAX_SLOT_ID - MIN_SLOT_ID + 1;

export type AlertKind = 'builder' | 'lab' | 'pet' | 'boost' | 'helper' | 'test';
export type SyncMode = 'normal' | 'force' | 'trusted_full';
export type AlarmRecordState = 'SCHEDULED' | 'FIRED' | 'CANCELLED' | 'MISSED';

export interface UpgradeSlotSnapshot {
  slotIndex?: number;
  name?: string | null;
  targetLevel?: number | null;
  finishEpochMs?: number | null;
  remainingSeconds?: number | null;
  isActive?: boolean;
}

export interface HelperSlotSnapshot {
  assignedSlot: number | 'main' | 'goblin' | null;
  cooldownEndTime: number | null;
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

export interface AlertSpec {
  id: number;
  villageId: string;
  villageName: string;
  slotKey: string;
  kind: AlertKind;
  triggerAt: number;
  title: string;
  body: string;
  sig: string;
}

export interface NativeAlarmRecord {
  id: number;
  villageId: string;
  villageName: string;
  slotKey: string;
  kind: AlertKind;
  triggerAt: number;
  title: string;
  body: string;
  state: AlarmRecordState;
  firedAt: number | null;
  armedAt: number | null;
  version: number;
  missedAcked?: boolean;
}

export interface NativeSyncMeta {
  mode: SyncMode;
  activeVillageId: string | null;
  knownVillageIds: string[];
  previousAccountCount?: number | null;
}

export interface NativeSyncPlan {
  toArm: AlertSpec[];
  toCancel: number[];
  suspiciousShrink: boolean;
  skippedCancelBecauseEmpty: boolean;
}

export interface LateClassification {
  toDeliverLate: NativeAlarmRecord[];
  toMarkMissed: NativeAlarmRecord[];
  toKeepScheduled: NativeAlarmRecord[];
  toPruneIds: number[];
}

export interface NotificationHealthSnapshot {
  scheduledCount: number;
  droppedCount: number;
  missedCount: number;
  lastRearmAt: number | null;
  lastExitReason: string | null;
  exactOk: boolean;
}

export interface MissedAlertItem {
  id: number;
  villageId: string;
  villageName: string;
  slotKey: string;
  kind: AlertKind;
  triggerAt: number;
  title: string;
  body: string;
}

export interface NativeLogEvent {
  ts: number;
  type: string;
  detail: string;
}

export interface PerRecordSyncResult {
  id: number;
  ok: boolean;
  method?: string;
  error?: string;
}

export interface NativeSyncReport {
  at: number;
  mode: SyncMode;
  scheduled: number;
  cancelled: number;
  failed: number;
  missing: number;
  lateDelivered: number;
  missedMarked: number;
  suspiciousShrink: boolean;
  cancelledVillages: string[];
  errors?: string[];
  results?: PerRecordSyncResult[];
}

const PLACEHOLDER_UPGRADE_NAMES = new Set<string>([
  'defense upgrade',
  'defense / building upgrade',
  'building upgrade',
  'goblin builder',
  'troop / spell upgrade',
  'goblin researcher',
  'active pet upgrade',
  'upgrade',
  'research',
  'goblin lab',
  'pet',
  'unknown',
  'empty',
  'idle',
]);

const GENERIC_BUILDER_NAME_PATTERN = /^builder\s+\d+(\s+upgrade)?$/i;

export function isReservedAlarmId(id: number): boolean {
  return id === TEST_ALARM_ID || id === CATCHUP_NOTIFICATION_ID;
}

/**
 * Deterministic positive 32-bit FNV-1a hash mapped into [1000, 1_999_990_999].
 */
export function getSlotNotificationId(villageId: string, slotKey: string): number {
  const combined = `${villageId}::${slotKey}`;
  let hash = 2166136261;
  for (let i = 0; i < combined.length; i++) {
    hash ^= combined.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const unsigned = hash >>> 0;
  return (unsigned % SLOT_ID_RANGE) + MIN_SLOT_ID;
}

export function allocateUniqueId(baseId: number, usedIds: Set<number>): number {
  let candidate =
    Number.isFinite(baseId) && baseId >= MIN_SLOT_ID && baseId <= MAX_SLOT_ID
      ? Math.trunc(baseId)
      : MIN_SLOT_ID;
  while (usedIds.has(candidate) || isReservedAlarmId(candidate)) {
    candidate = candidate >= MAX_SLOT_ID ? MIN_SLOT_ID : candidate + 1;
  }
  usedIds.add(candidate);
  return candidate;
}

export function sanitizeUpgradeName(rawName: string | null | undefined): string | null {
  if (typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!trimmed) return null;
  const normalized = trimmed.toLowerCase();
  if (PLACEHOLDER_UPGRADE_NAMES.has(normalized)) return null;
  if (GENERIC_BUILDER_NAME_PATTERN.test(trimmed)) return null;
  return trimmed;
}

function formatOptionalLevel(targetLevel: number | null | undefined): string {
  if (
    typeof targetLevel === 'number' &&
    Number.isFinite(targetLevel) &&
    targetLevel >= 1
  ) {
    return ` (LVL ${Math.floor(targetLevel)})`;
  }
  return '';
}

export function getHelperAvailableTimestamp(
  helper: HelperSlotSnapshot | null | undefined,
  assignedUpgradeFinishTimestamp: number | null | undefined,
  now: number
): number | null {
  if (
    !helper ||
    typeof helper.cooldownEndTime !== 'number' ||
    !Number.isFinite(helper.cooldownEndTime) ||
    helper.cooldownEndTime <= 0
  ) {
    return null;
  }

  const baseCooldownEnd = Math.trunc(helper.cooldownEndTime);
  const isAssignedRecurrent =
    helper.assignedSlot !== null &&
    helper.assignedSlot !== undefined &&
    helper.recurrent !== false;

  let effectiveAvailableTs = baseCooldownEnd;

  if (
    isAssignedRecurrent &&
    typeof assignedUpgradeFinishTimestamp === 'number' &&
    Number.isFinite(assignedUpgradeFinishTimestamp) &&
    assignedUpgradeFinishTimestamp > 0
  ) {
    const finishTs = Math.trunc(assignedUpgradeFinishTimestamp);
    if (baseCooldownEnd < finishTs) {
      const cyclesToSkip = Math.ceil((finishTs - baseCooldownEnd) / HELPER_CYCLE_MS);
      effectiveAvailableTs = baseCooldownEnd + cyclesToSkip * HELPER_CYCLE_MS;
    }
  }

  if (effectiveAvailableTs <= now + MIN_LEAD_MS) {
    return null;
  }

  return effectiveAvailableTs;
}

/**
 * Layer 1 pure planner: maps account snapshots to validated, collision-free AlertSpec[].
 */
export function planAlerts(
  accounts: AccountSnapshot[],
  now = Date.now()
): AlertSpec[] {
  if (!Array.isArray(accounts) || accounts.length === 0) return [];

  const desired: AlertSpec[] = [];
  const usedIds = new Set<number>([TEST_ALARM_ID, CATCHUP_NOTIFICATION_ID]);

  const pushValidated = (
    villageId: string,
    villageName: string,
    slotKey: string,
    kind: AlertKind,
    title: string,
    body: string,
    finishEpochMs: number | null | undefined
  ) => {
    if (typeof finishEpochMs !== 'number' || !Number.isFinite(finishEpochMs)) return;
    const epochMs = Math.trunc(finishEpochMs);
    if (epochMs <= now + MIN_LEAD_MS) return;

    const id = allocateUniqueId(getSlotNotificationId(villageId, slotKey), usedIds);
    const sig = `${epochMs}|${title}|${body}`;
    desired.push({
      id,
      villageId,
      villageName,
      slotKey,
      kind,
      triggerAt: epochMs,
      title,
      body,
      sig,
    });
  };

  for (const account of accounts) {
    if (!account || typeof account.id !== 'string' || !account.id.trim()) continue;
    const villageId = account.id.trim();
    const villageName =
      typeof account.name === 'string' && account.name.trim()
        ? account.name.trim()
        : 'Village';

    const builderFinishBySlot = new Map<number, number>();

    // Builders: builder_0 .. builder_6
    if (Array.isArray(account.builders)) {
      for (const b of account.builders) {
        if (!b || typeof b.slotIndex !== 'number' || !Number.isInteger(b.slotIndex)) continue;
        if (b.slotIndex < 0 || b.slotIndex > 6) continue;

        const hasRealRemaining =
          b.isActive === true ||
          (typeof b.remainingSeconds === 'number' &&
            Number.isFinite(b.remainingSeconds) &&
            b.remainingSeconds > 0);
        if (!hasRealRemaining) continue;

        if (
          typeof b.finishEpochMs === 'number' &&
          Number.isFinite(b.finishEpochMs) &&
          b.finishEpochMs > 0
        ) {
          builderFinishBySlot.set(b.slotIndex, Math.trunc(b.finishEpochMs));
        }

        const validName = sanitizeUpgradeName(b.name);

        if (
          typeof b.finishEpochMs === 'number' &&
          Number.isFinite(b.finishEpochMs) &&
          b.finishEpochMs > now + MIN_LEAD_MS
        ) {
          const body = validName
            ? `${villageName}: ${validName}${formatOptionalLevel(b.targetLevel)} upgrade completed! Builder is now free.`
            : `${villageName}: Builder ${b.slotIndex + 1} upgrade finished!`;
          pushValidated(
            villageId,
            villageName,
            `builder_${b.slotIndex}`,
            'builder',
            `🔨 Builder Alert • ${villageName}`,
            body,
            b.finishEpochMs
          );
        }
      }
    }

    // Laboratory Primary: lab_main
    let labMainFinishTs: number | null = null;
    if (account.labMain) {
      const hasRealRemaining =
        typeof account.labMain.remainingSeconds === 'number' &&
        Number.isFinite(account.labMain.remainingSeconds) &&
        account.labMain.remainingSeconds > 0;
      if (
        typeof account.labMain.finishEpochMs === 'number' &&
        Number.isFinite(account.labMain.finishEpochMs) &&
        account.labMain.finishEpochMs > 0
      ) {
        labMainFinishTs = Math.trunc(account.labMain.finishEpochMs);
      }
      const validName = sanitizeUpgradeName(account.labMain.name);
      if (hasRealRemaining && labMainFinishTs && labMainFinishTs > now + MIN_LEAD_MS) {
        const body = validName
          ? `${villageName}: ${validName}${formatOptionalLevel(account.labMain.targetLevel)} research finished!`
          : `${villageName}: Laboratory upgrade finished!`;
        pushValidated(
          villageId,
          villageName,
          'lab_main',
          'lab',
          `⚗️ Laboratory Alert • ${villageName}`,
          body,
          labMainFinishTs
        );
      }
    }

    // Laboratory Goblin: lab_goblin
    let labGoblinFinishTs: number | null = null;
    if (account.labGoblin) {
      const hasRealRemaining =
        typeof account.labGoblin.remainingSeconds === 'number' &&
        Number.isFinite(account.labGoblin.remainingSeconds) &&
        account.labGoblin.remainingSeconds > 0;
      if (
        typeof account.labGoblin.finishEpochMs === 'number' &&
        Number.isFinite(account.labGoblin.finishEpochMs) &&
        account.labGoblin.finishEpochMs > 0
      ) {
        labGoblinFinishTs = Math.trunc(account.labGoblin.finishEpochMs);
      }
      const validName = sanitizeUpgradeName(account.labGoblin.name);
      if (hasRealRemaining && labGoblinFinishTs && labGoblinFinishTs > now + MIN_LEAD_MS) {
        const body = validName
          ? `${villageName}: ${validName}${formatOptionalLevel(account.labGoblin.targetLevel)} research finished!`
          : `${villageName}: Goblin Researcher upgrade finished!`;
        pushValidated(
          villageId,
          villageName,
          'lab_goblin',
          'lab',
          `⚗️ Laboratory Alert • ${villageName}`,
          body,
          labGoblinFinishTs
        );
      }
    }

    // Pet House: pet_main
    if (account.petMain) {
      const hasRealRemaining =
        typeof account.petMain.remainingSeconds === 'number' &&
        Number.isFinite(account.petMain.remainingSeconds) &&
        account.petMain.remainingSeconds > 0;
      const validName = sanitizeUpgradeName(account.petMain.name);
      if (
        hasRealRemaining &&
        typeof account.petMain.finishEpochMs === 'number' &&
        Number.isFinite(account.petMain.finishEpochMs) &&
        account.petMain.finishEpochMs > now + MIN_LEAD_MS
      ) {
        const body = validName
          ? `${villageName}: ${validName}${formatOptionalLevel(account.petMain.targetLevel)} upgrade is complete! Pet is ready for battle.`
          : `${villageName}: Pet House upgrade finished!`;
        pushValidated(
          villageId,
          villageName,
          'pet_main',
          'pet',
          `🐾 Pet House Alert • ${villageName}`,
          body,
          account.petMain.finishEpochMs
        );
      }
    }

    // Potion Boosts: boost_builder, boost_lab, boost_pet
    pushValidated(
      villageId,
      villageName,
      'boost_builder',
      'boost',
      `⚡ Builder Boost Expired • ${villageName}`,
      `${villageName}: Builder Potion boost has ended! Upgrades are back to normal speed.`,
      account.builderBoostEndTime
    );
    pushValidated(
      villageId,
      villageName,
      'boost_lab',
      'boost',
      `⚡ Lab Boost Expired • ${villageName}`,
      `${villageName}: Research Potion boost has ended!`,
      account.labBoostEndTime
    );
    pushValidated(
      villageId,
      villageName,
      'boost_pet',
      'boost',
      `⚡ Pet Boost Expired • ${villageName}`,
      `${villageName}: Pet Potion boost has ended!`,
      account.petBoostEndTime
    );

    // Helpers: helper_builder, helper_lab
    const assignedBuilderSlot =
      typeof account.builderHelper?.assignedSlot === 'number'
        ? account.builderHelper.assignedSlot
        : null;
    const assignedBuilderFinish =
      assignedBuilderSlot !== null ? builderFinishBySlot.get(assignedBuilderSlot) ?? null : null;
    const builderHelperNotifyTs = getHelperAvailableTimestamp(
      account.builderHelper,
      assignedBuilderFinish,
      now
    );
    pushValidated(
      villageId,
      villageName,
      'helper_builder',
      'helper',
      `👷 Builder Helper Available • ${villageName}`,
      `${villageName}: Builder's Apprentice cooldown has ended and is ready to assign!`,
      builderHelperNotifyTs
    );

    const assignedLabFinish =
      account.labHelper?.assignedSlot === 'main'
        ? labMainFinishTs
        : account.labHelper?.assignedSlot === 'goblin'
        ? labGoblinFinishTs
        : null;
    const labHelperNotifyTs = getHelperAvailableTimestamp(
      account.labHelper,
      assignedLabFinish,
      now
    );
    pushValidated(
      villageId,
      villageName,
      'helper_lab',
      'helper',
      `🔬 Lab Helper Available • ${villageName}`,
      `${villageName}: Lab Apprentice cooldown has ended and is ready to assign!`,
      labHelperNotifyTs
    );
  }

  return desired;
}

/**
 * Pure mirror of the Layer 4 native sync protocol decision rules.
 * Keeps TypeScript tests and native ClashAlarmManager.syncAll() in lockstep.
 */
export function planSyncNative(
  records: NativeAlarmRecord[],
  desired: AlertSpec[],
  meta: NativeSyncMeta
): NativeSyncPlan {
  const mode: SyncMode = meta?.mode ?? 'normal';
  const activeVillageId =
    typeof meta?.activeVillageId === 'string' && meta.activeVillageId.trim().length > 0
      ? meta.activeVillageId.trim()
      : null;

  const knownVillageIds = new Set<string>();
  if (Array.isArray(meta?.knownVillageIds)) {
    for (const vid of meta.knownVillageIds) {
      if (typeof vid === 'string' && vid.trim().length > 0) {
        knownVillageIds.add(vid.trim());
      }
    }
  }

  const recordById = new Map<number, NativeAlarmRecord>();
  const existingScheduledNonReserved: NativeAlarmRecord[] = [];
  const existingVillageIdsInScheduled = new Set<string>();

  for (const rec of records) {
    if (!rec || typeof rec.id !== 'number' || !Number.isFinite(rec.id)) continue;
    recordById.set(rec.id, rec);
    if (rec.state === 'SCHEDULED' && !isReservedAlarmId(rec.id)) {
      existingScheduledNonReserved.push(rec);
      if (rec.villageId && rec.villageId.trim().length > 0) {
        existingVillageIdsInScheduled.add(rec.villageId.trim());
      }
    }
  }

  const desiredIds = new Set<number>();
  const toArm: AlertSpec[] = [];

  for (const spec of desired) {
    if (!spec || typeof spec.id !== 'number' || !Number.isFinite(spec.id)) continue;
    desiredIds.add(spec.id);

    if (mode === 'force' || mode === 'trusted_full') {
      toArm.push(spec);
      continue;
    }

    const existing = recordById.get(spec.id);
    const isChanged =
      !existing ||
      existing.state !== 'SCHEDULED' ||
      existing.triggerAt !== spec.triggerAt ||
      existing.title !== spec.title ||
      existing.body !== spec.body ||
      existing.villageId !== spec.villageId ||
      existing.slotKey !== spec.slotKey;

    if (isChanged) {
      toArm.push(spec);
    }
  }

  // Empty desired list never cancels anything by itself
  if (desired.length === 0) {
    return {
      toArm,
      toCancel: [],
      suspiciousShrink: false,
      skippedCancelBecauseEmpty: true,
    };
  }

  const candidateOrphans = existingScheduledNonReserved.filter(
    (rec) => !desiredIds.has(rec.id)
  );

  if (mode === 'trusted_full') {
    const existingCount = existingScheduledNonReserved.length;
    const prevAccountCount =
      typeof meta?.previousAccountCount === 'number' && Number.isFinite(meta.previousAccountCount)
        ? meta.previousAccountCount
        : existingVillageIdsInScheduled.size;
    const currentAccountCount = knownVillageIds.size;
    const accountCountShrank = prevAccountCount > 0 && currentAccountCount < prevAccountCount;
    const isHalfShrink = existingCount > 0 && desired.length < existingCount * 0.5;

    if (isHalfShrink && !accountCountShrank) {
      return {
        toArm,
        toCancel: [],
        suspiciousShrink: true,
        skippedCancelBecauseEmpty: false,
      };
    }

    return {
      toArm,
      toCancel: candidateOrphans.map((r) => r.id),
      suspiciousShrink: false,
      skippedCancelBecauseEmpty: false,
    };
  }

  // mode === 'normal' or 'force': cancel ONLY deleted villages or active village orphans
  const toCancel: number[] = [];
  for (const rec of candidateOrphans) {
    const vid = typeof rec.villageId === 'string' ? rec.villageId.trim() : '';
    if (!vid) {
      // Legacy record without villageId is preserved in non-trusted_full modes
      continue;
    }
    const isDeletedVillage = knownVillageIds.size > 0 && !knownVillageIds.has(vid);
    const isActiveVillage = activeVillageId !== null && vid === activeVillageId;
    if (isDeletedVillage || isActiveVillage) {
      toCancel.push(rec.id);
    }
  }

  return {
    toArm,
    toCancel,
    suspiciousShrink: false,
    skippedCancelBecauseEmpty: false,
  };
}

/**
 * Pure mirror of Layer 2 history retention (7 days), late delivery (60s..24h),
 * and MISSED (> 24h past due) classification.
 */
export function classifyRecordsAtTime(
  records: NativeAlarmRecord[],
  now: number
): LateClassification {
  const toDeliverLate: NativeAlarmRecord[] = [];
  const toMarkMissed: NativeAlarmRecord[] = [];
  const toKeepScheduled: NativeAlarmRecord[] = [];
  const toPruneIds: number[] = [];

  for (const rec of records) {
    if (!rec || typeof rec.id !== 'number' || !Number.isFinite(rec.id)) continue;

    if (rec.state === 'SCHEDULED') {
      const overdueMs = now - rec.triggerAt;
      if (overdueMs > LATE_DELIVERY_WINDOW_MS) {
        toMarkMissed.push(rec);
      } else if (overdueMs > MISSED_GRACE_MS) {
        toDeliverLate.push(rec);
      } else {
        toKeepScheduled.push(rec);
      }
      continue;
    }

    // FIRED, MISSED, CANCELLED: retain for 7 full days before pruning
    const refTs =
      rec.firedAt !== null && Number.isFinite(rec.firedAt)
        ? rec.firedAt
        : rec.triggerAt > 0
        ? rec.triggerAt
        : rec.armedAt ?? 0;
    if (refTs > 0 && now - refTs > HISTORY_RETENTION_MS) {
      toPruneIds.push(rec.id);
    }
  }

  return {
    toDeliverLate,
    toMarkMissed,
    toKeepScheduled,
    toPruneIds,
  };
}

export function formatClockHHMM(epochMs: number): string {
  const d = new Date(epochMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatLateAlertBody(triggerAt: number, body: string): string {
  return `${formatClockHHMM(triggerAt)} - ${body}`;
}

export function formatMissedCatchupSummary(missed: MissedAlertItem[]): {
  title: string;
  body: string;
  toast: string;
} {
  const count = missed.length;
  const toast =
    count === 1
      ? '1 alert did not fire while the app was closed'
      : `${count} alerts did not fire while the app was closed`;
  const title =
    count === 1
      ? 'Missed Upgrade Alert'
      : `${count} Missed Upgrade Alerts`;

  const lines = missed.slice(0, 5).map((item) => {
    const village = item.villageName || item.villageId || 'Village';
    const slot = item.slotKey || item.kind || 'upgrade';
    return `${formatClockHHMM(item.triggerAt)} • ${village} (${slot})`;
  });
  if (count > 5) {
    lines.push(`+${count - 5} more`);
  }

  return {
    title,
    body: lines.join('\n'),
    toast,
  };
}
