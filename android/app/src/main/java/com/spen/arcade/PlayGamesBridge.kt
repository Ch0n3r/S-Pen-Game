package com.spen.arcade

import android.app.Activity
import android.util.JsonReader
import android.util.JsonToken
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import com.google.android.gms.games.PlayGames
import com.google.android.gms.games.SnapshotsClient
import com.google.android.gms.games.snapshot.Snapshot
import com.google.android.gms.games.snapshot.SnapshotMetadataChange
import java.io.IOException
import java.io.StringReader
import org.json.JSONObject

/**
 * Достижения и облачный прогресс текущего проекта Google Play Игр.
 * Виден из JS как window.PlayGamesNative.
 */
class PlayGamesBridge(
    private val activity: Activity,
    private val webView: WebView
) {
    companion object {
        private const val TAG = "PlayGamesBridge"
        private const val SNAPSHOT = "progress"
        private const val RC_ACHIEVEMENTS = 9004
        private const val MAX_SAVE_BYTES = 200_000
        // Все девять ключей с запятыми занимают 121 символ.
        private const val MAX_ACHIEVEMENT_KEYS_LENGTH = 128
    }

    private val enabled = App.playGamesConfigured(activity)
    private val leaderboardIds: Map<String, String> = if (enabled) {
        val resources = activity.resources
        val packageName = activity.packageName
        buildMap(11) {
            for (slug in arrayOf(
                "sky", "race", "hunt", "runes", "maze", "blocks",
                "lander", "shoal", "echo", "inlay", "regatta",
            )) {
                val resource = resources.getIdentifier("leaderboard_$slug", "string", packageName)
                if (resource == 0) continue
                val id = resources.getString(resource).trim()
                if (id.isNotEmpty() && !id.startsWith("REPLACE_")) put(slug, id)
            }
        }
    } else {
        emptyMap()
    }
    private val achievementIds: Map<String, String> = if (enabled) {
        val resources = activity.resources
        val packageName = activity.packageName
        buildMap(9) {
            for (slug in arrayOf(
                "first_score", "three_modes", "arcade_tour",
                "first_delivery", "first_buoy", "nursery_keeper",
                "quiet_current", "ink_and_wind", "workshop_passport",
            )) {
                val resource = resources.getIdentifier("achievement_$slug", "string", packageName)
                if (resource == 0) continue
                val id = resources.getString(resource).trim()
                if (id.isNotEmpty()) put(slug, id)
            }
        }
    } else {
        emptyMap()
    }

    // Состояние меняется в UI-потоке; signedIn также читается из JS-моста.
    @Volatile private var signedIn = false
    private var authInFlight = false
    private var showAchievementsAfterAuth = false
    private var achievementsIntentInFlight = false
    private val pendingAchievements = mutableSetOf<String>()
    private val pendingScores = mutableMapOf<String, Long>()
    private var pendingLeaderboardGame: String? = null
    private var pendingLeaderboardRequestId = 0
    private var leaderboardInFlight = false
    private val startedAchievements = mutableSetOf<String>() // В процессе или уже открыты.

    private enum class SnapshotOperation { RESTORE, SAVE }

    private class SaveRequest(val id: Int, val bytes: ByteArray)

    private var snapshotOperation: SnapshotOperation? = null
    private var restoreRequested = false
    private var pendingSave: SaveRequest? = null

    private val active: Boolean
        get() = !activity.isFinishing && !activity.isDestroyed

    /** Вызывается из onCreate: тихо проверяем, вошёл ли игрок. */
    fun start() {
        if (enabled) authenticate(interactive = false)
    }

    @JavascriptInterface
    fun isAvailable(): Boolean = enabled

    @JavascriptInterface
    fun hasAchievements(): Boolean = achievementIds.isNotEmpty()

    /** true — запрошено окно достижений (возможно, после входа). */
    @JavascriptInterface
    fun showAchievements(): Boolean {
        if (achievementIds.isEmpty()) return false
        activity.runOnUiThread {
            if (!active) return@runOnUiThread
            if (signedIn) {
                openAchievements()
            } else {
                showAchievementsAfterAuth = true
                authenticate(interactive = true)
            }
        }
        return true
    }

    private fun authenticate(interactive: Boolean) {
        if (signedIn || authInFlight || !active) return
        authInFlight = true
        val operation = if (interactive) "signIn" else "isAuthenticated"
        try {
            val client = PlayGames.getGamesSignInClient(activity)
            val authentication = if (interactive) client.signIn() else client.isAuthenticated
            authentication.addOnCompleteListener { task ->
                val authenticated = task.isSuccessful && task.result.isAuthenticated
                if (!task.isSuccessful || (interactive && !authenticated)) {
                    Log.w(TAG, "$operation failed", task.exception)
                }
                finishAuthentication(interactive, authenticated)
            }
        } catch (e: Exception) {
            Log.w(TAG, "$operation failed", e)
            finishAuthentication(interactive, authenticated = false)
        }
    }

    private fun finishAuthentication(interactive: Boolean, authenticated: Boolean) {
        authInFlight = false
        signedIn = authenticated
        if (!active) return
        if (authenticated) {
            flushAchievements()
            flushScores()
            flushProgress()
            val game = pendingLeaderboardGame
            val requestId = pendingLeaderboardRequestId
            if (game != null && requestId > 0) {
                pendingLeaderboardGame = null
                pendingLeaderboardRequestId = 0
                loadLeaderboard(game, requestId)
            }
            if (showAchievementsAfterAuth) {
                showAchievementsAfterAuth = false
                openAchievements()
            }
        } else if (interactive) {
            showAchievementsAfterAuth = false
            if (pendingLeaderboardRequestId > 0) {
                val requestId = pendingLeaderboardRequestId
                pendingLeaderboardGame = null
                pendingLeaderboardRequestId = 0
                deliverLeaderboard(requestId, JSONObject().put("ok", false).put("error", "auth"))
            }
        } else if (showAchievementsAfterAuth) {
            // Нажатие могло прийти во время тихой проверки. Вход — только по этому нажатию.
            authenticate(interactive = true)
        }
    }

    private fun openAchievements() {
        if (achievementsIntentInFlight) return
        achievementsIntentInFlight = true
        try {
            PlayGames.getAchievementsClient(activity).achievementsIntent.addOnCompleteListener { task ->
                achievementsIntentInFlight = false
                if (!task.isSuccessful) {
                    Log.w(TAG, "achievements intent failed", task.exception)
                } else if (active) {
                    guarded("showAchievements") {
                        activity.startActivityForResult(task.result, RC_ACHIEVEMENTS)
                    }
                }
            }
        } catch (e: Exception) {
            achievementsIntentInFlight = false
            Log.w(TAG, "achievements intent failed", e)
        }
    }

    @JavascriptInterface
    fun unlockAchievements(keys: String) {
        if (achievementIds.isEmpty() || keys.isEmpty() || keys.length > MAX_ACHIEVEMENT_KEYS_LENGTH) return
        activity.runOnUiThread {
            if (!active) return@runOnUiThread
            for (key in keys.splitToSequence(',')) {
                val id = achievementIds[key] ?: continue
                if (id !in startedAchievements) pendingAchievements.add(id)
            }
            flushAchievements()
        }
    }

    private fun flushAchievements() {
        if (!signedIn || pendingAchievements.isEmpty()) return
        val client = try {
            PlayGames.getAchievementsClient(activity)
        } catch (e: Exception) {
            Log.w(TAG, "get achievements client failed", e)
            return
        }
        val pending = pendingAchievements.iterator()
        while (pending.hasNext()) {
            val id = pending.next()
            pending.remove()
            startedAchievements.add(id)
            try {
                client.unlockImmediate(id).addOnCompleteListener { task ->
                    if (!task.isSuccessful) {
                        startedAchievements.remove(id)
                        Log.w(TAG, "unlock achievement failed", task.exception)
                    }
                }
            } catch (e: Exception) {
                startedAchievements.remove(id)
                Log.w(TAG, "unlock achievement failed", e)
            }
        }
    }

    @JavascriptInterface
    fun hasLeaderboards(): Boolean = leaderboardIds.isNotEmpty()

    @JavascriptInterface
    fun submitScore(game: String, score: Long) {
        if (score <= 0 || game !in leaderboardIds) return
        activity.runOnUiThread {
            if (!active) return@runOnUiThread
            val prev = pendingScores[game]
            if (prev == null || score > prev) pendingScores[game] = score
            flushScores()
        }
    }

    private fun flushScores() {
        if (!signedIn || pendingScores.isEmpty()) return
        val client = try {
            PlayGames.getLeaderboardsClient(activity)
        } catch (e: Exception) {
            Log.w(TAG, "get leaderboards client failed", e)
            return
        }
        val pending = pendingScores.entries.iterator()
        while (pending.hasNext()) {
            val (game, score) = pending.next()
            val id = leaderboardIds[game] ?: continue
            try {
                client.submitScore(id, score)
                pending.remove()
            } catch (e: Exception) {
                Log.w(TAG, "submit score failed", e)
            }
        }
    }

    /** Открыть штатный экран таблицы лидеров Play Игр. */
    @JavascriptInterface
    fun showLeaderboard(game: String): Boolean {
        val id = leaderboardIds[game] ?: return false
        activity.runOnUiThread {
            if (!active) return@runOnUiThread
            try {
                PlayGames.getLeaderboardsClient(activity).getLeaderboardIntent(id)
                    .addOnCompleteListener { task ->
                        if (task.isSuccessful && active) {
                            guarded("showLeaderboard") {
                                activity.startActivityForResult(task.result, RC_ACHIEVEMENTS)
                            }
                        } else if (!task.isSuccessful) {
                            Log.w(TAG, "leaderboard intent failed", task.exception)
                        }
                    }
            } catch (e: Exception) {
                Log.w(TAG, "leaderboard intent failed", e)
            }
        }
        return true
    }

    /** Запросить топ и своё место; ответ придёт в window.__spen.onLeaderboard(requestId, json). */
    @JavascriptInterface
    fun requestLeaderboard(game: String, requestId: Int) {
        if (requestId <= 0 || game !in leaderboardIds) return
        activity.runOnUiThread {
            if (!active) return@runOnUiThread
            if (signedIn) {
                loadLeaderboard(game, requestId)
            } else {
                pendingLeaderboardGame = game
                pendingLeaderboardRequestId = requestId
                authenticate(interactive = true)
            }
        }
    }

    private fun loadLeaderboard(game: String, requestId: Int) {
        val id = leaderboardIds[game]
        if (id == null || leaderboardInFlight || !signedIn) {
            deliverLeaderboard(requestId, JSONObject().put("ok", false).put("error", "busy"))
            return
        }
        leaderboardInFlight = true
        val client = try {
            PlayGames.getLeaderboardsClient(activity)
        } catch (e: Exception) {
            leaderboardInFlight = false
            deliverLeaderboard(requestId, JSONObject().put("ok", false).put("error", "client"))
            return
        }
        val rows = org.json.JSONArray()
        var own: JSONObject? = null
        var centerDone = false
        var ownDone = false
        fun finishIfReady() {
            if (!centerDone || !ownDone) return
            leaderboardInFlight = false
            val payload = JSONObject()
                .put("ok", true)
                .put("game", game)
                .put("rows", rows)
                .put("own", own ?: JSONObject.NULL)
            deliverLeaderboard(requestId, payload)
        }
        try {
            // 2 — за всё время, 0 — публичная таблица.
            client.loadPlayerCenteredScores(id, 2, 0, 10, true).addOnCompleteListener { task ->
                centerDone = true
                if (task.isSuccessful) {
                    val data = task.result
                    val scores = data?.get()?.scores
                    if (scores != null) {
                        try {
                            for (i in 0 until scores.count()) {
                                val s = scores.get(i)
                                rows.put(
                                    JSONObject()
                                        .put("rank", s.rank)
                                        .put("name", s.scoreHolderDisplayName ?: "—")
                                        .put("score", s.rawScore)
                                        .put("displayScore", s.displayScore ?: s.rawScore.toString()),
                                )
                            }
                        } catch (e: Exception) {
                            Log.w(TAG, "read scores failed", e)
                        } finally {
                            try { scores.release() } catch (_: Exception) {}
                        }
                    }
                } else {
                    Log.w(TAG, "load leaderboard failed", task.exception)
                }
                finishIfReady()
            }
            client.loadCurrentPlayerLeaderboardScore(id, 2, 0).addOnCompleteListener { task ->
                ownDone = true
                if (task.isSuccessful) {
                    val s = task.result?.get()
                    if (s != null) {
                        own = JSONObject()
                            .put("rank", s.rank)
                            .put("name", s.scoreHolderDisplayName ?: "—")
                            .put("score", s.rawScore)
                            .put("displayScore", s.displayScore ?: s.rawScore.toString())
                            .put("own", true)
                    }
                }
                finishIfReady()
            }
        } catch (e: Exception) {
            Log.w(TAG, "load leaderboard failed", e)
            leaderboardInFlight = false
            deliverLeaderboard(requestId, JSONObject().put("ok", false).put("error", "load"))
        }
    }

    private fun deliverLeaderboard(requestId: Int, payload: JSONObject) {
        if (!active) return
        guarded("deliver leaderboard") {
            val literal = JSONObject.quote(payload.toString())
            webView.evaluateJavascript(
                "window.__spen && window.__spen.onLeaderboard && window.__spen.onLeaderboard($requestId, $literal);",
                null,
            )
        }
    }

    /** Записать прогресс (JSON из игры) в сохранённую игру "progress". */
    @JavascriptInterface
    fun saveProgress(json: String, requestId: Int) {
        if (requestId <= 0) return
        val bytes = if (enabled && signedIn && json.isNotEmpty() && json.length <= MAX_SAVE_BYTES
            && isProgressPayload(json)
        ) {
            json.toByteArray(Charsets.UTF_8).takeIf { it.size <= MAX_SAVE_BYTES }
        } else {
            null
        }
        activity.runOnUiThread {
            if (!active) return@runOnUiThread
            if (bytes == null || !signedIn) {
                deliverCloudWrite(requestId, ok = false)
                return@runOnUiThread
            }
            val superseded = pendingSave
            pendingSave = SaveRequest(requestId, bytes)
            if (superseded != null) deliverCloudWrite(superseded.id, ok = false)
            flushProgress()
        }
    }

    private fun isProgressPayload(json: String): Boolean = try {
        JsonReader(StringReader(json)).use { reader ->
            reader.beginObject()
            var fields = 0
            while (reader.hasNext()) {
                val field = when (reader.nextName()) {
                    "best" -> if (readProgressMap(reader, JsonToken.NUMBER)) 1 else return@use false
                    "coins" -> if (readProgressValue(reader, JsonToken.NUMBER)) 2 else return@use false
                    "owned" -> if (readProgressIds(reader)) 4 else return@use false
                    "equip" -> if (readProgressMap(reader, JsonToken.STRING)) 8 else return@use false
                    "unlocked" -> if (readProgressIds(reader)) 16 else return@use false
                    "savedAt" -> if (readProgressValue(reader, JsonToken.NUMBER)) 32 else return@use false
                    else -> return@use false
                }
                if ((fields and field) != 0) return@use false
                fields = fields or field
            }
            reader.endObject()
            fields == 0b11_1111 && reader.peek() == JsonToken.END_DOCUMENT
        }
    } catch (_: IOException) {
        false
    } catch (_: IllegalStateException) {
        false
    } catch (_: NumberFormatException) {
        false
    }

    private fun readProgressMap(reader: JsonReader, type: JsonToken): Boolean {
        reader.beginObject()
        while (reader.hasNext()) {
            reader.nextName()
            if (!readProgressValue(reader, type)) return false
        }
        reader.endObject()
        return true
    }

    private fun readProgressIds(reader: JsonReader): Boolean {
        reader.beginArray()
        while (reader.hasNext()) if (!readProgressValue(reader, JsonToken.STRING)) return false
        reader.endArray()
        return true
    }

    private fun readProgressValue(reader: JsonReader, type: JsonToken): Boolean {
        if (reader.peek() != type) return false
        if (type == JsonToken.NUMBER) return reader.nextDouble().isFinite()
        reader.skipValue()
        return true
    }

    /** Игра просит сохранение: страница могла подняться позже, чем мы вошли. */
    @JavascriptInterface
    fun requestProgress() {
        if (!enabled) return
        activity.runOnUiThread {
            if (!active || snapshotOperation == SnapshotOperation.RESTORE) return@runOnUiThread
            restoreRequested = true
            flushProgress()
        }
    }

    /** Не открываем второй снимок до завершения предыдущего чтения или записи. */
    private fun flushProgress() {
        if (!signedIn || snapshotOperation != null || !active) return
        val save = if (restoreRequested) {
            restoreRequested = false
            snapshotOperation = SnapshotOperation.RESTORE
            null
        } else {
            val staged = pendingSave ?: return
            pendingSave = null
            snapshotOperation = SnapshotOperation.SAVE
            staged
        }
        val requestId = save?.id ?: 0
        try {
            val client = PlayGames.getSnapshotsClient(activity)
            client.open(SNAPSHOT, true, SnapshotsClient.RESOLUTION_POLICY_MOST_RECENTLY_MODIFIED)
                .addOnCompleteListener { task ->
                    if (!task.isSuccessful) {
                        Log.w(TAG, "open progress failed", task.exception)
                        finishProgress(requestId)
                        return@addOnCompleteListener
                    }
                    val snapshot = try {
                        task.result.data
                    } catch (e: Exception) {
                        Log.w(TAG, "get progress snapshot failed", e)
                        finishProgress(requestId)
                        return@addOnCompleteListener
                    }
                    when {
                        snapshot == null -> {
                            Log.w(TAG, "no resolved progress snapshot")
                            finishProgress(requestId)
                        }
                        !active -> discardProgress(client, snapshot, failedWriteId = requestId)
                        save == null -> readProgress(client, snapshot)
                        else -> writeProgress(client, snapshot, save)
                    }
                }
        } catch (e: Exception) {
            Log.w(TAG, "open progress failed", e)
            finishProgress(requestId)
        }
    }

    private fun readProgress(client: SnapshotsClient, snapshot: Snapshot) {
        val bytes = try {
            snapshot.snapshotContents.readFully()
        } catch (e: Exception) {
            Log.w(TAG, "read progress failed", e)
            null
        }
        discardProgress(client, snapshot, bytes)
    }

    private fun writeProgress(client: SnapshotsClient, snapshot: Snapshot, save: SaveRequest) {
        val requestId = save.id
        try {
            if (!snapshot.snapshotContents.writeBytes(save.bytes)) {
                Log.w(TAG, "write progress failed")
                discardProgress(client, snapshot, failedWriteId = requestId)
                return
            }
            val metadata = SnapshotMetadataChange.Builder().setDescription("S Pen Arcade").build()
            client.commitAndClose(snapshot, metadata).addOnCompleteListener { task ->
                if (task.isSuccessful) {
                    finishProgress(requestId, ok = true)
                } else {
                    Log.w(TAG, "commit progress failed", task.exception)
                    discardProgress(client, snapshot, failedWriteId = requestId)
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "save progress failed", e)
            discardProgress(client, snapshot, failedWriteId = requestId)
        }
    }

    private fun discardProgress(
        client: SnapshotsClient,
        snapshot: Snapshot,
        readBytes: ByteArray? = null,
        failedWriteId: Int = 0,
    ) {
        try {
            // commitAndClose может закрыть содержимое даже при ошибке коммита.
            if (snapshot.snapshotContents.isClosed) {
                if (readBytes != null) Log.w(TAG, "progress snapshot closed before discard")
                finishProgress(failedWriteId)
                return
            }
            client.discardAndClose(snapshot).addOnCompleteListener { task ->
                if (!task.isSuccessful) {
                    Log.w(TAG, "discard progress failed", task.exception)
                } else if (readBytes != null && active) {
                    guarded("deliver progress") {
                        // Только успешное чтение нуля байтов даёт пустую строку.
                        val literal = JSONObject.quote(readBytes.decodeToString(throwOnInvalidSequence = true))
                        webView.evaluateJavascript(
                            "window.__spen && window.__spen.onCloudSave && window.__spen.onCloudSave($literal);",
                            null
                        )
                    }
                }
                finishProgress(failedWriteId)
            }
        } catch (e: Exception) {
            Log.w(TAG, "discard progress failed", e)
            finishProgress(failedWriteId)
        }
    }

    private fun finishProgress(requestId: Int = 0, ok: Boolean = false) {
        snapshotOperation = null
        if (requestId > 0) deliverCloudWrite(requestId, ok)
        flushProgress()
    }

    private fun deliverCloudWrite(requestId: Int, ok: Boolean) {
        if (!active) return
        guarded("deliver progress write") {
            webView.evaluateJavascript(
                "window.__spen && window.__spen.onCloudWrite && window.__spen.onCloudWrite($requestId, $ok);",
                null
            )
        }
    }

    private inline fun guarded(what: String, block: () -> Unit) {
        try {
            block()
        } catch (e: Exception) {
            Log.w(TAG, "$what failed", e)
        }
    }
}
