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
 * Receives AlarmManager.setAlarmClock() broadcasts, acquires a brief WakeLock,
 * posts a high-priority reminder notification, and removes the fired alarm from storage.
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

            ClashAlarmManager.ensureNotificationChannel(appContext);

            Intent launchIntent = new Intent(appContext, MainActivity.class);
            launchIntent.setAction(Intent.ACTION_MAIN);
            launchIntent.addCategory(Intent.CATEGORY_LAUNCHER);
            launchIntent.setFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK
                    | Intent.FLAG_ACTIVITY_CLEAR_TOP
                    | Intent.FLAG_ACTIVITY_SINGLE_TOP
            );
            PendingIntent contentIntent = PendingIntent.getActivity(
                appContext,
                id >= 0 ? id : 0,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );

            NotificationCompat.Builder builder =
                new NotificationCompat.Builder(appContext, ClashAlarmManager.CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_stat_clash)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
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

            if (canNotify) {
                NotificationManagerCompat.from(appContext)
                    .notify(id >= 0 ? id : (int) (System.currentTimeMillis() & 0x7fffffff), builder.build());
            } else {
                Log.w(TAG, "POST_NOTIFICATIONS not granted; skipped notification id=" + id);
            }
        } catch (SecurityException se) {
            Log.e(TAG, "SecurityException posting alarm notification id=" + id, se);
        } catch (Exception e) {
            Log.e(TAG, "Failed posting alarm notification id=" + id, e);
        } finally {
            if (id >= 0) {
                ClashAlarmManager.removeFromStore(appContext, id);
            }
            if (wakeLock != null && wakeLock.isHeld()) {
                try {
                    wakeLock.release();
                } catch (Exception ignored) {
                    // Ignore release errors if already timed out
                }
            }
        }
    }
}
