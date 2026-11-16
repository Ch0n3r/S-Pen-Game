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
import com.google.android.gms.ads.rewarded.RewardedAd as AdMobRewardedAd
import com.google.android.gms.ads.rewarded.RewardedAdLoadCallback
import com.my.target.ads.Reward
import com.my.target.ads.RewardedAd as MyTargetRewardedAd
import com.my.target.common.models.IAdLoadingError

/**
 * Реклама за награду (возрождение после проигрыша). Виден из JS как window.AdsNative.
 *
 * Поддерживает две рекламные сети:
 * 1. Google AdMob — для Google Play.
 * 2. myTarget (VK Ad Network) — для RuStore и пользователей в РФ.
 *
 * Главное правило: игрок не должен страдать из-за рекламы. Ролик не загрузился,
 * нет интернета или ошибка сети — награда выдаётся просто так.
 */
class AdsBridge(
    private val activity: Activity,
    private val webView: WebView
) {
    companion object {
        private const val TAG = "AdsBridge"
    }

    private var admobAd: AdMobRewardedAd? = null
    private var myTargetAd: MyTargetRewardedAd? = null
    private var admobLoading = false
    private var myTargetLoading = false
    private var myTargetEarned = false
    @Volatile private var status = "не запущена"

    private val myTargetSlotId: Int by lazy {
        try {
            activity.resources.getInteger(R.integer.mytarget_slot_id)
        } catch (e: Throwable) {
            0
        }
    }

    fun start() {
        try {
            status = "инициализация"
            MobileAds.initialize(activity) { activity.runOnUiThread { loadAdMob() } }
        } catch (e: Throwable) {
            Log.w(TAG, "MobileAds: ${e.message}")
        }
        if (myTargetSlotId > 0) {
            loadMyTarget()
        }
    }

    private fun loadAdMob() {
        if (admobLoading || admobAd != null) return
        admobLoading = true
        status = "загрузка AdMob"
        try {
            AdMobRewardedAd.load(
                activity,
                activity.getString(R.string.admob_rewarded_unit),
                AdRequest.Builder().build(),
                object : RewardedAdLoadCallback() {
                    override fun onAdLoaded(loaded: AdMobRewardedAd) {
                        admobAd = loaded
                        admobLoading = false
                        status = "готова (AdMob)"
                    }

                    override fun onAdFailedToLoad(error: LoadAdError) {
                        admobAd = null
                        admobLoading = false
                        status = "AdMob недоступен (${error.code})"
                        Log.i(TAG, "AdMob error ${error.code}: ${error.message}")
                        if (myTargetSlotId > 0 && myTargetAd == null) {
                            loadMyTarget()
                        } else {
                            webView.postDelayed({ loadAdMob() }, 30_000)
                        }
                    }
                }
            )
        } catch (e: Throwable) {
            admobLoading = false
            status = "ошибка AdMob: ${e.message}"
            Log.w(TAG, "loadAdMob: ${e.message}")
        }
    }

    private fun loadMyTarget() {
        if (myTargetSlotId <= 0 || myTargetLoading || myTargetAd != null) return
        myTargetLoading = true
        status = "загрузка myTarget"
        try {
            val ad = MyTargetRewardedAd(myTargetSlotId, activity)
            ad.listener = object : MyTargetRewardedAd.RewardedAdListener {
                override fun onLoad(rewardedAd: MyTargetRewardedAd) {
                    myTargetAd = rewardedAd
                    myTargetLoading = false
                    status = "готова (myTarget)"
                }

                override fun onNoAd(reason: IAdLoadingError, rewardedAd: MyTargetRewardedAd) {
                    myTargetAd = null
                    myTargetLoading = false
                    status = "myTarget: ${reason.message}"
                    webView.postDelayed({ loadMyTarget() }, 30_000)
                }

                override fun onClick(rewardedAd: MyTargetRewardedAd) {}
                override fun onDisplay(rewardedAd: MyTargetRewardedAd) {}
                override fun onFailedToShow(rewardedAd: MyTargetRewardedAd) {
                    myTargetAd = null
                    status = "ошибка показа myTarget"
                    loadMyTarget()
                    reply(true)
                }

                override fun onDismiss(rewardedAd: MyTargetRewardedAd) {
                    myTargetAd = null
                    loadMyTarget()
                    reply(myTargetEarned)
                }

                override fun onReward(reward: Reward, rewardedAd: MyTargetRewardedAd) {
                    myTargetEarned = true
                }
            }
            ad.load()
        } catch (e: Throwable) {
            myTargetLoading = false
            status = "ошибка myTarget: ${e.message}"
            Log.w(TAG, "loadMyTarget: ${e.message}")
        }
    }

    @JavascriptInterface
    fun status(): String = status

    @JavascriptInterface
    fun showRewarded() {
        activity.runOnUiThread {
            if (myTargetSlotId > 0 && myTargetAd != null) {
                presentMyTarget()
                return@runOnUiThread
            }
            if (admobAd != null) {
                presentAdMob()
                return@runOnUiThread
            }
            if (myTargetAd != null) {
                presentMyTarget()
                return@runOnUiThread
            }
            if (myTargetSlotId > 0) loadMyTarget()
            loadAdMob()
            waitAndShow(6)
        }
    }

    private fun waitAndShow(triesLeft: Int) {
        if (myTargetSlotId > 0 && myTargetAd != null) { presentMyTarget(); return }
        if (admobAd != null) { presentAdMob(); return }
        if (myTargetAd != null) { presentMyTarget(); return }
        if (triesLeft <= 0 || (!admobLoading && !myTargetLoading)) {
            reply(true)
            return
        }
        webView.postDelayed({ waitAndShow(triesLeft - 1) }, 500)
    }

    private fun presentAdMob() {
        val current = admobAd ?: run { reply(true); return }
        var earned = false
        current.fullScreenContentCallback = object : FullScreenContentCallback() {
            override fun onAdDismissedFullScreenContent() {
                admobAd = null
                loadAdMob()
                reply(earned)
            }

            override fun onAdFailedToShowFullScreenContent(error: AdError) {
                admobAd = null
                status = "ошибка показа: ${error.message}"
                loadAdMob()
                reply(true)
            }
        }
        try {
            current.show(activity) { earned = true }
        } catch (e: Throwable) {
            admobAd = null
            reply(true)
        }
    }

    private fun presentMyTarget() {
        val current = myTargetAd ?: run { reply(true); return }
        myTargetEarned = false
        try {
            current.show()
        } catch (e: Throwable) {
            myTargetAd = null
            reply(true)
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
