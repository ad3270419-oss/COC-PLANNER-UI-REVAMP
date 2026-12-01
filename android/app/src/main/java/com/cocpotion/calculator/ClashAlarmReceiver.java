package com.cocpotion.calculator;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.PowerManager;
import android.util.Log;

/**
 * Receives native AlarmManager.setAlarmClock() broadcasts, wakes the CPU briefly,
 * posts the upgrade/helper/boost notification, and refreshes home-screen widgets.
 */
public class ClashAlarmReceiver extends BroadcastReceiver {
    private static final String TAG = "ClashAlarmReceiver";
    private static final long WAKELOCK_TIMEOUT_MS = 10_000L;

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) {
            return;
        }

        PowerManager.WakeLock wakeLock = null;
        try {
            PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "ClashPlanner:AlarmFireWakeLock"
                );
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire(WAKELOCK_TIMEOUT_MS);
            }

            int id = intent.getIntExtra(ClashAlarmManager.EXTRA_ID, -1);
            if (id < 0) {
                return;
            }
            String title = intent.getStringExtra(ClashAlarmManager.EXTRA_TITLE);
            String body = intent.getStringExtra(ClashAlarmManager.EXTRA_BODY);
            long triggerAt = intent.getLongExtra(ClashAlarmManager.EXTRA_TRIGGER_AT, 0L);

            ClashAlarmManager.onAlarmFired(context, id, title, body, triggerAt);

            try {
                VillageAppWidget.updateAllWidgets(context.getApplicationContext());
            } catch (Exception widgetEx) {
                Log.w(TAG, "Widget refresh after alarm fire failed", widgetEx);
            }
        } catch (Exception e) {
            Log.e(TAG, "onReceive failed", e);
        } finally {
            if (wakeLock != null && wakeLock.isHeld()) {
                try {
                    wakeLock.release();
                } catch (Exception ignored) {}
            }
        }
    }
}
