package com.spenarcade

import android.app.Application
import android.util.Log
import com.google.android.gms.games.PlayGamesSdk

/**
 * Play Games SDK требует инициализации в Application.onCreate.
 *
 * Пока в res/values/games-ids.xml стоит заглушка "0" (проект в Play Console
 * ещё не создан), SDK не трогаем вовсе: приложение работает как раньше.
 */
class App : Application() {
    override fun onCreate() {
        super.onCreate()
        if (playGamesConfigured(this)) {
            try {
                PlayGamesSdk.initialize(this)
            } catch (e: Throwable) {
                Log.w("App", "Play Games не поднялись: ${e.message}")
            }
        }
    }

    companion object {
        fun playGamesConfigured(app: android.content.Context): Boolean =
            app.getString(R.string.game_services_project_id).trim().let { it.isNotEmpty() && it != "0" }
    }
}
