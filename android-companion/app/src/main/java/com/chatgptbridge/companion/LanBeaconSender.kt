package com.chatgptbridge.companion

import com.google.gson.JsonObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

internal class LanBeaconSender(deviceModel: String) : AutoCloseable {
    private val executor = Executors.newSingleThreadScheduledExecutor { work ->
        Thread(work, "bridge-lan-beacon").apply { isDaemon = true }
    }
    private val packet = bridgeJson.toJson(JsonObject().apply {
        addProperty("service", BRIDGE_NAME)
        addProperty("version", 1)
        addProperty("port", HTTP_PORT)
        addProperty("deviceModel", deviceModel)
        addProperty("instanceId", UUID.randomUUID().toString())
    }).toByteArray(Charsets.UTF_8)

    fun start() {
        executor.scheduleWithFixedDelay({ runCatching(::broadcast) }, 0, 3, TimeUnit.SECONDS)
    }

    private fun broadcast() {
        val limitedBroadcast = InetAddress.getByName("255.255.255.255")
        val interfaces = NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()
        for (iface in interfaces) {
            if (iface.lanPriority() == null) continue
            for (link in iface.interfaceAddresses) {
                val source = link.address as? Inet4Address ?: continue
                val destinations = setOfNotNull(link.broadcast, limitedBroadcast)
                runCatching {
                    DatagramSocket(InetSocketAddress(source, 0)).use { socket ->
                        socket.broadcast = true
                        for (address in destinations) {
                            runCatching { socket.send(DatagramPacket(packet, packet.size, address, BEACON_PORT)) }
                        }
                    }
                }
            }
        }
    }

    override fun close() {
        executor.shutdownNow()
    }
}
