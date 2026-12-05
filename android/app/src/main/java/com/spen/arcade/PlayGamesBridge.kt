package com.spen.arcade

import android.app.Activity
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import com.google.android.gms.games.PlayGames
import com.google.android.gms.games.SnapshotsClient
import com.google.android.gms.games.snapshot.SnapshotMetadataChange
import org.json.JSONObject

/**
 * Google Play Игры для веб-части: таблицы лидеров и облачное сохранение.
 *
 * Виден из JS как window.PlayGamesNative. Все методы безопасны, когда
 * сервис не настроен или игрок не вошёл: они просто ничего не делают.
 *
 * Идентификаторы берутся из res/values/games-ids.xml:
 *   game_services_project_id — ID проекта игровых сервисов (Play Console)
 *   leaderboard_<игра>       — ID таблицы для каждой мини-игры
 */
class PlayGamesBridge(
    private val activity: Activity,
    private val webView: WebView
) {
    companion object {
        private const val TAG = "PlayGamesBridge"
        private const val SNAPSHOT = "progress"
        private const val RC_LEADERBOARDS = 9004
        private const val MAX_SAVE_BYTES = 200_000
    }

    private val enabled = App.playGamesConfigured(activity)
    @Volatile private var signedIn = false

    /** Вызывается из onCreate: тихо проверяем, вошёл ли игрок. */
    fun start() {
        if (!enabled) return
        guarded("isAuthenticated") {
            PlayGames.getGamesSignInClient(activity).isAuthenticated.addOnCompleteListener { task ->
                signedIn = task.isSuccessful && task.result.isAuthenticated
                if (signedIn) loadProgress()
            }
        }
    }

    @JavascriptInterface
    fun isAvailable(): Boolean = enabled

    /** true — окно таблиц откроется (возможно, после входа). */
    @JavascriptInterface
    fun showLeaderboards(): Boolean {
        if (!enabled) return false
        activity.runOnUiThread {
            guarded("leaderboards") {
                if (signedIn) openLeaderboards()
                else PlayGames.getGamesSignInClient(activity).signIn().addOnCompleteListener { task ->
                    signedIn = task.isSuccessful && task.result.isAuthenticated
                    if (signedIn) { openLeaderboards(); loadProgress() }
                }
            }
        }
        return true
    }

    private fun openLeaderboards() {
        PlayGames.getLeaderboardsClient(activity).allLeaderboardsIntent
            .addOnSuccessListener { intent -> activity.startActivityForResult(intent, RC_LEADERBOARDS) }
    }

    @JavascriptInterface
    fun submitScore(game: String, score: Int) {
        if (!enabled || !signedIn || score <= 0) return
        val id = leaderboardId(game) ?: return
        activity.runOnUiThread {
            guarded("submitScore") {
                PlayGames.getLeaderboardsClient(activity).submitScore(id, score.toLong())
            }
        }
    }

    private fun leaderboardId(game: String): String? {
        if (!game.matches(Regex("[a-z]{1,16}"))) return null
        val res = activity.resources.getIdentifier("leaderboard_$game", "string", activity.packageName)
        if (res == 0) return null
        return activity.getString(res).trim().takeIf { it.isNotEmpty() }
    }

    /** Записать прогресс (JSON из игры) в сохранённую игру "progress". */
    @JavascriptInterface
    fun saveProgress(json: String) {
        if (!enabled || !signedIn) return
        val bytes = json.toByteArray(Charsets.UTF_8)
        if (bytes.isEmpty() || bytes.size > MAX_SAVE_BYTES) return
        activity.runOnUiThread {
            guarded("saveProgress") {
                val client = PlayGames.getSnapshotsClient(activity)
                client.open(SNAPSHOT, true, SnapshotsClient.RESOLUTION_POLICY_MOST_RECENTLY_MODIFIED)
                    .addOnSuccessListener { result ->
                        val snapshot = result.data ?: return@addOnSuccessListener
                        snapshot.snapshotContents.writeBytes(bytes)
                        val meta = SnapshotMetadataChange.Builder()
                            .setDescription("S Pen Arcade")
                            .build()
                        client.commitAndClose(snapshot, meta)
                    }
            }
        }
    }

    /** Игра просит сохранение: страница могла подняться позже, чем мы вошли. */
    @JavascriptInterface
    fun requestProgress() {
        if (!enabled || !signedIn) return
        activity.runOnUiThread { loadProgress() }
    }

    private fun loadProgress() {
        guarded("loadProgress") {
            val client = PlayGames.getSnapshotsClient(activity)
            client.open(SNAPSHOT, true, SnapshotsClient.RESOLUTION_POLICY_MOST_RECENTLY_MODIFIED)
                .addOnSuccessListener { result ->
                    val snapshot = result.data ?: return@addOnSuccessListener
                    val bytes = try { snapshot.snapshotContents.readFully() } catch (e: Exception) { null }
                    client.discardAndClose(snapshot)
                    if (bytes == null || bytes.isEmpty()) return@addOnSuccessListener
                    // JSON передаём строковым литералом: внутри страницы он разбирается заново.
                    val literal = JSONObject.quote(String(bytes, Charsets.UTF_8))
                    webView.post {
                        webView.evaluateJavascript(
                            "window.__spen && window.__spen.onCloudSave && window.__spen.onCloudSave($literal);",
                            null
                        )
                    }
                }
        }
    }

    private inline fun guarded(what: String, block: () -> Unit) {
        try {
            block()
        } catch (e: Throwable) {
            Log.w(TAG, "$what: ${e.message}")
        }
    }
}
