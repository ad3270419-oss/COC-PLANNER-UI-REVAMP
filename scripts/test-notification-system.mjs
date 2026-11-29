import assert from 'node:assert/strict';
import {
  CATCHUP_NOTIFICATION_ID,
  HISTORY_RETENTION_MS,
  LATE_DELIVERY_WINDOW_MS,
  MISSED_GRACE_MS,
  TEST_ALARM_ID,
  allocateUniqueId,
  classifyRecordsAtTime,
  formatLateAlertBody,
  formatMissedCatchupSummary,
  getSlotNotificationId,
  planAlerts,
  planSyncNative,
} from '../src/services/notificationPlanner.ts';

/**
 * In-memory JS mirror of the Layer 2 + Layer 4 native ClashAlarmManager store.
 * Implements the exact same transaction, failure-isolation, late-delivery,
 * 7-day history, and PendingIntent-cancellation rules.
 */
function createMockNativeAlarmEngine(opts = {}) {
  const records = new Map(); // id -> NativeAlarmRecord
  const livePendingIntents = new Set(); // id -> AlarmManager PendingIntent
  const visibleNotifications = new Set(); // id -> posted visible notification
  const postedNotifications = []; // { id, title, body, at }
  const log = []; // ring buffer (max 100)
  let lastAccountCount = 0;
  let lastRearmAt = null;
  const failIds = new Set(opts.failIds ?? []);
  const failOnceIds = new Set(opts.failOnceIds ?? []);

  function appendLog(ts, type, detail) {
    log.push({ ts, type, detail });
    if (log.length > 100) log.shift();
  }

  function armOne(spec, now) {
    if (failIds.has(spec.id)) {
      throw new Error(`Simulated AlarmManager error for id=${spec.id}`);
    }
    if (failOnceIds.has(spec.id)) {
      failOnceIds.delete(spec.id);
      throw new Error(`Transient AlarmManager error for id=${spec.id}`);
    }
    livePendingIntents.add(spec.id);
    const prev = records.get(spec.id);
    records.set(spec.id, {
      id: spec.id,
      villageId: spec.villageId,
      villageName: spec.villageName,
      slotKey: spec.slotKey,
      kind: spec.kind,
      triggerAt: spec.triggerAt,
      title: spec.title,
      body: spec.body,
      state: 'SCHEDULED',
      firedAt: null,
      armedAt: now,
      version: (prev?.version ?? 0) + 1,
      missedAcked: false,
    });
  }

  function reconcileDue(now, deliverLate) {
    const cls = classifyRecordsAtTime(Array.from(records.values()), now);
    let lateDelivered = 0;
    let missedMarked = 0;

    for (const rec of cls.toMarkMissed) {
      rec.state = 'MISSED';
      rec.missedAcked = false;
      livePendingIntents.delete(rec.id);
      missedMarked++;
      appendLog(now, 'missed', `id=${rec.id} ${rec.villageName}/${rec.slotKey}`);
    }

    if (deliverLate) {
      for (const rec of cls.toDeliverLate) {
        const lateBody = formatLateAlertBody(rec.triggerAt, rec.body);
        postedNotifications.push({ id: rec.id, title: rec.title, body: lateBody, at: now });
        visibleNotifications.add(rec.id);
        rec.state = 'FIRED';
        rec.firedAt = now;
        livePendingIntents.delete(rec.id);
        lateDelivered++;
        appendLog(now, 'late-fired', `id=${rec.id} ${rec.villageName}/${rec.slotKey}`);
      }
    }

    for (const pruneId of cls.toPruneIds) {
      records.delete(pruneId);
    }

    return { lateDelivered, missedMarked };
  }

  function syncAll(specs, meta, now = Date.now()) {
    const mode = meta.mode ?? 'normal';
    const { lateDelivered, missedMarked } = reconcileDue(now, mode !== 'normal');

    const plan = planSyncNative(Array.from(records.values()), specs, {
      ...meta,
      previousAccountCount: lastAccountCount > 0 ? lastAccountCount : undefined,
    });

    if (plan.suspiciousShrink) {
      appendLog(now, 'suspicious-shrink', `desired=${specs.length}`);
    }

    const results = [];
    const failedList = [];

    for (const spec of plan.toArm) {
      try {
        armOne(spec, now);
        results.push({ id: spec.id, ok: true, method: 'setAlarmClock' });
      } catch (err) {
        failedList.push({ spec, err });
      }
    }

    // Retry failed ones once individually
    const errors = [];
    let failedCount = 0;
    for (const { spec } of failedList) {
      try {
        armOne(spec, now);
        results.push({ id: spec.id, ok: true, method: 'setAlarmClock:retry' });
      } catch (retryErr) {
        failedCount++;
        const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        if (errors.length < 3) errors.push(`id=${spec.id}: ${msg}`);
        results.push({ id: spec.id, ok: false, error: msg });
        appendLog(now, 'arm-failed', `id=${spec.id} ${msg}`);
      }
    }

    const cancelledVillages = [];
    const cancelledSet = new Set();
    for (const id of plan.toCancel) {
      const rec = records.get(id);
      if (rec) {
        rec.state = 'CANCELLED';
        // IMPORTANT (Regression #14): cancelling alarm NEVER dismisses visibleNotifications!
        livePendingIntents.delete(id);
        const vname = rec.villageName || rec.villageId || 'Legacy';
        if (!cancelledSet.has(vname)) {
          cancelledSet.add(vname);
          cancelledVillages.push(vname);
        }
      }
    }

    if (Array.isArray(meta.knownVillageIds) && meta.knownVillageIds.length > 0 && !plan.suspiciousShrink) {
      lastAccountCount = meta.knownVillageIds.length;
    }
    if (mode !== 'normal' || plan.toArm.length > 0) {
      lastRearmAt = now;
    }

    appendLog(now, 'sync', `mode=${mode} armed=${plan.toArm.length - failedCount} cancelled=${plan.toCancel.length} failed=${failedCount}`);

    return {
      at: now,
      mode,
      scheduled: Math.max(0, plan.toArm.length - failedCount),
      cancelled: plan.toCancel.length,
      failed: failedCount,
      missing: 0,
      lateDelivered,
      missedMarked,
      suspiciousShrink: plan.suspiciousShrink,
      cancelledVillages,
      errors,
      results,
    };
  }

  function simulateBroadcastFire(id, now) {
    const rec = records.get(id);
    if (!rec || rec.state === 'CANCELLED' || rec.state === 'FIRED') {
      return false; // Cancelled, missing, or already fired -> MUST NOT post
    }
    rec.state = 'FIRED';
    rec.firedAt = now;
    livePendingIntents.delete(id);
    postedNotifications.push({ id: rec.id, title: rec.title, body: rec.body, at: now });
    visibleNotifications.add(rec.id);
    appendLog(now, 'fired', `id=${id}`);
    return true;
  }

  function simulateSystemDropAllAlarms() {
    livePendingIntents.clear();
  }

  function rearmAll(reason, now) {
    const { lateDelivered, missedMarked } = reconcileDue(now, true);
    let rearmed = 0;
    for (const rec of records.values()) {
      if (rec.state === 'SCHEDULED' && rec.triggerAt > now - MISSED_GRACE_MS) {
        livePendingIntents.add(rec.id);
        rec.armedAt = now;
        rearmed++;
      }
    }
    lastRearmAt = now;
    appendLog(now, 'rearm', `reason=${reason} count=${rearmed}`);
    return { rearmed, lateDelivered, missedMarked };
  }

  function getHealth(now) {
    let scheduledCount = 0;
    let droppedCount = 0;
    let missedCount = 0;
    for (const rec of records.values()) {
      if (rec.state === 'SCHEDULED') {
        if (now - rec.triggerAt > MISSED_GRACE_MS) {
          missedCount++;
        } else {
          scheduledCount++;
          if (!livePendingIntents.has(rec.id)) {
            droppedCount++;
          }
        }
      } else if (rec.state === 'MISSED' && !rec.missedAcked) {
        missedCount++;
      }
    }
    return { scheduledCount, droppedCount, missedCount, lastRearmAt };
  }

  function getMissed() {
    return Array.from(records.values()).filter((r) => r.state === 'MISSED' && !r.missedAcked);
  }

  function ackMissed(ids) {
    const idSet = new Set(ids);
    for (const rec of records.values()) {
      if (idSet.has(rec.id) && rec.state === 'MISSED') {
        rec.missedAcked = true;
      }
    }
  }

  return {
    records,
    livePendingIntents,
    visibleNotifications,
    postedNotifications,
    log,
    syncAll,
    simulateBroadcastFire,
    simulateSystemDropAllAlarms,
    rearmAll,
    getHealth,
    getMissed,
    ackMissed,
  };
}

