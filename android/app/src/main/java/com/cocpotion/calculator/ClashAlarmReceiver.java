package com.cocpotion.calculator;

import android.Manifest;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.PowerManager;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

/**
 * Receives native AlarmManager broadcasts, acquires a brief WakeLock,
 * verifies the record is still SCHEDULED (never posts for CANCELLED/missing/FIRED),
 * marks it FIRED in 7-day history, and posts a high-priority BigText notification.
 */
public class ClashAlarmReceiver extends BroadcastReceiver {
    private static final String TAG = "ClashAlarmReceiver";
    private static final long WAKELOCK_TIMEOUT_MS = 10_000L;

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) {
            return;
        }

        Context appContext = context.getApplicationContext();
        boolean isChainAlarm = intent.getBooleanExtra(
            ClashAlarmManager.EXTRA_IS_CHAIN_ALARM,
            false
        );
        int id = intent.getIntExtra(ClashAlarmManager.EXTRA_ID, -1);
        String title = intent.getStringExtra(ClashAlarmManager.EXTRA_TITLE);
        String body = intent.getStringExtra(ClashAlarmManager.EXTRA_BODY);

        if (title == null || title.trim().isEmpty()) {
            title = "Clash Planner";
        }
        if (body == null) {
            body = "";
        }

        PowerManager.WakeLock wakeLock = null;
        try {
            PowerManager powerManager =
                (PowerManager) appContext.getSystemService(Context.POWER_SERVICE);
            if (powerManager != null) {
                wakeLock = powerManager.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "ClashPlanner:AlarmWakeLock"
                );
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire(WAKELOCK_TIMEOUT_MS);
            }

            // === SINGLE_ALARM_CHAIN_START ===
            if (isChainAlarm) {
                try {
                    ClashAlarmManager.handleChainAlarmFired(appContext);
                } finally {
                    try {
                        ClashAlarmManager.armNextChainedAlarm(appContext);
                    } catch (Exception chainErr) {
                        Log.e(TAG, "Failed arming next chained alarm", chainErr);
                    }
                }
                return;
            }
            // === SINGLE_ALARM_CHAIN_END ===

            // Existing non-chain single-ID receiver path (used when USE_SINGLE_NEXT_ALARM_CHAIN == false)
            // Record that was CANCELLED, missing, or already FIRED must NOT post
            if (!ClashAlarmManager.markFiredAndShouldPost(appContext, id)) {
                return;
            }

            postNotification(appContext, id, title, body);
        } catch (Exception e) {
            Log.e(TAG, "Failed handling alarm broadcast id=" + id, e);
        } finally {
            if (wakeLock != null && wakeLock.isHeld()) {
                try {
                    wakeLock.release();
                } catch (Exception ignored) {
                    // Ignore release errors if WakeLock already timed out
                }
            }
        }
    }

    public static boolean postNotification(
        Context context,
        int notificationId,
        String title,
        String body
    ) {
        if (context == null) {
            return false;
        }
        Context appContext = context.getApplicationContext();
        String safeTitle = (title != null && !title.trim().isEmpty()) ? title : "Clash Planner";
        String safeBody = body != null ? body : "";

        try {
            ClashAlarmManager.ensureNotificationChannel(appContext);

            Intent launchIntent = new Intent(appContext, MainActivity.class);
            launchIntent.setAction(Intent.ACTION_MAIN);
            launchIntent.addCategory(Intent.CATEGORY_LAUNCHER);
            launchIntent.setFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK
                    | Intent.FLAG_ACTIVITY_CLEAR_TOP
                    | Intent.FLAG_ACTIVITY_SINGLE_TOP
            );
            int safeNotifId =
                notificationId >= 0
                    ? notificationId
                    : (int) (System.currentTimeMillis() & 0x7fffffff);

            PendingIntent contentIntent = PendingIntent.getActivity(
                appContext,
                safeNotifId,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );

            NotificationCompat.Builder builder =
                new NotificationCompat.Builder(appContext, ClashAlarmManager.CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_stat_clash)
                    .setContentTitle(safeTitle)
                    .setContentText(safeBody)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(safeBody))
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setCategory(NotificationCompat.CATEGORY_REMINDER)
                    .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                    .setDefaults(NotificationCompat.DEFAULT_ALL)
                    .setAutoCancel(true)
                    .setContentIntent(contentIntent);

            boolean canNotify =
                Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
                    || ContextCompat.checkSelfPermission(
                        appContext,
                        Manifest.permission.POST_NOTIFICATIONS
                    ) == PackageManager.PERMISSION_GRANTED;

            if (!canNotify) {
                Log.w(TAG, "POST_NOTIFICATIONS not granted; skipped notification id=" + safeNotifId);
                return false;
            }

            NotificationManagerCompat.from(appContext).notify(safeNotifId, builder.build());
            return true;
        } catch (SecurityException se) {
            Log.e(TAG, "SecurityException posting notification id=" + notificationId, se);
            return false;
        } catch (Exception e) {
            Log.e(TAG, "Failed posting notification id=" + notificationId, e);
            return false;
        }
    }
}
