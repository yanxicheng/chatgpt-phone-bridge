package com.chatgptbridge.companion

import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface

private val excludedLanPrefixes = listOf(
    "rmnet", "ccmni", "tun", "tap", "ppp", "wg", "tailscale", "utun", "veth", "dummy", "docker",
)
private val hotspotPrefixes = listOf("ap", "swlan", "softap")
private val preferredLanPrefixes = listOf("wlan", "rndis", "usb")

internal data class WifiIpv4Candidate(
    val hasWifi: Boolean,
    val hasVpn: Boolean,
    val addresses: Sequence<InetAddress>,
)

internal fun selectWifiIpv4(networks: Sequence<WifiIpv4Candidate>): String? {
    val addresses = networks
        .filter { it.hasWifi && !it.hasVpn }
        .flatMap { it.addresses }
        .filterIsInstance<Inet4Address>()
    var fallback: Inet4Address? = null
    for (address in addresses) {
        if (address.isPrivateIpv4()) return address.hostAddress
        if (fallback == null) fallback = address
    }
    return fallback?.hostAddress
}

internal fun lanInterfacePriority(name: String, up: Boolean, loopback: Boolean, virtual: Boolean): Int? {
    if (!up || loopback || virtual || name.isBlank()) return null
    val lowerName = name.lowercase()
    return when {
        excludedLanPrefixes.any { lowerName.startsWith(it) } -> null
        hotspotPrefixes.any { lowerName.startsWith(it) } -> 0
        preferredLanPrefixes.any { lowerName.startsWith(it) } -> 1
        else -> 2
    }
}

internal fun NetworkInterface.lanPriority(): Int? = lanInterfacePriority(name.orEmpty(), isUp, isLoopback, isVirtual)

internal fun selectLanIpv4(addresses: Sequence<Pair<Int, Inet4Address>>): String? = addresses
    .filter { (_, address) -> address.isPrivateIpv4() }
    .minByOrNull { (priority, _) -> priority }
    ?.second?.hostAddress

private fun Inet4Address.isPrivateIpv4(): Boolean {
    val bytes = address
    val a = bytes[0].toInt() and 0xFF
    val b = bytes[1].toInt() and 0xFF
    return a == 10 || (a == 172 && b in 16..31) || (a == 192 && b == 168)
}
