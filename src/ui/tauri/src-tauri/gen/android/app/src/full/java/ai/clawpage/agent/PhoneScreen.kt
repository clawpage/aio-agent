package ai.clawpage.agent

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.drawable.GradientDrawable
import android.os.SystemClock
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.Lifecycle
import org.json.JSONObject
import java.lang.ref.WeakReference
import kotlin.concurrent.thread
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * What the agent does on the hidden display (HiddenScreen.kt), for the person: a small live window over the console,
 * as the AI browser has (AIBrowser.kt), that opens full screen. There a touch reaches the app shown, and "Take over"
 * moves that app to the phone's own screen, where the person types what only they should (a password, a code).
 */
object PhoneScreen {
  private var panel: Panel? = null
  private var activity: WeakReference<Activity>? = null

  fun attach(activity: Activity) {
    if (this.activity?.get() === activity) return
    this.activity = WeakReference(activity)
    panel = null
    thread(isDaemon = true, name = "phone-screen") { watch(activity) }
  }

  private fun onScreen(activity: Activity) = (activity as? ComponentActivity)?.lifecycle?.currentState?.isAtLeast(Lifecycle.State.STARTED) == true

  /** Shows the hidden display while there is one and the console is on screen; looks once a second otherwise. */
  private fun watch(activity: Activity) {
    var client: HelperClient? = null
    var shown = -1
    while (this.activity?.get() === activity && !activity.isDestroyed) {
      var wait = 1000L
      try {
        if (onScreen(activity)) {
          val helper = client ?: PhoneControl.watcher().also { client = it }
          val screen = helper?.ask(JSONObject().put("do", "display").put("peek", true))?.text?.takeIf { it.isNotEmpty() }?.let { JSONObject(it) }
          if (screen == null) {
            if (shown != -1) { shown = -1; activity.runOnUiThread { panel?.close() } }
          } else {
            val id = screen.getInt("id")
            val opens = id != shown
            shown = id
            if (opens || panel?.open == true) {
              val large = panel?.expanded == true
              val jpeg = helper!!.ask(JSONObject().put("do", "frame").put("max", if (large) 1600 else 480).put("quality", 70))
              val picture = if (jpeg.exit == 0) BitmapFactory.decodeByteArray(jpeg.out, 0, jpeg.out.size) else null
              activity.runOnUiThread {
                val view = panel ?: Panel(activity).also { panel = it }
                if (opens) view.show(expanded = false)
                view.picture(picture, id, screen.getInt("width"), black = picture == null || jpeg.err == "black")
              }
              wait = if (large) 100 else 500
            }
          }
        }
      } catch (_: Exception) {
        try { client?.close() } catch (_: Exception) { }
        client = null
      }
      Thread.sleep(wait)
    }
    try { client?.close() } catch (_: Exception) { }
  }

  @SuppressLint("ViewConstructor")
  private class Panel(private val activity: Activity) : FrameLayout(activity) {
    @Volatile var expanded = false
      private set
    @Volatile var open = false
      private set
    private val live = Live(activity)
    /** Over a black picture: why there is nothing to see. */
    private val note = TextView(activity).apply { setText(R.string.screen_black); setTextColor(0xffecebf3.toInt()); textSize = 17f; gravity = Gravity.CENTER; setPadding(dp(32).toInt(), 0, dp(32).toInt(), 0); visibility = View.GONE }
    private val frame = GradientDrawable()
    private val outline = GradientDrawable()
    // The console's colors (src/ui/src/theme.css), dark or light by the system's setting, as AIBrowser.kt's.
    private val night = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    private fun tone(dark: Long, light: Long) = (0xff000000L or (if (night) dark else light)).toInt()
    private val ai = tone(0x8f86ff, 0x5a4fe0)
    private val back = object : OnBackPressedCallback(false) { override fun handleOnBackPressed() = show(expanded = false) }

    private fun dp(value: Int) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics)

