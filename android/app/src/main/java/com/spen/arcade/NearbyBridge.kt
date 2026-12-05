package com.spen.arcade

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
        private const val SERVICE_ID = "com.spen.arcade.duel"
        const val RC_PERMISSIONS = 9101
        private const val MAX_MESSAGE = 4096
    }

    private val client by lazy { Nearby.getConnectionsClient(activity) }
    private var myName = "Игрок"
    @Volatile private var peer: String? = null
    private class Invitation(val name: String, val incoming: Boolean)
    private val invitations = HashMap<String, Invitation>()
    private var generation = 0
    private var lifecycle: ConnectionLifecycleCallback? = null
    private var startupPending = false
    private var deferredStart = false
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
        activity.runOnUiThread {
            if (lifecycle != null || wantStart) return@runOnUiThread
            myName = name.take(24).ifBlank { "Игрок" }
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
        if (lifecycle != null) return
        if (startupPending) {
            deferredStart = true
            return
        }
        val attempt = ++generation
        val callback = connectionCallbacks(attempt)
        lifecycle = callback
        startupPending = true
        try {
            client.startAdvertising(
                myName, SERVICE_ID, callback,
                AdvertisingOptions.Builder().setStrategy(Strategy.P2P_POINT_TO_POINT).build()
            ).addOnCompleteListener { task ->
                when {
                    !isCurrent(attempt) -> finishStartup(attempt)
                    task.isSuccessful -> startDiscovery(attempt)
                    else -> finishStartup(attempt, "объявление: ${task.exception?.message ?: "не запущено"}")
                }
            }
        } catch (e: Throwable) {
            finishStartup(attempt, "объявление: ${e.message}")
        }
    }

    private fun startDiscovery(attempt: Int) {
        try {
            client.startDiscovery(
                SERVICE_ID, discoveryCallbacks(attempt),
                DiscoveryOptions.Builder().setStrategy(Strategy.P2P_POINT_TO_POINT).build()
            ).addOnCompleteListener { task ->
                val error = if (task.isSuccessful) null else "поиск: ${task.exception?.message ?: "не запущен"}"
                finishStartup(attempt, error)
            }
        } catch (e: Throwable) {
            finishStartup(attempt, "поиск: ${e.message}")
        }
    }

    private fun finishStartup(attempt: Int, error: String? = null) {
        startupPending = false
        if (!isCurrent(attempt)) {
            // An SDK start can finish after stop; roll it back before any deferred retry.
            stopSearch()
            stopEndpoints()
            if (deferredStart) {
                deferredStart = false
                begin()
            }
        } else if (peer != null) {
            stopSearch()
        } else if (error != null) {
            retireAttempt()
            emit("error") { put("m", error) }
        }
    }

    private fun isCurrent(attempt: Int): Boolean = generation == attempt && lifecycle != null

    private fun stopSearch() {
        try { client.stopAdvertising() } catch (e: Throwable) { Log.w(TAG, "stop advertising: ${e.message}") }
        try { client.stopDiscovery() } catch (e: Throwable) { Log.w(TAG, "stop discovery: ${e.message}") }
    }

    private fun stopEndpoints() {
        try { client.stopAllEndpoints() } catch (e: Throwable) { Log.w(TAG, "disconnect: ${e.message}") }
    }

    private fun retireAttempt() {
        val hadSession = lifecycle != null
        ++generation
        lifecycle = null
        peer = null
        wantStart = false
        deferredStart = false
        invitations.clear()
        if (hadSession) {
            stopSearch()
            stopEndpoints()
        }
    }

    @JavascriptInterface
    fun stop() {
        activity.runOnUiThread {
            if (peer == null) retireAttempt()
        }
    }

    @JavascriptInterface
    fun invite(id: String) {
        activity.runOnUiThread {
            if (peer != null) return@runOnUiThread
            val callback = lifecycle ?: return@runOnUiThread
            val attempt = generation
            try {
                client.requestConnection(myName, id, callback)
                    .addOnFailureListener { rejectOutgoing(attempt, id) }
            } catch (e: Throwable) {
                rejectOutgoing(attempt, id)
            }
        }
    }

    private fun rejectOutgoing(attempt: Int, id: String) {
        // A crossed outgoing request can fail while the peer's incoming request survives.
        if (isCurrent(attempt) && peer != id && !invitations.containsKey(id)) {
            emit("rejected") { put("id", id) }
        }
    }

    @JavascriptInterface
    fun answer(id: String, accept: Boolean) {
        activity.runOnUiThread {
            if (lifecycle == null || peer != null) return@runOnUiThread
            val attempt = generation
            val invitation = invitations[id]
            if (invitation == null) {
                emit("rejected") { put("id", id) }
                return@runOnUiThread
            }
            try {
                val task = if (accept) client.acceptConnection(id, payloadCallbacks(attempt)) else client.rejectConnection(id)
                task.addOnFailureListener { failAnswer(attempt, id, invitation, it) }
            } catch (e: Throwable) {
                failAnswer(attempt, id, invitation, e)
            }
        }
    }

    private fun failAnswer(attempt: Int, id: String, invitation: Invitation, error: Throwable) {
        if (!isCurrent(attempt) || invitations[id] !== invitation) return
        invitations.remove(id)
        Log.w(TAG, "answer: ${error.message}")
        disconnectEndpoint(id)
        emit("rejected") { put("id", id) }
    }

    private fun disconnectEndpoint(id: String) {
        try { client.disconnectFromEndpoint(id) } catch (e: Throwable) { Log.w(TAG, "endpoint: ${e.message}") }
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
        activity.runOnUiThread { retireAttempt() }
    }

    private fun discoveryCallbacks(attempt: Int) = object : EndpointDiscoveryCallback() {
        override fun onEndpointFound(id: String, info: DiscoveredEndpointInfo) {
            if (!isCurrent(attempt) || peer != null) return
            emit("found") { put("id", id); put("name", info.endpointName) }
        }

        override fun onEndpointLost(id: String) {
            if (!isCurrent(attempt) || peer != null) return
            emit("lost") { put("id", id) }
        }
    }

    private fun connectionCallbacks(attempt: Int) = object : ConnectionLifecycleCallback() {
        override fun onConnectionInitiated(id: String, info: ConnectionInfo) {
            if (!isCurrent(attempt)) return
            if (peer != null) {
                if (peer != id) disconnectEndpoint(id)
                return
            }
            val invitation = Invitation(info.endpointName, info.isIncomingConnection)
            invitations[id] = invitation
            emit("invite") { put("id", id); put("name", invitation.name); put("incoming", invitation.incoming) }
        }

        override fun onConnectionResult(id: String, result: ConnectionResolution) {
            if (!isCurrent(attempt) || peer == id) return
            val invitation = invitations.remove(id)
            if (result.status.statusCode == ConnectionsStatusCodes.STATUS_OK) {
                if (invitation == null || peer != null) {
                    disconnectEndpoint(id)
                    return
                }
                peer = id
                invitations.clear()
                stopSearch()
                emit("connected") { put("id", id); put("name", invitation.name); put("host", !invitation.incoming) }
            } else if (peer == null) {
                emit("rejected") { put("id", id) }
            }
        }

        override fun onDisconnected(id: String) {
            if (!isCurrent(attempt)) return
            if (peer == id) {
                retireAttempt()
                emit("disconnected") { put("id", id) }
            } else if (invitations.remove(id) != null) {
                emit("rejected") { put("id", id) }
            }
        }
    }

    private fun payloadCallbacks(attempt: Int) = object : PayloadCallback() {
        override fun onPayloadReceived(id: String, payload: Payload) {
            if (!isCurrent(attempt) || peer != id) return
            val bytes = payload.asBytes() ?: return
            if (bytes.size > MAX_MESSAGE) return
            emit("msg") { put("d", String(bytes, Charsets.UTF_8)) }
        }

        override fun onPayloadTransferUpdate(id: String, update: PayloadTransferUpdate) = Unit
    }

    /** Событие в JS: объект с полем t и тем, что добавит fill. */
    private fun emit(type: String, fill: JSONObject.() -> Unit = {}) {
        val attempt = generation
        val json = JSONObject().apply { put("t", type); fill() }.toString()
        val literal = JSONObject.quote(json)
        webView.post {
            if (attempt != generation) return@post
            webView.evaluateJavascript(
                "window.__spen && window.__spen.onNearby && window.__spen.onNearby($literal);", null
            )
        }
    }
}
