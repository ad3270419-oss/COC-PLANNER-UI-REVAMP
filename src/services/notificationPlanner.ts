export const CHANNEL_ID = 'clash_alerts_v2';
export const CHANNEL_NAME = 'Upgrade Reminders';
export const SMALL_ICON = 'ic_stat_clash';
export const TEST_ALARM_ID = 900001;
export const CATCHUP_NOTIFICATION_ID = 900002;
export const MIN_LEAD_MS = 5_000;
export const HELPER_CYCLE_MS = 24 * 60 * 60 * 1000;
export const MISSED_GRACE_MS = 15_000;
export const LATE_DELIVERY_WINDOW_MS = 30 * 60 * 1000;
export const HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export type SyncMode = 'trusted_full' | 'force' | 'normal';
export type AlertKind = 'builder' | 'lab' | 'pet' | 'boost' | 'helper' | 'test';
export type AlarmRecordState = 'scheduled' | 'fired' | 'missed';
export type LateClassification = 'future' | 'grace' | 'late_deliver' | 'missed';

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
  sig: string;
  state: AlarmRecordState;
  createdAt?: number;
  firedAt?: number;
  acked?: boolean;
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

export interface NotificationHealthSnapshot {
  scheduledCount: number;
  droppedCount: number;
  missedCount: number;
  lastRearmAt: number | null;
  lastExitReason: string | null;
  exactOk: boolean;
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
}

export function isReservedAlarmId(id: number): boolean {
  return id === TEST_ALARM_ID || id === CATCHUP_NOTIFICATION_ID;
}

export function getSlotNotificationId(villageId: string, slotKey: string): number {
  const input = `${villageId}::${slotKey}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const unsigned = hash >>> 0;
  let id = 1000 + (unsigned % 1_999_990_000);
  while (isReservedAlarmId(id)) {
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

export function formatClockHHMM(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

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

function formatTargetLevelSuffix(targetLevel: number | null | undefined): string {
  if (typeof targetLevel === 'number' && Number.isFinite(targetLevel) && targetLevel > 0) {
    return ` (LVL ${Math.trunc(targetLevel)})`;
  }
  return '';
}

function makeAlertSpec(
  villageId: string,
  villageName: string,
  slotKey: string,
  kind: AlertKind,
  title: string,
  body: string,
  triggerAt: number,
  usedIds: Set<number>
): AlertSpec {
  const truncatedTrigger = Math.trunc(triggerAt);
  let id = getSlotNotificationId(villageId, slotKey);
  while (usedIds.has(id) || isReservedAlarmId(id)) {
    id += 1;
  }
  usedIds.add(id);

  return {
    id,
    villageId,
    villageName,
    slotKey,
    kind,
    triggerAt: truncatedTrigger,
    title,
    body,
    sig: `${truncatedTrigger}|${title}|${body}`,
  };
}

export function planAlerts(accounts: AccountSnapshot[], now = Date.now()): AlertSpec[] {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return [];
  }

  const specs: AlertSpec[] = [];
  const usedIds = new Set<number>();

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

      specs.push(
        makeAlertSpec(
          villageId,
          villageName,
          `builder_${slotIndex}`,
          'builder',
          title,
          body,
          slot.finishEpochMs,
          usedIds
        )
      );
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
      specs.push(
        makeAlertSpec(
          villageId,
          villageName,
          'lab_main',
          'lab',
          title,
          body,
          account.labMain.finishEpochMs,
          usedIds
        )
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
      specs.push(
        makeAlertSpec(
          villageId,
          villageName,
          'lab_goblin',
          'lab',
          title,
          body,
          account.labGoblin.finishEpochMs,
          usedIds
        )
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
      specs.push(
        makeAlertSpec(
          villageId,
          villageName,
          'pet_main',
          'pet',
          title,
          body,
          account.petMain.finishEpochMs,
          usedIds
        )
      );
    }

    if (
      typeof account.builderBoostEndTime === 'number' &&
      Number.isFinite(account.builderBoostEndTime) &&
      account.builderBoostEndTime > now + MIN_LEAD_MS
    ) {
      specs.push(
        makeAlertSpec(
          villageId,
          villageName,
          'boost_builder',
          'boost',
          `⚡ Builder Boost Ended • ${villageName}`,
          `${villageName}: Builder Potion boost has ended!`,
          account.builderBoostEndTime,
          usedIds
        )
      );
    }

    if (
      typeof account.labBoostEndTime === 'number' &&
      Number.isFinite(account.labBoostEndTime) &&
      account.labBoostEndTime > now + MIN_LEAD_MS
    ) {
      specs.push(
        makeAlertSpec(
          villageId,
          villageName,
          'boost_lab',
          'boost',
          `⚡ Research Boost Ended • ${villageName}`,
          `${villageName}: Research Potion boost has ended!`,
          account.labBoostEndTime,
          usedIds
        )
      );
    }

    if (
      typeof account.petBoostEndTime === 'number' &&
      Number.isFinite(account.petBoostEndTime) &&
      account.petBoostEndTime > now + MIN_LEAD_MS
    ) {
      specs.push(
        makeAlertSpec(
          villageId,
          villageName,
          'boost_pet',
          'boost',
          `⚡ Pet Boost Ended • ${villageName}`,
          `${villageName}: Pet Potion boost has ended!`,
          account.petBoostEndTime,
          usedIds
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
        specs.push(
          makeAlertSpec(
            villageId,
            villageName,
            'helper_builder',
            'helper',
            `🧑‍🔧 Builder's Apprentice Ready • ${villageName}`,
            `${villageName}: Builder's Apprentice is now free and ready to assign!`,
            builderHelperFreeTs,
            usedIds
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
        specs.push(
          makeAlertSpec(
            villageId,
            villageName,
            'helper_lab',
            'helper',
            `🧪 Lab Assistant Ready • ${villageName}`,
            `${villageName}: Lab Assistant is now free and ready to assign!`,
            labHelperFreeTs,
            usedIds
          )
        );
      }
    }
  }

  return specs;
}

export function formatMissedCatchupSummary(missed: MissedAlertItem[]): {
  title: string;
  body: string;
  toast: string;
} {
  const count = missed.length;
  const title =
    count === 1
      ? 'Missed upgrade alert (1)'
      : `Missed upgrade alerts (${count})`;

  const lines = missed.slice(0, 5).map((item) => {
    const hhmm = formatClockHHMM(item.triggerAt);
    return `${hhmm} • ${item.villageName}: ${item.body || item.slotKey}`;
  });
  if (count > 5) {
    lines.push(`+${count - 5} more missed alerts`);
  }

  const toast =
    count === 1
      ? `1 alert was missed while app was stopped (${missed[0].villageName})`
      : `${count} alerts were missed while app was stopped — check Settings`;

  return {
    title,
    body: lines.join('\n'),
    toast,
  };
}
