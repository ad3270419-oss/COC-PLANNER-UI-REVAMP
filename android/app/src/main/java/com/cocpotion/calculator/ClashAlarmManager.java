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
import android.os.Build;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Native Android AlarmManager.setAlarmClock() notification scheduler (multi-alarm v2).
 * Every scheduled upgrade/helper/boost alert registers its own setAlarmClock() entry
 * directly with Android AlarmManager so it bypasses Doze and HyperOS background sleep.
 * State is persisted in Device-Protected SharedPreferences so Direct Boot can re-arm
 * alarms even before the user unlocks the phone.
 */
public final class ClashAlarmManager {
    private static final String TAG = "ClashAlarmManager";

    public static final String CHANNEL_ID = "clash_alerts_v2";
    public static final String CHANNEL_NAME = "Upgrade Reminders";
    public static final int TEST_ALARM_ID = 900001;
    public static final int CATCHUP_NOTIFICATION_ID = 900002;

    public static final String EXTRA_ID = "alarm_id";
    public static final String EXTRA_TITLE = "alarm_title";
    public static final String EXTRA_BODY = "alarm_body";
    public static final String EXTRA_TRIGGER_AT = "alarm_trigger_at";
    public static final String EXTRA_VILLAGE_ID = "alarm_village_id";
    public static final String EXTRA_VILLAGE_NAME = "alarm_village_name";
    public static final String EXTRA_SLOT_KEY = "alarm_slot_key";
    public static final String EXTRA_KIND = "alarm_kind";

    private static final String ACTION_PREFIX = "com.cocpotion.calculator.ACTION_FIRE_ALARM_";
    private static final String PREFS_NAME = "clash_native_alarms_v2";
    private static final String LEGACY_PREFS_NAME = "clash_native_alarms_v1";
    private static final String KEY_RECORDS = "records_json";
    private static final String KEY_LOGS = "event_logs_json";
    private static final String KEY_LAST_REARM_AT = "last_rearm_at";
    private static final String KEY_LAST_EXIT_REASON = "last_exit_reason";

    private static final long MIN_LEAD_MS = 5_000L;
    private static final long MISSED_GRACE_MS = 15_000L;
    private static final long LATE_DELIVERY_WINDOW_MS = 30L * 60L * 1000L;
    private static final long HISTORY_RETENTION_MS = 7L * 24L * 60L * 60L * 1000L;
    private static final int MAX_LOG_EVENTS = 50;

    private static final Object LOCK = new Object();

    private ClashAlarmManager() {}

