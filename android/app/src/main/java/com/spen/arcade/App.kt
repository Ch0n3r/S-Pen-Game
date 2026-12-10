package com.spen.arcade

import android.app.Application
import android.util.Log
import com.google.android.gms.games.PlayGamesSdk
import com.my.target.common.MyTargetManager

/**
 * Play Games SDK и myTarget SDK требуют инициализации в Application.onCreate.
 */
class App : Application() {
    override fun onCreate() {
        super.onCreate()
        try {
            MyTargetManager.initSdk(this)
            MyTargetManager.setDebugMode(BuildConfig.DEBUG)
        } catch (e: Throwable) {
            Log.w("App", "myTarget init: ${e.message}")
        }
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
            BuildConfig.FLAVOR == "play" &&
                app.getString(R.string.game_services_project_id).trim().let { it.isNotEmpty() && it != "0" }
    }
}
