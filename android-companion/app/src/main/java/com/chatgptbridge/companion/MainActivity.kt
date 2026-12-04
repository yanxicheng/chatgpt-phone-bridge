package com.chatgptbridge.companion

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.os.PowerManager
import android.provider.Settings
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import java.net.Inet4Address
import java.net.NetworkInterface

class MainActivity : Activity() {
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var state: PhoneState
    private lateinit var endpoint: TextView
    private lateinit var serviceStatus: TextView
    private lateinit var serviceButton: Button
    private lateinit var token: TextView
    private lateinit var accessibility: TextView
    private lateinit var lastResult: TextView
    private lateinit var batteryStatus: TextView
    private val refresh = object : Runnable {
        override fun run() {
            refreshScreen()
            handler.postDelayed(this, 1_000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        state = PhoneState.get(this)
        val panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(28), dp(24), dp(28))
        }
        setContentView(ScrollView(this).apply { addView(panel) })
        panel.text("ChatGPT 手机桥接", 27, bold = true, gap = 0)
        serviceStatus = panel.text("", 17)
        endpoint = panel.text("", 16, gap = 8)
        serviceButton = panel.button("启动桥接") {
            val intent = Intent(this, BridgeForegroundService::class.java)
            if (state.running) stopService(intent) else startBridge(intent)
            refreshScreen()
        }
        panel.text("配对令牌", 18, bold = true, gap = 20)
        token = panel.text("", 15, gap = 6).apply { typeface = Typeface.MONOSPACE }
        panel.button("复制令牌") { copyToken() }
        panel.button("重新生成令牌") {
            state.auth.regenerate()
            refreshScreen()
            Toast.makeText(this, "令牌已更新，请在电脑端重新配对", Toast.LENGTH_SHORT).show()
        }

        accessibility = panel.text("", 18, bold = true, gap = 20)
        panel.button("打开无障碍设置") { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
        panel.text("小米 HyperOS 若提示无障碍受限，请在系统「应用管理 → ChatGPT 手机桥接」中选择「允许受限设置」，再返回开启无障碍。", 15, gap = 8)
        panel.addView(CheckBox(this).apply {
            text = "桥接运行时，伴侣或 ChatGPT 在前台则保持亮屏"
            isChecked = state.keepScreenOn
            setOnCheckedChangeListener { _, enabled ->
                state.setScreenPreference(enabled)
            }
        })
        batteryStatus = panel.text("", 15, gap = 8)
        panel.button("应用信息（省电策略、自启动）") { openBatterySettings(appInfoIntent()) }
        panel.button("系统电池优化设置") { openBatterySettings(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
        lastResult = panel.text("", 16, gap = 20)
    }

    override fun onStart() {
        super.onStart()
        handler.post(refresh)
    }

    override fun onStop() {
        handler.removeCallbacks(refresh)
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        state.activityScreenPolicy = ::applyScreenPreference
        applyScreenPreference()
        refreshScreen()
    }

    override fun onPause() {
        state.activityScreenPolicy = null
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        super.onPause()
    }

    private fun applyScreenPreference() {
        val flag = WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
        if (state.running && state.keepScreenOn && state.screenAvailable && screenUnlocked()) {
            window.addFlags(flag)
        } else {
            window.clearFlags(flag)
        }
    }

    private fun appInfoIntent(): Intent =
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null))

    private fun openBatterySettings(intent: Intent) {
        if (runCatching { startActivity(intent) }.isFailure &&
            runCatching { startActivity(appInfoIntent()) }.isFailure) {
            Toast.makeText(this, "无法打开系统设置", Toast.LENGTH_SHORT).show()
        }
    }

    private fun startBridge(intent: Intent) {
        startForegroundService(intent)
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        } else if (Build.VERSION.SDK_INT <= 28 &&
            checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE), 2)
        }
    }

    private fun refreshScreen() {
        serviceStatus.text = if (state.running) "服务运行中" else "服务已停止"
        serviceButton.text = if (state.running) "停止桥接" else "启动桥接"
        val address = wifiIpv4()
        val hotspot = if (address == null) hotspotOrLanIpv4() else null
        endpoint.text = when {
            address != null -> "Wi-Fi $address:$HTTP_PORT"
            hotspot != null -> "热点/局域网 $hotspot:$HTTP_PORT"
            else -> "未取得局域网 IPv4 地址"
        }
        token.text = state.auth.token
        accessibility.text = if (ChatGptAccessibilityService.instance == null) "无障碍未启用" else "无障碍已启用"
        val ignoringBattery = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        batteryStatus.text = if (ignoringBattery) {
            "电池优化：已设为无限制"
        } else {
            "电池优化：受限（建议在「应用信息 → 省电策略」改为无限制，并开启自启动与多任务加锁）"
        }
        lastResult.text = "最近结果  ${state.lastResult}"
    }

    private fun wifiIpv4(): String? {
        val connectivity = getSystemService(ConnectivityManager::class.java)
        val candidates = connectivity.allNetworks.asSequence().mapNotNull { network ->
            val caps = connectivity.getNetworkCapabilities(network) ?: return@mapNotNull null
            WifiIpv4Candidate(
                hasWifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI),
                hasVpn = caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN),
                addresses = sequence {
                    val links = connectivity.getLinkProperties(network)?.linkAddresses.orEmpty()
                    yieldAll(links.asSequence().map { it.address })
                },
            )
        }
        return selectWifiIpv4(candidates)
    }

    private fun hotspotOrLanIpv4(): String? {
        val interfaces = runCatching { NetworkInterface.getNetworkInterfaces()?.toList().orEmpty() }
            .getOrDefault(emptyList())
        val addresses = interfaces.asSequence().flatMap { iface ->
            val priority = iface.lanPriority() ?: return@flatMap emptySequence()
            iface.inetAddresses.toList().asSequence()
                .filterIsInstance<Inet4Address>()
                .map { priority to it }
        }
        return selectLanIpv4(addresses)
    }

    private fun copyToken() {
        val clip = ClipData.newPlainText("ChatGPT 手机桥接令牌", state.auth.token)
        clip.description.extras = PersistableBundle().apply {
            putBoolean(if (Build.VERSION.SDK_INT >= 33) ClipDescription.EXTRA_IS_SENSITIVE else "android.content.extra.IS_SENSITIVE", true)
        }
        getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
        Toast.makeText(this, "已复制令牌", Toast.LENGTH_SHORT).show()
    }

    private fun LinearLayout.text(value: String, size: Int, bold: Boolean = false, gap: Int = 12): TextView =
        TextView(this@MainActivity).also {
            it.text = value
            it.textSize = size.toFloat()
            if (bold) it.setTypeface(it.typeface, Typeface.BOLD)
            addView(it, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                .apply { topMargin = dp(gap) })
        }

    private fun LinearLayout.button(label: String, action: () -> Unit): Button = Button(this@MainActivity).also {
        it.text = label
        it.isAllCaps = false
        it.setOnClickListener { action() }
        addView(it)
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density + 0.5f).toInt()
}
