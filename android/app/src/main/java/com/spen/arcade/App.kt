package com.spen.arcade

import android.app.Application
import android.util.Log
import com.google.android.gms.games.PlayGamesSdk
import com.yandex.mobile.ads.common.YandexAds

/**
 * Play Games SDK и Yandex Mobile Ads SDK инициализируются заранее, в Application.onCreate.
 */
class App : Application() {
    override fun onCreate() {
        super.onCreate()
        try {
            YandexAds.initialize(this) {}
        } catch (e: Throwable) {
            Log.w("App", "Yandex Ads init: ${e.message}")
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