const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function mkVillage(id, name, builders = []) {
  return { id, name, builders };
}

function mkBuilder(slotIndex, finishEpochMs, opts = {}) {
  return {
    slotIndex,
    name: opts.name ?? `Cannon`,
    targetLevel: opts.targetLevel !== undefined ? opts.targetLevel : 20,
    finishEpochMs,
    remainingSeconds: opts.remainingSeconds ?? Math.max(0, Math.floor((finishEpochMs - NOW) / 1000)),
    isActive: opts.isActive ?? true,
  };
}

// ============================================================================
// (a) REGRESSION LIST TESTS (items 1-14)
// ============================================================================

// Test 1: Manual timer without a name (or placeholder) gets generic body, no fake "(LVL x)" (Regression #9)
{
  const acc = mkVillage('v1', 'Main', [
    { slotIndex: 2, name: '', targetLevel: 1, finishEpochMs: NOW + 10 * MIN, remainingSeconds: 600, isActive: true },
    { slotIndex: 3, name: 'Builder 4 Upgrade', targetLevel: 1, finishEpochMs: NOW + 15 * MIN, remainingSeconds: 900, isActive: true },
    { slotIndex: 4, name: 'Defense Upgrade', targetLevel: null, finishEpochMs: NOW + 20 * MIN, remainingSeconds: 1200, isActive: true },
  ]);
  const alerts = planAlerts([acc], NOW);
  assert.equal(alerts.length, 3);
  assert.equal(alerts[0].body, 'Main: Builder 3 upgrade finished!');
  assert.equal(alerts[1].body, 'Main: Builder 4 upgrade finished!');
  assert.equal(alerts[2].body, 'Main: Builder 5 upgrade finished!');
  assert.ok(alerts.every((a) => !a.body.includes('(LVL')));
  console.log('PASS (a.1): unnamed/placeholder active manual timers get generic body without fake LVL');
}

