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
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.provider.Settings
import android.view.ViewGroup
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
            text = "低亮度保持屏幕开启"
            isChecked = state.keepScreenOn
            setOnCheckedChangeListener { _, enabled ->
                state.setScreenPreference(enabled)
                if (state.running) startService(Intent(this@MainActivity, BridgeForegroundService::class.java)
                    .setAction(BridgeForegroundService.ACTION_SCREEN_PREFERENCE))
            }
        })
        panel.text("小米 HyperOS 若主动结束桥接，可在应用信息的省电设置中选择「无限制」，并在后台保留应用。自动操作需要手机已解锁。", 15, gap = 8)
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
        lastResult.text = "最近结果  ${state.lastResult}"
    }

    private fun wifiIpv4(): String? {
        val connectivity = getSystemService(ConnectivityManager::class.java)
        return connectivity.allNetworks.firstNotNullOfOrNull { network ->
            if (connectivity.getNetworkCapabilities(network)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) != true) {
                return@firstNotNullOfOrNull null
            }
            connectivity.getLinkProperties(network)?.linkAddresses?.firstOrNull { it.address is Inet4Address }?.address?.hostAddress
        }
    }

    private fun hotspotOrLanIpv4(): String? {
        val interfaces = runCatching { NetworkInterface.getNetworkInterfaces()?.toList().orEmpty() }.getOrDefault(emptyList())
        val candidates = interfaces
            .filter { it.isUp && !it.isLoopback && !it.isVirtual }
            .flatMap { iface ->
                val name = iface.name.orEmpty().lowercase()
                val priority = when {
                    name.startsWith("ap") || name.startsWith("swlan") || name.startsWith("softap") -> 0
                    name.startsWith("wlan") || name.startsWith("rndis") || name.startsWith("usb") -> 1
                    name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("tun") -> 9
                    else -> 2
                }
                iface.inetAddresses.toList()
                    .filterIsInstance<Inet4Address>()
                    .mapNotNull { addr -> addr.hostAddress?.takeIf { isPrivateIpv4(addr) }?.let { priority to it } }
            }
            .filter { it.first < 9 }
            .sortedBy { it.first }
        return candidates.firstOrNull()?.second
    }

    private fun isPrivateIpv4(address: Inet4Address): Boolean {
        val bytes = address.address
        val a = bytes[0].toInt() and 0xFF
        val b = bytes[1].toInt() and 0xFF
        return a == 10 || (a == 172 && b in 16..31) || (a == 192 && b == 168)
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
