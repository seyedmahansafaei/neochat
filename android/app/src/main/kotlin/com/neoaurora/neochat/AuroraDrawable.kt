package com.neoaurora.neochat

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.ColorFilter
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.RadialGradient
import android.graphics.Shader
import android.graphics.drawable.Animatable
import android.graphics.drawable.Drawable
import android.os.SystemClock
import kotlin.math.max
import kotlin.math.sin

/**
 * The app's sky: three slow lights over the page color, the same as the web app's Aurora look.
 * It moves only while it is on screen, and stands still when the phone's animations are off.
 */
class AuroraDrawable(context: Context) : Drawable(), Animatable {
    private class Light(color: Int, val x: Float, val y: Float, val size: Float, val drift: Float, val speed: Float) {
        // One unit wide and scaled when drawn, so nothing is made anew per frame.
        val shader = RadialGradient(0f, 0f, 1f, color, color and 0x00FFFFFF, Shader.TileMode.CLAMP)
    }

    private val page = context.getColor(R.color.page)
    private val lights = listOf(
        Light(context.getColor(R.color.sky_1), 0.15f, 0.05f, 0.85f, 0.16f, 0.42f),
        Light(context.getColor(R.color.sky_2), 1.0f, 0.16f, 0.75f, -0.18f, 0.33f),
        Light(context.getColor(R.color.sky_3), 0.5f, 1.02f, 0.70f, 0.14f, 0.38f),
    )
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.DITHER_FLAG)
    private val matrix = Matrix()
    private val start = SystemClock.uptimeMillis()
    private var running = false

    override fun draw(canvas: Canvas) {
        canvas.drawColor(page)
        val t = if (running) (SystemClock.uptimeMillis() - start) / 1000f else 0f
        val w = bounds.width().toFloat()
        val h = bounds.height().toFloat()
        for (l in lights) {
            val r = l.size * max(w, h) * (0.62f + 0.06f * sin(t * l.speed * 1.3f))
            matrix.setScale(r * 1.15f, r * 0.75f)
            matrix.postRotate(18f * sin(t * l.speed * 0.8f))
            matrix.postTranslate(w * (l.x + l.drift * sin(t * l.speed)), h * (l.y + 0.05f * sin(t * l.speed * 0.7f)))
            l.shader.setLocalMatrix(matrix)
            paint.shader = l.shader
            canvas.drawRect(bounds, paint)
        }
        if (running) invalidateSelf()
    }

    override fun start() {
        if (running || !ValueAnimator.areAnimatorsEnabled()) return
        running = true
        invalidateSelf()
    }

    override fun stop() {
        running = false
    }

    override fun isRunning() = running

    override fun setVisible(visible: Boolean, restart: Boolean): Boolean {
        if (visible) start() else stop()
        return super.setVisible(visible, restart)
    }

    override fun setAlpha(alpha: Int) {
        paint.alpha = alpha
    }

    override fun setColorFilter(filter: ColorFilter?) {
        paint.colorFilter = filter
    }

    @Deprecated("Deprecated in Java")
    override fun getOpacity() = PixelFormat.OPAQUE
}
