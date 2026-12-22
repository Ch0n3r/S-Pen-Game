package com.spen.arcade

import android.app.Activity
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import com.samsung.android.sdk.penremote.AirMotionEvent
import com.samsung.android.sdk.penremote.ButtonEvent
import com.samsung.android.sdk.penremote.SpenEvent
import com.samsung.android.sdk.penremote.SpenEventListener
import com.samsung.android.sdk.penremote.SpenRemote
import com.samsung.android.sdk.penremote.SpenUnit
import com.samsung.android.sdk.penremote.SpenUnitManager
import org.json.JSONObject
import java.util.Locale
import kotlin.math.abs

/**
 * Мост между Samsung S Pen Remote SDK и веб-игрой в WebView.
 *
 * Два независимых канала ввода сводятся в один поток состояния пера:
 *
 *  1. AIR MOTION (перо в воздухе) — SDK отдаёт ТОЛЬКО дельты углового движения
 *     (deltaX/deltaY в условной доле [-1..1] за тик). Абсолютного наклона в воздухе не
 *     существует: гироскоп пера не знает, где «ноль». Поэтому дельты
 *     интегрируются с утечкой к нулю — см. accumulateAirMotion.
 *
 *  2. HOVER TILT (перо над экраном, <~1.5 см) — MotionEvent.AXIS_TILT даёт
 *     честный АБСОЛЮТНЫЙ угол. Он же гасит накопленный дрейф первого канала.
 *
 * Два подвоха этого SDK, стоящие отдельного упоминания:
 *  - connect() принимает ТОЛЬКО Activity-контекст (сам SDK проверяет это
 *    и иначе бросает исключение), поэтому конструктор требует Activity.
 *  - SDK биндится к сервису пакета com.samsung.android.service.aircommand,
 *    значит на Android 11+ нужен <queries> в манифесте, иначе система просто
 *    скроет сервис и связь не установится.
 */
