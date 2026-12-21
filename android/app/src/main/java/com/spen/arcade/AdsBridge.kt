package com.spen.arcade

import android.app.Activity
import android.os.Handler
import android.os.Looper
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
import com.google.android.ump.ConsentInformation
import com.google.android.ump.ConsentRequestParameters
import com.google.android.ump.FormError
import com.google.android.ump.UserMessagingPlatform
import java.util.Locale
import com.my.target.ads.Reward
import com.my.target.ads.RewardedAd as MyTargetRewardedAd
import com.my.target.common.MyTargetManager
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
        private const val RETRY_DELAY_MS = 30_000L
        private const val TEST_ADMOB_REWARDED_UNIT = "ca-app-pub-3940256099942544/5224354917"
    }

    private enum class Network { ADMOB, MY_TARGET }
    private enum class Region { RF, GLOBAL }

    /** Гео-переключатель рекламных сетей: РФ → VK Ads (myTarget), остальные → AdMob. */
    private val region: Region by lazy { resolveRegion() }

    private fun resolveRegion(): Region {
        val configured = try {
            activity.getString(R.string.ads_region).trim().lowercase()
        } catch (_: Throwable) { "auto" }
        if (configured == "rf") return Region.RF
        if (configured == "global") return Region.GLOBAL
        if (BuildConfig.FLAVOR != "play") return Region.RF
        val country = try {
            val tm = activity.getSystemService(android.content.Context.TELEPHONY_SERVICE) as? android.telephony.TelephonyManager
            tm?.networkCountryIso?.takeIf { it.isNotEmpty() } ?: Locale.getDefault().country
        } catch (_: Throwable) { Locale.getDefault().country }
        return if (country.equals("RU", ignoreCase = true)) Region.RF else Region.GLOBAL
    }

    private val allowMyTarget: Boolean get() = region == Region.RF && myTargetSlotId > 0
    private val allowAdMob: Boolean get() = region == Region.GLOBAL && admobEnabled
    private class AdReply(val requestId: Int, val rewarded: Boolean)

    // SDK and lifecycle state is confined to the main thread.
    private val handler = Handler(Looper.getMainLooper())
    private val retryAdMob = Runnable { loadAdMob() }
    private val retryMyTarget = Runnable { loadMyTarget() }
    private var mobileAdsInitialized = false
    private var consentRequested = false
    private var consentResolved = false
    private var admobAd: AdMobRewardedAd? = null
    private var myTargetAd: MyTargetRewardedAd? = null
    private var admobLoading = false
    private var myTargetLoading = false
    private var myTargetShowing = false
    private var myTargetDisplayed = false
    private var myTargetEarned = false
    @Volatile private var resumed = true
    @Volatile private var destroyed = false
    private val pendingReplies = ArrayDeque<AdReply>()
    private var pendingPresentation: Network? = null
    private var showInFlight = false
    private var activeRequestId = 0
    private var showGen = 0
    private var triedFallback = false

    private val myTargetSlotId: Int by lazy {
        try {
            activity.resources.getInteger(R.integer.mytarget_slot_id)
        } catch (e: Throwable) {
            0
        }
    }

    private val admobUnitId: String by lazy {
        try {
            activity.getString(R.string.admob_rewarded_unit).trim()
        } catch (_: Throwable) {
            ""
        }
    }

    private val admobEnabled: Boolean
        get() = admobUnitId.isNotEmpty() && admobUnitId != TEST_ADMOB_REWARDED_UNIT

    fun start() {
        Log.i(TAG, "ads region=${region.name.lowercase()} admob=${allowAdMob} mytarget=${allowMyTarget}")
        if (allowMyTarget) loadMyTarget()
        if (allowAdMob) ensureConsentThenLoadAdMob()
    }

    /** UMP consent-форма перед инициализацией AdMob (требование Google для EEA/UK и др.). */
    private fun ensureConsentThenLoadAdMob() {
        if (!allowAdMob || consentRequested) return
        consentRequested = true
        try {
            val params = ConsentRequestParameters.Builder().build()
            val info = UserMessagingPlatform.getConsentInformation(activity)
            info.requestConsentInfoUpdate(
                activity,
                params,
                object : ConsentInformation.OnConsentInfoUpdateSuccessListener {
                    override fun onConsentInfoUpdateSuccess() {
                        UserMessagingPlatform.loadAndShowConsentFormIfRequired(activity) { formError: FormError? ->
                            if (formError != null) Log.i(TAG, "consent form: ${formError.message}")
                            activity.runOnUiThread { consentResolved = true; if (!destroyed) loadAdMob() }
                        }
                    }
                },
                object : ConsentInformation.OnConsentInfoUpdateFailureListener {
                    override fun onConsentInfoUpdateFailure(error: FormError) {
                        Log.i(TAG, "consent update failed: ${error.message}")
                        activity.runOnUiThread { consentResolved = true; if (!destroyed) loadAdMob() }
                    }
                }
            )
        } catch (e: Throwable) {
            Log.w(TAG, "consent: ${e.message}")
            consentResolved = true
            loadAdMob()
        }
    }

    fun onResume() {
        if (destroyed) return
        resumed = true
        if (pendingReplies.isNotEmpty() || pendingPresentation != null) webView.post(resumeWork)
    }

    fun onPause() {
        resumed = false
    }

    fun onDestroy() {
        destroyed = true
        resumed = false
        ++showGen
        showInFlight = false
        pendingReplies.clear()
        pendingPresentation = null
        handler.removeCallbacksAndMessages(null)
        webView.removeCallbacks(resumeWork)
        admobLoading = false
        val currentAdMob = admobAd
        admobAd = null
        try {
            currentAdMob?.fullScreenContentCallback = null
        } catch (e: Throwable) {
            Log.w(TAG, "detach AdMob callback: ${e.message}")
        }
        releaseMyTarget()
    }

    private val resumeWork = Runnable {
        if (destroyed || !resumed) return@Runnable
        while (!destroyed && resumed && pendingReplies.isNotEmpty()) {
            val result = pendingReplies.removeFirst()
            webView.evaluateJavascript(
                "window.__spen && window.__spen.onAdResult && " +
                    "window.__spen.onAdResult(${result.rewarded}, ${result.requestId});",
                null
            )
        }
        if (destroyed || !resumed) return@Runnable
        val network = pendingPresentation ?: return@Runnable
        pendingPresentation = null
        present(network)
    }

    private fun loadAdMob() {
        if (destroyed || !allowAdMob || admobLoading || admobAd != null) return
        if (!consentResolved) { ensureConsentThenLoadAdMob(); return }
        handler.removeCallbacks(retryAdMob)
        admobLoading = true
        try {
            if (!mobileAdsInitialized) {
                MobileAds.initialize(activity) {
                    activity.runOnUiThread {
                        if (!destroyed) {
                            mobileAdsInitialized = true
                            admobLoading = false
                            loadAdMob()
                        }
                    }
                }
                return
            }
            AdMobRewardedAd.load(
                activity,
                admobUnitId,
                AdRequest.Builder().build(),
                object : RewardedAdLoadCallback() {
                    override fun onAdLoaded(loaded: AdMobRewardedAd) {
                        activity.runOnUiThread {
                            if (!destroyed) {
                                admobAd = loaded
                                admobLoading = false
                            }
                        }
                    }

                    override fun onAdFailedToLoad(error: LoadAdError) {
                        activity.runOnUiThread {
                            if (!destroyed) {
                                admobLoading = false
                                Log.i(TAG, "AdMob error ${error.code}: ${error.message}")
                                scheduleRetry(retryAdMob)
                            }
                        }
                    }
                }
            )
        } catch (e: Throwable) {
            admobLoading = false
            Log.w(TAG, "loadAdMob: ${e.message}")
            scheduleRetry(retryAdMob)
        }
    }

    private fun loadMyTarget() {
        if (destroyed || !allowMyTarget || myTargetLoading || myTargetAd != null) return
        handler.removeCallbacks(retryMyTarget)
        myTargetLoading = true
        var current: MyTargetRewardedAd? = null
        try {
            if (!MyTargetManager.isSdkInitialized()) {
                MyTargetManager.initSdk(activity.applicationContext)
            }
            val ad = MyTargetRewardedAd(myTargetSlotId, activity)
            current = ad
            myTargetAd = ad
            ad.listener = object : MyTargetRewardedAd.RewardedAdListener {
                override fun onLoad(rewardedAd: MyTargetRewardedAd) {
                    activity.runOnUiThread {
                        if (!destroyed && myTargetAd === rewardedAd && myTargetLoading) {
                            myTargetLoading = false
                            Log.i(TAG, "myTarget loaded (slot=$myTargetSlotId)")
                        }
                    }
                }

                override fun onNoAd(reason: IAdLoadingError, rewardedAd: MyTargetRewardedAd) {
                    Log.i(TAG, "myTarget noAd (${reason.code}): ${reason.message}")
                    activity.runOnUiThread { finishMyTarget(rewardedAd, "VK: ${reason.message} (${reason.code})") }
                }

                override fun onClick(rewardedAd: MyTargetRewardedAd) {}

                override fun onDisplay(rewardedAd: MyTargetRewardedAd) {
                    activity.runOnUiThread {
                        if (myTargetAd === rewardedAd && myTargetShowing) myTargetDisplayed = true
                    }
                }

                override fun onFailedToShow(rewardedAd: MyTargetRewardedAd) {
                    Log.w(TAG, "myTarget failedToShow (slot=$myTargetSlotId)")
                    activity.runOnUiThread { finishMyTarget(rewardedAd, "ошибка показа VK") }
                }

                override fun onDismiss(rewardedAd: MyTargetRewardedAd) {
                    activity.runOnUiThread { finishMyTarget(rewardedAd) }
                }

                override fun onReward(reward: Reward, rewardedAd: MyTargetRewardedAd) {
                    activity.runOnUiThread {
                        if (myTargetAd === rewardedAd && myTargetShowing) myTargetEarned = true
                    }
                }
            }
            ad.load()
        } catch (e: Throwable) {
            Log.w(TAG, "loadMyTarget: ${e.message}")
            finishMyTarget(current, "ошибка myTarget: ${e.message}")
        }
    }

    private fun scheduleRetry(task: Runnable) {
        if (destroyed) return
        handler.removeCallbacks(task)
        handler.postDelayed(task, RETRY_DELAY_MS)
    }

    private fun releaseMyTarget() {
        val rewardedAd = myTargetAd
        myTargetAd = null
        myTargetLoading = false
        myTargetShowing = false
        myTargetDisplayed = false
        myTargetEarned = false
        if (rewardedAd != null) {
            try {
                rewardedAd.listener = null
                rewardedAd.destroy()
            } catch (e: Throwable) {
                Log.w(TAG, "destroy myTarget: ${e.message}")
            }
        }
    }

    private fun finishMyTarget(ad: MyTargetRewardedAd?, error: String? = null) {
        if (destroyed || myTargetAd !== ad) return
        val wasShowing = myTargetShowing
        val earned = myTargetEarned
        val presented = myTargetDisplayed || earned
        val dismissed = wasShowing && error == null
        releaseMyTarget()
        if (dismissed) {
            loadMyTarget()
        } else {
            scheduleRetry(retryMyTarget)
        }
        if (wasShowing) {
            if (dismissed || presented) reply(earned) else fallbackTo(Network.ADMOB)
        }
    }

    @JavascriptInterface
    fun showRewarded(requestId: Int) {
        activity.runOnUiThread {
            if (destroyed || (showInFlight && requestId == activeRequestId) ||
                pendingReplies.any { it.requestId == requestId }
            ) return@runOnUiThread
            if (showInFlight || pendingReplies.isNotEmpty()) {
                // Keep the first request intact until its result is dispatched.
                enqueueReply(requestId, false)
                return@runOnUiThread
            }
            showInFlight = true
            activeRequestId = requestId
            triedFallback = false
            ++showGen
            if (allowMyTarget && !isReady(Network.MY_TARGET)) loadMyTarget()
            if (allowAdMob && !isReady(Network.ADMOB)) loadAdMob()
            waitAndShow(8)
        }
    }

    private fun isReady(network: Network): Boolean = when (network) {
        Network.ADMOB -> allowAdMob && admobAd != null
        Network.MY_TARGET -> allowMyTarget && myTargetAd != null && !myTargetLoading && !myTargetShowing
    }

    private fun waitAndShow(triesLeft: Int, generation: Int = showGen) {
        if (destroyed || !showInFlight || generation != showGen) return
        when {
            allowMyTarget && isReady(Network.MY_TARGET) -> showWhenResumed(Network.MY_TARGET)
            allowAdMob && isReady(Network.ADMOB) -> showWhenResumed(Network.ADMOB)
            triesLeft <= 0 || (!admobLoading && !myTargetLoading) -> reply(true)
            else -> handler.postDelayed({ waitAndShow(triesLeft - 1, generation) }, 500L)
        }
    }

    private fun showWhenResumed(network: Network) {
        ++showGen // Stop polling before showing or queuing a fullscreen ad.
        if (resumed) present(network) else pendingPresentation = network
    }

    private fun present(network: Network) {
        when (network) {
            Network.ADMOB -> presentAdMob()
            Network.MY_TARGET -> presentMyTarget()
        }
    }

    private fun fallbackTo(other: Network) {
        if (!triedFallback && isReady(other) && (other != Network.ADMOB || allowAdMob) && (other != Network.MY_TARGET || allowMyTarget)) {
            triedFallback = true
            showWhenResumed(other)
        } else {
            reply(true)
        }
    }

    private fun presentAdMob() {
        val current = admobAd ?: run { fallbackTo(Network.MY_TARGET); return }
        var admobDisplayed = false
        var earned = false

        fun finish(error: String? = null) {
            if (destroyed || admobAd !== current) return
            admobAd = null
            if (error == null) {
                loadAdMob()
                reply(earned)
            } else {
                scheduleRetry(retryAdMob)
                if (admobDisplayed || earned) reply(earned) else fallbackTo(Network.MY_TARGET)
            }
        }

        try {
            current.fullScreenContentCallback = object : FullScreenContentCallback() {
                override fun onAdShowedFullScreenContent() {
                    activity.runOnUiThread {
                        if (admobAd === current) admobDisplayed = true
                    }
                }

                override fun onAdDismissedFullScreenContent() {
                    activity.runOnUiThread { finish() }
                }

                override fun onAdFailedToShowFullScreenContent(error: AdError) {
                    activity.runOnUiThread { finish("ошибка показа AdMob: ${error.message}") }
                }
            }
            current.show(activity) {
                activity.runOnUiThread {
                    if (admobAd === current) earned = true
                }
            }
        } catch (e: Throwable) {
            Log.w(TAG, "show AdMob: ${e.message}")
            finish("ошибка показа AdMob: ${e.message}")
        }
    }

    private fun presentMyTarget() {
        val current = myTargetAd?.takeIf { isReady(Network.MY_TARGET) }
            ?: run { fallbackTo(Network.ADMOB); return }
        myTargetShowing = true
        myTargetDisplayed = false
        myTargetEarned = false
        try {
            current.show(activity)
        } catch (e: Throwable) {
            Log.w(TAG, "show myTarget: ${e.message}")
            finishMyTarget(current, "ошибка показа myTarget: ${e.message}")
        }
    }

    private fun reply(rewarded: Boolean) {
        if (destroyed || !showInFlight) return
        ++showGen
        showInFlight = false
        enqueueReply(activeRequestId, rewarded)
    }

    private fun enqueueReply(requestId: Int, rewarded: Boolean) {
        val shouldPost = resumed && pendingReplies.isEmpty()
        pendingReplies.addLast(AdReply(requestId, rewarded))
        // Recheck resumed when the posted work runs, in case onPause won the race.
        if (shouldPost) webView.post(resumeWork)
    }
}
