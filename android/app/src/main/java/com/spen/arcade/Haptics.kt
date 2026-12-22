package com.spen.arcade

import android.content.Context
import android.os.Build
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager

/**
 * Вибрация игры.
 *
 * Короткие импульсы отдаются системными эффектами (они ощутимо чётче
 * одинакового «зуммерного» oneshot), длинные — с амплитудой, если железо
 * её умеет. Вибратор кэшируется: BIRD HUNT в автоматическом режиме зовёт
 * vibrate() десятки раз в секунду, и повторный getSystemService() там лишний.
 */
object Haptics {
    private var vibrator: Vibrator? = null
    private var amplitudeControl = false

    private fun vibrator(context: Context): Vibrator? {
        vibrator?.let { return it }
        val app = context.applicationContext
        val v = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            (app.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            app.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        } ?: return null
        amplitudeControl = v.hasAmplitudeControl()
        vibrator = v
        return v
    }

    /**
     * @param ms желаемая длительность: до 14 мс — тик, до 30 мс — щелчок,
     *           длиннее — обычный импульс с амплитудой.
     * @param strength 0..1; для системных эффектов выбирает лёгкий,
     *                 обычный или тяжёлый щелчок, для длинных — амплитуду.
     * @param scale множитель силы вибрации 0..2 (1 = текущее поведение,
     *              0 = выключено); масштабирует и длительность, и амплитуду.
     */
    fun buzz(context: Context, ms: Int, strength: Float, scale: Float = 1f) {
        val v = vibrator(context) ?: return
        if (!v.hasVibrator()) return
        val k = scale.coerceIn(0f, 2f)
        if (k <= 0f) return
        val effMs = (ms * k).toInt().coerceAtLeast(1)
        val level = (strength * k).coerceIn(0.05f, 1f)
        val effect = when {
            effMs <= 14 -> VibrationEffect.createPredefined(
                if (level < 0.45f) VibrationEffect.EFFECT_TICK else VibrationEffect.EFFECT_CLICK
            )
            effMs <= 30 -> VibrationEffect.createPredefined(
                if (level < 0.6f) VibrationEffect.EFFECT_CLICK else VibrationEffect.EFFECT_HEAVY_CLICK
            )
            else -> VibrationEffect.createOneShot(
                effMs.coerceIn(30, 400).toLong(),
                if (amplitudeControl) (level * 255).toInt().coerceAtLeast(1)
                else VibrationEffect.DEFAULT_AMPLITUDE
            )
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            v.vibrate(effect, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_TOUCH))
        } else {
            v.vibrate(effect)
        }
    }
}