    init {
      val card = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        background = frame.apply { setColor(tone(0x1a1823, 0xffffff)) }
        foreground = outline
        clipToOutline = true
        elevation = dp(8)
      }
      val bar = LinearLayout(activity).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(16).toInt(), 0, dp(4).toInt(), 0)
      }
      bar.addView(View(activity).apply { background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(ai) } }, LinearLayout.LayoutParams(dp(8).toInt(), dp(8).toInt()).apply { marginEnd = dp(8).toInt() })
      bar.addView(TextView(activity).apply { setText(R.string.screen_title); setTextColor(tone(0xecebf3, 0x1d1b26)); textSize = 15f; typeface = android.graphics.Typeface.DEFAULT_BOLD }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
      val action = { label: Int, color: Int, then: () -> Unit ->
        bar.addView(Button(activity, null, android.R.attr.borderlessButtonStyle).apply { setText(label); isAllCaps = false; textSize = 14f; setTextColor(color); minWidth = 0; minimumWidth = 0; setOnClickListener { then() } })
      }
      action(R.string.screen_take_over, ai) { takeOver() }
      action(R.string.aio_browser_minimize, tone(0x9d98ae, 0x6b6878)) { show(expanded = false) }
      action(R.string.aio_browser_close, tone(0x9d98ae, 0x6b6878)) { close() }
      card.addView(bar, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(48).toInt()))
      card.addView(View(activity).apply { setBackgroundColor(tone(0x2d2939, 0xe6e3ee)) }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 1))
      val screen = FrameLayout(activity).apply { addView(live); addView(note) }
      card.addView(screen, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
      addView(card, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
      ViewCompat.setOnApplyWindowInsetsListener(this) { v, insets ->
        val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
        v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
        insets
      }
      addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> place(animate = false) }
      (activity as? ComponentActivity)?.onBackPressedDispatcher?.addCallback(back)
    }

    fun picture(bitmap: Bitmap?, display: Int, width: Int, black: Boolean) {
      if (bitmap != null) live.set(bitmap, display, width)
      note.visibility = if (black) View.VISIBLE else View.GONE
    }

    private fun takeOver() {
      thread(isDaemon = true) {
        val moved = PhoneControl.takeOver()
        activity.runOnUiThread {
          Toast.makeText(activity, if (moved) R.string.screen_taken else R.string.screen_nothing, Toast.LENGTH_LONG).show()
          if (moved) close()
        }
      }
    }

    /** Full screen, or a live thumbnail at the top right, under the console's header (as BrowserPanel's). */
    private fun place(animate: Boolean) {
      val scale = if (expanded || width == 0) 1f else dp(128) / width
      for (shape in listOf(frame, outline)) shape.cornerRadius = if (expanded) 0f else dp(12) / scale
      outline.setStroke(if (expanded) 0 else (dp(2) / scale).toInt(), ai)
      pivotX = width.toFloat()
      pivotY = 0f
      val tx = if (expanded) 0f else -dp(12)
      val ty = if (expanded) 0f else paddingTop * (1 - scale) + dp(52)
      animate().cancel()
      if (animate && width > 0) animate().scaleX(scale).scaleY(scale).translationX(tx).translationY(ty).setDuration(250).start()
      else { scaleX = scale; scaleY = scale; translationX = tx; translationY = ty }
    }

    fun show(expanded: Boolean) {
      val content = activity.findViewById<ViewGroup>(android.R.id.content) ?: return
      if (parent == null) {
        content.addView(this, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        ViewCompat.requestApplyInsets(this)
      }
      visibility = View.VISIBLE
      bringToFront()
      open = true
      this.expanded = expanded
      back.isEnabled = expanded
      place(animate = true)
    }

    /** Closed until the agent's next hidden display. */
    fun close() {
      visibility = View.GONE
      open = false
      expanded = false
      back.isEnabled = false
    }

    override fun onInterceptTouchEvent(ev: MotionEvent): Boolean = !expanded

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(ev: MotionEvent): Boolean {
      if (expanded) return super.onTouchEvent(ev)
      if (ev.actionMasked == MotionEvent.ACTION_UP) show(expanded = true)
      return true
    }
  }

  /** The picture, and the person's touches on it: a tap, a long press or a swipe goes to the hidden display. */
  @SuppressLint("ViewConstructor", "AppCompatCustomView")
  private class Live(context: Context) : ImageView(context) {
    private var display = -1
    private var screenWidth = 0
    private var downX = 0f
    private var downY = 0f
    private var downAt = 0L

    init { scaleType = ScaleType.FIT_CENTER }

    fun set(bitmap: Bitmap, display: Int, width: Int) {
      setImageBitmap(bitmap)
      this.display = display
      screenWidth = width
    }

    /** Where on the hidden display a point of this view is; null beside the picture. */
    private fun there(x: Float, y: Float): Pair<Int, Int>? {
      val picture = drawable ?: return null
      val scale = minOf(width / picture.intrinsicWidth.toFloat(), height / picture.intrinsicHeight.toFloat())
      val px = (x - (width - picture.intrinsicWidth * scale) / 2) / scale
      val py = (y - (height - picture.intrinsicHeight * scale) / 2) / scale
      if (px < 0 || py < 0 || px >= picture.intrinsicWidth || py >= picture.intrinsicHeight) return null
      val ratio = screenWidth / picture.intrinsicWidth.toFloat()
      return (px * ratio).roundToInt() to (py * ratio).roundToInt()
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(ev: MotionEvent): Boolean {
      if (ev.actionMasked == MotionEvent.ACTION_DOWN) { downX = ev.x; downY = ev.y; downAt = SystemClock.uptimeMillis() }
      if (ev.actionMasked != MotionEvent.ACTION_UP) return true
      val from = there(downX, downY) ?: return true
      val to = there(ev.x, ev.y) ?: return true
      val held = SystemClock.uptimeMillis() - downAt
      val slop = ViewConfiguration.get(context).scaledTouchSlop
      val still = abs(ev.x - downX) < slop && abs(ev.y - downY) < slop
      val touch = if (still && held < 400) listOf("tap", "${from.first}", "${from.second}")
        else listOf("swipe", "${from.first}", "${from.second}", "${if (still) from.first else to.first}", "${if (still) from.second else to.second}", "$held")
      val on = display
      thread(isDaemon = true) { try { PhoneControl.watcher()?.use { it.exec(listOf("input", "-d", "$on") + touch) } } catch (_: Exception) { } }
      return true
    }
  }
}