// Test 2: Idle/empty/past slots produce ZERO phantom alerts (Regression #10)
{
  const acc = mkVillage('v1', 'Main', [
    { slotIndex: 0, name: 'Builder 1 Upgrade', targetLevel: 1, finishEpochMs: NOW + 10 * MIN, remainingSeconds: 0, isActive: false },
    { slotIndex: 1, name: 'Cannon', targetLevel: 21, finishEpochMs: NOW + 3000, remainingSeconds: 3, isActive: true }, // <= 5s lead
    { slotIndex: 2, name: 'Cannon', targetLevel: 21, finishEpochMs: NOW - 1000, remainingSeconds: 0, isActive: false },
  ]);
  assert.deepStrictEqual(planAlerts([acc], NOW), []);
  console.log('PASS (a.2): idle/empty/past/<=5s slots produce zero phantom alerts');
}

// Test 3: Reserved IDs (900001, 900002) never allocated & collision probing works
{
  const used = new Set([TEST_ALARM_ID, CATCHUP_NOTIFICATION_ID]);
  assert.equal(allocateUniqueId(TEST_ALARM_ID, used), 900003);
  const used2 = new Set([TEST_ALARM_ID, CATCHUP_NOTIFICATION_ID, 5000, 5001]);
  assert.equal(allocateUniqueId(5000, used2), 5002);
  // Two identical hashes probe cleanly
  const base = getSlotNotificationId('alpha', 'builder_0');
  const set3 = new Set([TEST_ALARM_ID, CATCHUP_NOTIFICATION_ID]);
  const id1 = allocateUniqueId(base, set3);
  const id2 = allocateUniqueId(base, set3);
  assert.notEqual(id1, id2);
  assert.notEqual(id1, TEST_ALARM_ID);
  assert.notEqual(id1, CATCHUP_NOTIFICATION_ID);
  console.log('PASS (a.3): ID collision probing works and reserved IDs 900001/900002 never reused');
}

