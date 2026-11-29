package com.chatgptbridge.companion

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import kotlin.concurrent.thread

internal class PhoneState private constructor(context: Context) {
    val auth = AuthManager(context)
    val images = TempImageStore(context)
    val files = TempFileStore(context)
    private val prefs = context.getSharedPreferences("bridge", Context.MODE_PRIVATE)
    @Volatile var keepScreenOn = prefs.getBoolean("keepScreenOn", false)
        private set
    @Volatile var running = false
    @Volatile var lastResult = "暂无"

    fun setScreenPreference(enabled: Boolean) {
        keepScreenOn = enabled
        prefs.edit().putBoolean("keepScreenOn", enabled).apply()
    }

    companion object {
        @Volatile private var instance: PhoneState? = null

        fun get(context: Context): PhoneState = instance ?: synchronized(this) {
            instance ?: PhoneState(context.applicationContext).also { instance = it }
        }
    }
}

class BridgeForegroundService : Service() {
    private lateinit var state: PhoneState
    private lateinit var api: BridgePhoneApi
    private lateinit var server: EmbeddedHttpServer
    private lateinit var beacon: LanBeaconSender
    private val lifecycleLock = Any()
    private var closed = false
    private var screenLock: PowerManager.WakeLock? = null

    override fun onCreate() {
        super.onCreate()
        state = PhoneState.get(this)
        val notification = notification()
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        api = BridgePhoneApi(this, state)
        server = EmbeddedHttpServer(HttpRouter(state.auth, api))
        beacon = LanBeaconSender(Build.MODEL)
        thread(name = "bridge-startup", isDaemon = true) {
            state.images.sweep()
            state.files.sweep()
            synchronized(lifecycleLock) {
                if (closed) return@thread
                try {
                    server.start()
                    beacon.start()
                    state.running = true
                } catch (_: Exception) {
                    state.lastResult = "服务启动失败，请检查端口 $HTTP_PORT 是否被占用"
                    stopSelf()
                }
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) stopSelf() else updateScreenLock()
        return START_NOT_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        synchronized(lifecycleLock) {
            closed = true
            state.running = false
            api.close()
            server.close()
            beacon.close()
        }
        releaseScreenLock()
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    @Suppress("DEPRECATION")
    private fun updateScreenLock() {
        if (!state.keepScreenOn) {
            releaseScreenLock()
        } else if (screenLock == null && screenUnlocked()) {
            val power = getSystemService(PowerManager::class.java)
            screenLock = power.newWakeLock(PowerManager.SCREEN_DIM_WAKE_LOCK, "${packageName}:bridge-keep-screen")
                .apply { setReferenceCounted(false); acquire() }
        }
    }

    private fun releaseScreenLock() {
        screenLock?.let { if (it.isHeld) it.release() }
        screenLock = null
    }

    private fun notification(): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "手机桥接服务", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE,
        )
        val stop = PendingIntent.getService(
            this, 1, Intent(this, BridgeForegroundService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("ChatGPT 手机桥接运行中")
            .setContentText("点击查看本机配对信息")
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, "停止", stop).build())
            .setOngoing(true)
            .build()
    }

    companion object {
        private const val CHANNEL = "phone_bridge"
        private const val NOTIFICATION_ID = 19765
        internal const val ACTION_STOP = "com.chatgptbridge.companion.STOP"
        internal const val ACTION_SCREEN_PREFERENCE = "com.chatgptbridge.companion.SCREEN_PREFERENCE"
    }
}