class SPenBridge(
    private val activity: Activity,
    private val webView: WebView
) {
    companion object {
        private const val TAG = "SPenBridge"

        /** Сколько градусов hover-наклона считаем «полным отклонением». */
        private const val FULL_TILT_DEG = 32f
        /** Утечка накопленного отклонения к нулю, доля в секунду. */
        private const val LEAK_PER_SEC = 0.55f
        /** Доверие абсолютному hover-наклону при слиянии каналов. */
        private const val HOVER_FUSION = 0.25f
        private const val LONG_PRESS_MS = 420L

        /**
         * Во что превращать дельты air motion.
         *
         * getDeltaX/getDeltaY отдают НЕ градусы, а долю в диапазоне -1..1, где
         * 1.0 — это примерно «провести пером через весь экран». Реальные
         * значения за событие — тысячные и сотые. Здесь накапливаем их
         * в отклонение [-1;1], где комфортный взмах кистью (суммарно ~0.35)
         * даёт полное отклонение.
         */
        private const val AIR_GAIN = 3.0f
    }

    // ---- состояние, читаемое из JS ------------------------------------------
    private val stateLock = Any()
    @Volatile private var tiltX = 0f
    @Volatile private var tiltY = 0f
    @Volatile private var buttonDown = false
    private var buttonFromFallback = false
    private var fallbackGraceUntilNs = 0L
    @Volatile private var hovering = false
    @Volatile private var contact = false
    @Volatile private var hoverX = 0.5f
    @Volatile private var hoverY = 0.5f
    @Volatile private var hoverDistance = 1f
    @Volatile private var pressure = 0f
    @Volatile private var seq = 0L
    @Volatile private var airMotionAvailable = false
    @Volatile private var connected = false

    // Абсолютный наклон, как его отдаёт hover, и запомненная нейтраль.
    // Перо в руке естественно лежит под 40-50° к перпендикуляру экрана,
    // поэтому «ноль» — это НЕ вертикальное перо, а то положение, в котором
    // игрок держал стилус в момент калибровки.
    @Volatile private var absRollDeg = 0f
    @Volatile private var absPitchDeg = 0f
    @Volatile private var biasRollDeg = 0f
    @Volatile private var biasPitchDeg = 0f
    @Volatile private var hoverSeen = false

    /** Канал air motion в нормированных единицах [-1;1]. */
    @Volatile private var airX = 0f
    @Volatile private var airY = 0f

    // Диагностика: без неё невозможно отличить «события не приходят»
    // от «приходят, но мы их неправильно масштабируем».
    // Сырые дельты, накопленные с прошлого опроса. Отдельный канал от наклона:
    // наклон самоцентрируется утечкой (это нужно самолёту), а прицелу нужно
    // относительное указание без возврата к центру — как у мыши.
    private var pendingDx = 0f
    private var pendingDy = 0f

    @Volatile private var airEvents = 0L
    @Volatile private var lastDx = 0f
    @Volatile private var lastDy = 0f
    @Volatile private var maxDelta = 0f

    private var buttonDownAt = 0L
    private var lastPollNs = 0L
    private var unitManager: SpenUnitManager? = null
    private var airMotionUnit: SpenUnit? = null
    private var buttonUnit: SpenUnit? = null

    /**
     * Поднимаем SDK. Неудача — не ошибка, а штатный сценарий: на устройстве
     * без Air Actions игра работает на hover-наклоне.
     */
    @Volatile private var connecting = false
    @Volatile private var remoteUnavailable = false

    /** Перо вернули на связь (зарядили, включили Bluetooth) — подключаемся заново. */
    fun reconnectIfNeeded() {
        if (!remoteUnavailable && !connected && !connecting) connect { }
    }

    private var attempts = 0
    private var connectedAtNs = 0L
    private var lastRetryNs = 0L

    /**
     * Сторож связи. Бывает, что на старте сервис S Pen ещё не готов:
     * подключение срывается или «успешно» проходит, но события движения
     * не идут — игра тогда не видит перо до перезапуска. Поэтому, пока
     * перо молчит, раз в несколько секунд переподключаемся заново
     * (ограниченное число раз, чтобы не дёргать сервис вечно).
     */
    private fun watchdog() {
        if (remoteUnavailable || connecting || attempts >= 6) return
        val now = System.nanoTime()
        if (now - lastRetryNs < 4_000_000_000L) return
        val silent = connected && airMotionAvailable && airEvents == 0L &&
            now - connectedAtNs > 6_000_000_000L
        if (connected && !silent) return
        lastRetryNs = now
        attempts++
        activity.runOnUiThread {
            try {
                if (silent) {
                    connected = false
                    SpenRemote.getInstance().disconnect(activity)
                }
            } catch (e: Throwable) {
                Log.w(TAG, "watchdog disconnect: ${e.message}")
            }
            connect { }
        }
    }

    fun connect(onReady: (Boolean) -> Unit) {
        if (remoteUnavailable) {
            onReady(false)
            return
        }
        connecting = true
        lastRetryNs = System.nanoTime()
        val remote = try {
            SpenRemote.getInstance().takeIf {
                airMotionAvailable = it.isFeatureEnabled(SpenRemote.FEATURE_TYPE_AIR_MOTION)
                airMotionAvailable || it.isFeatureEnabled(SpenRemote.FEATURE_TYPE_BUTTON)
            }
        } catch (e: Throwable) {
            Log.w(TAG, "S Pen Framework недоступен: ${e.message}")
            null
        }
        if (remote == null) {
            // Эти возможности относятся к устройству, а не к заряду или связи пера.
            remoteUnavailable = true
            Log.i(TAG, "S Pen Remote недоступен; остаётся ввод с дигитайзера")
            connecting = false
            onReady(false)
            return
        }

        remote.setConnectionStateChangeListener { state ->
            connected = state == SpenRemote.State.CONNECTED
            if (!connected) {
                unitManager = null
                Log.i(TAG, "S Pen отключился, состояние=$state")
            }
        }

        // Висящее с прошлого раза соединение мешает новому — сначала рвём его.
        try {
            if (remote.isConnected) remote.disconnect(activity)
        } catch (e: Throwable) {
            Log.w(TAG, "disconnect перед connect: ${e.message}")
        }

        try {
            remote.connect(activity, object : SpenRemote.ConnectionResultCallback {
                override fun onSuccess(manager: SpenUnitManager) {
                    unitManager = manager
                    connected = true
                    connecting = false
                    connectedAtNs = System.nanoTime()
                    registerAirMotion(manager)
                    registerButton(manager)
                    webView.post { onReady(true) }
                }

                override fun onFailure(error: Int) {
                    if (error == SpenRemote.Error.UNSUPPORTED_DEVICE) remoteUnavailable = true
                    val reason = when (error) {
                        SpenRemote.Error.UNSUPPORTED_DEVICE -> "устройство не поддерживается"
                        SpenRemote.Error.CONNECTION_FAILED -> "не удалось подключиться"
                        else -> "неизвестная ошибка ($error)"
                    }
                    Log.w(TAG, "S Pen Remote недоступен: $reason")
                    connecting = false
                    webView.post { onReady(false) }
                }
            })
        } catch (e: Throwable) {
            Log.w(TAG, "connect() упал: ${e.message}")
            connecting = false
            onReady(false)
        }
    }

    private fun registerAirMotion(manager: SpenUnitManager) {
        val unit = manager.getUnit(SpenUnit.TYPE_AIR_MOTION) ?: return
        airMotionUnit = unit
        manager.registerSpenEventListener(SpenEventListener { event: SpenEvent ->
            val air = AirMotionEvent(event)
            accumulateAirMotion(air.deltaX, air.deltaY)
        }, unit)
    }

    private fun registerButton(manager: SpenUnitManager) {
        val unit = manager.getUnit(SpenUnit.TYPE_BUTTON) ?: return
        buttonUnit = unit
        manager.registerSpenEventListener(SpenEventListener { event: SpenEvent ->
            var discreteKind: String? = null
            var discreteHeld = 0L
            synchronized(stateLock) {
                when (ButtonEvent(event).action) {
                    ButtonEvent.ACTION_DOWN -> {
                        buttonDown = true
                        buttonFromFallback = false
                        buttonDownAt = System.currentTimeMillis()
                        discreteKind = "button_down"
                    }
                    ButtonEvent.ACTION_UP -> {
                        buttonDown = false
                        buttonFromFallback = false
                        val held = System.currentTimeMillis() - buttonDownAt
                        discreteKind = if (held >= LONG_PRESS_MS) "button_long" else "button_tap"
                        discreteHeld = held
                    }
                }
            }
            discreteKind?.let { emitDiscrete(it, discreteHeld) }
        }, unit)
    }

    /**
     * Накопление дельт воздушного жеста в отклонение.
     *
     * Никакой мёртвой зоны здесь нет намеренно: дельты приходят порядка
     * тысячных, и любой осмысленный порог просто съел бы весь сигнал.
     * Дрожь гасится утечкой в decay() и фильтром One Euro на стороне игры.
     *
     * Утечка живёт НЕ здесь, а в decay(), который тикает каждый кадр:
     * иначе, когда игрок перестаёт двигать пером, события прекращаются
     * и последнее отклонение застывает навсегда.
     */
    private fun accumulateAirMotion(deltaX: Float, deltaY: Float) {
        synchronized(stateLock) {
            airEvents++
            lastDx = deltaX
            lastDy = deltaY
            val mag = maxOf(abs(deltaX), abs(deltaY))
            if (mag > maxDelta) maxDelta = mag

            // Дельты берём как есть: на устройстве их система координат совпадает
            // с той, в которой игра ждёт наклон. Разворот по ориентации экрана
            // здесь пробовали — он ломает оси в меню и настройках.
            val dx = deltaX
            val dy = deltaY

            pendingDx += dx
            pendingDy += dy

            airX = (airX + dx * AIR_GAIN).coerceIn(-1.4f, 1.4f)
            airY = (airY + dy * AIR_GAIN).coerceIn(-1.4f, 1.4f)
            publishLocked()
        }
    }

    /** Сводит оба канала в итоговый наклон. Hover, когда он есть, — истина. */
    private fun publishLocked() {
        if (hovering) {
            val hx = ((absRollDeg - biasRollDeg) / FULL_TILT_DEG).coerceIn(-1f, 1f)
            val hy = ((absPitchDeg - biasPitchDeg) / FULL_TILT_DEG).coerceIn(-1f, 1f)
            // Держим air-канал синхронно, чтобы при выходе из hover
            // управление не прыгнуло на старое накопленное значение.
            airX += (hx - airX) * HOVER_FUSION
            airY += (hy - airY) * HOVER_FUSION
            tiltX = hx
            tiltY = hy
        } else {
            tiltX = airX.coerceIn(-1f, 1f)
            tiltY = airY.coerceIn(-1f, 1f)
        }
    }

    /**
     * Вызывается из HoverTiltTracker, пока перо висит над экраном или касается его.
     * Абсолютный наклон пересиливает накопленный дрейф гироскопа.
     * hovering остаётся true и при контакте для совместимости с существующими играми.
     */
    fun onSurfaceSample(
        isContact: Boolean,
        tiltRad: Float,
        orientationRad: Float,
        distance: Float,
        nx: Float,
        ny: Float,
        press: Float
    ) {
        synchronized(stateLock) {
            fallbackGraceUntilNs = 0L
            hovering = true
            contact = isContact
            hoverX = nx
            hoverY = ny
            hoverDistance = distance
            pressure = press

            // AXIS_TILT — угол от перпендикуляра к экрану, getOrientation() — куда наклонён.
            // Раскладываем на две оси так же, как это делает PointerEvent в вебе.
            val deg = Math.toDegrees(tiltRad.toDouble()).toFloat()
            absRollDeg = (deg * Math.sin(orientationRad.toDouble())).toFloat()
            absPitchDeg = (-deg * Math.cos(orientationRad.toDouble())).toFloat()

            // Первое же hover-событие задаёт нейтраль, если её ещё не брали:
            // иначе игрок стартует с максимальным отклонением в одну сторону.
            if (!hoverSeen) {
                hoverSeen = true
                biasRollDeg = absRollDeg
                biasPitchDeg = absPitchDeg
            }

            publishLocked()
            seq++ // Свежесть экранного ввода: дельты Air Motion этот счётчик не меняют.
        }
    }

    fun onHoverExit(buttonHeld: Boolean = false) {
        synchronized(stateLock) {
            hovering = false
            contact = false
            hoverDistance = 1f
            pressure = 0f
            if (buttonFromFallback) {
                if (buttonHeld) {
                    fallbackGraceUntilNs = System.nanoTime() + 120_000_000L
                } else {
                    buttonDown = false
                    buttonFromFallback = false
                    fallbackGraceUntilNs = 0L
                }
            }
            seq++
        }
    }

    fun onContactUp(buttonHeld: Boolean = false) {
        synchronized(stateLock) {
            hovering = false
            contact = false
            hoverDistance = 1f
            pressure = 0f
            if (buttonFromFallback) {
                if (buttonHeld) {
                    fallbackGraceUntilNs = System.nanoTime() + 120_000_000L
                } else {
                    buttonDown = false
                    buttonFromFallback = false
                    fallbackGraceUntilNs = 0L
                }
            }
            seq++
        }
    }

    fun clearSurface() {
        synchronized(stateLock) {
            hovering = false
            contact = false
            hoverDistance = 1f
            pressure = 0f
            fallbackGraceUntilNs = 0L
            if (buttonFromFallback) {
                buttonDown = false
                buttonFromFallback = false
            }
            seq++
        }
    }

    /**
     * Боковая кнопка, пойманная как MotionEvent. Нужна, пока SDK не подключён:
     * на устройствах без Air Actions это единственный источник нажатий.
     */
    fun onStylusButton(down: Boolean) {
        var discreteKind: String? = null
        var discreteHeld = 0L
        synchronized(stateLock) {
            if (connected) return  // при живом SDK источник истины — он
            if (down && !buttonDown) {
                buttonDown = true
                buttonFromFallback = true
                buttonDownAt = System.currentTimeMillis()
                discreteKind = "button_down"
            } else if (!down && buttonDown) {
                buttonDown = false
                buttonFromFallback = false
                val held = System.currentTimeMillis() - buttonDownAt
                discreteKind = if (held >= LONG_PRESS_MS) "button_long" else "button_tap"
                discreteHeld = held
            }
        }
        discreteKind?.let { emitDiscrete(it, discreteHeld) }
    }

    /** Текущее положение пера принимается за нейтраль по обоим каналам. */
    @JavascriptInterface
    fun calibrate() {
        synchronized(stateLock) {
            airX = 0f; airY = 0f
            tiltX = 0f; tiltY = 0f
            if (hoverSeen) {
                biasRollDeg = absRollDeg
                biasPitchDeg = absPitchDeg
            }
        }
    }

    /** Сырые значения для экрана диагностики в игре. */
    @JavascriptInterface
    fun debugState(): String = synchronized(stateLock) {
        JSONObject().apply {
            put("absRoll", absRollDeg)
            put("absPitch", absPitchDeg)
            put("biasRoll", biasRollDeg)
            put("biasPitch", biasPitchDeg)
            put("airX", airX)
            put("airY", airY)
            put("airEvents", airEvents)
            put("lastDx", lastDx)
            put("lastDy", lastDy)
            put("maxDelta", maxDelta)
            put("connected", connected)
            put("airMotion", airMotionAvailable)
            put("hoverSeen", hoverSeen)
        }.toString()
    }

    /**
     * Единственный метод, который JS дёргает каждый кадр.
     * Возвращаем JSON-строку: @JavascriptInterface не умеет структуры,
     * а строка парсится за ~10 мкс и не создаёт GC-давления.
     */
    /**
     * Утечка накопленного отклонения к нулю. Тикает каждый кадр из pollState.
     *
     * Делает управление самоцентрирующимся: игрок возвращает перо в нейтраль
     * естественным движением, а не ищет точку калибровки. И заодно
     * не даёт отклонению застыть, когда события перестали приходить.
     */
    private fun decayLocked() {
        val now = System.nanoTime()
        val dt = if (lastPollNs == 0L) 0f
                 else ((now - lastPollNs) / 1e9f).coerceIn(0f, 0.25f)
        lastPollNs = now
        if (dt <= 0f || hovering) return

        val leak = Math.pow((1f - LEAK_PER_SEC).toDouble(), dt.toDouble()).toFloat()
        airX *= leak
        airY *= leak
        tiltX = airX.coerceIn(-1f, 1f)
        tiltY = airY.coerceIn(-1f, 1f)
    }

    @JavascriptInterface
    fun pollState(): String {
        watchdog()
        return synchronized(stateLock) {
            decayLocked()
            if (buttonFromFallback && !hovering && !contact &&
                fallbackGraceUntilNs != 0L && System.nanoTime() > fallbackGraceUntilNs
            ) {
                buttonDown = false
                buttonFromFallback = false
                fallbackGraceUntilNs = 0L
            }
            val dx = pendingDx
            val dy = pendingDy
            pendingDx = 0f
            pendingDy = 0f
            JSONObject().apply {
                put("dx", dx)
                put("dy", dy)
                put("ok", true)
                put("tiltX", tiltX)
                put("tiltY", tiltY)
                put("button", buttonDown)
                put("hover", hovering)
                put("contact", contact)
                put("hx", hoverX)
                put("hy", hoverY)
                put("hdist", hoverDistance)
                put("pressure", pressure)
                put("seq", seq)
                // Игра показывает «перо отключилось», когда связь была и пропала.
                put("connected", connected)
                put("airMotion", airMotionAvailable && connected)
            }.toString()
        }
    }
    /** ms — длительность, strength 0..1 — плотность; короткие идут системными эффектами. */
    @JavascriptInterface
    fun vibrate(ms: Int, strength: Double) = Haptics.buzz(activity, ms, strength.toFloat(), 1f)

    /** То же, но с множителем силы: scale 1.0 = текущая сила, 0 = без вибрации. */
    @JavascriptInterface
    fun vibrateScaled(ms: Int, strength: Double, scale: Double) =
        Haptics.buzz(activity, ms, strength.toFloat(), scale.toFloat())

    /** Язык телефона (ISO 639-1). WebView в APK отдаёт свою локаль, поэтому
     *  авто-выбор языка интерфейса опирается на системную локаль Android. */
    @JavascriptInterface
    fun deviceLocale(): String = Locale.getDefault().language

    /** Модель устройства (Build.MODEL), чтобы веб скрыл air-игры без S Pen
     *  с гироскопом. Список поддерживаемых моделей — в web/src/core/DeviceSupport.ts. */
    @JavascriptInterface
    fun deviceModel(): String = android.os.Build.MODEL ?: ""

    /** Открыть ссылку во внешнем браузере. Только https — игра не должна
     *  уметь запускать произвольные схемы. */
    @JavascriptInterface
    fun openUrl(url: String) {
        if (!url.startsWith("https://")) return
        activity.runOnUiThread {
            try {
                activity.startActivity(
                    android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url))
                )
            } catch (e: Throwable) {
                Log.w(TAG, "openUrl: ${e.message}")
            }
        }
    }

    /** Дискретные события кнопки пушим в JS, чтобы не терять быстрые тапы между кадрами. */
    private fun emitDiscrete(kind: String, held: Long) {
        val js = "window.__spen && window.__spen.onEvent('$kind', $held);"
        webView.post { webView.evaluateJavascript(js, null) }
    }

    fun disconnect() {
        try {
            unitManager?.let { m ->
                airMotionUnit?.let { m.unregisterSpenEventListener(it) }
                buttonUnit?.let { m.unregisterSpenEventListener(it) }
            }
            if (!remoteUnavailable) SpenRemote.getInstance().disconnect(activity)
        } catch (e: Throwable) {
            Log.w(TAG, "disconnect(): ${e.message}")
        }
        unitManager = null
        airMotionUnit = null
        buttonUnit = null
        connected = false
    }
}