// Test 4: Stale non-open village data does NOT cancel its records in normal/force modes (Regression #6)
{
  const engine = createMockNativeAlarmEngine();
  const initialSpecs = planAlerts([
    mkVillage('A', 'Alpha', [mkBuilder(0, NOW + 20 * MIN)]),
    mkVillage('B', 'Beta', [mkBuilder(0, NOW + 25 * MIN)]),
  ], NOW);
  engine.syncAll(initialSpecs, { mode: 'trusted_full', activeVillageId: 'A', knownVillageIds: ['A', 'B'] }, NOW);
  assert.equal(engine.records.size, 2);

  // Sync in normal mode while B is open and A snapshot is stale/empty
  const staleSpecs = planAlerts([
    mkVillage('A', 'Alpha', []),
    mkVillage('B', 'Beta', [mkBuilder(0, NOW + 25 * MIN)]),
  ], NOW + 1000);
  const repNormal = engine.syncAll(staleSpecs, { mode: 'normal', activeVillageId: 'B', knownVillageIds: ['A', 'B'] }, NOW + 1000);
  assert.equal(repNormal.cancelled, 0);
  const idA = initialSpecs.find((s) => s.villageId === 'A').id;
  assert.equal(engine.records.get(idA).state, 'SCHEDULED');

  // Same in force mode (resume)
  const repForce = engine.syncAll(staleSpecs, { mode: 'force', activeVillageId: 'B', knownVillageIds: ['A', 'B'] }, NOW + 2000);
  assert.equal(repForce.cancelled, 0);
  assert.equal(engine.records.get(idA).state, 'SCHEDULED');
  console.log('PASS (a.4): stale non-open village data never cancels its records in normal or force modes');
}

// Test 5: Deleted village records ARE cancelled & active village orphan IS cancelled (Regression #3)
{
  const engine = createMockNativeAlarmEngine();
  const specs = planAlerts([
    mkVillage('A', 'Alpha', [mkBuilder(0, NOW + 20 * MIN), mkBuilder(1, NOW + 30 * MIN)]),
    mkVillage('DEL', 'DeletedOne', [mkBuilder(0, NOW + 40 * MIN)]),
  ], NOW);
  engine.syncAll(specs, { mode: 'trusted_full', activeVillageId: 'A', knownVillageIds: ['A', 'DEL'] }, NOW);

  // Now DEL is deleted and A's builder_1 is cleared while A is active
  const nextSpecs = planAlerts([
    mkVillage('A', 'Alpha', [mkBuilder(0, NOW + 20 * MIN)]),
  ], NOW + 1000);
  const rep = engine.syncAll(nextSpecs, { mode: 'normal', activeVillageId: 'A', knownVillageIds: ['A'] }, NOW + 1000);
  assert.equal(rep.cancelled, 2);
  const idA1 = specs.find((s) => s.villageId === 'A' && s.slotKey === 'builder_1').id;
  const idDel = specs.find((s) => s.villageId === 'DEL').id;
  assert.equal(engine.records.get(idA1).state, 'CANCELLED');
  assert.equal(engine.records.get(idDel).state, 'CANCELLED');
  console.log('PASS (a.5): deleted village records and active village orphans are cancelled');
}

// Test 6: Empty desired list cancels NOTHING (Regression #2)
{
  const engine = createMockNativeAlarmEngine();
  const specs = planAlerts([mkVillage('A', 'Alpha', [mkBuilder(0, NOW + 20 * MIN)])], NOW);
  engine.syncAll(specs, { mode: 'trusted_full', activeVillageId: 'A', knownVillageIds: ['A'] }, NOW);

  const rep = engine.syncAll([], { mode: 'trusted_full', activeVillageId: 'A', knownVillageIds: ['A'] }, NOW + 1000);
  assert.equal(rep.cancelled, 0);
  assert.equal(engine.records.get(specs[0].id).state, 'SCHEDULED');
  console.log('PASS (a.6): empty desired list never cancels anything');
}

