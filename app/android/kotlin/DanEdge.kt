package com.manjunathhari.dan

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.DashPathEffect
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.drawable.GradientDrawable
import android.os.SystemClock
import android.view.View

/**
 * The amber glass edge Dan shows on the phone while he uses an app (docs/phone-hands.md, mock
 * rides/edge-glow): drawn by DanHands in an accessibility overlay that never takes touches, so
 * the app works underneath. Only the stop pill on top (DanHands.showBar) takes a tap.
 *
 * - LOOK: a thin soft amber line round the screen edge.
 * - ACT: a thick amber glass band with a gold sheen that slowly breathes; each tap flashes a ring.
 * - A money button Dan stopped at gets a dashed amber outline: the user taps it.
 */
class DanEdge(ctx: Context) : View(ctx) {
    enum class Mode { LOOK, ACT }

    companion object {
        val AMBER = Color.rgb(0xFF, 0xAE, 0x2B)
        private val GOLD = Color.rgb(0xFF, 0xD6, 0x8C)
        private const val RING_MS = 700L

        /** The stop pill's dark glass background with an amber rim. */
        fun pillBackground(ctx: Context, strong: Boolean): GradientDrawable = GradientDrawable().apply {
            val dp = ctx.resources.displayMetrics.density
            cornerRadius = 20 * dp
            setColor(Color.argb(200, 40, 26, 8))
            setStroke((if (strong) 1.5f else 1f).times(dp).toInt().coerceAtLeast(1), if (strong) AMBER else Color.argb(150, 255, 190, 90))
        }
    }

    private val dp = ctx.resources.displayMetrics.density
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val box = RectF()
    private val here = IntArray(2)
    private var mode = Mode.LOOK
    private var breath = 1f
    private var ringX = 0f
    private var ringY = 0f
    private var ringAt = 0L
    private var money: Rect? = null
    private val animator = ValueAnimator.ofFloat(0.65f, 1f).apply {
        duration = 1400
        repeatMode = ValueAnimator.REVERSE
        repeatCount = ValueAnimator.INFINITE
        addUpdateListener { breath = it.animatedValue as Float; invalidate() }
    }

    fun show(m: Mode) {
        mode = m
        if (m == Mode.ACT && !animator.isStarted) animator.start()
        if (m == Mode.LOOK) { animator.cancel(); breath = 1f }
        invalidate()
    }

    /** A ring where Dan tapped, in screen coordinates. */
    fun ring(screen: Rect) {
        ringX = screen.exactCenterX()
        ringY = screen.exactCenterY()
        ringAt = SystemClock.uptimeMillis()
        invalidate()
    }

    /** The money button Dan stopped at (screen coordinates), or null to clear it. */
    fun markMoney(screen: Rect?) {
        money = screen
        invalidate()
    }

    override fun onDetachedFromWindow() {
        animator.cancel()
        super.onDetachedFromWindow()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        getLocationOnScreen(here)
        val w = width.toFloat()
        val h = height.toFloat()
        val r = 28 * dp
        if (mode == Mode.LOOK) {
            // A soft glow, then the thin line.
            edge(canvas, w, h, r, 10 * dp, Color.argb(50, 255, 170, 60))
            edge(canvas, w, h, r, 2 * dp, Color.argb(150, 255, 190, 90))
        } else {
            // Glass: wide faint glow, a bright band, and a gold sheen on its inner rim.
            val a = breath
            edge(canvas, w, h, r, 44 * dp, Color.argb((55 * a).toInt(), 255, 140, 0))
            edge(canvas, w, h, r, 22 * dp, Color.argb((120 * a).toInt(), 255, 150, 20))
            edge(canvas, w, h, r, 9 * dp, Color.argb((235 * a).toInt(), Color.red(AMBER), Color.green(AMBER), Color.blue(AMBER)))
            box.set(9 * dp, 9 * dp, w - 9 * dp, h - 9 * dp)
            paint.pathEffect = null
            paint.strokeWidth = 2 * dp
            paint.color = Color.argb((200 * a).toInt(), Color.red(GOLD), Color.green(GOLD), Color.blue(GOLD))
            canvas.drawRoundRect(box, r - 6 * dp, r - 6 * dp, paint)
        }
        money?.let { m ->
            box.set(m.left - here[0] - 6 * dp, m.top - here[1] - 6 * dp, m.right - here[0] + 6 * dp, m.bottom - here[1] + 6 * dp)
            paint.strokeWidth = 3 * dp
            paint.color = AMBER
            paint.pathEffect = DashPathEffect(floatArrayOf(10 * dp, 7 * dp), 0f)
            canvas.drawRoundRect(box, 14 * dp, 14 * dp, paint)
            paint.pathEffect = null
        }
        val age = SystemClock.uptimeMillis() - ringAt
        if (ringAt > 0 && age < RING_MS) {
            val t = age.toFloat() / RING_MS
            paint.strokeWidth = 3 * dp
            paint.color = Color.argb((255 * (1 - t)).toInt(), Color.red(AMBER), Color.green(AMBER), Color.blue(AMBER))
            canvas.drawCircle(ringX - here[0], ringY - here[1], (16 + 22 * t) * dp, paint)
            postInvalidateOnAnimation()
        }
    }

    private fun edge(canvas: Canvas, w: Float, h: Float, r: Float, width: Float, color: Int) {
        paint.pathEffect = null
        paint.strokeWidth = width
        paint.color = color
        val half = width / 2
        box.set(half, half, w - half, h - half)
        canvas.drawRoundRect(box, r, r, paint)
    }
}
