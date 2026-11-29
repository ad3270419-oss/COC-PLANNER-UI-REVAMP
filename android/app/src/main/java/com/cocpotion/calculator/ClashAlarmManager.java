package com.cocpotion.calculator;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.util.Log;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Native Android alarm store & scheduler backed by AlarmManager.setAlarmClock().
 * setAlarmClock() bypasses Android Doze and HyperOS overnight Deep Sleep / Sleep Standby.
 */
public final class ClashAlarmManager {
    private static final String TAG = "ClashAlarmManager";

    public static final String PREFS_NAME = "clash_native_alarms_v1";
    private static final String PREFS_KEY_ALARMS = "alarms_json";

    public static final String CHANNEL_ID = "clash_alerts_v2";
    public static final String CHANNEL_NAME = "Upgrade Reminders";
    public static final String CHANNEL_DESCRIPTION =
        "Clash of Clans builder, laboratory, pet house, boost, and helper alerts";

    public static final String ACTION_FIRE_ALARM =
        "com.cocpotion.calculator.ACTION_FIRE_CLASH_ALARM";
    public static final String EXTRA_ID = "id";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_BODY = "body";

    private static final long EXPIRED_PRUNE_GRACE_MS = 60_000L;
    private static final Object LOCK = new Object();

    private ClashAlarmManager() {}