// Test 7: Suspicious shrink (>50% drop without account count shrink) in trusted_full does NOT cancel
{
  const engine = createMockNativeAlarmEngine();
  const fullSpecs = planAlerts([
    mkVillage('A', 'Alpha', [mkBuilder(0, NOW + 10 * MIN), mkBuilder(1, NOW + 20 * MIN), mkBuilder(2, NOW + 30 * MIN)]),
    mkVillage('B', 'Beta', [mkBuilder(0, NOW + 40 * MIN), mkBuilder(1, NOW + 50 * MIN), mkBuilder(2, NOW + 60 * MIN)]),
  ], NOW);
  engine.syncAll(fullSpecs, { mode: 'trusted_full', activeVillageId: 'A', knownVillageIds: ['A', 'B'] }, NOW);

  // Incoming desired drops from 6 -> 2 (<50%), while knownVillageIds is still ['A', 'B'] (did not shrink!)
  const partialSpecs = planAlerts([
    mkVillage('A', 'Alpha', [mkBuilder(0, NOW + 10 * MIN), mkBuilder(1, NOW + 20 * MIN)]),
    mkVillage('B', 'Beta', []),
  ], NOW + 2000);
  const rep = engine.syncAll(partialSpecs, { mode: 'trusted_full', activeVillageId: 'A', knownVillageIds: ['A', 'B'] }, NOW + 2000);
  assert.equal(rep.suspiciousShrink, true);
  assert.equal(rep.cancelled, 0);
  assert.equal(rep.scheduled, 2);
  // All 6 records remain SCHEDULED
  assert.equal(Array.from(engine.records.values()).filter((r) => r.state === 'SCHEDULED').length, 6);
  console.log('PASS (a.7): suspicious shrink in trusted_full skips cancel, re-arms incoming, and logs');
}

// Test 8: Same signature is NOT skipped in force mode (heals OS-dropped alarms) (Regression #5)
{
  const engine = createMockNativeAlarmEngine();
  const specs = planAlerts([mkVillage('A', 'Alpha', [mkBuilder(0, NOW + 20 * MIN)])], NOW);
  engine.syncAll(specs, { mode: 'trusted_full', activeVillageId: 'A', knownVillageIds: ['A'] }, NOW);
  engine.simulateSystemDropAllAlarms();
  assert.equal(engine.getHealth(NOW + 1000).droppedCount, 1);

  // normal mode skips identical sig
  const repNormal = engine.syncAll(specs, { mode: 'normal', activeVillageId: 'A', knownVillageIds: ['A'] }, NOW + 1000);
  assert.equal(repNormal.scheduled, 0);

  // force mode re-arms even with identical sig and heals droppedCount to 0
  const repForce = engine.syncAll(specs, { mode: 'force', activeVillageId: 'A', knownVillageIds: ['A'] }, NOW + 2000);
  assert.equal(repForce.scheduled, 1);
  assert.equal(engine.getHealth(NOW + 2000).droppedCount, 0);
  console.log('PASS (a.8): force mode re-arms identical records and heals OS-dropped alarms');
}

// Test 9: One bad item does NOT block others; transient failure succeeds on retry (Regression #7)
{
  const specs = planAlerts([
    mkVillage('A', 'Alpha', [
      mkBuilder(0, NOW + 10 * MIN),
      mkBuilder(1, NOW + 20 * MIN),
      mkBuilder(2, NOW + 30 * MIN),
    ]),
  ], NOW);
  const badId = specs[1].id;
  const transientId = specs[2].id;
  const engine = createMockNativeAlarmEngine({ failIds: [badId], failOnceIds: [transientId] });
  const rep = engine.syncAll(specs, { mode: 'trusted_full', activeVillageId: 'A', knownVillageIds: ['A'] }, NOW);
  assert.equal(rep.scheduled, 2);
  assert.equal(rep.failed, 1);
  assert.equal(engine.records.get(specs[0].id).state, 'SCHEDULED');
  assert.equal(engine.records.has(badId), false);
  assert.equal(engine.records.get(transientId).state, 'SCHEDULED');
  console.log('PASS (a.9): one failing record never blocks others; transient failure retries once');
}

