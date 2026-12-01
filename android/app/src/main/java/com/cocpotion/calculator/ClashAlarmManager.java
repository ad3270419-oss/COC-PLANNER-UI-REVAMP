package com.cocpotion.calculator;

import android.app.ActivityManager;
import android.app.AlarmManager;
import android.app.ApplicationExitInfo;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.UserManager;
import android.util.Log;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Layer 2 & Layer 4 native Android alarm engine.
 * Owns durable alarm records, AlarmManager.setAlarmClock() arming with fallback,
 * 7-day FIRED/MISSED history, <=24h late delivery, PendingIntent existence checks,
 * API 30+ process-exit capture, and a 100-event ring-buffer diagnostic log.
 */
public final class ClashAlarmManager {
    private static final String TAG = "ClashAlarmManager";

    public static final String PREFS_NAME = "clash_native_alarms_v2";
    private static final String LEGACY_PREFS_NAME = "clash_native_alarms_v1";
    private static final String LEGACY_KEY_ALARMS = "alarms_json";

    private static final String KEY_RECORDS = "records_json";
    private static final String KEY_LOG = "log_json";
    private static final String KEY_META = "meta_json";
    private static final String KEY_MIGRATED_V1 = "migrated_v1";

    public static final String CHANNEL_ID = "clash_alerts_v2";
    public static final String CHANNEL_NAME = "Upgrade Reminders";
    public static final String CHANNEL_DESCRIPTION =
        "Clash of Clans builder, laboratory, pet house, boost, and helper alerts";

    public static final boolean USE_SINGLE_NEXT_ALARM_CHAIN = true;

    public static final String ACTION_FIRE_ALARM =
        "com.cocpotion.calculator.ACTION_FIRE_CLASH_ALARM";
    public static final String EXTRA_ID = "id";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_BODY = "body";

    public static final int TEST_ALARM_ID = 900001;
    public static final int CATCHUP_NOTIFICATION_ID = 900002;

    // === SINGLE_ALARM_CHAIN_START ===
    public static final int CHAIN_REQUEST_CODE = 900999;
    public static final String EXTRA_IS_CHAIN_ALARM = "is_chain_alarm";
    private static final String ACTION_FIRE_CHAIN_ALARM =
        "com.cocpotion.calculator.ACTION_FIRE_CLASH_CHAIN_ALARM";
    private static final long CHAIN_COALESCE_WINDOW_MS = 5_000L;
    // === SINGLE_ALARM_CHAIN_END ===

    public static final String STATE_SCHEDULED = "SCHEDULED";
    public static final String STATE_FIRED = "FIRED";
    public static final String STATE_CANCELLED = "CANCELLED";
    public static final String STATE_MISSED = "MISSED";

    private static final long MISSED_GRACE_MS = 60_000L;
    private static final long LATE_DELIVERY_WINDOW_MS = 24L * 60L * 60L * 1000L;
    private static final long HISTORY_RETENTION_MS = 7L * 24L * 60L * 60L * 1000L;
    private static final int MAX_LOG_ENTRIES = 100;

    private static final Object LOCK = new Object();

    private ClashAlarmManager() {}

