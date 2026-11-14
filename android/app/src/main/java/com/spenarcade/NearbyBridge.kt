package com.spenarcade

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import com.google.android.gms.nearby.Nearby
import com.google.android.gms.nearby.connection.AdvertisingOptions
import com.google.android.gms.nearby.connection.ConnectionInfo
import com.google.android.gms.nearby.connection.ConnectionLifecycleCallback
import com.google.android.gms.nearby.connection.ConnectionResolution
import com.google.android.gms.nearby.connection.ConnectionsStatusCodes
import com.google.android.gms.nearby.connection.DiscoveredEndpointInfo
import com.google.android.gms.nearby.connection.DiscoveryOptions
import com.google.android.gms.nearby.connection.EndpointDiscoveryCallback
import com.google.android.gms.nearby.connection.Payload
import com.google.android.gms.nearby.connection.PayloadCallback
import com.google.android.gms.nearby.connection.PayloadTransferUpdate
import com.google.android.gms.nearby.connection.Strategy
import org.json.JSONObject

/**
 * Игра вдвоём: поиск телефонов рядом и соединение по приглашению.
 * Виден из JS как window.NearbyNative; события уходят в window.__spen.onNearby.
 *
 * Nearby Connections сам выбирает транспорт (Bluetooth, BLE, Wi-Fi) и не
 * требует интернета. Каждое устройство одновременно объявляет себя и ищет
 * других, поэтому пригласить может любой из двух игроков.
 */