    public static void ensureNotificationChannel(Context context) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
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
    }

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
        String safeTitle = title != null ? title : "";
        String safeBody = body != null ? body : "";
        String safeExtraJson = (extraJson != null && !extraJson.trim().isEmpty())
            ? extraJson
            : "{}";

        synchronized (LOCK) {
            JSONObject map = readStoredMapLocked(appContext);
            try {
                JSONObject record = new JSONObject();
                record.put("id", id);
                record.put("title", safeTitle);
                record.put("body", safeBody);
                record.put("triggerAtMs", triggerAtMs);
                record.put("extraJson", safeExtraJson);
                map.put(String.valueOf(id), record);
                writeStoredMapLocked(appContext, map);
            } catch (JSONException e) {
                throw new RuntimeException("Failed to serialize alarm id=" + id, e);
            }
        }

        try {
            registerSystemAlarm(appContext, id, safeTitle, safeBody, triggerAtMs);
        } catch (RuntimeException err) {
            removeFromStore(appContext, id);
            throw err;
        }
    }

    public static void cancelAlarm(Context context, int id) {
        if (context == null) {
            return;
        }
        Context appContext = context.getApplicationContext();
        AlarmManager alarmManager =
            (AlarmManager) appContext.getSystemService(Context.ALARM_SERVICE);
        PendingIntent existing = buildAlarmPendingIntent(appContext, id, null, null, false);
        if (existing != null) {
            if (alarmManager != null) {
                alarmManager.cancel(existing);
            }
            existing.cancel();
        }
        removeFromStore(appContext, id);
    }

    public static void removeFromStore(Context context, int id) {
        if (context == null) {
            return;
        }
        Context appContext = context.getApplicationContext();
        synchronized (LOCK) {
            try {
                JSONObject map = readStoredMapLocked(appContext);
                String key = String.valueOf(id);
                if (map.has(key)) {
                    map.remove(key);
                    writeStoredMapLocked(appContext, map);
                }
            } catch (Exception e) {
                Log.w(TAG, "removeFromStore failed for id=" + id, e);
            }
        }
    }

    public static String getPendingJson(Context context) {
        if (context == null) {
            return "[]";
        }
        Context appContext = context.getApplicationContext();
        long cutoff = System.currentTimeMillis() - EXPIRED_PRUNE_GRACE_MS;

        synchronized (LOCK) {
            JSONObject map = readStoredMapLocked(appContext);
            JSONArray pendingList = new JSONArray();
            List<String> keysToPrune = new ArrayList<>();

            Iterator<String> keys = map.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                JSONObject record = map.optJSONObject(key);
                if (record == null) {
                    keysToPrune.add(key);
                    continue;
                }
                long triggerAtMs = record.optLong("triggerAtMs", 0L);
                if (triggerAtMs < cutoff) {
                    keysToPrune.add(key);
                    continue;
                }

                try {
                    JSONObject item = new JSONObject();
                    item.put("id", record.optInt("id", parseKeyInt(key)));
                    item.put("title", record.optString("title", ""));
                    item.put("body", record.optString("body", ""));
                    item.put("triggerAtMs", triggerAtMs);
                    item.put("extra", parseExtraJson(record.optString("extraJson", "{}")));
                    pendingList.put(item);
                } catch (JSONException e) {
                    Log.w(TAG, "Skipping malformed alarm entry key=" + key, e);
                }
            }

            if (!keysToPrune.isEmpty()) {
                for (String key : keysToPrune) {
                    map.remove(key);
                }
                writeStoredMapLocked(appContext, map);
            }

            return pendingList.toString();
        }
    }

    public static void rescheduleAll(Context context) {
        if (context == null) {
            return;
        }
        Context appContext = context.getApplicationContext();
        long now = System.currentTimeMillis();
        long cutoff = now - EXPIRED_PRUNE_GRACE_MS;

        synchronized (LOCK) {
            try {
                JSONObject map = readStoredMapLocked(appContext);
                List<String> keysToPrune = new ArrayList<>();

                Iterator<String> keys = map.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    JSONObject record = map.optJSONObject(key);
                    if (record == null) {
                        keysToPrune.add(key);
                        continue;
                    }
                    long triggerAtMs = record.optLong("triggerAtMs", 0L);
                    if (triggerAtMs < cutoff) {
                        keysToPrune.add(key);
                        continue;
                    }
                    if (triggerAtMs <= now) {
                        continue;
                    }
                    int id = record.optInt("id", parseKeyInt(key));
                    String title = record.optString("title", "");
                    String body = record.optString("body", "");
                    try {
                        registerSystemAlarm(appContext, id, title, body, triggerAtMs);
                    } catch (Exception err) {
                        Log.w(TAG, "Failed to reschedule alarm id=" + id, err);
                    }
                }

                if (!keysToPrune.isEmpty()) {
                    for (String key : keysToPrune) {
                        map.remove(key);
                    }
                    writeStoredMapLocked(appContext, map);
                }
            } catch (IllegalStateException lockedStorageErr) {
                // Credential-encrypted SharedPreferences unavailable before user unlock (Direct Boot)
                Log.w(TAG, "Deferred rescheduleAll until user unlock", lockedStorageErr);
            } catch (Exception e) {
                Log.e(TAG, "rescheduleAll failed", e);
            }
        }
    }

    private static void registerSystemAlarm(
        Context appContext,
        int id,
        String title,
        String body,
        long triggerAtMs
    ) {
        AlarmManager alarmManager =
            (AlarmManager) appContext.getSystemService(Context.ALARM_SERVICE);
        if (alarmManager == null) {
            throw new IllegalStateException("AlarmManager unavailable");
        }

        PendingIntent pendingIntent = buildAlarmPendingIntent(appContext, id, title, body, true);
        PendingIntent showIntent = buildShowPendingIntent(appContext, id);

        try {
            AlarmManager.AlarmClockInfo clockInfo =
                new AlarmManager.AlarmClockInfo(triggerAtMs, showIntent);
            alarmManager.setAlarmClock(clockInfo, pendingIntent);
        } catch (SecurityException se) {
            Log.w(
                TAG,
                "setAlarmClock threw SecurityException for id=" + id
                    + ", falling back to setExactAndAllowWhileIdle",
                se
            );
            alarmManager.setExactAndAllowWhileIdle(
                AlarmManager.RTC_WAKEUP,
                triggerAtMs,
                pendingIntent
            );
        }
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

    private static JSONObject readStoredMapLocked(Context appContext) {
        SharedPreferences prefs =
            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String raw = prefs.getString(PREFS_KEY_ALARMS, null);
        if (raw == null || raw.trim().isEmpty()) {
            return new JSONObject();
        }
        try {
            return new JSONObject(raw);
        } catch (JSONException e) {
            Log.w(TAG, "Corrupted alarm store JSON; resetting", e);
            return new JSONObject();
        }
    }

    private static void writeStoredMapLocked(Context appContext, JSONObject map) {
        SharedPreferences prefs =
            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().putString(PREFS_KEY_ALARMS, map.toString()).commit();
    }

    private static JSONObject parseExtraJson(String extraJson) {
        if (extraJson == null || extraJson.trim().isEmpty()) {
            return new JSONObject();
        }
        try {
            return new JSONObject(extraJson);
        } catch (JSONException e) {
            return new JSONObject();
        }
    }

    private static int parseKeyInt(String key) {
        try {
            return Integer.parseInt(key);
        } catch (NumberFormatException e) {
            return 0;
        }
    }
}
