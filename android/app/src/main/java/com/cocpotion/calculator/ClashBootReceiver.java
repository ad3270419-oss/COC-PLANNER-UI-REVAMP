package com.cocpotion.calculator;

import android.app.AlarmManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Log;

/**
 * Re-arms all persisted Clash Planner alarms from Device-Protected storage after
 * device reboot, Direct Boot, app update, clock/timezone changes, or exact-alarm grant.
 */
public class ClashBootReceiver extends BroadcastReceiver {
    private static final String TAG = "ClashBootReceiver";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) {
            return;
        }
        String action = intent.getAction();
        if (action == null) {
            return;
        }

        boolean shouldRearm =
            Intent.ACTION_BOOT_COMPLETED.equals(action)
                || Intent.ACTION_LOCKED_BOOT_COMPLETED.equals(action)
                || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)
                || Intent.ACTION_TIME_CHANGED.equals(action)
                || Intent.ACTION_TIMEZONE_CHANGED.equals(action)
                || "android.intent.action.QUICKBOOT_POWERON".equals(action)
                || "com.htc.intent.action.QUICKBOOT_POWERON".equals(action);

        if (!shouldRearm && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            shouldRearm = AlarmManager.ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED.equals(action);
        }

        if (shouldRearm) {
            try {
                ClashAlarmManager.rearmAllFromStore(context.getApplicationContext(), action);
            } catch (Exception e) {
                Log.e(TAG, "rearmAllFromStore failed for action=" + action, e);
            }
        }
    }
}