class NearbyBridge(
    private val activity: Activity,
    private val webView: WebView
) {
    companion object {
        private const val TAG = "NearbyBridge"
        private const val SERVICE_ID = "com.spenarcade.duel"
        const val RC_PERMISSIONS = 9101
        private const val MAX_MESSAGE = 4096
    }

    private val client by lazy { Nearby.getConnectionsClient(activity) }
    private var myName = "Игрок"
    private var peer: String? = null
    private val names = HashMap<String, String>()
    private var wantStart = false

    private fun permissions(): Array<String> = when {
        // Геолокация нужна Nearby на всех версиях Android, не только на старых.
        Build.VERSION.SDK_INT >= 33 -> arrayOf(
            Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_ADVERTISE,
            Manifest.permission.BLUETOOTH_CONNECT, Manifest.permission.NEARBY_WIFI_DEVICES,
            Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION
        )
        Build.VERSION.SDK_INT >= 31 -> arrayOf(
            Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_ADVERTISE,
            Manifest.permission.BLUETOOTH_CONNECT,
            Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION
        )
        else -> arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION)
    }

    @JavascriptInterface
    fun start(name: String) {
        myName = name.take(24).ifBlank { "Игрок" }
        activity.runOnUiThread {
            val missing = permissions().filter {
                activity.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED
            }
            if (missing.isEmpty() || missing == listOf(Manifest.permission.ACCESS_FINE_LOCATION)) begin()
            else {
                wantStart = true
                activity.requestPermissions(missing.toTypedArray(), RC_PERMISSIONS)
            }
        }
    }

    /** Ответ на запрос разрешений — из MainActivity. */
    fun onPermissions(granted: Boolean) {
        if (!wantStart) return
        wantStart = false
        // Точную геолокацию пользователь может не дать — хватит и приблизительной.
        val coarse = activity.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        if (granted || coarse) begin() else emit("error") { put("m", "нет разрешения на поиск устройств рядом") }
    }

    private fun begin() {
        try {
            client.startAdvertising(
                myName, SERVICE_ID, lifecycle,
                AdvertisingOptions.Builder().setStrategy(Strategy.P2P_POINT_TO_POINT).build()
            ).addOnFailureListener { e -> emit("error") { put("m", "объявление: ${e.message}") } }
            client.startDiscovery(
                SERVICE_ID, discovery,
                DiscoveryOptions.Builder().setStrategy(Strategy.P2P_POINT_TO_POINT).build()
            ).addOnFailureListener { e -> emit("error") { put("m", "поиск: ${e.message}") } }
        } catch (e: Throwable) {
            emit("error") { put("m", e.message ?: "nearby") }
        }
    }

    @JavascriptInterface
    fun stop() {
        activity.runOnUiThread {
            try { client.stopAdvertising(); client.stopDiscovery() } catch (e: Throwable) { Log.w(TAG, "stop: ${e.message}") }
        }
    }

    @JavascriptInterface
    fun invite(id: String) {
        activity.runOnUiThread {
            try {
                client.requestConnection(myName, id, lifecycle)
                    .addOnFailureListener { emit("rejected") { put("id", id) } }
            } catch (e: Throwable) {
                emit("rejected") { put("id", id) }
            }
        }
    }

    @JavascriptInterface
    fun answer(id: String, accept: Boolean) {
        activity.runOnUiThread {
            try {
                if (accept) client.acceptConnection(id, payloads) else client.rejectConnection(id)
            } catch (e: Throwable) {
                Log.w(TAG, "answer: ${e.message}")
            }
        }
    }

    @JavascriptInterface
    fun send(text: String) {
        val to = peer ?: return
        val bytes = text.toByteArray(Charsets.UTF_8)
        if (bytes.size > MAX_MESSAGE) return
        try { client.sendPayload(to, Payload.fromBytes(bytes)) } catch (e: Throwable) { Log.w(TAG, "send: ${e.message}") }
    }

    @JavascriptInterface
    fun disconnect() {
        activity.runOnUiThread {
            try { client.stopAllEndpoints() } catch (e: Throwable) { Log.w(TAG, "disconnect: ${e.message}") }
            peer = null
        }
    }

    private val discovery = object : EndpointDiscoveryCallback() {
        override fun onEndpointFound(id: String, info: DiscoveredEndpointInfo) {
            names[id] = info.endpointName
            emit("found") { put("id", id); put("name", info.endpointName) }
        }

        override fun onEndpointLost(id: String) {
            emit("lost") { put("id", id) }
        }
    }

    private val lifecycle = object : ConnectionLifecycleCallback() {
        override fun onConnectionInitiated(id: String, info: ConnectionInfo) {
            names[id] = info.endpointName
            // Обе стороны должны подтвердить: JS покажет вопрос или примет сам,
            // если приглашение исходило от нас.
            emit("invite") { put("id", id); put("name", info.endpointName) }
        }

        override fun onConnectionResult(id: String, result: ConnectionResolution) {
            if (result.status.statusCode == ConnectionsStatusCodes.STATUS_OK) {
                peer = id
                try { client.stopAdvertising(); client.stopDiscovery() } catch (e: Throwable) { Log.w(TAG, "${e.message}") }
                emit("connected") { put("id", id); put("name", names[id] ?: "") }
            } else {
                emit("rejected") { put("id", id) }
            }
        }

        override fun onDisconnected(id: String) {
            peer = null
            emit("disconnected") { put("id", id) }
        }
    }

    private val payloads = object : PayloadCallback() {
        override fun onPayloadReceived(id: String, payload: Payload) {
            val bytes = payload.asBytes() ?: return
            if (bytes.size > MAX_MESSAGE) return
            emit("msg") { put("d", String(bytes, Charsets.UTF_8)) }
        }

        override fun onPayloadTransferUpdate(id: String, update: PayloadTransferUpdate) = Unit
    }

    /** Событие в JS: объект с полем t и тем, что добавит fill. */
    private fun emit(type: String, fill: JSONObject.() -> Unit = {}) {
        val json = JSONObject().apply { put("t", type); fill() }.toString()
        val literal = JSONObject.quote(json)
        webView.post {
            webView.evaluateJavascript(
                "window.__spen && window.__spen.onNearby && window.__spen.onNearby($literal);", null
            )
        }
    }
}
