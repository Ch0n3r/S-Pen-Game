package com.spenarcade

import android.app.Activity
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import com.google.android.gms.ads.AdError
import com.google.android.gms.ads.AdRequest
import com.google.android.gms.ads.FullScreenContentCallback
import com.google.android.gms.ads.LoadAdError
import com.google.android.gms.ads.MobileAds
import com.google.android.gms.ads.rewarded.RewardedAd
import com.google.android.gms.ads.rewarded.RewardedAdLoadCallback

/**
 * Реклама за награду (возрождение после проигрыша). Виден из JS как
 * window.AdsNative.
 *
 * Правило одно: игрок не должен страдать из-за рекламы. Ролик не загрузился
 * или не показался — награда выдаётся просто так. Отказ в награде бывает
 * только когда игрок сам закрыл ролик, не досмотрев.
 *
 * ID берутся из res/values/ads-ids.xml. Там по умолчанию ТЕСТОВЫЕ ID Google:
 * с ними показывается тестовый ролик, выпускать с ними в Play нельзя.
 */
class AdsBridge(
    private val activity: Activity,
    private val webView: WebView
) {
    companion object {
        private const val TAG = "AdsBridge"
    }

    private var ad: RewardedAd? = null
    private var loading = false

    fun start() {
        try {
            MobileAds.initialize(activity) { load() }
        } catch (e: Throwable) {
            Log.w(TAG, "MobileAds: ${e.message}")
        }
    }

    private fun load() {
        if (loading || ad != null) return
        loading = true
        try {
            RewardedAd.load(
                activity,
                activity.getString(R.string.admob_rewarded_unit),
                AdRequest.Builder().build(),
                object : RewardedAdLoadCallback() {
                    override fun onAdLoaded(loaded: RewardedAd) {
                        ad = loaded
                        loading = false
                    }

                    override fun onAdFailedToLoad(error: LoadAdError) {
                        ad = null
                        loading = false
                        Log.i(TAG, "реклама не загрузилась: ${error.message}")
                    }
                }
            )
        } catch (e: Throwable) {
            loading = false
            Log.w(TAG, "load: ${e.message}")
        }
    }

    /** Показать ролик. Итог придёт в window.__spen.onAdResult(true|false). */
    @JavascriptInterface
    fun showRewarded() {
        activity.runOnUiThread {
            val current = ad
            if (current == null) {
                // Ролика нет — возрождаем без него и пробуем загрузить к следующему разу.
                reply(true)
                load()
                return@runOnUiThread
            }
            var earned = false
            current.fullScreenContentCallback = object : FullScreenContentCallback() {
                override fun onAdDismissedFullScreenContent() {
                    ad = null
                    load()
                    reply(earned)
                }

                override fun onAdFailedToShowFullScreenContent(error: AdError) {
                    ad = null
                    load()
                    reply(true)
                }
            }
            try {
                current.show(activity) { earned = true }
            } catch (e: Throwable) {
                ad = null
                reply(true)
            }
        }
    }

    private fun reply(rewarded: Boolean) {
        webView.post {
            webView.evaluateJavascript(
                "window.__spen && window.__spen.onAdResult && window.__spen.onAdResult($rewarded);",
                null
            )
        }
    }
}
