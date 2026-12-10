package com.spen.arcade

import android.view.MotionEvent
import android.view.View

/**
 * Читает АБСОЛЮТНЫЙ наклон стилуса, пока перо висит над экраном.
 *
 * S Pen Remote SDK такого не отдаёт — только дельты. Зато обычный MotionEvent
 * при TOOL_TYPE_STYLUS несёт:
 *   AXIS_TILT      — угол между пером и нормалью экрана, радианы [0; ~pi/2]
 *   getOrientation — азимут наклона, радианы [-pi; pi]
 *   AXIS_DISTANCE  — высота над экраном (у Samsung — условные единицы)
 *
 * Вешается на View поверх WebView через setOnHoverListener + setOnTouchListener.
 */
class HoverTiltTracker(private val bridge: SPenBridge) {

    private var maxDistanceSeen = 1f
    private var activeStylusPointerId = MotionEvent.INVALID_POINTER_ID

    fun attach(view: View) {
        view.setOnHoverListener { v, e -> handle(v, e) }
        view.setOnGenericMotionListener { v, e -> handle(v, e) }
        view.setOnTouchListener { v, e -> handle(v, e); false } // не съедаем тачи WebView
        view.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) {}
            override fun onViewDetachedFromWindow(v: View) {
                reset()
            }
        })
    }

    fun reset() {
        activeStylusPointerId = MotionEvent.INVALID_POINTER_ID
        bridge.clearSurface()
    }

    private fun findStylusIndex(e: MotionEvent): Int {
        if (e.pointerCount <= 0) return -1
        if (activeStylusPointerId != MotionEvent.INVALID_POINTER_ID) {
            val idx = e.findPointerIndex(activeStylusPointerId)
            if (idx >= 0 && e.getToolType(idx) == MotionEvent.TOOL_TYPE_STYLUS) {
                return idx
            }
        }
        for (i in 0 until e.pointerCount) {
            if (e.getToolType(i) == MotionEvent.TOOL_TYPE_STYLUS) {
                return i
            }
        }
        return -1
    }

    private fun isStylusActionPointer(e: MotionEvent): Boolean {
        if (e.pointerCount <= 0) return false
        val actionIdx = e.actionIndex
        if (actionIdx !in 0 until e.pointerCount) return false
        val toolType = e.getToolType(actionIdx)
        if (toolType == MotionEvent.TOOL_TYPE_STYLUS) return true
        if (toolType != MotionEvent.TOOL_TYPE_UNKNOWN) return false
        return activeStylusPointerId != MotionEvent.INVALID_POINTER_ID &&
            e.getPointerId(actionIdx) == activeStylusPointerId
    }

    private fun hasActiveStylusInEvent(e: MotionEvent): Boolean {
        if (findStylusIndex(e) >= 0) return true
        if (activeStylusPointerId == MotionEvent.INVALID_POINTER_ID) return false
        val idx = e.findPointerIndex(activeStylusPointerId)
        return idx >= 0 && e.getToolType(idx) == MotionEvent.TOOL_TYPE_UNKNOWN
    }

    private fun dispatchSample(view: View, e: MotionEvent, idx: Int, contact: Boolean) {
        activeStylusPointerId = e.getPointerId(idx)

        val tilt = e.getAxisValue(MotionEvent.AXIS_TILT, idx)
        val orientation = e.getAxisValue(MotionEvent.AXIS_ORIENTATION, idx)
        val rawDist = e.getAxisValue(MotionEvent.AXIS_DISTANCE, idx)

        // AXIS_DISTANCE не нормирован и отличается между моделями — калибруем на лету
        // по максимуму, который реально видели на этом устройстве.
        if (rawDist > maxDistanceSeen) maxDistanceSeen = rawDist
        val dist = if (contact) 0f else (rawDist / maxDistanceSeen).coerceIn(0f, 1f)

        // Боковая кнопка пера без SDK: Android отдаёт её как BUTTON_STYLUS_PRIMARY,
        // но только пока перо в зоне hover или касается экрана.
        bridge.onStylusButton((e.buttonState and MotionEvent.BUTTON_STYLUS_PRIMARY) != 0)

        val nx = (e.getX(idx) / view.width.coerceAtLeast(1)).coerceIn(0f, 1f)
        val ny = (e.getY(idx) / view.height.coerceAtLeast(1)).coerceIn(0f, 1f)
        val press = if (contact) e.getPressure(idx).coerceIn(0f, 1f) else 0f

        bridge.onSurfaceSample(contact, tilt, orientation, dist, nx, ny, press)
    }

    private fun handle(view: View, e: MotionEvent): Boolean {
        if (e.pointerCount <= 0) return false
        when (e.actionMasked) {
            MotionEvent.ACTION_HOVER_ENTER,
            MotionEvent.ACTION_HOVER_MOVE -> {
                val idx = findStylusIndex(e)
                if (idx >= 0) dispatchSample(view, e, idx, contact = false)
            }
            MotionEvent.ACTION_HOVER_EXIT -> {
                if (isStylusActionPointer(e) || findStylusIndex(e) >= 0) {
                    activeStylusPointerId = MotionEvent.INVALID_POINTER_ID
                    val buttonHeld = (e.buttonState and MotionEvent.BUTTON_STYLUS_PRIMARY) != 0
                    bridge.onHoverExit(buttonHeld)
                }
            }
            MotionEvent.ACTION_BUTTON_PRESS,
            MotionEvent.ACTION_BUTTON_RELEASE -> {
                if (findStylusIndex(e) >= 0) {
                    bridge.onStylusButton((e.buttonState and MotionEvent.BUTTON_STYLUS_PRIMARY) != 0)
                }
            }
            MotionEvent.ACTION_DOWN,
            MotionEvent.ACTION_POINTER_DOWN -> {
                val actionIdx = e.actionIndex
                if (actionIdx in 0 until e.pointerCount &&
                    e.getToolType(actionIdx) == MotionEvent.TOOL_TYPE_STYLUS
                ) {
                    dispatchSample(view, e, actionIdx, contact = true)
                }
            }
            MotionEvent.ACTION_MOVE -> {
                val idx = findStylusIndex(e)
                if (idx >= 0) dispatchSample(view, e, idx, contact = true)
            }
            MotionEvent.ACTION_POINTER_UP,
            MotionEvent.ACTION_UP -> {
                if (isStylusActionPointer(e)) {
                    activeStylusPointerId = MotionEvent.INVALID_POINTER_ID
                    val buttonHeld = (e.buttonState and MotionEvent.BUTTON_STYLUS_PRIMARY) != 0
                    bridge.onStylusButton(buttonHeld)
                    bridge.onContactUp(buttonHeld)
                }
            }
            MotionEvent.ACTION_CANCEL -> {
                if (hasActiveStylusInEvent(e)) {
                    activeStylusPointerId = MotionEvent.INVALID_POINTER_ID
                    bridge.clearSurface()
                }
            }
        }
        return false
    }
}
