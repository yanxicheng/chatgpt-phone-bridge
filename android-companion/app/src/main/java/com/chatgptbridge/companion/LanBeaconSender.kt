package com.chatgptbridge.companion

import com.google.gson.JsonObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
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
        val addresses = linkedSetOf(InetAddress.getByName("255.255.255.255"))
        NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()
            .filter { it.isUp && !it.isLoopback && !it.isVirtual }
            .flatMap { it.interfaceAddresses }
            .mapNotNull { it.broadcast as? Inet4Address }
            .forEach(addresses::add)
        DatagramSocket().use { socket ->
            socket.broadcast = true
            for (address in addresses) {
                runCatching { socket.send(DatagramPacket(packet, packet.size, address, BEACON_PORT)) }
            }
        }
    }

    override fun close() {
        executor.shutdownNow()
    }
}