    private static Context getStorageContext(Context context) {
        Context appContext = context.getApplicationContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            return appContext.createDeviceProtectedStorageContext();
        }
        return appContext;
    }

    private static boolean isUserUnlockedSafe(Context appContext) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
            return true;
        }
        try {
            UserManager um = (UserManager) appContext.getSystemService(Context.USER_SERVICE);
            return um == null || um.isUserUnlocked();
        } catch (Exception e) {
            return false;
        }
    }

    private static SharedPreferences getPrefsLocked(Context appContext) {
        Context storageCtx = getStorageContext(appContext);
        SharedPreferences prefs = storageCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        maybeMigrateV1Locked(appContext, prefs);
        return prefs;
    }

    private static void maybeMigrateV1Locked(Context appContext, SharedPreferences v2Prefs) {
        if (v2Prefs.getBoolean(KEY_MIGRATED_V1, false)) {
            return;
        }
        if (!isUserUnlockedSafe(appContext)) {
            return;
        }
        try {
            SharedPreferences v1Prefs =
                appContext.getSharedPreferences(LEGACY_PREFS_NAME, Context.MODE_PRIVATE);
            String rawV1 = v1Prefs.getString(LEGACY_KEY_ALARMS, null);
            if (rawV1 != null && !rawV1.trim().isEmpty()) {
                JSONObject v1Map = new JSONObject(rawV1);
                JSONObject records = readRecordsMapFromPrefs(v2Prefs);
                Iterator<String> keys = v1Map.keys();
                long now = System.currentTimeMillis();
                while (keys.hasNext()) {
                    String key = keys.next();
                    JSONObject oldRec = v1Map.optJSONObject(key);
                    if (oldRec == null) continue;
                    int id = oldRec.optInt("id", parseKeyInt(key));
                    String idKey = String.valueOf(id);
                    if (records.has(idKey)) continue;
                    long triggerAt = oldRec.optLong("triggerAtMs", 0L);
                    if (triggerAt <= 0L) continue;
                    JSONObject extraObj = parseJsonObjectSafe(oldRec.optString("extraJson", "{}"));
                    JSONObject rec = new JSONObject();
                    rec.put("id", id);
                    rec.put("villageId", extraObj.optString("villageId", ""));
                    rec.put("villageName", extractVillageNameFromTitle(oldRec.optString("title", "")));
                    rec.put("slotKey", extraObj.optString("slotKey", ""));
                    rec.put("kind", inferKindFromSlotKey(extraObj.optString("slotKey", "")));
                    rec.put("triggerAt", triggerAt);
                    rec.put("title", oldRec.optString("title", ""));
                    rec.put("body", oldRec.optString("body", ""));
                    rec.put("state", STATE_SCHEDULED);
                    rec.put("firedAt", JSONObject.NULL);
                    rec.put("armedAt", now);
                    rec.put("version", 1);
                    rec.put("missedAcked", false);
                    records.put(idKey, rec);
                }
                v2Prefs
                    .edit()
                    .putString(KEY_RECORDS, records.toString())
                    .putBoolean(KEY_MIGRATED_V1, true)
                    .commit();
            } else {
                v2Prefs.edit().putBoolean(KEY_MIGRATED_V1, true).commit();
            }
        } catch (Exception e) {
            Log.w(TAG, "Skipping v1->v2 migration", e);
        }
    }

    public static void ensureNotificationChannel(Context context) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        try {
            NotificationManager notificationManager =
                (NotificationManager) context
                    .getApplicationContext()
                    .getSystemService(Context.NOTIFICATION_SERVICE);
            if (notificationManager == null) {
                return;
            }
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                CHANNEL_NAME,
                NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription(CHANNEL_DESCRIPTION);
            channel.enableVibration(true);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            notificationManager.createNotificationChannel(channel);
        } catch (Exception e) {
            Log.w(TAG, "ensureNotificationChannel failed", e);
        }
    }

    private static boolean isReservedId(int id) {
        return id == TEST_ALARM_ID || id == CATCHUP_NOTIFICATION_ID || id == CHAIN_REQUEST_CODE;
    }

    private static PendingIntent buildAlarmPendingIntent(
        Context appContext,
        int id,
        String title,
        String body,
        boolean create
    ) {
        Intent intent = new Intent(appContext, ClashAlarmReceiver.class);
        intent.setAction(ACTION_FIRE_ALARM);
        intent.setData(Uri.parse("clash://alarm/" + id));
        intent.setPackage(appContext.getPackageName());
        if (create) {
            intent.putExtra(EXTRA_ID, id);
            intent.putExtra(EXTRA_TITLE, title != null ? title : "");
            intent.putExtra(EXTRA_BODY, body != null ? body : "");
        }
        int flags =
            (create ? PendingIntent.FLAG_UPDATE_CURRENT : PendingIntent.FLAG_NO_CREATE)
                | PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getBroadcast(appContext, id, intent, flags);
    }

    private static PendingIntent buildShowPendingIntent(Context appContext, int id) {
        Intent launchIntent = new Intent(appContext, MainActivity.class);
        launchIntent.setAction(Intent.ACTION_MAIN);
        launchIntent.addCategory(Intent.CATEGORY_LAUNCHER);
        launchIntent.setFlags(
            Intent.FLAG_ACTIVITY_NEW_TASK
                | Intent.FLAG_ACTIVITY_CLEAR_TOP
                | Intent.FLAG_ACTIVITY_SINGLE_TOP
        );
        return PendingIntent.getActivity(
            appContext,
            id,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    public static boolean hasLivePendingIntent(Context context, int id) {
        if (context == null) return false;
        try {
            PendingIntent pi = buildAlarmPendingIntent(
                context.getApplicationContext(),
                id,
                null,
                null,
                false
            );
            return pi != null;
        } catch (Exception e) {
            return false;
        }
    }

    private static String armSystemAlarm(
        Context appContext,
        int id,
        String title,
        String body,
        long triggerAt
    ) {
        AlarmManager alarmManager =
            (AlarmManager) appContext.getSystemService(Context.ALARM_SERVICE);
        if (alarmManager == null) {
            throw new IllegalStateException("AlarmManager unavailable");
        }

        PendingIntent operationPI = buildAlarmPendingIntent(appContext, id, title, body, true);
        PendingIntent showIntent = buildShowPendingIntent(appContext, id);

        try {
            AlarmManager.AlarmClockInfo clockInfo =
                new AlarmManager.AlarmClockInfo(triggerAt, showIntent);
            alarmManager.setAlarmClock(clockInfo, operationPI);
            return "setAlarmClock";
        } catch (SecurityException se1) {
            Log.w(TAG, "setAlarmClock SecurityException for id=" + id + ", trying setExactAndAllowWhileIdle", se1);
            try {
                alarmManager.setExactAndAllowWhileIdle(
                    AlarmManager.RTC_WAKEUP,
                    triggerAt,
                    operationPI
                );
                return "setExactAndAllowWhileIdle";
            } catch (SecurityException se2) {
                Log.w(TAG, "setExactAndAllowWhileIdle SecurityException for id=" + id + ", falling back to setAndAllowWhileIdle", se2);
                alarmManager.setAndAllowWhileIdle(
                    AlarmManager.RTC_WAKEUP,
                    triggerAt,
                    operationPI
                );
                return "setAndAllowWhileIdle";
            }
        }
    }

    private static void cancelSystemAlarm(Context appContext, int id) {
        try {
            AlarmManager alarmManager =
                (AlarmManager) appContext.getSystemService(Context.ALARM_SERVICE);
            PendingIntent existing = buildAlarmPendingIntent(appContext, id, null, null, false);
            if (existing != null) {
                if (alarmManager != null) {
                    alarmManager.cancel(existing);
                }
                existing.cancel();
            }
        } catch (Exception e) {
            Log.w(TAG, "cancelSystemAlarm failed for id=" + id, e);
        }
        // NOTE: Never call NotificationManager.cancel(id) here so a visible fired notification is never dismissed.
    }

    private static class ReconcileCounts {
        int lateDelivered = 0;
        int missedMarked = 0;
        boolean mutated = false;
    }

    private static ReconcileCounts reconcileDueRecordsLocked(
        Context appContext,
        JSONObject records,
        JSONArray logArr,
        long now,
        boolean deliverLate
    ) {
        ReconcileCounts counts = new ReconcileCounts();
        List<String> keysToPrune = new ArrayList<>();
        Iterator<String> keys = records.keys();

        while (keys.hasNext()) {
            String key = keys.next();
            JSONObject rec = records.optJSONObject(key);
            if (rec == null) {
                keysToPrune.add(key);
                continue;
            }
            int id = rec.optInt("id", parseKeyInt(key));
            String state = rec.optString("state", STATE_SCHEDULED);
            long triggerAt = rec.optLong("triggerAt", 0L);

            if (STATE_SCHEDULED.equals(state)) {
                long overdueMs = now - triggerAt;
                if (triggerAt > 0L && overdueMs > LATE_DELIVERY_WINDOW_MS) {
                    try {
                        rec.put("state", STATE_MISSED);
                        rec.put("missedAcked", false);
                        cancelSystemAlarm(appContext, id);
                        counts.missedMarked++;
                        counts.mutated = true;
                        appendLogEntry(
                            logArr,
                            now,
                            "missed",
                            "id=" + id + " " + rec.optString("villageName", "") + "/" + rec.optString("slotKey", "")
                        );
                    } catch (JSONException ignored) {
                        // Ignore
                    }
                } else if (triggerAt > 0L && overdueMs > MISSED_GRACE_MS && deliverLate) {
                    try {
                        String title = rec.optString("title", "Clash Planner");
                        String body = rec.optString("body", "");
                        String lateBody = formatHHMM(triggerAt) + " - " + body;
                        ClashAlarmReceiver.postNotification(appContext, id, title, lateBody);
                        rec.put("state", STATE_FIRED);
                        rec.put("firedAt", now);
                        cancelSystemAlarm(appContext, id);
                        counts.lateDelivered++;
                        counts.mutated = true;
                        appendLogEntry(
                            logArr,
                            now,
                            "late-fired",
                            "id=" + id + " " + rec.optString("villageName", "") + "/" + rec.optString("slotKey", "")
                        );
                    } catch (JSONException ignored) {
                        // Ignore
                    }
                }
            } else {
                // FIRED, MISSED, CANCELLED: keep history for 7 full days before pruning
                long firedAt = rec.isNull("firedAt") ? 0L : rec.optLong("firedAt", 0L);
                long armedAt = rec.isNull("armedAt") ? 0L : rec.optLong("armedAt", 0L);
                long refTs = firedAt > 0L ? firedAt : (triggerAt > 0L ? triggerAt : armedAt);
                if (refTs > 0L && now - refTs > HISTORY_RETENTION_MS) {
                    keysToPrune.add(key);
                }
            }
        }

        if (!keysToPrune.isEmpty()) {
            for (String key : keysToPrune) {
                records.remove(key);
            }
            counts.mutated = true;
        }
        return counts;
    }

    /**
     * Layer 4 atomic sync transaction.
     * specsJson: JSONArray of AlertSpec { id, villageId, villageName, slotKey, kind, triggerAt, title, body }
     * metaJson: JSONObject { mode: 'normal'|'force'|'trusted_full', activeVillageId, knownVillageIds[] }
     */
    public static String syncAll(Context context, String specsJson, String metaJson) {
        if (context == null) {
            return "{\"error\":\"context_null\"}";
        }
        Context appContext = context.getApplicationContext();
        long now = System.currentTimeMillis();

        synchronized (LOCK) {
            SharedPreferences prefs = getPrefsLocked(appContext);
            JSONObject records = readRecordsMapFromPrefs(prefs);
            JSONArray logArr = readLogFromPrefs(prefs);
            JSONObject metaStore = readMetaFromPrefs(prefs);

            JSONArray specs = parseJsonArraySafe(specsJson);
            JSONObject meta = parseJsonObjectSafe(metaJson);

            String mode = meta.optString("mode", "normal");
            if (!"force".equals(mode) && !"trusted_full".equals(mode)) {
                mode = "normal";
            }
            String activeVillageId = meta.isNull("activeVillageId")
                ? ""
                : meta.optString("activeVillageId", "").trim();

            Set<String> knownVillageIds = new HashSet<>();
            JSONArray knownArr = meta.optJSONArray("knownVillageIds");
            if (knownArr != null) {
                for (int i = 0; i < knownArr.length(); i++) {
                    String vid = knownArr.optString(i, "").trim();
                    if (!vid.isEmpty()) {
                        knownVillageIds.add(vid);
                    }
                }
            }

            // 1. Reconcile due/expired records first (deliver late <=24h on force/trusted_full, mark >24h MISSED, retain 7d history)
            ReconcileCounts recCounts = reconcileDueRecordsLocked(
                appContext,
                records,
                logArr,
                now,
                !"normal".equals(mode)
            );

            // 2. Inspect currently SCHEDULED non-reserved records
            List<JSONObject> existingScheduledNonReserved = new ArrayList<>();
            Set<String> existingScheduledVillages = new HashSet<>();
            Iterator<String> existingKeys = records.keys();
            while (existingKeys.hasNext()) {
                String k = existingKeys.next();
                JSONObject r = records.optJSONObject(k);
                if (r == null) continue;
                int id = r.optInt("id", parseKeyInt(k));
                if (STATE_SCHEDULED.equals(r.optString("state", "")) && !isReservedId(id)) {
                    existingScheduledNonReserved.add(r);
                    String vid = r.optString("villageId", "").trim();
                    if (!vid.isEmpty()) {
                        existingScheduledVillages.add(vid);
                    }
                }
            }

            // 3. Determine toArm list
            Set<Integer> desiredIds = new HashSet<>();
            List<JSONObject> toArm = new ArrayList<>();
            for (int i = 0; i < specs.length(); i++) {
                JSONObject spec = specs.optJSONObject(i);
                if (spec == null) continue;
                int id = spec.optInt("id", -1);
                long triggerAt = spec.optLong("triggerAt", 0L);
                if (id <= 0 || triggerAt <= 0L) continue;
                desiredIds.add(id);

                if ("force".equals(mode) || "trusted_full".equals(mode)) {
                    toArm.add(spec);
                    continue;
                }

                JSONObject existing = records.optJSONObject(String.valueOf(id));
                boolean isChanged =
                    existing == null
                        || !STATE_SCHEDULED.equals(existing.optString("state", ""))
                        || existing.optLong("triggerAt", 0L) != triggerAt
                        || !existing.optString("title", "").equals(spec.optString("title", ""))
                        || !existing.optString("body", "").equals(spec.optString("body", ""))
                        || !existing.optString("villageId", "").equals(spec.optString("villageId", ""))
                        || !existing.optString("slotKey", "").equals(spec.optString("slotKey", ""));
                if (isChanged) {
                    toArm.add(spec);
                }
            }

            // 4. Determine toCancel list with strict safety guards
            List<Integer> toCancel = new ArrayList<>();
            boolean suspiciousShrink = false;

            if (specs.length() > 0) {
                List<JSONObject> candidateOrphans = new ArrayList<>();
                for (JSONObject r : existingScheduledNonReserved) {
                    int id = r.optInt("id", -1);
                    if (id > 0 && !desiredIds.contains(id) && !isReservedId(id)) {
                        candidateOrphans.add(r);
                    }
                }

                if ("trusted_full".equals(mode)) {
                    int existingCount = existingScheduledNonReserved.size();
                    int prevAccountCount = metaStore.optInt(
                        "lastAccountCount",
                        existingScheduledVillages.size()
                    );
                    int currentAccountCount = knownVillageIds.size();
                    boolean accountCountShrank =
                        prevAccountCount > 0 && currentAccountCount < prevAccountCount;
                    boolean isHalfShrink =
                        existingCount > 0 && desiredIds.size() < (existingCount * 0.5);

                    if (isHalfShrink && !accountCountShrank) {
                        suspiciousShrink = true;
                        appendLogEntry(
                            logArr,
                            now,
                            "suspicious-shrink",
                            "desired=" + desiredIds.size() + " existing=" + existingCount
                        );
                    } else {
                        for (JSONObject orphan : candidateOrphans) {
                            toCancel.add(orphan.optInt("id", -1));
                        }
                    }
                } else {
                    for (JSONObject orphan : candidateOrphans) {
                        String vid = orphan.optString("villageId", "").trim();
                        if (vid.isEmpty()) {
                            continue;
                        }
                        boolean isDeleted =
                            !knownVillageIds.isEmpty() && !knownVillageIds.contains(vid);
                        boolean isActive =
                            !activeVillageId.isEmpty() && activeVillageId.equals(vid);
                        if (isDeleted || isActive) {
                            toCancel.add(orphan.optInt("id", -1));
                        }
                    }
                }
            }

            // 5. Arm each record individually; retry failed ones once individually
            JSONArray resultsArr = new JSONArray();
            JSONArray errorsArr = new JSONArray();
            List<JSONObject> retryList = new ArrayList<>();
            int scheduledOk = 0;
            int failedCount = 0;
            int missingAfterArm = 0;

            for (JSONObject spec : toArm) {
                try {
                    String method;
                    if (USE_SINGLE_NEXT_ALARM_CHAIN) {
                        method = upsertRecordOnlyLocked(records, spec, now);
                    } else {
                        method = upsertAndArmRecordLocked(appContext, records, spec, now);
                        if (!hasLivePendingIntent(appContext, spec.optInt("id", -1))) {
                            missingAfterArm++;
                            appendLogEntry(logArr, now, "pi-missing", "id=" + spec.optInt("id", -1));
                        }
                    }
                    scheduledOk++;
                    JSONObject r = new JSONObject();
                    r.put("id", spec.optInt("id", -1));
                    r.put("ok", true);
                    r.put("method", method);
                    resultsArr.put(r);
                } catch (Exception firstErr) {
                    retryList.add(spec);
                }
            }

            for (JSONObject spec : retryList) {
                int id = spec.optInt("id", -1);
                try {
                    String method;
                    if (USE_SINGLE_NEXT_ALARM_CHAIN) {
                        method = upsertRecordOnlyLocked(records, spec, now);
                    } else {
                        method = upsertAndArmRecordLocked(appContext, records, spec, now);
                        if (!hasLivePendingIntent(appContext, id)) {
                            missingAfterArm++;
                            appendLogEntry(logArr, now, "pi-missing", "id=" + id);
                        }
                    }
                    scheduledOk++;
                    JSONObject r = new JSONObject();
                    r.put("id", id);
                    r.put("ok", true);
                    r.put("method", method + ":retry");
                    resultsArr.put(r);
                } catch (Exception retryErr) {
                    failedCount++;
                    String msg = retryErr.getMessage() != null
                        ? retryErr.getMessage()
                        : retryErr.getClass().getSimpleName();
                    if (errorsArr.length() < 3) {
                        errorsArr.put("id=" + id + ": " + msg);
                    }
                    appendLogEntry(logArr, now, "arm-failed", "id=" + id + " " + msg);
                    try {
                        JSONObject r = new JSONObject();
                        r.put("id", id);
                        r.put("ok", false);
                        r.put("error", msg);
                        resultsArr.put(r);
                    } catch (JSONException ignored) {
                        // Ignore
                    }
                }
            }

            // 6. Cancel planned orphans (mark CANCELLED in store, cancel AlarmManager + PI only)
            JSONArray cancelledVillagesArr = new JSONArray();
            Set<String> cancelledVillageNames = new HashSet<>();
            int cancelledCount = 0;

            for (int cancelId : toCancel) {
                if (cancelId <= 0 || isReservedId(cancelId)) continue;
                cancelSystemAlarm(appContext, cancelId);
                JSONObject rec = records.optJSONObject(String.valueOf(cancelId));
                if (rec != null) {
                    try {
                        rec.put("state", STATE_CANCELLED);
                        cancelledCount++;
                        String vname = rec.optString("villageName", "").trim();
                        if (vname.isEmpty()) {
                            vname = rec.optString("villageId", "Legacy").trim();
                        }
                        if (vname.isEmpty()) {
                            vname = "Legacy";
                        }
                        if (cancelledVillageNames.add(vname)) {
                            cancelledVillagesArr.put(vname);
                        }
                    } catch (JSONException ignored) {
                        // Ignore
                    }
                }
            }

            // 6.5 Single-Next-Alarm Chain arming (replaces 36 per-ID AlarmManager registrations with 1)
            if (USE_SINGLE_NEXT_ALARM_CHAIN) {
                boolean hasAnyFuture = countFutureScheduledLocked(records, now) > 0;
                boolean shouldArmChain =
                    !"normal".equals(mode)
                        || scheduledOk > 0
                        || cancelledCount > 0
                        || recCounts.mutated
                        || (hasAnyFuture && !hasLiveChainPendingIntent(appContext));
                if (shouldArmChain) {
                    try {
                        armNextChainedAlarmLocked(appContext, records, logArr, metaStore, now);
                    } catch (Exception chainErr) {
                        failedCount++;
                        String msg = chainErr.getMessage() != null
                            ? chainErr.getMessage()
                            : chainErr.getClass().getSimpleName();
                        if (errorsArr.length() < 3) {
                            errorsArr.put("chain: " + msg);
                        }
                        appendLogEntry(logArr, now, "chain-arm-failed", msg);
                    }
                }
                if (hasAnyFuture && !hasLiveChainPendingIntent(appContext)) {
                    missingAfterArm++;
                    appendLogEntry(logArr, now, "chain-pi-missing", "requestCode=" + CHAIN_REQUEST_CODE);
                }
            }

            // 7. Update metadata & ring-buffer log, then commit atomically
            try {
                if (!knownVillageIds.isEmpty() && !suspiciousShrink) {
                    metaStore.put("lastAccountCount", knownVillageIds.size());
                }
                if (!"normal".equals(mode) || scheduledOk > 0) {
                    metaStore.put("lastRearmAt", now);
                    metaStore.put("lastRearmReason", "sync:" + mode);
                }
            } catch (JSONException ignored) {
                // Ignore
            }

            if (scheduledOk > 0 || cancelledCount > 0 || failedCount > 0 || !"normal".equals(mode)) {
                appendLogEntry(
                    logArr,
                    now,
                    "sync",
                    "mode=" + mode
                        + " armed=" + scheduledOk
                        + " cancelled=" + cancelledCount
                        + " failed=" + failedCount
                        + (suspiciousShrink ? " suspicious" : "")
                );
            }

            saveStoreLocked(prefs, records, logArr, metaStore);

            JSONObject report = new JSONObject();
            try {
                report.put("at", now);
                report.put("mode", mode);
                report.put("scheduled", scheduledOk);
                report.put("cancelled", cancelledCount);
                report.put("failed", failedCount);
                report.put("missing", missingAfterArm);
                report.put("lateDelivered", recCounts.lateDelivered);
                report.put("missedMarked", recCounts.missedMarked);
                report.put("suspiciousShrink", suspiciousShrink);
                report.put("cancelledVillages", cancelledVillagesArr);
                if (errorsArr.length() > 0) {
                    report.put("errors", errorsArr);
                }
                report.put("results", resultsArr);
            } catch (JSONException ignored) {
                // Ignore
            }
            return report.toString();
        }
    }

    private static String upsertAndArmRecordLocked(
        Context appContext,
        JSONObject records,
        JSONObject spec,
        long now
    ) throws JSONException {
        int id = spec.getInt("id");
        String title = spec.optString("title", "");
        String body = spec.optString("body", "");
        long triggerAt = spec.getLong("triggerAt");
        String villageId = spec.optString("villageId", "");
        String villageName = spec.optString("villageName", "");
        if (villageName.isEmpty()) {
            villageName = extractVillageNameFromTitle(title);
        }
        String slotKey = spec.optString("slotKey", "");
        String kind = spec.optString("kind", inferKindFromSlotKey(slotKey));

        String method = armSystemAlarm(appContext, id, title, body, triggerAt);

        String key = String.valueOf(id);
        JSONObject prev = records.optJSONObject(key);
        int nextVersion = (prev != null ? prev.optInt("version", 0) : 0) + 1;

        JSONObject rec = new JSONObject();
        rec.put("id", id);
        rec.put("villageId", villageId);
        rec.put("villageName", villageName);
        rec.put("slotKey", slotKey);
        rec.put("kind", kind);
        rec.put("triggerAt", triggerAt);
        rec.put("title", title);
        rec.put("body", body);
        rec.put("state", STATE_SCHEDULED);
        rec.put("firedAt", JSONObject.NULL);
        rec.put("armedAt", now);
        rec.put("version", nextVersion);
        rec.put("missedAcked", false);
        records.put(key, rec);
        return method;
    }

    /**
     * Layer 5 native recovery trigger: re-arms every future SCHEDULED alarm directly
     * from Device-Protected SharedPreferences without requiring JS or WebView.
     */
    public static void rearmAll(Context context, String reason) {
        if (context == null) {
            return;
        }
        Context appContext = context.getApplicationContext();
        long now = System.currentTimeMillis();
        String safeReason = (reason != null && !reason.trim().isEmpty()) ? reason.trim() : "rearm";

        synchronized (LOCK) {
            try {
                ensureNotificationChannel(appContext);
                SharedPreferences prefs = getPrefsLocked(appContext);
                JSONObject records = readRecordsMapFromPrefs(prefs);
                JSONArray logArr = readLogFromPrefs(prefs);
                JSONObject metaStore = readMetaFromPrefs(prefs);

                ReconcileCounts recCounts = reconcileDueRecordsLocked(
                    appContext,
                    records,
                    logArr,
                    now,
                    true
                );

                int rearmedCount = 0;
                int failedCount = 0;
                if (USE_SINGLE_NEXT_ALARM_CHAIN) {
                    try {
                        String chainResult = armNextChainedAlarmLocked(
                            appContext,
                            records,
                            logArr,
                            metaStore,
                            now
                        );
                        if (!"cleared".equals(chainResult)) {
                            rearmedCount = 1;
                        }
                    } catch (Exception err) {
                        failedCount = 1;
                        Log.w(TAG, "rearmAll chain arm failed", err);
                    }
                } else {
                    Iterator<String> keys = records.keys();
                    while (keys.hasNext()) {
                        String key = keys.next();
                        JSONObject rec = records.optJSONObject(key);
                        if (rec == null) continue;
                        if (!STATE_SCHEDULED.equals(rec.optString("state", ""))) continue;

                        int id = rec.optInt("id", parseKeyInt(key));
                        long triggerAt = rec.optLong("triggerAt", 0L);
                        if (triggerAt <= now - MISSED_GRACE_MS) continue;

                        long effectiveTrigger = triggerAt > now ? triggerAt : (now + 2000L);
                        try {
                            armSystemAlarm(
                                appContext,
                                id,
                                rec.optString("title", ""),
                                rec.optString("body", ""),
                                effectiveTrigger
                            );
                            rec.put("armedAt", now);
                            rearmedCount++;
                        } catch (Exception err) {
                            failedCount++;
                            Log.w(TAG, "rearmAll failed for id=" + id, err);
                        }
                    }
                }

                metaStore.put("lastRearmAt", now);
                metaStore.put("lastRearmReason", safeReason);
                appendLogEntry(
                    logArr,
                    now,
                    "re-armed",
                    "reason=" + safeReason
                        + " armed=" + rearmedCount
                        + " late=" + recCounts.lateDelivered
                        + " missed=" + recCounts.missedMarked
                        + (failedCount > 0 ? (" failed=" + failedCount) : "")
                );

                saveStoreLocked(prefs, records, logArr, metaStore);
            } catch (Exception e) {
                Log.e(TAG, "rearmAll failed for reason=" + safeReason, e);
            }
        }
    }

    public static void rescheduleAll(Context context) {
        rearmAll(context, "reschedule");
    }

    /**
     * Called by ClashAlarmReceiver when an alarm fires.
     * Returns true ONLY if the record is still SCHEDULED (never posts for CANCELLED, missing, or already FIRED).
     */
    public static boolean markFiredAndShouldPost(Context context, int id) {
        if (context == null || id <= 0) {
            return false;
        }
        Context appContext = context.getApplicationContext();
        long now = System.currentTimeMillis();

        synchronized (LOCK) {
            try {
                SharedPreferences prefs = getPrefsLocked(appContext);
                JSONObject records = readRecordsMapFromPrefs(prefs);
                JSONArray logArr = readLogFromPrefs(prefs);
                JSONObject metaStore = readMetaFromPrefs(prefs);

                JSONObject rec = records.optJSONObject(String.valueOf(id));
                if (rec == null) {
                    appendLogEntry(logArr, now, "fire-ignored", "id=" + id + " missing");
                    saveStoreLocked(prefs, records, logArr, metaStore);
                    return false;
                }
                String state = rec.optString("state", "");
                if (!STATE_SCHEDULED.equals(state)) {
                    appendLogEntry(logArr, now, "fire-ignored", "id=" + id + " state=" + state);
                    saveStoreLocked(prefs, records, logArr, metaStore);
                    return false;
                }

                rec.put("state", STATE_FIRED);
                rec.put("firedAt", now);
                appendLogEntry(
                    logArr,
                    now,
                    "fired",
                    "id=" + id + " " + rec.optString("villageName", "") + "/" + rec.optString("slotKey", "")
                );
                saveStoreLocked(prefs, records, logArr, metaStore);
                return true;
            } catch (Exception e) {
                Log.e(TAG, "markFiredAndShouldPost failed for id=" + id, e);
                return false;
            }
        }
    }

    /**
     * Reads Android 11+ (API 30+) historical process exit reasons on app start
     * and appends new entries to the native ring-buffer log.
     */
    public static void captureProcessExitReasons(Context context) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            return;
        }
        Context appContext = context.getApplicationContext();
        synchronized (LOCK) {
            try {
                ActivityManager am =
                    (ActivityManager) appContext.getSystemService(Context.ACTIVITY_SERVICE);
                if (am == null) {
                    return;
                }
                List<ApplicationExitInfo> exits =
                    am.getHistoricalProcessExitReasons(appContext.getPackageName(), 0, 10);
                if (exits == null || exits.isEmpty()) {
                    return;
                }

                SharedPreferences prefs = getPrefsLocked(appContext);
                JSONObject records = readRecordsMapFromPrefs(prefs);
                JSONArray logArr = readLogFromPrefs(prefs);
                JSONObject metaStore = readMetaFromPrefs(prefs);

                long lastRecordedExitTs = metaStore.optLong("lastExitTs", 0L);
                long newestTs = lastRecordedExitTs;
                String newestReasonLabel = metaStore.optString("lastExitReason", "");
                boolean changed = false;

                // Iterate oldest-to-newest among new exits so log order is chronological
                for (int i = exits.size() - 1; i >= 0; i--) {
                    ApplicationExitInfo info = exits.get(i);
                    if (info == null) continue;
                    long ts = info.getTimestamp();
                    if (ts <= lastRecordedExitTs) continue;
                    String reasonStr = mapExitReason(info.getReason());
                    appendLogEntry(logArr, ts, "exit-reason", reasonStr);
                    if (ts >= newestTs) {
                        newestTs = ts;
                        newestReasonLabel = reasonStr;
                    }
                    changed = true;
                }

                if (changed) {
                    metaStore.put("lastExitTs", newestTs);
                    metaStore.put("lastExitReason", newestReasonLabel);
                    saveStoreLocked(prefs, records, logArr, metaStore);
                }
            } catch (Exception e) {
                Log.w(TAG, "captureProcessExitReasons failed", e);
            }
        }
    }

    private static String mapExitReason(int reason) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            return "UNKNOWN";
        }
        switch (reason) {
            case ApplicationExitInfo.REASON_EXIT_SELF:
                return "EXIT_SELF";
            case ApplicationExitInfo.REASON_SIGNALED:
                return "SIGNALED";
            case ApplicationExitInfo.REASON_LOW_MEMORY:
                return "LOW_MEMORY";
            case ApplicationExitInfo.REASON_CRASH:
                return "CRASH";
            case ApplicationExitInfo.REASON_CRASH_NATIVE:
                return "CRASH_NATIVE";
            case ApplicationExitInfo.REASON_ANR:
                return "ANR";
            case ApplicationExitInfo.REASON_INITIALIZATION_FAILURE:
                return "INIT_FAILURE";
            case ApplicationExitInfo.REASON_PERMISSION_CHANGE:
                return "PERMISSION_CHANGE";
            case ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE:
                return "EXCESSIVE_RESOURCES";
            case ApplicationExitInfo.REASON_USER_REQUESTED:
                return "USER_REQUESTED";
            case ApplicationExitInfo.REASON_USER_STOPPED:
                return "USER_STOPPED";
            case ApplicationExitInfo.REASON_DEPENDENCY_DIED:
                return "DEPENDENCY_DIED";
            case ApplicationExitInfo.REASON_OTHER:
                return "OTHER";
            default:
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    if (reason == ApplicationExitInfo.REASON_FREEZER) {
                        return "FREEZER";
                    }
                    if (reason == ApplicationExitInfo.REASON_PACKAGE_STATE_CHANGE) {
                        return "PACKAGE_STATE_CHANGE";
                    }
                    if (reason == ApplicationExitInfo.REASON_PACKAGE_UPDATED) {
                        return "PACKAGE_UPDATED";
                    }
                }
                return "CODE_" + reason;
        }
    }

    public static String getHealthJson(Context context) {
        if (context == null) {
            return "{}";
        }
        Context appContext = context.getApplicationContext();
        long now = System.currentTimeMillis();

        synchronized (LOCK) {
            SharedPreferences prefs = getPrefsLocked(appContext);
            JSONObject records = readRecordsMapFromPrefs(prefs);
            JSONObject metaStore = readMetaFromPrefs(prefs);

            int scheduledCount = 0;
            int droppedCount = 0;
            int missedCount = 0;

            Iterator<String> keys = records.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                JSONObject rec = records.optJSONObject(k);
                if (rec == null) continue;
                int id = rec.optInt("id", parseKeyInt(k));
                String state = rec.optString("state", "");
                long triggerAt = rec.optLong("triggerAt", 0L);

                if (STATE_SCHEDULED.equals(state)) {
                    if (triggerAt > 0L && now - triggerAt > MISSED_GRACE_MS) {
                        missedCount++;
                    } else {
                        scheduledCount++;
                        if (!USE_SINGLE_NEXT_ALARM_CHAIN && !hasLivePendingIntent(appContext, id)) {
                            droppedCount++;
                        }
                    }
                } else if (STATE_MISSED.equals(state) && !rec.optBoolean("missedAcked", false)) {
                    missedCount++;
                }
            }

            if (USE_SINGLE_NEXT_ALARM_CHAIN && scheduledCount > 0) {
                droppedCount = hasLiveChainPendingIntent(appContext) ? 0 : 1;
            }

            boolean exactOk = true;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                try {
                    AlarmManager am =
                        (AlarmManager) appContext.getSystemService(Context.ALARM_SERVICE);
                    exactOk = am != null && am.canScheduleExactAlarms();
                } catch (Exception e) {
                    exactOk = false;
                }
            }

            JSONObject out = new JSONObject();
            try {
                out.put("scheduledCount", scheduledCount);
                out.put("droppedCount", droppedCount);
                out.put("missedCount", missedCount);
                if (metaStore.has("lastRearmAt") && !metaStore.isNull("lastRearmAt")) {
                    out.put("lastRearmAt", metaStore.optLong("lastRearmAt", 0L));
                } else {
                    out.put("lastRearmAt", JSONObject.NULL);
                }
                String exitReason = metaStore.optString("lastExitReason", "");
                out.put("lastExitReason", exitReason.isEmpty() ? JSONObject.NULL : exitReason);
                out.put("exactOk", exactOk);
            } catch (JSONException ignored) {
                // Ignore
            }
            return out.toString();
        }
    }

    public static String getMissedJson(Context context) {
        if (context == null) {
            return "[]";
        }
        Context appContext = context.getApplicationContext();
        long now = System.currentTimeMillis();

        synchronized (LOCK) {
            SharedPreferences prefs = getPrefsLocked(appContext);
            JSONObject records = readRecordsMapFromPrefs(prefs);
            JSONArray logArr = readLogFromPrefs(prefs);
            JSONObject metaStore = readMetaFromPrefs(prefs);

            ReconcileCounts recCounts = reconcileDueRecordsLocked(
                appContext,
                records,
                logArr,
                now,
                false
            );
            if (recCounts.mutated) {
                saveStoreLocked(prefs, records, logArr, metaStore);
            }

            JSONArray missedList = new JSONArray();
            Iterator<String> keys = records.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                JSONObject rec = records.optJSONObject(k);
                if (rec == null) continue;
                if (STATE_MISSED.equals(rec.optString("state", ""))
                    && !rec.optBoolean("missedAcked", false)) {
                    try {
                        JSONObject item = new JSONObject();
                        item.put("id", rec.optInt("id", parseKeyInt(k)));
                        item.put("villageId", rec.optString("villageId", ""));
                        item.put("villageName", rec.optString("villageName", ""));
                        item.put("slotKey", rec.optString("slotKey", ""));
                        item.put("kind", rec.optString("kind", "builder"));
                        item.put("triggerAt", rec.optLong("triggerAt", 0L));
                        item.put("title", rec.optString("title", ""));
                        item.put("body", rec.optString("body", ""));
                        missedList.put(item);
                    } catch (JSONException ignored) {
                        // Ignore
                    }
                }
            }
            return missedList.toString();
        }
    }

    public static String ackMissed(Context context, String idsJson) {
        if (context == null) {
            return "ERROR: context_null";
        }
        Context appContext = context.getApplicationContext();
        JSONArray ids = parseJsonArraySafe(idsJson);

        synchronized (LOCK) {
            SharedPreferences prefs = getPrefsLocked(appContext);
            JSONObject records = readRecordsMapFromPrefs(prefs);
            JSONArray logArr = readLogFromPrefs(prefs);
            JSONObject metaStore = readMetaFromPrefs(prefs);

            boolean mutated = false;
            for (int i = 0; i < ids.length(); i++) {
                int id = ids.optInt(i, -1);
                if (id <= 0) continue;
                JSONObject rec = records.optJSONObject(String.valueOf(id));
                if (rec != null && STATE_MISSED.equals(rec.optString("state", ""))) {
                    try {
                        rec.put("missedAcked", true);
                        mutated = true;
                    } catch (JSONException ignored) {
                        // Ignore
                    }
                }
            }
            if (mutated) {
                saveStoreLocked(prefs, records, logArr, metaStore);
            }
            return "OK";
        }
    }

    public static String getLogJson(Context context, int limit) {
        if (context == null) {
            return "[]";
        }
        int clamped = Math.max(1, Math.min(MAX_LOG_ENTRIES, limit));
        Context appContext = context.getApplicationContext();

        synchronized (LOCK) {
            SharedPreferences prefs = getPrefsLocked(appContext);
            JSONArray logArr = readLogFromPrefs(prefs);
            JSONArray out = new JSONArray();
            // Return newest-first so diagnostics UI shows latest events at the top
            for (int i = logArr.length() - 1; i >= 0 && out.length() < clamped; i--) {
                JSONObject ev = logArr.optJSONObject(i);
                if (ev != null) {
                    out.put(ev);
                }
            }
            return out.toString();
        }
    }

    public static String scheduleTestAlarmJson(Context context) {
        if (context == null) {
            return "{\"ok\":false,\"error\":\"context_null\"}";
        }
        Context appContext = context.getApplicationContext();
        long now = System.currentTimeMillis();
        long triggerAt = now + 60_000L;

        synchronized (LOCK) {
            SharedPreferences prefs = getPrefsLocked(appContext);
            JSONObject records = readRecordsMapFromPrefs(prefs);
            JSONArray logArr = readLogFromPrefs(prefs);
            JSONObject metaStore = readMetaFromPrefs(prefs);

            try {
                ensureNotificationChannel(appContext);
                JSONObject spec = new JSONObject();
                spec.put("id", TEST_ALARM_ID);
                spec.put("villageId", "__test__");
                spec.put("villageName", "Test");
                spec.put("slotKey", "test_alarm");
                spec.put("kind", "test");
                spec.put("triggerAt", triggerAt);
                spec.put("title", "Test alarm");
                spec.put("body", "Clash Planner test notification arrived!");

                String method;
                if (USE_SINGLE_NEXT_ALARM_CHAIN) {
                    upsertRecordOnlyLocked(records, spec, now);
                    method = armNextChainedAlarmLocked(appContext, records, logArr, metaStore, now);
                } else {
                    method = upsertAndArmRecordLocked(appContext, records, spec, now);
                }
                appendLogEntry(logArr, now, "test-scheduled", "id=900001 method=" + method);
                saveStoreLocked(prefs, records, logArr, metaStore);

                JSONObject res = new JSONObject();
                res.put("ok", true);
                res.put("triggerAt", triggerAt);
                res.put("method", method);
                return res.toString();
            } catch (Exception e) {
                String msg = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
                appendLogEntry(logArr, now, "test-failed", msg);
                saveStoreLocked(prefs, records, logArr, metaStore);
                JSONObject res = new JSONObject();
                try {
                    res.put("ok", false);
                    res.put("error", msg);
                } catch (JSONException ignored) {
                    // Ignore
                }
                return res.toString();
            }
        }
    }

    public static String postCatchupNotification(Context context, String title, String body) {
        if (context == null) {
            return "ERROR: context_null";
        }
        Context appContext = context.getApplicationContext();
        long now = System.currentTimeMillis();
        try {
            boolean posted = ClashAlarmReceiver.postNotification(
                appContext,
                CATCHUP_NOTIFICATION_ID,
                title != null && !title.trim().isEmpty() ? title : "Missed Upgrade Alerts",
                body != null ? body : ""
            );
            synchronized (LOCK) {
                SharedPreferences prefs = getPrefsLocked(appContext);
                JSONObject records = readRecordsMapFromPrefs(prefs);
                JSONArray logArr = readLogFromPrefs(prefs);
                JSONObject metaStore = readMetaFromPrefs(prefs);
                appendLogEntry(logArr, now, "catchup-posted", "id=900002 posted=" + posted);
                saveStoreLocked(prefs, records, logArr, metaStore);
            }
            return "OK";
        } catch (Exception e) {
            return "ERROR: " + (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName());
        }
    }

    public static String recordLegacyMigration(Context context) {
        if (context == null) {
            return "ERROR: context_null";
        }
        Context appContext = context.getApplicationContext();
        long now = System.currentTimeMillis();
        synchronized (LOCK) {
            SharedPreferences prefs = getPrefsLocked(appContext);
            JSONObject records = readRecordsMapFromPrefs(prefs);
            JSONArray logArr = readLogFromPrefs(prefs);
            JSONObject metaStore = readMetaFromPrefs(prefs);
            appendLogEntry(logArr, now, "legacy-migration", "capacitor_alarms_cleared");
            saveStoreLocked(prefs, records, logArr, metaStore);
            return "OK";
        }
    }

    // Thin legacy wrappers over the same v2 store
    public static void scheduleAlarm(
        Context context,
        int id,
        String title,
        String body,
        long triggerAtMs,
        String extraJson
    ) {
        if (context == null) {
            throw new IllegalArgumentException("Context is null");
        }
        if (triggerAtMs <= 0L) {
            throw new IllegalArgumentException("Invalid triggerAtMs: " + triggerAtMs);
        }
        Context appContext = context.getApplicationContext();
        long now = System.currentTimeMillis();
        JSONObject extraObj = parseJsonObjectSafe(extraJson);

        synchronized (LOCK) {
            SharedPreferences prefs = getPrefsLocked(appContext);
            JSONObject records = readRecordsMapFromPrefs(prefs);
            JSONArray logArr = readLogFromPrefs(prefs);
            JSONObject metaStore = readMetaFromPrefs(prefs);

            try {
                JSONObject spec = new JSONObject();
                spec.put("id", id);
                spec.put("villageId", extraObj.optString("villageId", ""));
                spec.put("villageName", extractVillageNameFromTitle(title));
                spec.put("slotKey", extraObj.optString("slotKey", ""));
                spec.put("kind", inferKindFromSlotKey(extraObj.optString("slotKey", "")));
                spec.put("triggerAt", triggerAtMs);
                spec.put("title", title != null ? title : "");
                spec.put("body", body != null ? body : "");

                if (USE_SINGLE_NEXT_ALARM_CHAIN) {
                    upsertRecordOnlyLocked(records, spec, now);
                    armNextChainedAlarmLocked(appContext, records, logArr, metaStore, now);
                } else {
                    upsertAndArmRecordLocked(appContext, records, spec, now);
                }
                saveStoreLocked(prefs, records, logArr, metaStore);
            } catch (JSONException e) {
                throw new RuntimeException("Failed to serialize alarm id=" + id, e);
            }
        }
    }

    public static void cancelAlarm(Context context, int id) {
        if (context == null) {
            return;
        }
        Context appContext = context.getApplicationContext();
        long now = System.currentTimeMillis();
        synchronized (LOCK) {
            cancelSystemAlarm(appContext, id);
            SharedPreferences prefs = getPrefsLocked(appContext);
            JSONObject records = readRecordsMapFromPrefs(prefs);
            JSONArray logArr = readLogFromPrefs(prefs);
            JSONObject metaStore = readMetaFromPrefs(prefs);
            JSONObject rec = records.optJSONObject(String.valueOf(id));
            if (rec != null) {
                try {
                    rec.put("state", STATE_CANCELLED);
                    if (USE_SINGLE_NEXT_ALARM_CHAIN) {
                        armNextChainedAlarmLocked(appContext, records, logArr, metaStore, now);
                    }
                    saveStoreLocked(prefs, records, logArr, metaStore);
                } catch (JSONException ignored) {
                    // Ignore
                }
            }
        }
    }

    public static String getPendingJson(Context context) {
        if (context == null) {
            return "[]";
        }
        Context appContext = context.getApplicationContext();
        long now = System.currentTimeMillis();
        synchronized (LOCK) {
            SharedPreferences prefs = getPrefsLocked(appContext);
            JSONObject records = readRecordsMapFromPrefs(prefs);
            JSONArray out = new JSONArray();
            Iterator<String> keys = records.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                JSONObject rec = records.optJSONObject(k);
                if (rec == null) continue;
                if (!STATE_SCHEDULED.equals(rec.optString("state", ""))) continue;
                long triggerAt = rec.optLong("triggerAt", 0L);
                if (triggerAt <= now - MISSED_GRACE_MS) continue;
                try {
                    JSONObject item = new JSONObject();
                    item.put("id", rec.optInt("id", parseKeyInt(k)));
                    item.put("title", rec.optString("title", ""));
                    item.put("body", rec.optString("body", ""));
                    item.put("triggerAtMs", triggerAt);
                    JSONObject extra = new JSONObject();
                    extra.put("sig", triggerAt + "|" + rec.optString("title", "") + "|" + rec.optString("body", ""));
                    extra.put("villageId", rec.optString("villageId", ""));
                    extra.put("slotKey", rec.optString("slotKey", ""));
                    item.put("extra", extra);
                    out.put(item);
                } catch (JSONException ignored) {
                    // Ignore
                }
            }
            return out.toString();
        }
    }

    // === SINGLE_ALARM_CHAIN_START ===

    private static PendingIntent buildChainPendingIntent(Context appContext, boolean create) {
        Intent intent = new Intent(appContext, ClashAlarmReceiver.class);
        intent.setAction(ACTION_FIRE_CHAIN_ALARM);
        intent.setData(Uri.parse("clash://alarm/chain"));
        intent.setPackage(appContext.getPackageName());
        if (create) {
            intent.putExtra(EXTRA_IS_CHAIN_ALARM, true);
        }
        int flags =
            (create ? PendingIntent.FLAG_UPDATE_CURRENT : PendingIntent.FLAG_NO_CREATE)
                | PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getBroadcast(appContext, CHAIN_REQUEST_CODE, intent, flags);
    }

    public static boolean hasLiveChainPendingIntent(Context context) {
        if (context == null) {
            return false;
        }
        try {
            PendingIntent pi = buildChainPendingIntent(context.getApplicationContext(), false);
            return pi != null;
        } catch (Exception e) {
            return false;
        }
    }

    private static String armSystemChainAlarm(Context appContext, long triggerAt) {
        AlarmManager alarmManager =
            (AlarmManager) appContext.getSystemService(Context.ALARM_SERVICE);
        if (alarmManager == null) {
            throw new IllegalStateException("AlarmManager unavailable");
        }

        PendingIntent operationPI = buildChainPendingIntent(appContext, true);
        PendingIntent showIntent = buildShowPendingIntent(appContext, CHAIN_REQUEST_CODE);

        try {
            AlarmManager.AlarmClockInfo clockInfo =
                new AlarmManager.AlarmClockInfo(triggerAt, showIntent);
            alarmManager.setAlarmClock(clockInfo, operationPI);
            return "setAlarmClock";
        } catch (SecurityException se1) {
            Log.w(
                TAG,
                "Chain setAlarmClock SecurityException, trying setExactAndAllowWhileIdle",
                se1
            );
            try {
                alarmManager.setExactAndAllowWhileIdle(
                    AlarmManager.RTC_WAKEUP,
                    triggerAt,
                    operationPI
                );
                return "setExactAndAllowWhileIdle";
            } catch (SecurityException se2) {
                Log.w(
                    TAG,
                    "Chain setExactAndAllowWhileIdle SecurityException, falling back to setAndAllowWhileIdle",
                    se2
                );
                alarmManager.setAndAllowWhileIdle(
                    AlarmManager.RTC_WAKEUP,
                    triggerAt,
                    operationPI
                );
                return "setAndAllowWhileIdle";
            }
        }
    }

    private static void cancelSystemChainAlarm(Context appContext) {
        try {
            AlarmManager alarmManager =
                (AlarmManager) appContext.getSystemService(Context.ALARM_SERVICE);
            PendingIntent existing = buildChainPendingIntent(appContext, false);
            if (existing != null) {
                if (alarmManager != null) {
                    alarmManager.cancel(existing);
                }
                existing.cancel();
            }
        } catch (Exception e) {
            Log.w(TAG, "cancelSystemChainAlarm failed", e);
        }
    }

    private static void cleanupLegacyPerIdPendingIntentsLocked(
        Context appContext,
        JSONObject records
    ) {
        Iterator<String> keys = records.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            JSONObject rec = records.optJSONObject(key);
            if (rec == null) continue;
            int id = rec.optInt("id", parseKeyInt(key));
            if (id > 0 && id != CHAIN_REQUEST_CODE && hasLivePendingIntent(appContext, id)) {
                cancelSystemAlarm(appContext, id);
            }
        }
    }

    private static int countFutureScheduledLocked(JSONObject records, long now) {
        int count = 0;
        Iterator<String> keys = records.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            JSONObject rec = records.optJSONObject(key);
            if (rec == null) continue;
            if (!STATE_SCHEDULED.equals(rec.optString("state", ""))) continue;
            long triggerAt = rec.optLong("triggerAt", 0L);
            if (triggerAt > now - MISSED_GRACE_MS) {
                count++;
            }
        }
        return count;
    }

    private static String upsertRecordOnlyLocked(
        JSONObject records,
        JSONObject spec,
        long now
    ) throws JSONException {
        int id = spec.getInt("id");
        String title = spec.optString("title", "");
        String body = spec.optString("body", "");
        long triggerAt = spec.getLong("triggerAt");
        String villageId = spec.optString("villageId", "");
        String villageName = spec.optString("villageName", "");
        if (villageName.isEmpty()) {
            villageName = extractVillageNameFromTitle(title);
        }
        String slotKey = spec.optString("slotKey", "");
        String kind = spec.optString("kind", inferKindFromSlotKey(slotKey));

        String key = String.valueOf(id);
        JSONObject prev = records.optJSONObject(key);
        int nextVersion = (prev != null ? prev.optInt("version", 0) : 0) + 1;

        JSONObject rec = new JSONObject();
        rec.put("id", id);
        rec.put("villageId", villageId);
        rec.put("villageName", villageName);
        rec.put("slotKey", slotKey);
        rec.put("kind", kind);
        rec.put("triggerAt", triggerAt);
        rec.put("title", title);
        rec.put("body", body);
        rec.put("state", STATE_SCHEDULED);
        rec.put("firedAt", JSONObject.NULL);
        rec.put("armedAt", now);
        rec.put("version", nextVersion);
        rec.put("missedAcked", false);
        records.put(key, rec);
        return "chained";
    }

    /**
     * Public entry point to arm the single earliest unfired future alarm in AlarmManager
     * (or cancel CHAIN_REQUEST_CODE if none remain), cleaning any legacy per-ID PendingIntents.
     */
    public static void armNextChainedAlarm(Context context) {
        if (context == null || !USE_SINGLE_NEXT_ALARM_CHAIN) {
            return;
        }
        Context appContext = context.getApplicationContext();
        long now = System.currentTimeMillis();
        synchronized (LOCK) {
            SharedPreferences prefs = getPrefsLocked(appContext);
            JSONObject records = readRecordsMapFromPrefs(prefs);
            JSONArray logArr = readLogFromPrefs(prefs);
            JSONObject metaStore = readMetaFromPrefs(prefs);
            try {
                armNextChainedAlarmLocked(appContext, records, logArr, metaStore, now);
            } catch (Exception e) {
                String msg = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
                Log.e(TAG, "armNextChainedAlarm failed", e);
                appendLogEntry(logArr, now, "chain-arm-failed", msg);
            }
            saveStoreLocked(prefs, records, logArr, metaStore);
        }
    }

    private static String armNextChainedAlarmLocked(
        Context appContext,
        JSONObject records,
        JSONArray logArr,
        JSONObject metaStore,
        long now
    ) {
        // One-time overlap cleanup: cancel any legacy per-ID PendingIntents so multi->chain switch never duplicates
        cleanupLegacyPerIdPendingIntentsLocked(appContext, records);

        int totalSaved = 0;
        int earliestId = -1;
        long earliestTriggerAt = Long.MAX_VALUE;
        JSONObject earliestRec = null;

        Iterator<String> keys = records.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            JSONObject rec = records.optJSONObject(key);
            if (rec == null) continue;
            if (!STATE_SCHEDULED.equals(rec.optString("state", ""))) continue;

            long triggerAt = rec.optLong("triggerAt", 0L);
            if (triggerAt <= now - MISSED_GRACE_MS) {
                continue;
            }
            totalSaved++;
            int id = rec.optInt("id", parseKeyInt(key));
            if (triggerAt < earliestTriggerAt) {
                earliestTriggerAt = triggerAt;
                earliestId = id;
                earliestRec = rec;
            }
        }

        if (earliestRec == null || earliestId <= 0) {
            cancelSystemChainAlarm(appContext);
            appendLogEntry(logArr, now, "chain-cleared", "totalSaved=0");
            return "cleared";
        }

        long effectiveTriggerAt = earliestTriggerAt > now ? earliestTriggerAt : (now + 1000L);
        String method = armSystemChainAlarm(appContext, effectiveTriggerAt);
        try {
            earliestRec.put("armedAt", now);
            metaStore.put("chainNextId", earliestId);
            metaStore.put("chainNextTriggerAt", effectiveTriggerAt);
        } catch (JSONException ignored) {
            // Ignore
        }

        long deltaMs = Math.max(0L, effectiveTriggerAt - now);
        long minsUntil = (deltaMs + 30_000L) / 60_000L;
        appendLogEntry(
            logArr,
            now,
            "chain-armed",
            "nextId=" + earliestId
                + " in=" + minsUntil + "m"
                + " totalSaved=" + totalSaved
                + " method=" + method
        );
        return method;
    }

    private static final class DueNotification {
        final int id;
        final String title;
        final String body;

        DueNotification(int id, String title, String body) {
            this.id = id;
            this.title = title;
            this.body = body;
        }
    }

    /**
     * Called by ClashAlarmReceiver when the single chained alarm (CHAIN_REQUEST_CODE) fires.
     * Fires all unfired alarms within the 5s coalesce window (and <=24h late window),
     * marks >24h overdue alarms as MISSED, and persists state before posting notifications.
     * Caller MUST invoke armNextChainedAlarm(context) in a finally block before releasing WakeLock.
     */
    public static void handleChainAlarmFired(Context context) {
        if (context == null) {
            return;
        }
        Context appContext = context.getApplicationContext();
        long now = System.currentTimeMillis();
        List<DueNotification> toPost = new ArrayList<>();

        synchronized (LOCK) {
            SharedPreferences prefs = getPrefsLocked(appContext);
            JSONObject records = readRecordsMapFromPrefs(prefs);
            JSONArray logArr = readLogFromPrefs(prefs);
            JSONObject metaStore = readMetaFromPrefs(prefs);

            List<String> keysToPrune = new ArrayList<>();
            boolean mutated = false;
            Iterator<String> keys = records.keys();

            while (keys.hasNext()) {
                String key = keys.next();
                JSONObject rec = records.optJSONObject(key);
                if (rec == null) {
                    keysToPrune.add(key);
                    continue;
                }
                int id = rec.optInt("id", parseKeyInt(key));
                String state = rec.optString("state", STATE_SCHEDULED);
                long triggerAt = rec.optLong("triggerAt", 0L);

                if (STATE_SCHEDULED.equals(state)) {
                    if (triggerAt <= 0L) {
                        continue;
                    }
                    long overdueMs = now - triggerAt;
                    if (overdueMs > LATE_DELIVERY_WINDOW_MS) {
                        try {
                            rec.put("state", STATE_MISSED);
                            rec.put("missedAcked", false);
                            cancelSystemAlarm(appContext, id);
                            mutated = true;
                            appendLogEntry(
                                logArr,
                                now,
                                "missed",
                                "id=" + id
                                    + " "
                                    + rec.optString("villageName", "")
                                    + "/"
                                    + rec.optString("slotKey", "")
                            );
                        } catch (JSONException ignored) {
                            // Ignore
                        }
                    } else if (triggerAt <= now + CHAIN_COALESCE_WINDOW_MS) {
                        try {
                            String title = rec.optString("title", "Clash Planner");
                            String body = rec.optString("body", "");
                            boolean isLate = overdueMs > MISSED_GRACE_MS;
                            String finalBody = isLate ? (formatHHMM(triggerAt) + " - " + body) : body;
                            rec.put("state", STATE_FIRED);
                            rec.put("firedAt", now);
                            cancelSystemAlarm(appContext, id);
                            mutated = true;
                            toPost.add(new DueNotification(id, title, finalBody));
                            appendLogEntry(
                                logArr,
                                now,
                                isLate ? "late-fired" : "fired",
                                "id=" + id
                                    + " "
                                    + rec.optString("villageName", "")
                                    + "/"
                                    + rec.optString("slotKey", "")
                            );
                        } catch (JSONException ignored) {
                            // Ignore
                        }
                    }
                } else {
                    long firedAt = rec.isNull("firedAt") ? 0L : rec.optLong("firedAt", 0L);
                    long armedAt = rec.isNull("armedAt") ? 0L : rec.optLong("armedAt", 0L);
                    long refTs = firedAt > 0L ? firedAt : (triggerAt > 0L ? triggerAt : armedAt);
                    if (refTs > 0L && now - refTs > HISTORY_RETENTION_MS) {
                        keysToPrune.add(key);
                    }
                }
            }

            if (!keysToPrune.isEmpty()) {
                for (String key : keysToPrune) {
                    records.remove(key);
                }
                mutated = true;
            }

            if (mutated) {
                saveStoreLocked(prefs, records, logArr, metaStore);
            }
        }

        for (DueNotification item : toPost) {
            ClashAlarmReceiver.postNotification(appContext, item.id, item.title, item.body);
        }
    }

    // === SINGLE_ALARM_CHAIN_END ===

    // ---- Internal JSON & storage helpers ----

    private static JSONObject readRecordsMapFromPrefs(SharedPreferences prefs) {
        return parseJsonObjectSafe(prefs.getString(KEY_RECORDS, "{}"));
    }

    private static JSONArray readLogFromPrefs(SharedPreferences prefs) {
        return parseJsonArraySafe(prefs.getString(KEY_LOG, "[]"));
    }

    private static JSONObject readMetaFromPrefs(SharedPreferences prefs) {
        return parseJsonObjectSafe(prefs.getString(KEY_META, "{}"));
    }

    private static void saveStoreLocked(
        SharedPreferences prefs,
        JSONObject records,
        JSONArray logArr,
        JSONObject metaStore
    ) {
        prefs
            .edit()
            .putString(KEY_RECORDS, records.toString())
            .putString(KEY_LOG, trimLogArray(logArr).toString())
            .putString(KEY_META, metaStore.toString())
            .commit();
    }

    private static void appendLogEntry(JSONArray logArr, long ts, String type, String detail) {
        try {
            JSONObject ev = new JSONObject();
            ev.put("ts", ts);
            ev.put("type", type != null ? type : "event");
            ev.put("detail", detail != null ? detail : "");
            logArr.put(ev);
        } catch (JSONException ignored) {
            // Ignore
        }
    }

    private static JSONArray trimLogArray(JSONArray logArr) {
        if (logArr.length() <= MAX_LOG_ENTRIES) {
            return logArr;
        }
        JSONArray trimmed = new JSONArray();
        int start = logArr.length() - MAX_LOG_ENTRIES;
        for (int i = start; i < logArr.length(); i++) {
            JSONObject ev = logArr.optJSONObject(i);
            if (ev != null) {
                trimmed.put(ev);
            }
        }
        return trimmed;
    }

    private static JSONObject parseJsonObjectSafe(String raw) {
        if (raw == null || raw.trim().isEmpty()) {
            return new JSONObject();
        }
        try {
            return new JSONObject(raw);
        } catch (JSONException e) {
            return new JSONObject();
        }
    }

    private static JSONArray parseJsonArraySafe(String raw) {
        if (raw == null || raw.trim().isEmpty()) {
            return new JSONArray();
        }
        try {
            return new JSONArray(raw);
        } catch (JSONException e) {
            return new JSONArray();
        }
    }

    private static int parseKeyInt(String key) {
        try {
            return Integer.parseInt(key);
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    private static String extractVillageNameFromTitle(String title) {
        if (title == null) return "";
        int idx = title.lastIndexOf('\u2022');
        if (idx >= 0 && idx + 1 < title.length()) {
            return title.substring(idx + 1).trim();
        }
        return "";
    }

    private static String inferKindFromSlotKey(String slotKey) {
        if (slotKey == null) return "builder";
        if (slotKey.startsWith("builder_")) return "builder";
        if (slotKey.startsWith("lab_")) return "lab";
        if (slotKey.startsWith("pet_")) return "pet";
        if (slotKey.startsWith("boost_")) return "boost";
        if (slotKey.startsWith("helper_")) return "helper";
        if ("test_alarm".equals(slotKey)) return "test";
        return "builder";
    }

    private static String formatHHMM(long epochMs) {
        Calendar cal = Calendar.getInstance();
        cal.setTimeInMillis(epochMs);
        int hh = cal.get(Calendar.HOUR_OF_DAY);
        int mm = cal.get(Calendar.MINUTE);
        return String.format(Locale.US, "%02d:%02d", hh, mm);
    }
}
