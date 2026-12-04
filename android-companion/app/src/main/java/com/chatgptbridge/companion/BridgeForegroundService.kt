package com.chatgptbridge.companion

import android.app.ForegroundServiceStartNotAllowedException
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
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
    @Volatile var screenAvailable = false
    @Volatile var attachmentPickerActive = false
        private set
    private val mainHandler = Handler(Looper.getMainLooper())
    // Registered only while the companion activity is resumed.
    var activityScreenPolicy: (() -> Unit)? = null

    fun setScreenPreference(enabled: Boolean) {
        keepScreenOn = enabled
        prefs.edit().putBoolean("keepScreenOn", enabled).apply()
        notifyScreenPolicy()
    }

    fun setAttachmentPickerActive(active: Boolean) {
        attachmentPickerActive = active && running
        notifyScreenPolicy()
    }

    fun notifyScreenPolicy() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post(::notifyScreenPolicy)
            return
        }
        ChatGptAccessibilityService.instance?.refreshKeepScreenOn()
        activityScreenPolicy?.invoke()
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
    private var stopping = false
    private var foregroundStarted = false
    private var screenReceiverRegistered = false
    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            updateScreenAvailability(intent.action != Intent.ACTION_SCREEN_OFF && screenUnlocked())
        }
    }

    override fun onCreate() {
        super.onCreate()
        state = PhoneState.get(this)
        if (!promoteToForeground()) return
        foregroundStarted = true
        api = BridgePhoneApi(this, state)
        server = EmbeddedHttpServer(HttpRouter(state.auth, api))
        beacon = LanBeaconSender(Build.MODEL) {
            shouldBroadcastLan(
                state.running && state.screenAvailable,
                getSystemService(PowerManager::class.java).isInteractive,
                getSystemService(KeyguardManager::class.java).isKeyguardLocked,
            )
        }
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(screenReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        else registerReceiver(screenReceiver, filter)
        screenReceiverRegistered = true
        updateScreenAvailability(screenUnlocked())

        thread(name = "bridge-startup", isDaemon = true) {
            try {
                state.images.sweep()
                state.files.sweep()
                synchronized(lifecycleLock) {
                    if (closed || stopping) return@thread
                    server.start()
                    state.running = true
                    beacon.setActive(state.screenAvailable)
                }
                state.notifyScreenPolicy()
            } catch (_: Exception) {
                state.lastResult = "桥接启动失败，请检查端口 $HTTP_PORT 和应用权限"
                stopSelf()
            }
        }
    }

    private fun promoteToForeground(): Boolean = try {
        val notification = notification()
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        true
    } catch (_: SecurityException) {
        foregroundStartDenied()
    } catch (failure: IllegalStateException) {
        if (Build.VERSION.SDK_INT < 31 || failure !is ForegroundServiceStartNotAllowedException) throw failure
        foregroundStartDenied()
    }

    private fun foregroundStartDenied(): Boolean {
        state.lastResult = "系统阻止桥接在后台启动，请打开伴侣 App 手动启动，并检查应用省电设置"
        stopSelf()
        return false
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!foregroundStarted) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_STOP) {
            synchronized(lifecycleLock) {
                stopping = true
                state.running = false
                beacon.setActive(false)
            }
            state.setAttachmentPickerActive(false)
            stopSelf()
            return START_NOT_STICKY
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        if (screenReceiverRegistered) unregisterReceiver(screenReceiver)
        synchronized(lifecycleLock) {
            closed = true
            state.running = false
            state.screenAvailable = false
            if (::beacon.isInitialized) beacon.close()
            if (::api.isInitialized) api.close()
        }
        state.setAttachmentPickerActive(false)
        if (::server.isInitialized) server.close()
        if (foregroundStarted) stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    private fun updateScreenAvailability(available: Boolean) {
        synchronized(lifecycleLock) {
            state.screenAvailable = available
            beacon.setActive(state.running && available)
        }
        state.notifyScreenPolicy()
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
    }
}
