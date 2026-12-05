package com.spen.arcade

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import ru.rustore.sdk.appupdate.listener.InstallStateUpdateListener
import ru.rustore.sdk.appupdate.manager.RuStoreAppUpdateManager
import ru.rustore.sdk.appupdate.manager.factory.RuStoreAppUpdateManagerFactory
import ru.rustore.sdk.appupdate.model.AppUpdateInfo
import ru.rustore.sdk.appupdate.model.AppUpdateOptions
import ru.rustore.sdk.appupdate.model.AppUpdateType
import ru.rustore.sdk.appupdate.model.InstallState
import ru.rustore.sdk.appupdate.model.InstallStatus
import ru.rustore.sdk.appupdate.model.UpdateAvailability
import ru.rustore.sdk.review.RuStoreReviewManager
import ru.rustore.sdk.review.RuStoreReviewManagerFactory

/**
 * Интеграция RuStore SDK:
 * 1. RuStore In-App Updates (проверка и установка обновлений без выхода из игры).
 * 2. RuStore In-App Review (оценка и отзывы прямо в приложении).
 *
 * Виден из JS как window.RuStoreNative.
 */
class RuStoreBridge(
    private val activity: Activity,
    private val webView: WebView
) {
    companion object {
        private const val TAG = "RuStoreBridge"
        const val RUSTORE_APP_ID = "2063789176"
        const val RUSTORE_CATALOG_URL = "https://www.rustore.ru/catalog/app/com.spen.arcade"
    }

    private var updateManager: RuStoreAppUpdateManager? = null
    private var reviewManager: RuStoreReviewManager? = null
    private var updateInfo: AppUpdateInfo? = null
    @Volatile private var updateAvailable = false

    private val installListener = object : InstallStateUpdateListener {
        override fun onStateUpdated(state: InstallState) {
            if (state.installStatus == InstallStatus.DOWNLOADED) {
                notifyJs("update_downloaded")
                try {
                    val options = AppUpdateOptions.Builder()
                        .appUpdateType(AppUpdateType.FLEXIBLE)
                        .build()
                    updateManager?.completeUpdate(options)
                } catch (e: Throwable) {
                    Log.w(TAG, "completeUpdate: ${e.message}")
                }
            }
        }
    }

    fun start() {
        try {
            updateManager = RuStoreAppUpdateManagerFactory.create(activity)
            updateManager?.registerListener(installListener)
            reviewManager = RuStoreReviewManagerFactory.create(activity)
            checkUpdateSilently()
        } catch (e: Throwable) {
            Log.w(TAG, "RuStore init error: ${e.message}")
        }
    }

    fun onDestroy() {
        try {
            updateManager?.unregisterListener(installListener)
        } catch (e: Throwable) {
            // ignore
        }
    }

    private fun checkUpdateSilently() {
        try {
            updateManager?.getAppUpdateInfo()?.addOnSuccessListener { info ->
                updateInfo = info
                updateAvailable = (info.updateAvailability == UpdateAvailability.UPDATE_AVAILABLE)
                if (updateAvailable) {
                    notifyJs("update_available")
                }
            }?.addOnFailureListener { e ->
                Log.i(TAG, "RuStore silent update check: ${e.message}")
            }
        } catch (e: Throwable) {
            Log.w(TAG, "checkUpdateSilently: ${e.message}")
        }
    }

    @JavascriptInterface
    fun isAvailable(): Boolean = true

    @JavascriptInterface
    fun hasUpdate(): Boolean = updateAvailable

    /** Проверить обновления и запустить скачивание при наличии. */
    @JavascriptInterface
    fun checkUpdate() {
        activity.runOnUiThread {
            try {
                val mgr = updateManager ?: RuStoreAppUpdateManagerFactory.create(activity).also { updateManager = it }
                mgr.getAppUpdateInfo().addOnSuccessListener { info ->
                    updateInfo = info
                    updateAvailable = (info.updateAvailability == UpdateAvailability.UPDATE_AVAILABLE)
                    if (updateAvailable) {
                        startUpdate()
                    } else {
                        notifyJs("up_to_date")
                    }
                }.addOnFailureListener { e ->
                    Log.w(TAG, "checkUpdate failed: ${e.message}")
                    notifyJs("update_error")
                }
            } catch (e: Throwable) {
                Log.w(TAG, "checkUpdate: ${e.message}")
                notifyJs("update_error")
            }
        }
    }

    /** Запустить сценарий обновления (гибкий режим). */
    @JavascriptInterface
    fun startUpdate() {
        val info = updateInfo ?: run {
            checkUpdate()
            return
        }
        activity.runOnUiThread {
            try {
                val options = AppUpdateOptions.Builder()
                    .appUpdateType(AppUpdateType.FLEXIBLE)
                    .build()
                updateManager?.startUpdateFlow(info, options)?.addOnSuccessListener { resultCode ->
                    Log.i(TAG, "startUpdateFlow resultCode: $resultCode")
                }?.addOnFailureListener { e ->
                    Log.w(TAG, "startUpdateFlow failed: ${e.message}")
                    openRuStore()
                }
            } catch (e: Throwable) {
                Log.w(TAG, "startUpdate: ${e.message}")
                openRuStore()
            }
        }
    }

    /**
     * Запросить диалог оценки и отзыва RuStore.
     * Если SDK не смог открыть диалог (например, нет RuStore на устройстве) —
     * аккуратно открываем страницу приложения в браузере.
     */
    @JavascriptInterface
    fun requestReview() {
        activity.runOnUiThread {
            try {
                val mgr = reviewManager ?: RuStoreReviewManagerFactory.create(activity).also { reviewManager = it }
                mgr.requestReviewFlow().addOnSuccessListener { reviewInfo ->
                    mgr.launchReviewFlow(reviewInfo).addOnSuccessListener {
                        Log.i(TAG, "Review flow finished")
                        notifyJs("review_success")
                    }.addOnFailureListener { e ->
                        Log.w(TAG, "launchReviewFlow error: ${e.message}")
                        openRuStore()
                    }
                }.addOnFailureListener { e ->
                    Log.w(TAG, "requestReviewFlow error: ${e.message}")
                    openRuStore()
                }
            } catch (e: Throwable) {
                Log.w(TAG, "requestReview: ${e.message}")
                openRuStore()
            }
        }
    }

    /** Открыть страницу приложения в RuStore (в приложении RuStore или в браузере). */
    @JavascriptInterface
    fun openRuStore() {
        activity.runOnUiThread {
            try {
                val intent = Intent(
                    Intent.ACTION_VIEW,
                    Uri.parse(RUSTORE_CATALOG_URL)
                ).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
                activity.startActivity(intent)
            } catch (e: Throwable) {
                Log.w(TAG, "openRuStore: ${e.message}")
            }
        }
    }

    private fun notifyJs(event: String) {
        webView.post {
            webView.evaluateJavascript(
                "window.__spen && window.__spen.onRuStore && window.__spen.onRuStore('$event');",
                null
            )
        }
    }
}
