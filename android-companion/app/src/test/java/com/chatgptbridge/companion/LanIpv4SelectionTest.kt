package com.chatgptbridge.companion

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.net.Inet4Address
import java.net.InetAddress

class LanIpv4SelectionTest {
    @Test
    fun wifiSkipsVpnEvenWhenItAlsoAdvertisesWifi() {
        val networks = sequenceOf(
            WifiIpv4Candidate(true, true, sequenceOf(ipv4("172.19.0.1"))),
            WifiIpv4Candidate(true, false, sequenceOf(ipv4("10.196.178.55"))),
        )
        assertEquals("10.196.178.55", selectWifiIpv4(networks))
    }

    @Test
    fun wifiReturnsNullWhenOnlyVpnIsPresent() {
        val vpn = WifiIpv4Candidate(true, true, sequenceOf(ipv4("172.19.0.1")))
        assertNull(selectWifiIpv4(sequenceOf(vpn)))
    }

    @Test
    fun wifiPrefersPrivateIpv4AndKeepsPublicIpv4AsFallback() {
        val ipv6 = InetAddress.getByAddress(ByteArray(16).apply { this[0] = 0x20 })
        val publicIpv4 = ipv4("203.0.113.10")
        val wifi = WifiIpv4Candidate(true, false, sequenceOf(ipv6, publicIpv4, ipv4("192.168.1.55")))
        assertEquals("192.168.1.55", selectWifiIpv4(sequenceOf(wifi)))
        assertEquals("203.0.113.10", selectWifiIpv4(sequenceOf(wifi.copy(addresses = sequenceOf(ipv6, publicIpv4)))))
    }

    @Test
    fun hotspotTakesPriorityOverWifiAndOtherLanInterfaces() {
        for (hotspot in listOf("swlan0", "ap0", "softap0")) {
            assertEquals("192.168.43.1", selectLan(
                "eth0" to "192.168.1.10",
                "wlan0" to "10.196.178.55",
                hotspot to "192.168.43.1",
            ))
        }
        assertEquals("10.196.178.55", selectLan("eth0" to "192.168.1.10", "wlan0" to "10.196.178.55"))
        assertEquals("192.168.1.10", selectLan("eth0" to "192.168.1.10"))
    }

    @Test
    fun lanRejectsVpnVirtualAndCellularInterfacesEvenWithPrivateAddresses() {
        val excluded = listOf("tun0", "tap0", "ppp0", "wg0", "tailscale0", "utun0", "veth0", "dummy0",
            "docker0", "rmnet_data0", "ccmni0")
        assertNull(selectLan(*excluded.map { it to "172.19.0.1" }.toTypedArray()))
        assertNull(lanInterfacePriority("wlan0", up = false, loopback = false, virtual = false))
        assertNull(lanInterfacePriority("wlan0", up = true, loopback = true, virtual = false))
        assertNull(lanInterfacePriority("wlan0", up = true, loopback = false, virtual = true))
        assertNull(selectLan("wlan0" to "203.0.113.10"))
    }

    private fun selectLan(vararg interfaces: Pair<String, String>): String? = selectLanIpv4(
        interfaces.asSequence().mapNotNull { (name, address) ->
            lanInterfacePriority(name, up = true, loopback = false, virtual = false)?.let { it to ipv4(address) }
        },
    )

    private fun ipv4(value: String): Inet4Address =
        InetAddress.getByAddress(value.split('.').map { it.toInt().toByte() }.toByteArray()) as Inet4Address
}