    private static SharedPreferences getPrefs(Context context) {
        Context appCtx = context.getApplicationContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                Context dpCtx = appCtx.createDeviceProtectedStorageContext();
                if (dpCtx != null) {
                    return dpCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
                }
            } catch (Exception e) {
                Log.w(TAG, "Device-protected prefs unavailable, falling back to CE prefs", e);
            }
        }
        return appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    public static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm =
                (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    CHANNEL_NAME,
                    NotificationManager.IMPORTANCE_HIGH
                );
                channel.setDescription(
                    "Clash of Clans builder, laboratory, pet house, boost, and helper alerts"
                );
                channel.enableVibration(true);
                channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
                nm.createNotificationChannel(channel);
            }
        }
    }

    public static boolean canScheduleExactAlarms(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return true;
        }
        try {
            AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            return am != null && am.canScheduleExactAlarms();
        } catch (Exception e) {
            return false;
        }
    }

    public static void captureProcessExitReasons(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            return;
        }
        synchronized (LOCK) {
            try {
                ActivityManager am =
                    (ActivityManager) context.getSystemService(Context.ACTIVITY_SERVICE);
                if (am == null) {
                    return;
                }
                List<ApplicationExitInfo> reasons =
                    am.getHistoricalProcessExitReasons(context.getPackageName(), 0, 1);
                if (reasons == null || reasons.isEmpty()) {
                    return;
                }
                ApplicationExitInfo info = reasons.get(0);
                String label = mapExitReason(info.getReason());
                String desc = info.getDescription();
                String summary = (desc != null && !desc.trim().isEmpty())
                    ? (label + " (" + desc.trim() + ")")
                    : label;
                SharedPreferences prefs = getPrefs(context);
                String prev = prefs.getString(KEY_LAST_EXIT_REASON, null);
                if (!summary.equals(prev)) {
                    prefs.edit().putString(KEY_LAST_EXIT_REASON, summary).apply();
                    appendLogLocked(prefs, "exit", summary);
                }
            } catch (Exception e) {
                Log.w(TAG, "captureProcessExitReasons failed", e);
            }
        }
    }

    private static String mapExitReason(int reason) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            switch (reason) {
                case ApplicationExitInfo.REASON_USER_REQUESTED:
                    return "USER_REQUESTED";
                case ApplicationExitInfo.REASON_USER_STOPPED:
                    return "USER_STOPPED";
                case ApplicationExitInfo.REASON_LOW_MEMORY:
                    return "LOW_MEMORY";
                case ApplicationExitInfo.REASON_CRASH:
                    return "CRASH";
                case ApplicationExitInfo.REASON_CRASH_NATIVE:
                    return "CRASH_NATIVE";
                case ApplicationExitInfo.REASON_ANR:
                    return "ANR";
                case ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE:
                    return "EXCESSIVE_RESOURCE_USAGE";
                case ApplicationExitInfo.REASON_OTHER:
                    return "OTHER";
                case ApplicationExitInfo.REASON_SIGNALED:
                    return "SIGNALED";
                case ApplicationExitInfo.REASON_EXIT_SELF:
                    return "EXIT_SELF";
                case ApplicationExitInfo.REASON_PERMISSION_CHANGE:
                    return "PERMISSION_CHANGE";
                default:
                    return "CODE_" + reason;
            }
        }
        return "CODE_" + reason;
    }

    private static int pendingIntentFlags(boolean noCreate) {
        int flags = noCreate ? PendingIntent.FLAG_NO_CREATE : PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return flags;
    }

    private static Intent buildAlarmIntent(
        Context appCtx,
        int id,
        String title,
        String body,
        long triggerAtMs,
        String villageId,
        String villageName,
        String slotKey,
        String kind
    ) {
        Intent intent = new Intent(appCtx, ClashAlarmReceiver.class);
        intent.setAction(ACTION_PREFIX + id);
        intent.putExtra(EXTRA_ID, id);
        if (title != null) intent.putExtra(EXTRA_TITLE, title);
        if (body != null) intent.putExtra(EXTRA_BODY, body);
        intent.putExtra(EXTRA_TRIGGER_AT, triggerAtMs);
        if (villageId != null) intent.putExtra(EXTRA_VILLAGE_ID, villageId);
        if (villageName != null) intent.putExtra(EXTRA_VILLAGE_NAME, villageName);
        if (slotKey != null) intent.putExtra(EXTRA_SLOT_KEY, slotKey);
        if (kind != null) intent.putExtra(EXTRA_KIND, kind);
        return intent;
    }

    private static boolean isAlarmArmedInOs(Context context, int id) {
        try {
            Context appCtx = context.getApplicationContext();
            Intent intent = new Intent(appCtx, ClashAlarmReceiver.class);
            intent.setAction(ACTION_PREFIX + id);
            PendingIntent pi = PendingIntent.getBroadcast(
                appCtx,
                id,
                intent,
                pendingIntentFlags(true)
            );
            return pi != null;
        } catch (Exception e) {
            return false;
        }
    }

    private static void armSingleAlarm(
        Context context,
        int id,
        String title,
        String body,
        long triggerAtMs,
        String villageId,
        String villageName,
        String slotKey,
        String kind
    ) {
        Context appCtx = context.getApplicationContext();
        AlarmManager am = (AlarmManager) appCtx.getSystemService(Context.ALARM_SERVICE);
        if (am == null) {
            throw new IllegalStateException("AlarmManager unavailable");
        }

        Intent fireIntent = buildAlarmIntent(
            appCtx, id, title, body, triggerAtMs, villageId, villageName, slotKey, kind
        );
        PendingIntent operation = PendingIntent.getBroadcast(
            appCtx,
            id,
            fireIntent,
            pendingIntentFlags(false)
        );

        Intent launchIntent = new Intent(appCtx, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent showIntent = PendingIntent.getActivity(
            appCtx,
            id,
            launchIntent,
            pendingIntentFlags(false)
        );

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                AlarmManager.AlarmClockInfo info =
                    new AlarmManager.AlarmClockInfo(triggerAtMs, showIntent);
                am.setAlarmClock(info, operation);
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
                am.setExact(AlarmManager.RTC_WAKEUP, triggerAtMs, operation);
            } else {
                am.set(AlarmManager.RTC_WAKEUP, triggerAtMs, operation);
            }
        } catch (SecurityException secEx) {
            Log.w(TAG, "setAlarmClock SecurityException for id=" + id + ", falling back", secEx);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, operation);
            } else {
                am.set(AlarmManager.RTC_WAKEUP, triggerAtMs, operation);
            }
        }
    }

    private static void cancelSingleAlarm(Context context, int id) {
        try {
            Context appCtx = context.getApplicationContext();
            AlarmManager am = (AlarmManager) appCtx.getSystemService(Context.ALARM_SERVICE);
            Intent intent = new Intent(appCtx, ClashAlarmReceiver.class);
            intent.setAction(ACTION_PREFIX + id);
            PendingIntent pi = PendingIntent.getBroadcast(
                appCtx,
                id,
                intent,
                pendingIntentFlags(true)
            );
            if (pi != null) {
                if (am != null) {
                    am.cancel(pi);
                }
                pi.cancel();
            }
        } catch (Exception e) {
            Log.w(TAG, "cancelSingleAlarm failed for id=" + id, e);
        }
    }

    private static JSONObject loadRecordsLocked(SharedPreferences prefs) {
        String raw = prefs.getString(KEY_RECORDS, null);
        if (raw == null || raw.isEmpty()) {
            return new JSONObject();
        }
        try {
            return new JSONObject(raw);
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private static void saveRecordsLocked(SharedPreferences prefs, JSONObject records) {
        prefs.edit().putString(KEY_RECORDS, records.toString()).apply();
    }

    private static void appendLogLocked(SharedPreferences prefs, String type, String detail) {
        try {
            String raw = prefs.getString(KEY_LOGS, null);
            JSONArray arr = (raw != null && !raw.isEmpty()) ? new JSONArray(raw) : new JSONArray();
            JSONObject ev = new JSONObject();
            ev.put("ts", System.currentTimeMillis());
            ev.put("type", type != null ? type : "event");
            ev.put("detail", detail != null ? detail : "");
            arr.put(ev);

            JSONArray trimmed = new JSONArray();
            int start = Math.max(0, arr.length() - MAX_LOG_EVENTS);
            for (int i = start; i < arr.length(); i++) {
                trimmed.put(arr.get(i));
            }
            prefs.edit().putString(KEY_LOGS, trimmed.toString()).apply();
        } catch (Exception e) {
            Log.w(TAG, "appendLogLocked failed", e);
        }
    }

    private static boolean isReservedId(int id) {
        return id == TEST_ALARM_ID || id == CATCHUP_NOTIFICATION_ID;
    }

    public static void postNotification(Context context, int id, String title, String body) {
        try {
            Context appCtx = context.getApplicationContext();
            ensureChannel(appCtx);

            Intent tapIntent = new Intent(appCtx, MainActivity.class);
            tapIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent contentIntent = PendingIntent.getActivity(
                appCtx,
                id,
                tapIntent,
                pendingIntentFlags(false)
            );

            int smallIconRes = appCtx.getResources().getIdentifier(
                "ic_stat_clash",
                "drawable",
                appCtx.getPackageName()
            );
            if (smallIconRes == 0) {
                smallIconRes = appCtx.getApplicationInfo().icon;
            }

            String safeTitle = (title != null && !title.trim().isEmpty()) ? title : "Clash Planner";
            String safeBody = (body != null && !body.trim().isEmpty()) ? body : "Upgrade complete!";

            NotificationCompat.Builder builder = new NotificationCompat.Builder(appCtx, CHANNEL_ID)
                .setSmallIcon(smallIconRes)
                .setContentTitle(safeTitle)
                .setContentText(safeBody)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(safeBody))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_ALARM)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setDefaults(Notification.DEFAULT_ALL)
                .setAutoCancel(true)
                .setContentIntent(contentIntent);

            NotificationManager nm =
                (NotificationManager) appCtx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.notify(id, builder.build());
            }
        } catch (Exception e) {
            Log.e(TAG, "postNotification failed for id=" + id, e);
        }
    }

    public static String postCatchupNotification(Context context, String title, String body) {
        try {
            postNotification(context, CATCHUP_NOTIFICATION_ID, title, body);
            synchronized (LOCK) {
                appendLogLocked(getPrefs(context), "catchup", title != null ? title : "Catch-up posted");
            }
            return "OK";
        } catch (Exception e) {
            return "ERR: " + e.getMessage();
        }
    }

    public static void onAlarmFired(
        Context context,
        int id,
        String fallbackTitle,
        String fallbackBody,
        long fallbackTriggerAt
    ) {
        synchronized (LOCK) {
            SharedPreferences prefs = getPrefs(context);
            JSONObject records = loadRecordsLocked(prefs);
            String key = String.valueOf(id);
            JSONObject rec = records.optJSONObject(key);

            if (rec != null && "fired".equals(rec.optString("state", ""))) {
                appendLogLocked(prefs, "dedup", "Skipped duplicate fire id=" + id);
                return;
            }

            String title = (rec != null && rec.has("title"))
                ? rec.optString("title", fallbackTitle)
                : fallbackTitle;
            String body = (rec != null && rec.has("body"))
                ? rec.optString("body", fallbackBody)
                : fallbackBody;
            long triggerAt = (rec != null && rec.has("triggerAt"))
                ? rec.optLong("triggerAt", fallbackTriggerAt)
                : fallbackTriggerAt;

            long now = System.currentTimeMillis();
            long delaySec = triggerAt > 0 ? Math.max(0L, (now - triggerAt) / 1000L) : 0L;

            postNotification(context, id, title, body);

            if (id == TEST_ALARM_ID) {
                records.remove(key);
            } else if (rec != null) {
                try {
                    rec.put("state", "fired");
                    rec.put("firedAt", now);
                    rec.put("acked", true);
                    records.put(key, rec);
                } catch (Exception ignored) {}
            }
            saveRecordsLocked(prefs, records);
            appendLogLocked(
                prefs,
                "fired",
                "id=" + id + " delay=" + delaySec + "s " + (title != null ? title : "")
            );
        }
    }

    private static int[] sweepOverdueLocked(Context context, JSONObject records, long now) {
        int lateDelivered = 0;
        int missedMarked = 0;

        List<String> keys = new ArrayList<>();
        Iterator<String> it = records.keys();
        while (it.hasNext()) {
            keys.add(it.next());
        }

        for (String key : keys) {
            JSONObject rec = records.optJSONObject(key);
            if (rec == null) continue;
            String state = rec.optString("state", "scheduled");
            if (!"scheduled".equals(state)) continue;

            int id = rec.optInt("id", -1);
            long triggerAt = rec.optLong("triggerAt", 0L);
            if (id < 0 || triggerAt <= 0L) continue;

            long overdueMs = now - triggerAt;
            if (overdueMs <= MISSED_GRACE_MS) {
                continue;
            }

            cancelSingleAlarm(context, id);
            if (id == TEST_ALARM_ID) {
                if (overdueMs <= LATE_DELIVERY_WINDOW_MS) {
                    postNotification(
                        context,
                        id,
                        rec.optString("title", "Test alarm"),
                        rec.optString("body", "Clash Planner test notification arrived!")
                    );
                    lateDelivered++;
                }
                records.remove(key);
                continue;
            }

            try {
                if (overdueMs <= LATE_DELIVERY_WINDOW_MS) {
                    String title = rec.optString("title", "Clash Planner");
                    String body = rec.optString("body", "Upgrade completed!");
                    long lateMin = Math.max(1L, Math.round(overdueMs / 60000.0));
                    String lateBody = body + " (delivered " + lateMin + "m late)";
                    postNotification(context, id, title, lateBody);
                    rec.put("state", "fired");
                    rec.put("firedAt", now);
                    rec.put("acked", true);
                    records.put(key, rec);
                    lateDelivered++;
                } else {
                    rec.put("state", "missed");
                    rec.put("acked", false);
                    records.put(key, rec);
                    missedMarked++;
                }
            } catch (Exception ignored) {}
        }

        return new int[] { lateDelivered, missedMarked };
    }

    private static void pruneOldHistoryLocked(JSONObject records, long now) {
        List<String> toRemove = new ArrayList<>();
        Iterator<String> it = records.keys();
        while (it.hasNext()) {
            String key = it.next();
            JSONObject rec = records.optJSONObject(key);
            if (rec == null) {
                toRemove.add(key);
                continue;
            }
            String state = rec.optString("state", "scheduled");
            long refTs = rec.optLong("firedAt", rec.optLong("triggerAt", 0L));
            if ("fired".equals(state) && refTs > 0 && (now - refTs) > HISTORY_RETENTION_MS) {
                toRemove.add(key);
            } else if ("missed".equals(state) && rec.optBoolean("acked", false)
                && refTs > 0 && (now - refTs) > HISTORY_RETENTION_MS) {
                toRemove.add(key);
            }
        }
        for (String key : toRemove) {
            records.remove(key);
        }
    }

    public static String syncAll(Context context, String specsJson, String metaJson) {
        synchronized (LOCK) {
            long now = System.currentTimeMillis();
            SharedPreferences prefs = getPrefs(context);
            ensureChannel(context);

            int scheduledCount = 0;
            int cancelledCount = 0;
            int failedCount = 0;
            int missingCount = 0;
            int lateDelivered = 0;
            int missedMarked = 0;
            boolean suspiciousShrink = false;
            List<String> cancelledVillages = new ArrayList<>();
            Set<String> cancelledVillageSet = new HashSet<>();
            List<String> errors = new ArrayList<>();

            String mode = "normal";
            String activeVillageId = null;
            Set<String> knownVillageIds = new HashSet<>();

            try {
                if (metaJson != null && !metaJson.trim().isEmpty()) {
                    JSONObject meta = new JSONObject(metaJson);
                    mode = meta.optString("mode", "normal");
                    if (!meta.isNull("activeVillageId")) {
                        String av = meta.optString("activeVillageId", "").trim();
                        if (!av.isEmpty()) activeVillageId = av;
                    }
                    JSONArray knownArr = meta.optJSONArray("knownVillageIds");
                    if (knownArr != null) {
                        for (int i = 0; i < knownArr.length(); i++) {
                            String vid = knownArr.optString(i, "").trim();
                            if (!vid.isEmpty()) knownVillageIds.add(vid);
                        }
                    }
                }

                JSONArray specsArr = (specsJson != null && !specsJson.trim().isEmpty())
                    ? new JSONArray(specsJson)
                    : new JSONArray();

                JSONObject records = loadRecordsLocked(prefs);
                int[] sweep = sweepOverdueLocked(context, records, now);
                lateDelivered = sweep[0];
                missedMarked = sweep[1];

                boolean force = "force".equals(mode) || "trusted_full".equals(mode);
                boolean fullCleanup = "trusted_full".equals(mode);

                // Count existing scheduled non-reserved records across villages for shrink guard
                int prevScheduledCount = 0;
                Set<String> prevVillages = new HashSet<>();
                Iterator<String> countIt = records.keys();
                while (countIt.hasNext()) {
                    JSONObject r = records.optJSONObject(countIt.next());
                    if (r != null && "scheduled".equals(r.optString("state", ""))
                        && !isReservedId(r.optInt("id", -1))) {
                        prevScheduledCount++;
                        String vid = r.optString("villageId", "");
                        if (!vid.isEmpty()) prevVillages.add(vid);
                    }
                }

                if (fullCleanup && specsArr.length() == 0 && prevScheduledCount >= 3 && knownVillageIds.isEmpty()) {
                    suspiciousShrink = true;
                    fullCleanup = false;
                }

                Set<Integer> desiredIds = new HashSet<>();
                Map<Integer, JSONObject> armedThisPass = new HashMap<>();

                for (int i = 0; i < specsArr.length(); i++) {
                    JSONObject spec = specsArr.optJSONObject(i);
                    if (spec == null) continue;
                    int id = spec.optInt("id", -1);
                    long triggerAt = spec.optLong("triggerAt", 0L);
                    if (id < 0 || triggerAt <= now + MIN_LEAD_MS) continue;

                    desiredIds.add(id);
                    String key = String.valueOf(id);
                    String sig = spec.optString("sig", "");
                    String title = spec.optString("title", "Clash Planner");
                    String body = spec.optString("body", "Upgrade complete!");
                    String villageId = spec.optString("villageId", "");
                    String villageName = spec.optString("villageName", "Village");
                    String slotKey = spec.optString("slotKey", "");
                    String kind = spec.optString("kind", "builder");

                    JSONObject existing = records.optJSONObject(key);
                    boolean sameSig = existing != null
                        && "scheduled".equals(existing.optString("state", ""))
                        && sig.equals(existing.optString("sig", ""));
                    boolean armedInOs = isAlarmArmedInOs(context, id);

                    boolean needsArm = force || !sameSig || !armedInOs;
                    if (!needsArm) {
                        continue;
                    }

                    try {
                        armSingleAlarm(
                            context, id, title, body, triggerAt, villageId, villageName, slotKey, kind
                        );
                        JSONObject rec = new JSONObject();
                        rec.put("id", id);
                        rec.put("villageId", villageId);
                        rec.put("villageName", villageName);
                        rec.put("slotKey", slotKey);
                        rec.put("kind", kind);
                        rec.put("triggerAt", triggerAt);
                        rec.put("title", title);
                        rec.put("body", body);
                        rec.put("sig", sig);
                        rec.put("state", "scheduled");
                        rec.put("createdAt", now);
                        rec.put("acked", false);
                        records.put(key, rec);
                        armedThisPass.put(id, rec);
                        scheduledCount++;
                    } catch (Exception armEx) {
                        failedCount++;
                        if (errors.size() < 3) {
                            errors.add("id=" + id + ": " + armEx.getMessage());
                        }
                        Log.e(TAG, "armSingleAlarm failed id=" + id, armEx);
                    }
                }

                // Post-arm verification: confirm every newly armed PendingIntent exists in OS
                for (Map.Entry<Integer, JSONObject> entry : armedThisPass.entrySet()) {
                    int id = entry.getKey();
                    if (!isAlarmArmedInOs(context, id)) {
                        missingCount++;
                        JSONObject rec = entry.getValue();
                        try {
                            armSingleAlarm(
                                context,
                                id,
                                rec.optString("title", "Clash Planner"),
                                rec.optString("body", "Upgrade complete!"),
                                rec.optLong("triggerAt", 0L),
                                rec.optString("villageId", ""),
                                rec.optString("villageName", "Village"),
                                rec.optString("slotKey", ""),
                                rec.optString("kind", "builder")
                            );
                        } catch (Exception retryEx) {
                            failedCount++;
                            scheduledCount = Math.max(0, scheduledCount - 1);
                            if (errors.size() < 3) {
                                errors.add("verify id=" + id + ": " + retryEx.getMessage());
                            }
                        }
                    }
                }

                // Safe orphan cancellation
                List<String> orphanKeys = new ArrayList<>();
                Iterator<String> it = records.keys();
                while (it.hasNext()) {
                    String key = it.next();
                    JSONObject rec = records.optJSONObject(key);
                    if (rec == null) continue;
                    if (!"scheduled".equals(rec.optString("state", ""))) continue;

                    int id = rec.optInt("id", -1);
                    if (id < 0 || desiredIds.contains(id) || isReservedId(id)) {
                        continue;
                    }

                    boolean shouldCancel = false;
                    if (fullCleanup) {
                        shouldCancel = true;
                    } else {
                        String vid = rec.optString("villageId", "").trim();
                        if (!vid.isEmpty()) {
                            boolean isDeleted = !knownVillageIds.isEmpty() && !knownVillageIds.contains(vid);
                            boolean isActive = activeVillageId != null && activeVillageId.equals(vid);
                            if (isDeleted || isActive) {
                                shouldCancel = true;
                            }
                        }
                    }

                    if (shouldCancel) {
                        orphanKeys.add(key);
                    }
                }

                for (String key : orphanKeys) {
                    JSONObject rec = records.optJSONObject(key);
                    if (rec == null) continue;
                    int id = rec.optInt("id", -1);
                    cancelSingleAlarm(context, id);
                    records.remove(key);
                    cancelledCount++;
                    String vName = rec.optString("villageName", "").trim();
                    if (vName.isEmpty()) {
                        vName = rec.optString("villageId", "Legacy");
                    }
                    if (!cancelledVillageSet.contains(vName)) {
                        cancelledVillageSet.add(vName);
                        cancelledVillages.add(vName);
                    }
                }

                pruneOldHistoryLocked(records, now);
                saveRecordsLocked(prefs, records);
                if (force) {
                    prefs.edit().putLong(KEY_LAST_REARM_AT, now).apply();
                }
                appendLogLocked(
                    prefs,
                    "sync:" + mode,
                    "set=" + scheduledCount + " cancel=" + cancelledCount + " fail=" + failedCount
                        + (lateDelivered > 0 ? (" late=" + lateDelivered) : "")
                        + (missedMarked > 0 ? (" missed=" + missedMarked) : "")
                );

                JSONObject report = new JSONObject();
                report.put("at", now);
                report.put("mode", mode);
                report.put("scheduled", scheduledCount);
                report.put("cancelled", cancelledCount);
                report.put("failed", failedCount);
                report.put("missing", missingCount);
                report.put("lateDelivered", lateDelivered);
                report.put("missedMarked", missedMarked);
                report.put("suspiciousShrink", suspiciousShrink);
                JSONArray cvArr = new JSONArray();
                for (String v : cancelledVillages) cvArr.put(v);
                report.put("cancelledVillages", cvArr);
                if (!errors.isEmpty()) {
                    JSONArray errArr = new JSONArray();
                    for (String e : errors) errArr.put(e);
                    report.put("errors", errArr);
                }
                return report.toString();
            } catch (Exception e) {
                Log.e(TAG, "syncAll failed", e);
                try {
                    JSONObject errObj = new JSONObject();
                    errObj.put("error", e.getMessage() != null ? e.getMessage() : "syncAll_failed");
                    return errObj.toString();
                } catch (Exception ignored) {
                    return "{\"error\":\"syncAll_failed\"}";
                }
            }
        }
    }

    public static void rearmAllFromStore(Context context, String reason) {
        synchronized (LOCK) {
            long now = System.currentTimeMillis();
            SharedPreferences prefs = getPrefs(context);
            ensureChannel(context);

            JSONObject records = loadRecordsLocked(prefs);
            int[] sweep = sweepOverdueLocked(context, records, now);
            int rearmed = 0;

            Iterator<String> it = records.keys();
            while (it.hasNext()) {
                JSONObject rec = records.optJSONObject(it.next());
                if (rec == null || !"scheduled".equals(rec.optString("state", ""))) continue;
                int id = rec.optInt("id", -1);
                long triggerAt = rec.optLong("triggerAt", 0L);
                if (id < 0 || triggerAt <= now + 1000L) continue;
                try {
                    armSingleAlarm(
                        context,
                        id,
                        rec.optString("title", "Clash Planner"),
                        rec.optString("body", "Upgrade complete!"),
                        triggerAt,
                        rec.optString("villageId", ""),
                        rec.optString("villageName", "Village"),
                        rec.optString("slotKey", ""),
                        rec.optString("kind", "builder")
                    );
                    rearmed++;
                } catch (Exception e) {
                    Log.e(TAG, "rearmAllFromStore failed for id=" + id, e);
                }
            }

            pruneOldHistoryLocked(records, now);
            saveRecordsLocked(prefs, records);
            prefs.edit().putLong(KEY_LAST_REARM_AT, now).apply();
            appendLogLocked(
                prefs,
                "rearm",
                reason + " rearmed=" + rearmed + " late=" + sweep[0] + " missed=" + sweep[1]
            );
        }
    }

    public static String scheduleTestAlarm(Context context) {
        synchronized (LOCK) {
            try {
                ensureChannel(context);
                long now = System.currentTimeMillis();
                long triggerAt = now + 60_000L;
                String title = "Test alarm";
                String body = "Clash Planner test notification arrived!";

                armSingleAlarm(
                    context,
                    TEST_ALARM_ID,
                    title,
                    body,
                    triggerAt,
                    "__test__",
                    "Test",
                    "test_alarm",
                    "test"
                );

                SharedPreferences prefs = getPrefs(context);
                JSONObject records = loadRecordsLocked(prefs);
                JSONObject rec = new JSONObject();
                rec.put("id", TEST_ALARM_ID);
                rec.put("villageId", "__test__");
                rec.put("villageName", "Test");
                rec.put("slotKey", "test_alarm");
                rec.put("kind", "test");
                rec.put("triggerAt", triggerAt);
                rec.put("title", title);
                rec.put("body", body);
                rec.put("sig", triggerAt + "|" + title + "|" + body);
                rec.put("state", "scheduled");
                rec.put("createdAt", now);
                rec.put("acked", false);
                records.put(String.valueOf(TEST_ALARM_ID), rec);
                saveRecordsLocked(prefs, records);
                appendLogLocked(prefs, "test", "Test alarm armed for +60s");

                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("triggerAt", triggerAt);
                return out.toString();
            } catch (Exception e) {
                Log.e(TAG, "scheduleTestAlarm failed", e);
                try {
                    JSONObject out = new JSONObject();
                    out.put("ok", false);
                    out.put("error", e.getMessage() != null ? e.getMessage() : "test_failed");
                    return out.toString();
                } catch (Exception ignored) {
                    return "{\"ok\":false,\"error\":\"test_failed\"}";
                }
            }
        }
    }

    public static String getHealthJson(Context context) {
        synchronized (LOCK) {
            SharedPreferences prefs = getPrefs(context);
            JSONObject records = loadRecordsLocked(prefs);
            long now = System.currentTimeMillis();

            int scheduledCount = 0;
            int droppedCount = 0;
            int missedCount = 0;

            Iterator<String> it = records.keys();
            while (it.hasNext()) {
                JSONObject rec = records.optJSONObject(it.next());
                if (rec == null) continue;
                String state = rec.optString("state", "");
                int id = rec.optInt("id", -1);
                if ("scheduled".equals(state)) {
                    long triggerAt = rec.optLong("triggerAt", 0L);
                    if (triggerAt > now) {
                        scheduledCount++;
                        if (!isAlarmArmedInOs(context, id)) {
                            droppedCount++;
                        }
                    }
                } else if ("missed".equals(state) && !rec.optBoolean("acked", false)) {
                    missedCount++;
                }
            }

            long lastRearmAt = prefs.getLong(KEY_LAST_REARM_AT, 0L);
            String lastExitReason = prefs.getString(KEY_LAST_EXIT_REASON, null);
            boolean exactOk = canScheduleExactAlarms(context);

            try {
                JSONObject out = new JSONObject();
                out.put("scheduledCount", scheduledCount);
                out.put("droppedCount", droppedCount);
                out.put("missedCount", missedCount);
                out.put("lastRearmAt", lastRearmAt > 0L ? lastRearmAt : JSONObject.NULL);
                out.put("lastExitReason", lastExitReason != null ? lastExitReason : JSONObject.NULL);
                out.put("exactOk", exactOk);
                return out.toString();
            } catch (Exception e) {
                return "{\"scheduledCount\":0,\"droppedCount\":0,\"missedCount\":0,\"exactOk\":false}";
            }
        }
    }

    public static String getMissedJson(Context context) {
        synchronized (LOCK) {
            SharedPreferences prefs = getPrefs(context);
            JSONObject records = loadRecordsLocked(prefs);
            JSONArray out = new JSONArray();

            Iterator<String> it = records.keys();
            while (it.hasNext()) {
                JSONObject rec = records.optJSONObject(it.next());
                if (rec == null) continue;
                if ("missed".equals(rec.optString("state", "")) && !rec.optBoolean("acked", false)) {
                    out.put(rec);
                }
            }
            return out.toString();
        }
    }

    public static String ackMissed(Context context, String idsJson) {
        synchronized (LOCK) {
            try {
                SharedPreferences prefs = getPrefs(context);
                JSONObject records = loadRecordsLocked(prefs);
                JSONArray ids = new JSONArray(idsJson);
                for (int i = 0; i < ids.length(); i++) {
                    String key = String.valueOf(ids.optInt(i, -1));
                    JSONObject rec = records.optJSONObject(key);
                    if (rec != null) {
                        rec.put("acked", true);
                        records.put(key, rec);
                    }
                }
                saveRecordsLocked(prefs, records);
                return "OK";
            } catch (Exception e) {
                return "ERR: " + e.getMessage();
            }
        }
    }

    public static String getLogJson(Context context, int limit) {
        synchronized (LOCK) {
            try {
                SharedPreferences prefs = getPrefs(context);
                String raw = prefs.getString(KEY_LOGS, null);
                if (raw == null || raw.isEmpty()) {
                    return "[]";
                }
                JSONArray arr = new JSONArray(raw);
                int maxItems = Math.max(1, Math.min(limit > 0 ? limit : 10, MAX_LOG_EVENTS));
                JSONArray out = new JSONArray();
                for (int i = arr.length() - 1; i >= 0 && out.length() < maxItems; i--) {
                    out.put(arr.get(i));
                }
                return out.toString();
            } catch (Exception e) {
                return "[]";
            }
        }
    }

    public static String getPendingJson(Context context) {
        synchronized (LOCK) {
            SharedPreferences prefs = getPrefs(context);
            JSONObject records = loadRecordsLocked(prefs);
            long now = System.currentTimeMillis();
            JSONArray out = new JSONArray();

            Iterator<String> it = records.keys();
            while (it.hasNext()) {
                JSONObject rec = records.optJSONObject(it.next());
                if (rec == null) continue;
                if (!"scheduled".equals(rec.optString("state", ""))) continue;
                if (rec.optLong("triggerAt", 0L) <= now) continue;
                try {
                    JSONObject item = new JSONObject();
                    item.put("id", rec.optInt("id", -1));
                    item.put("title", rec.optString("title", ""));
                    item.put("body", rec.optString("body", ""));
                    item.put("triggerAtMs", rec.optLong("triggerAt", 0L));
                    JSONObject extra = new JSONObject();
                    extra.put("sig", rec.optString("sig", ""));
                    extra.put("villageId", rec.optString("villageId", ""));
                    extra.put("slotKey", rec.optString("slotKey", ""));
                    item.put("extra", extra);
                    out.put(item);
                } catch (Exception ignored) {}
            }
            return out.toString();
        }
    }

    public static String scheduleBatch(Context context, String itemsJson) {
        synchronized (LOCK) {
            try {
                ensureChannel(context);
                SharedPreferences prefs = getPrefs(context);
                JSONObject records = loadRecordsLocked(prefs);
                JSONArray arr = new JSONArray(itemsJson);
                long now = System.currentTimeMillis();

                for (int i = 0; i < arr.length(); i++) {
                    JSONObject obj = arr.optJSONObject(i);
                    if (obj == null) continue;
                    int id = obj.optInt("id", -1);
                    long triggerAt = obj.optLong("triggerAtMs", 0L);
                    if (id < 0 || triggerAt <= now + 1000L) continue;
                    String title = obj.optString("title", "Clash Planner");
                    String body = obj.optString("body", "Upgrade complete!");
                    JSONObject extra = obj.optJSONObject("extra");
                    String sig = extra != null ? extra.optString("sig", "") : "";
                    String villageId = extra != null ? extra.optString("villageId", "") : "";
                    String slotKey = extra != null ? extra.optString("slotKey", "") : "";

                    armSingleAlarm(context, id, title, body, triggerAt, villageId, "Village", slotKey, "builder");

                    JSONObject rec = new JSONObject();
                    rec.put("id", id);
                    rec.put("villageId", villageId);
                    rec.put("villageName", "Village");
                    rec.put("slotKey", slotKey);
                    rec.put("kind", "builder");
                    rec.put("triggerAt", triggerAt);
                    rec.put("title", title);
                    rec.put("body", body);
                    rec.put("sig", sig);
                    rec.put("state", "scheduled");
                    rec.put("createdAt", now);
                    rec.put("acked", false);
                    records.put(String.valueOf(id), rec);
                }
                saveRecordsLocked(prefs, records);
                return "OK";
            } catch (Exception e) {
                return "ERR: " + e.getMessage();
            }
        }
    }

    public static String cancelBatch(Context context, String idsJson) {
        synchronized (LOCK) {
            try {
                SharedPreferences prefs = getPrefs(context);
                JSONObject records = loadRecordsLocked(prefs);
                JSONArray ids = new JSONArray(idsJson);
                for (int i = 0; i < ids.length(); i++) {
                    int id = ids.optInt(i, -1);
                    if (id < 0) continue;
                    cancelSingleAlarm(context, id);
                    records.remove(String.valueOf(id));
                }
                saveRecordsLocked(prefs, records);
                return "OK";
            } catch (Exception e) {
                return "ERR: " + e.getMessage();
            }
        }
    }

    public static String cancelAllLegacyMigration(Context context) {
        synchronized (LOCK) {
            try {
                SharedPreferences legacy =
                    context.getApplicationContext().getSharedPreferences(LEGACY_PREFS_NAME, Context.MODE_PRIVATE);
                Map<String, ?> all = legacy.getAll();
                if (all != null && !all.isEmpty()) {
                    legacy.edit().clear().apply();
                }
                return "OK";
            } catch (Exception e) {
                return "ERR: " + e.getMessage();
            }
        }
    }
}
