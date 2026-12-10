package com.spen.arcade

import android.annotation.SuppressLint
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback

class MainActivity : ComponentActivity() {

    private lateinit var webView: WebView
    private lateinit var bridge: SPenBridge
    private lateinit var hoverTracker: HoverTiltTracker
    private lateinit var nearby: NearbyBridge
    private lateinit var ruStore: RuStoreBridge
    private lateinit var ads: AdsBridge

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            setBackgroundColor(0xFF05070F.toInt())
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
                WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
            }
        }
        setContentView(webView)
        goFullscreen()
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        // Системную кнопку «назад» отдаём игре: она сама решает, что это —
        // пауза, выход из мини-игры или закрытие приложения из хаба.
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript(
                    "window.__spen && window.__spen.onBack ? window.__spen.onBack() : 'exit';"
                ) { result ->
                    if (result?.contains("exit") == true) finish()
                }
            }
        })

        bridge = SPenBridge(this, webView)
        // Имя ровно "SPenNative" — под него написан web/src/input/PenInput.ts
        webView.addJavascriptInterface(bridge, "SPenNative")
        hoverTracker = HoverTiltTracker(bridge).apply { attach(webView) }

        // Достижения и облачное сохранение — отдельным объектом в JS.
        val games = PlayGamesBridge(this, webView)
        webView.addJavascriptInterface(games, "PlayGamesNative")
        games.start()

        // Игра вдвоём: устройства рядом.
        nearby = NearbyBridge(this, webView)
        webView.addJavascriptInterface(nearby, "NearbyNative")

        // Реклама за возрождение.
        ads = AdsBridge(this, webView)
        webView.addJavascriptInterface(ads, "AdsNative")
        ads.start()

        // RuStore: обновления и отзывы.
        ruStore = RuStoreBridge(this, webView)
        webView.addJavascriptInterface(ruStore, "RuStoreNative")
        ruStore.start()

        bridge.connect { connected ->
            webView.post {
                webView.evaluateJavascript(
                    "window.__spen && window.__spen.onNativeReady($connected);", null
                )
            }
        }

        // Билд из AI Studio кладём в app/src/main/assets/game/
        webView.loadUrl("file:///android_asset/game/index.html")
    }

    private fun goFullscreen() {
        window.decorView.systemUiVisibility = (
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                or View.SYSTEM_UI_FLAG_FULLSCREEN
                or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
            )
    }

    // Шторка или системный диалог возвращают панели навигации — прячем снова.
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) goFullscreen()
    }

    override fun onResume() {
        super.onResume()
        goFullscreen()
        webView.onResume()
        ads.onResume()
        bridge.reconnectIfNeeded()
    }

    override fun onPause() {
        ads.onPause()
        hoverTracker.reset()
        webView.onPause()
        super.onPause()
    }

    override fun onRequestPermissionsResult(code: Int, permissions: Array<String>, results: IntArray) {
        super.onRequestPermissionsResult(code, permissions, results)
        if (code == NearbyBridge.RC_PERMISSIONS) {
            nearby.onPermissions(results.isNotEmpty() && results.all { it == android.content.pm.PackageManager.PERMISSION_GRANTED })
        }
    }

    override fun onDestroy() {
        ads.onDestroy()
        ruStore.onDestroy()
        nearby.disconnect()
        bridge.disconnect()
        webView.destroy()
        super.onDestroy()
    }
}
