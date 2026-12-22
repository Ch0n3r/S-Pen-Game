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
import com.yandex.mobile.ads.common.AdError as YandexAdError
import com.yandex.mobile.ads.common.AdRequest as YandexAdRequest
import com.yandex.mobile.ads.common.AdRequestError as YandexAdRequestError
import com.yandex.mobile.ads.common.ImpressionData as YandexImpressionData
import com.yandex.mobile.ads.rewarded.Reward as YandexReward
import com.yandex.mobile.ads.rewarded.RewardedAd as YandexRewardedAd
import com.yandex.mobile.ads.rewarded.RewardedAdEventListener as YandexRewardedAdEventListener
import com.yandex.mobile.ads.rewarded.RewardedAdLoadListener as YandexRewardedAdLoadListener
import com.yandex.mobile.ads.rewarded.RewardedAdLoader as YandexRewardedAdLoader

/**
 * Реклама за награду (возрождение после проигрыша). Виден из JS как window.AdsNative.
 *
 * Поддерживает две рекламные сети:
 * 1. Google AdMob — для Google Play (non-RF).
 * 2. Яндекс Реклама — для RuStore и пользователей в РФ.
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

    private enum class Network { ADMOB, YANDEX }
    private enum class Region { RF, GLOBAL }

    /** Гео-переключатель рекламных сетей: РФ → Яндекс Реклама, остальные → AdMob. */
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

    private val allowYandex: Boolean get() = region == Region.RF && yandexUnitId.isNotEmpty()
    private val allowAdMob: Boolean get() = region == Region.GLOBAL && admobEnabled
    private class AdReply(val requestId: Int, val rewarded: Boolean)

    // SDK and lifecycle state is confined to the main thread.
    private val handler = Handler(Looper.getMainLooper())
    private val retryAdMob = Runnable { loadAdMob() }
    private val retryYandex = Runnable { loadYandex() }
    private var mobileAdsInitialized = false
    private var consentRequested = false
    private var consentResolved = false
    private var admobAd: AdMobRewardedAd? = null
    private var yandexLoader: YandexRewardedAdLoader? = null
    private var yandexAd: YandexRewardedAd? = null
    private var admobLoading = false
    private var yandexLoading = false
    private var yandexShowing = false
    private var yandexDisplayed = false
    private var yandexEarned = false
    @Volatile private var resumed = true
    @Volatile private var destroyed = false
    private val pendingReplies = ArrayDeque<AdReply>()
    private var pendingPresentation: Network? = null
    private var showInFlight = false
    private var activeRequestId = 0
    private var showGen = 0
    private var triedFallback = false

    private val yandexUnitId: String by lazy {
        try {
            activity.getString(R.string.yandex_rewarded_ad_unit).trim()
        } catch (_: Throwable) {
            ""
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
        Log.i(TAG, "ads region=${region.name.lowercase()} admob=${allowAdMob} yandex=${allowYandex}")
        if (allowYandex) loadYandex()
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
        releaseYandex()
        try {
            yandexLoader?.cancelLoading()
        } catch (e: Throwable) {
            Log.w(TAG, "cancel Yandex loading: ${e.message}")
        }
        yandexLoader = null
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

    private fun loadYandex() {
        if (destroyed || !allowYandex || yandexLoading || yandexAd != null) return
        handler.removeCallbacks(retryYandex)
        yandexLoading = true
        try {
            val loader = yandexLoader ?: YandexRewardedAdLoader(activity).also { yandexLoader = it }
            val request = YandexAdRequest.Builder(yandexUnitId).build()
            loader.loadAd(request, object : YandexRewardedAdLoadListener {
                override fun onAdLoaded(rewarded: YandexRewardedAd) {
                    activity.runOnUiThread {
                        if (!destroyed && yandexLoading) {
                            yandexAd = rewarded
                            yandexLoading = false
                            Log.i(TAG, "Yandex loaded (unit=$yandexUnitId)")
                        }
                    }
                }

                override fun onAdFailedToLoad(error: YandexAdRequestError) {
                    Log.i(TAG, "Yandex error (${error.code}): ${error.description}")
                    activity.runOnUiThread {
                        if (destroyed) return@runOnUiThread
                        yandexLoading = false
                        scheduleRetry(retryYandex)
                    }
                }
            })
        } catch (e: Throwable) {
            yandexLoading = false
            Log.w(TAG, "loadYandex: ${e.message}")
            scheduleRetry(retryYandex)
        }
    }

    private fun scheduleRetry(task: Runnable) {
        if (destroyed) return
        handler.removeCallbacks(task)
        handler.postDelayed(task, RETRY_DELAY_MS)
    }

    private fun releaseYandex() {
        val rewardedAd = yandexAd
        yandexAd = null
        yandexLoading = false
        yandexShowing = false
        yandexDisplayed = false
        yandexEarned = false
        if (rewardedAd != null) {
            try {
                rewardedAd.setAdEventListener(null)
            } catch (e: Throwable) {
                Log.w(TAG, "detach Yandex listener: ${e.message}")
            }
        }
    }

    private fun finishYandex(ad: YandexRewardedAd?, error: String? = null) {
        if (destroyed || yandexAd !== ad) return
        val wasShowing = yandexShowing
        val earned = yandexEarned
        val presented = yandexDisplayed || earned
        val dismissed = wasShowing && error == null
        releaseYandex()
        if (dismissed) {
            loadYandex()
        } else {
            scheduleRetry(retryYandex)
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
            if (allowYandex && !isReady(Network.YANDEX)) loadYandex()
            if (allowAdMob && !isReady(Network.ADMOB)) loadAdMob()
            waitAndShow(8)
        }
    }

    private fun isReady(network: Network): Boolean = when (network) {
        Network.ADMOB -> allowAdMob && admobAd != null
        Network.YANDEX -> allowYandex && yandexAd != null && !yandexLoading && !yandexShowing
    }

    private fun waitAndShow(triesLeft: Int, generation: Int = showGen) {
        if (destroyed || !showInFlight || generation != showGen) return
        when {
            allowYandex && isReady(Network.YANDEX) -> showWhenResumed(Network.YANDEX)
            allowAdMob && isReady(Network.ADMOB) -> showWhenResumed(Network.ADMOB)
            triesLeft <= 0 || (!admobLoading && !yandexLoading) -> reply(true)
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
            Network.YANDEX -> presentYandex()
        }
    }

    private fun fallbackTo(other: Network) {
        if (!triedFallback && isReady(other) && (other != Network.ADMOB || allowAdMob) && (other != Network.YANDEX || allowYandex)) {
            triedFallback = true
            showWhenResumed(other)
        } else {
            reply(true)
        }
    }

    private fun presentAdMob() {
        val current = admobAd ?: run { fallbackTo(Network.YANDEX); return }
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
                if (admobDisplayed || earned) reply(earned) else fallbackTo(Network.YANDEX)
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

    private fun presentYandex() {
        val current = yandexAd?.takeIf { isReady(Network.YANDEX) }
            ?: run { fallbackTo(Network.ADMOB); return }
        yandexShowing = true
        yandexDisplayed = false
        yandexEarned = false
        try {
            current.setAdEventListener(object : YandexRewardedAdEventListener {
                override fun onAdShown() {
                    activity.runOnUiThread {
                        if (yandexAd === current && yandexShowing) yandexDisplayed = true
                    }
                }

                override fun onAdFailedToShow(adError: YandexAdError) {
                    Log.w(TAG, "Yandex failedToShow (unit=$yandexUnitId): ${adError.description}")
                    activity.runOnUiThread { finishYandex(current, "ошибка показа Yandex: ${adError.description}") }
                }

                override fun onAdDismissed() {
                    activity.runOnUiThread { finishYandex(current) }
                }

                override fun onAdClicked() {}

                override fun onAdImpression(impressionData: YandexImpressionData?) {}

                override fun onRewarded(reward: YandexReward) {
                    activity.runOnUiThread {
                        if (yandexAd === current && yandexShowing) yandexEarned = true
                    }
                }
            })
            current.show(activity)
        } catch (e: Throwable) {
            Log.w(TAG, "show Yandex: ${e.message}")
            finishYandex(current, "ошибка показа Yandex: ${e.message}")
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