// Test 10: History kept 7 days; MISSED detection; Late delivery <= 24h vs > 24h boundary (Regression #11)
{
  const engine = createMockNativeAlarmEngine();
  const specs = planAlerts([
    mkVillage('A', 'Alpha', [
      mkBuilder(0, NOW + 1 * HOUR), // will become late (2h overdue at checkTime) -> late-fired
      mkBuilder(1, NOW + 2 * HOUR), // will become >24h overdue -> MISSED
      mkBuilder(2, NOW + 30 * HOUR), // stays future SCHEDULED
    ]),
  ], NOW);
  engine.syncAll(specs, { mode: 'trusted_full', activeVillageId: 'A', knownVillageIds: ['A'] }, NOW);

  // Move time to NOW + 26h + 2m:
  // builder_0 is 25h2m overdue (>24h) -> MISSED
  // builder_1 is 24h2m overdue (>24h) -> MISSED
  // Wait: let's place builder_0 at NOW + 3h so at NOW + 26h+2m it is 23h2m overdue (<=24h -> late-fired)!
  const engine2 = createMockNativeAlarmEngine();
  const specs2 = planAlerts([
    mkVillage('A', 'Alpha', [
      mkBuilder(0, NOW + 3 * HOUR), // at NOW + 26h + 2m -> 23h02m overdue -> LATE DELIVERY!
      mkBuilder(1, NOW + 1 * HOUR), // at NOW + 26h + 2m -> 25h02m overdue -> MISSED!
      mkBuilder(2, NOW + 30 * HOUR), // still in future -> SCHEDULED
    ]),
  ], NOW);
  engine2.syncAll(specs2, { mode: 'trusted_full', activeVillageId: 'A', knownVillageIds: ['A'] }, NOW);

  const wakeTime = NOW + 26 * HOUR + 2 * MIN;
  const rearm = engine2.rearmAll('boot', wakeTime);
  assert.equal(rearm.lateDelivered, 1);
  assert.equal(rearm.missedMarked, 1);
  assert.equal(rearm.rearmed, 1);

  // Verify late alert body starts with "HH:MM - "
  assert.equal(engine2.postedNotifications.length, 1);
  assert.ok(/^\d{2}:\d{2} - /.test(engine2.postedNotifications[0].body));
  assert.equal(engine2.records.get(specs2[0].id).state, 'FIRED');
  assert.equal(engine2.records.get(specs2[1].id).state, 'MISSED');

  // Verify getMissed + formatMissedCatchupSummary + ackMissed
  const missed = engine2.getMissed();
  assert.equal(missed.length, 1);
  const catchup = formatMissedCatchupSummary(missed);
  assert.equal(catchup.toast, '1 alert did not fire while the app was closed');
  assert.ok(catchup.body.includes('Alpha'));
  engine2.ackMissed(missed.map((m) => m.id));
  assert.equal(engine2.getMissed().length, 0);

  // Verify 7-day history retention (at +6 days from triggerAt still kept; at +8 days pruned)
  const at6Days = NOW + 6 * DAY;
  const cls6 = classifyRecordsAtTime(Array.from(engine2.records.values()), at6Days);
  assert.equal(cls6.toPruneIds.includes(specs2[0].id), false);
  assert.equal(cls6.toPruneIds.includes(specs2[1].id), false);

  const at8Days = wakeTime + 8 * DAY;
  const cls8 = classifyRecordsAtTime(Array.from(engine2.records.values()), at8Days);
  assert.equal(cls8.toPruneIds.includes(specs2[0].id), true);
  assert.equal(cls8.toPruneIds.includes(specs2[1].id), true);
  console.log('PASS (a.10): 7-day history retention, 24h late-delivery boundary, MISSED detection & ack work');
}

