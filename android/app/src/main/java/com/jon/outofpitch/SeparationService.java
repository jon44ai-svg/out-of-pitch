package com.jon.outofpitch;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import androidx.core.app.NotificationCompat;

import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Foreground service for native separation jobs (roadmap #2 slice 2):
 * keeps the process alive screen-off/background with a progress
 * notification + Cancel action. Type dataSync (long-running local
 * data processing); permissions FOREGROUND_SERVICE +
 * FOREGROUND_SERVICE_DATA_SYNC in the manifest. POST_NOTIFICATIONS is
 * requested at job start (Android 13+); without it the service still
 * runs, the notification is just not shown.
 *
 * The plugin owns the job thread; this service only displays state.
 * Cancel sets the job's shared AtomicBoolean, same flag the in-app
 * Cancel button uses.
 */
public class SeparationService extends Service {
    static final String ACTION_START = "com.jon.outofpitch.SEPARATION_START";
    static final String ACTION_CANCEL = "com.jon.outofpitch.SEPARATION_CANCEL";
    private static final String CHANNEL_ID = "separation";
    private static final int NOTIFICATION_ID = 4711;

    private static volatile SeparationService instance;
    private static volatile AtomicBoolean cancelFlag;
    private static volatile String title = "Separating";

    static void start(Context context, String jobTitle, AtomicBoolean cancelled) {
        title = jobTitle;
        cancelFlag = cancelled;
        Intent intent = new Intent(context, SeparationService.class)
                .setAction(ACTION_START);
        try {
            context.startForegroundService(intent);
        } catch (Throwable ignored) {
            // Background-start restriction etc.: job continues under the
            // wake lock; JS fallback covers a process kill.
        }
    }

    static void update(double fraction, String text) {
        SeparationService service = instance;
        if (service == null) return;
        NotificationManager manager = (NotificationManager)
                service.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) {
            manager.notify(NOTIFICATION_ID,
                    service.buildNotification(fraction, text));
        }
    }

    static void stop(Context context) {
        cancelFlag = null;
        SeparationService service = instance;
        if (service != null) {
            service.stopForeground(STOP_FOREGROUND_REMOVE);
            service.stopSelf();
        } else {
            context.stopService(new Intent(context, SeparationService.class));
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_CANCEL.equals(intent.getAction())) {
            AtomicBoolean flag = cancelFlag;
            if (flag != null) flag.set(true);
            return START_NOT_STICKY;
        }
        instance = this;
        try {
            createChannel();
            Notification notification = buildNotification(-1, title);
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Throwable ignored) {
            // FGS refusal (Android 15 dataSync limits, missing grant)
            // must never crash the app; job continues under wake lock.
            instance = null;
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        if (instance == this) instance = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void createChannel() {
        NotificationManager manager = (NotificationManager)
                getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null || manager.getNotificationChannel(CHANNEL_ID) != null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "Separation", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Stem separation progress");
        manager.createNotificationChannel(channel);
    }

    private Notification buildNotification(double fraction, String text) {
        Intent open = getPackageManager()
                .getLaunchIntentForPackage(getPackageName());
        PendingIntent openIntent = open == null ? null : PendingIntent.getActivity(
                this, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent cancelIntent = PendingIntent.getService(
                this, 1,
                new Intent(this, SeparationService.class).setAction(ACTION_CANCEL),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle(title)
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel,
                        "Cancel", cancelIntent);
        if (openIntent != null) builder.setContentIntent(openIntent);
        if (fraction >= 0) {
            builder.setProgress(1000, (int) Math.round(fraction * 1000), false);
        } else {
            builder.setProgress(0, 0, true);
        }
        return builder.build();
    }
}
