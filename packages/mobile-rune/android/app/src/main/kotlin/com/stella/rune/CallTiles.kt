package com.stella.rune

import android.graphics.Color
import android.graphics.Outline
import android.graphics.SurfaceTexture
import android.view.*
import android.widget.FrameLayout
import org.json.JSONArray
import org.webrtc.*
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

internal interface VideoTile : VideoSink { val frames: Long }

/** TextureView, not a second on-top SurfaceView: ordinary Android clipping, touch
 * dispatch and transforms work above Rune's Vulkan surface, including rotation. */
internal class CallTiles(val root: FrameLayout, private val egl: EglBase.Context, private val tap: (String) -> Unit) {
  private val tiles = mutableMapOf<String, Tile>()

  fun place(items: JSONArray, mirror: Boolean): Map<String, VideoTile> {
    val density = root.resources.displayMetrics.density
    val next = mutableMapOf<String, VideoTile>()
    for (index in 0 until min(items.length(), 9)) {
      val item = items.getJSONObject(index)
      val mid = item.getString("mid")
      fun px(key: String) = (item.optDouble(key, 0.0) * density).roundToInt()
      val w = px("width")
      val h = px("height")
      if (w <= 0 || h <= 0) continue
      val tile = tiles.getOrPut(mid) {
        Tile(root, egl, item.optBoolean("share")) { tap(mid) }.also { root.addView(it) }
      }
      tile.renderer.setMirror(mid == "self" && mirror)
      tile.layoutParams = FrameLayout.LayoutParams(w, h, Gravity.LEFT or Gravity.TOP).apply {
        leftMargin = px("x")
        topMargin = px("y")
      }
      next[mid] = tile
    }
    for (mid in tiles.keys - next.keys) tiles.remove(mid)?.close()
    return next
  }

  fun close() {
    tiles.values.forEach { it.close() }
    tiles.clear()
  }

  private class Tile(root: FrameLayout, egl: EglBase.Context, val share: Boolean, val tap: () -> Unit) :
    FrameLayout(root.context), TextureView.SurfaceTextureListener, VideoTile {
    @Volatile override var frames = 0L
      private set
    val renderer = EglRenderer("Stella")
    private val image = TextureView(context)
    @Volatile private var released = false
    @Volatile private var aspect = 0f
    private var zoom = 1f
    private val scale = ScaleGestureDetector(context, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
      override fun onScale(detector: ScaleGestureDetector): Boolean {
        val previous = zoom
        zoom = (zoom * detector.scaleFactor).coerceIn(1f, 6f)
        val factor = zoom / previous
        image.scaleX = zoom
        image.scaleY = zoom
        pan(image.translationX * factor + (detector.focusX - width / 2) * (1 - factor),
          image.translationY * factor + (detector.focusY - height / 2) * (1 - factor))
        return true
      }
    })
    private val gestures = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
      override fun onDown(e: MotionEvent) = true
      override fun onSingleTapUp(e: MotionEvent) = performClick()
      override fun onScroll(first: MotionEvent?, e: MotionEvent, dx: Float, dy: Float): Boolean {
        if (share && !scale.isInProgress) pan(image.translationX - dx, image.translationY - dy)
        return true
      }
    })

    init {
      renderer.init(egl, EglBase.CONFIG_PLAIN, GlRectDrawer())
      image.surfaceTextureListener = this
      addView(image)
      setBackgroundColor(Color.BLACK)
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          outline.setRoundRect(0, 0, width, height, resources.displayMetrics.density * 16)
        }
      }
      clipToOutline = true
      isClickable = true
    }

    override fun onTouchEvent(e: MotionEvent): Boolean {
      if (share) scale.onTouchEvent(e)
      gestures.onTouchEvent(e)
      return true
    }

    override fun performClick(): Boolean {
      super.performClick()
      tap()
      return true
    }

    private fun pan(x: Float, y: Float) {
      val dx = max(0f, (image.width * zoom - width) / 2)
      val dy = max(0f, (image.height * zoom - height) / 2)
      image.translationX = x.coerceIn(-dx, dx)
      image.translationY = y.coerceIn(-dy, dy)
    }

    override fun onSizeChanged(w: Int, h: Int, oldW: Int, oldH: Int) = fit()

    private fun fit() {
      if (released || width <= 0 || height <= 0) return
      if (!share || aspect <= 0) {
        renderer.setLayoutAspectRatio(width.toFloat() / height)
        return
      }
      val w = min(width.toFloat(), height * aspect)
      val h = w / aspect
      renderer.setLayoutAspectRatio(aspect)
      image.layoutParams = LayoutParams(w.roundToInt(), h.roundToInt(), Gravity.CENTER)
      image.post { pan(image.translationX, image.translationY) }
    }

    override fun onFrame(frame: VideoFrame) {
      if (released) return
      val ratio = frame.rotatedWidth.toFloat() / frame.rotatedHeight
      if (share && aspect != ratio) {
        aspect = ratio
        post { fit() }
      }
      frames++
      renderer.onFrame(frame)
    }

    override fun onSurfaceTextureAvailable(texture: SurfaceTexture, w: Int, h: Int) = renderer.createEglSurface(texture)
    override fun onSurfaceTextureSizeChanged(texture: SurfaceTexture, w: Int, h: Int) {}
    override fun onSurfaceTextureUpdated(texture: SurfaceTexture) {}
    override fun onSurfaceTextureDestroyed(texture: SurfaceTexture): Boolean {
      if (released) return true
      renderer.releaseEglSurface { texture.release() }
      return false
    }

    fun close() {
      released = true
      renderer.release()
      (parent as? FrameLayout)?.removeView(this)
    }
  }
}