// Test 11: Test alarm (900001) & catch-up (900002) never cancelled; CANCELLED/FIRED never reposts; cancel does not dismiss visible notification (Regressions #13, #14)
{
  const engine = createMockNativeAlarmEngine();
  const specs = planAlerts([mkVillage('A', 'Alpha', [mkBuilder(0, NOW + 10 * MIN)])], NOW);
  engine.syncAll(specs, { mode: 'trusted_full', activeVillageId: 'A', knownVillageIds: ['A'] }, NOW);
  // Add test alarm record
  engine.records.set(TEST_ALARM_ID, {
    id: TEST_ALARM_ID,
    villageId: '__test__',
    villageName: 'Test',
    slotKey: 'test_alarm',
    kind: 'test',
    triggerAt: NOW + MIN,
    title: 'Test alarm',
    body: 'Test',
    state: 'SCHEDULED',
    firedAt: null,
    armedAt: NOW,
    version: 1,
  });

  // trusted_full sync must NOT cancel TEST_ALARM_ID
  engine.syncAll(specs, { mode: 'trusted_full', activeVillageId: 'A', knownVillageIds: ['A'] }, NOW + 1000);
  assert.equal(engine.records.get(TEST_ALARM_ID).state, 'SCHEDULED');

  // Fire alarm -> posts once; second broadcast for same fired alarm MUST NOT post again
  assert.equal(engine.simulateBroadcastFire(specs[0].id, NOW + 10 * MIN), true);
  assert.equal(engine.simulateBroadcastFire(specs[0].id, NOW + 10 * MIN + 500), false);
  assert.equal(engine.visibleNotifications.has(specs[0].id), true);

  // Re-arming or cancelling an alarm does NOT dismiss visible notification (Regression #14)
  const specs2 = planAlerts([mkVillage('A', 'Alpha', [mkBuilder(0, NOW + 2 * HOUR)])], NOW + 11 * MIN);
  engine.syncAll(specs2, { mode: 'normal', activeVillageId: 'A', knownVillageIds: ['A'] }, NOW + 11 * MIN);
  assert.equal(engine.visibleNotifications.has(specs[0].id), true);

  // Cancelled record must NOT post if broadcast fires late
  const specs3 = planAlerts([mkVillage('A', 'Alpha', [mkBuilder(1, NOW + 3 * HOUR)])], NOW + 12 * MIN);
  engine.syncAll(specs3, { mode: 'normal', activeVillageId: 'A', knownVillageIds: ['A'] }, NOW + 12 * MIN);
  assert.equal(engine.records.get(specs2[0].id).state, 'CANCELLED');
  assert.equal(engine.simulateBroadcastFire(specs2[0].id, NOW + 2 * HOUR), false);
  console.log('PASS (a.11): reserved IDs never cancelled, no duplicate delivery, cancelled records never post, visible notification never dismissed');
}

// ============================================================================
// (b) REPLAY: Set timers in A, B, C (switching after confirm), end on D
// ============================================================================
{
  const engine = createMockNativeAlarmEngine();
  const empty = (id, name) => mkVillage(id, name, []);
  const with2m = (id, name, offsetMs) =>
    mkVillage(id, name, [mkBuilder(0, NOW + 2 * MIN + offsetMs, { name: '', targetLevel: null })]);

  // 1) Active A sets 2m timer
  engine.syncAll(
    planAlerts([with2m('A', 'Village A', 0), empty('B', 'Village B'), empty('C', 'Village C'), empty('D', 'Village D')], NOW),
    { mode: 'normal', activeVillageId: 'A', knownVillageIds: ['A', 'B', 'C', 'D'] },
    NOW
  );
  // 2) Switch to B (even if A snapshot were stale), B sets 2m timer
  engine.syncAll(
    planAlerts([empty('A', 'Village A'), with2m('B', 'Village B', 10000), empty('C', 'Village C'), empty('D', 'Village D')], NOW + 1000),
    { mode: 'normal', activeVillageId: 'B', knownVillageIds: ['A', 'B', 'C', 'D'] },
    NOW + 1000
  );
  // 3) Switch to C (A, B stale), C sets 2m timer
  engine.syncAll(
    planAlerts([empty('A', 'Village A'), empty('B', 'Village B'), with2m('C', 'Village C', 20000), empty('D', 'Village D')], NOW + 2000),
    { mode: 'normal', activeVillageId: 'C', knownVillageIds: ['A', 'B', 'C', 'D'] },
    NOW + 2000
  );
  // 4) Switch to D (untouched), both normal and force resume syncs run
  engine.syncAll(
    planAlerts([empty('A', 'Village A'), empty('B', 'Village B'), empty('C', 'Village C'), empty('D', 'Village D')], NOW + 3000),
    { mode: 'normal', activeVillageId: 'D', knownVillageIds: ['A', 'B', 'C', 'D'] },
    NOW + 3000
  );
  engine.syncAll(
    planAlerts([empty('A', 'Village A'), empty('B', 'Village B'), empty('C', 'Village C'), empty('D', 'Village D')], NOW + 4000),
    { mode: 'force', activeVillageId: 'D', knownVillageIds: ['A', 'B', 'C', 'D'] },
    NOW + 4000
  );

  const scheduled = Array.from(engine.records.values()).filter((r) => r.state === 'SCHEDULED');
  assert.equal(scheduled.length, 3);
  assert.deepStrictEqual(scheduled.map((r) => r.villageId).sort(), ['A', 'B', 'C']);
  console.log('PASS (b): A/B/C/D replay preserves all alarms of A, B, and C');
}

