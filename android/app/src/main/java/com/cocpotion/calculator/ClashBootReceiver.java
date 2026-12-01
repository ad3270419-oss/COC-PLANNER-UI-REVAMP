package com.cocpotion.calculator;

import android.app.AlarmManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/**
 * Layer 5 native recovery receiver: re-arms all persisted future alarms (and delivers
 * overdue <=24h alerts) from Device-Protected SharedPreferences without needing JS.
 */
public class ClashBootReceiver extends BroadcastReceiver {
    private static final String ACTION_QUICKBOOT_POWERON =
        "android.intent.action.QUICKBOOT_POWERON";
    private static final String ACTION_HTC_QUICKBOOT_POWERON =
        "com.htc.intent.action.QUICKBOOT_POWERON";
    private static final String ACTION_EXACT_ALARM_PERMISSION_CHANGED =
        "android.app.action.SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) {
            return;
        }
        String action = intent.getAction();
        if (action == null) {
            return;
        }

        String reason = null;
        if (Intent.ACTION_BOOT_COMPLETED.equals(action)) {
            reason = "boot";
        } else if (Intent.ACTION_LOCKED_BOOT_COMPLETED.equals(action)) {
            reason = "locked_boot";
        } else if (
            ACTION_QUICKBOOT_POWERON.equals(action) || ACTION_HTC_QUICKBOOT_POWERON.equals(action)
        ) {
            reason = "quickboot";
        } else if (Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            reason = "package_replaced";
        } else if (Intent.ACTION_TIME_CHANGED.equals(action)) {
            reason = "time_changed";
        } else if (Intent.ACTION_TIMEZONE_CHANGED.equals(action)) {
            reason = "timezone_changed";
        } else if (
            ACTION_EXACT_ALARM_PERMISSION_CHANGED.equals(action)
                || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                    && AlarmManager.ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED.equals(
                        action
                    ))
        ) {
            reason = "exact_alarm_permission";
        }

        if (reason != null) {
            ClashAlarmManager.rearmAll(context, reason);
        }
    }
}