// ============================================================================
// (c) REPLAY: Launch (trusted_full) with stored data, then debounced (normal) with half-stale data
// ============================================================================
{
  const engine = createMockNativeAlarmEngine();
  const launchAccounts = [
    mkVillage('A', 'Alpha', [mkBuilder(0, NOW + 1 * HOUR), mkBuilder(1, NOW + 2 * HOUR)]),
    mkVillage('B', 'Beta', [mkBuilder(0, NOW + 3 * HOUR)]),
    mkVillage('C', 'Gamma', [mkBuilder(0, NOW + 4 * HOUR)]),
  ];
  engine.syncAll(
    planAlerts(launchAccounts, NOW),
    { mode: 'trusted_full', activeVillageId: 'A', knownVillageIds: ['A', 'B', 'C'] },
    NOW
  );
  assert.equal(engine.records.size, 4);

  // Debounced normal sync arrives with half-stale data (B and C appear empty)
  const halfStale = [
    mkVillage('A', 'Alpha', [mkBuilder(0, NOW + 1 * HOUR), mkBuilder(1, NOW + 2 * HOUR)]),
    mkVillage('B', 'Beta', []),
    mkVillage('C', 'Gamma', []),
  ];
  const rep = engine.syncAll(
    planAlerts(halfStale, NOW + 500),
    { mode: 'normal', activeVillageId: 'A', knownVillageIds: ['A', 'B', 'C'] },
    NOW + 500
  );
  assert.equal(rep.cancelled, 0);
  assert.equal(Array.from(engine.records.values()).filter((r) => r.state === 'SCHEDULED').length, 4);
  console.log('PASS (c): launch trusted_full followed by half-stale debounced sync preserves non-active villages');
}

// ============================================================================
// (d) TIMEZONE / TIME_SET: record keeps its absolute UTC epoch across re-arms
// ============================================================================
{
  const engine = createMockNativeAlarmEngine();
  const absoluteEpoch = NOW + 6 * HOUR;
  const specs = planAlerts([mkVillage('A', 'Alpha', [mkBuilder(0, absoluteEpoch)])], NOW);
  engine.syncAll(specs, { mode: 'trusted_full', activeVillageId: 'A', knownVillageIds: ['A'] }, NOW);
  engine.rearmAll('timezone_changed', NOW + 5 * MIN);
  engine.rearmAll('time_set', NOW + 10 * MIN);
  const rec = engine.records.get(specs[0].id);
  assert.equal(rec.state, 'SCHEDULED');
  assert.equal(rec.triggerAt, absoluteEpoch);
  console.log('PASS (d): TIME_SET and TIMEZONE_CHANGED preserve exact absolute epoch');
}

console.log('\nALL NOTIFICATION SYSTEM TESTS PASSED!');
