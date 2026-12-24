package ai.clawpage.agent

import android.annotation.SuppressLint
import android.app.ActivityManager
import android.app.TaskInfo
import android.app.UiAutomation
import android.content.AttributionSource
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.ContextWrapper
import android.content.pm.ApplicationInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.PersistableBundle
import android.os.PowerManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.FutureTask
import kotlin.concurrent.thread
import kotlin.math.roundToInt

private const val SHELL = "com.android.shell"

/**
 * The hidden display the agent works on (docs/EXEC-ENVS.md, "The side-loaded Android app"). Runs inside the shell
 * helper (ShellHelper.kt), never in the app: only the shell user may create a trusted display (Android 13+), and
 * whoever creates it holds its picture. Apps open there instead of on the phone's own screen, so the person keeps
 * using the phone, and the display stays on and unlocked while the phone sleeps. One at a time; it goes away with
 * the helper, when asked, with its last app, or after IDLE_MS without the agent (its apps are closed with it).
 *
 * A display group of its own also has a sleep of its own: with the phone on battery it dozes off after the phone's
 * screen timeout, whatever its display's state says. Its picture is then black and it takes no touch, while its windows
 * can still be read. So the display holds a screen lock for its group alone, which leaves the phone's own screen as it is.
 */
@SuppressLint("NewApi", "PrivateApi", "DiscouragedPrivateApi", "BlockedPrivateApi")
object HiddenScreen {
  private const val IDLE_MS = 10 * 60 * 1000L
  /** DisplayManager's flags by value (most are hidden): PUBLIC, PRESENTATION, OWN_CONTENT_ONLY, SUPPORTS_TOUCH,
   *  DESTROY_CONTENT_ON_REMOVAL (or its apps would land on the person's screen), TRUSTED, OWN_DISPLAY_GROUP,
   *  ALWAYS_UNLOCKED, TOUCH_FEEDBACK_DISABLED; from Android 14 also OWN_FOCUS and DEVICE_DISPLAY_GROUP. */
  private val FLAGS = listOf(0, 1, 3, 6, 8, 10, 11, 12, 13).plus(if (Build.VERSION.SDK_INT >= 34) listOf(14, 15) else emptyList()).fold(0) { f, bit -> f or (1 shl bit) }
  /** WindowManager.DISPLAY_IME_POLICY_HIDE: no keyboard for this display, which would otherwise rise on the person's screen. */
  private const val IME_HIDE = 2
  private const val DONT_SUPPRESS_ACCESSIBILITY = 1
  /** SCREEN_BRIGHT_WAKE_LOCK and ACQUIRE_CAUSES_WAKEUP. */
  private const val AWAKE = 0x1000000a
  /** How long a display may have no app on it (one may be slow to start there), and how often it is looked after. */
  private const val EMPTY_MS = 60_000L
  private const val LOOK_MS = 5_000L
  /** How dark a picture's brightest colour value is that shows nothing at all. */
  private const val BLACK = 8

  private class Screen(val display: VirtualDisplay, val reader: ImageReader, val images: HandlerThread, val width: Int, val height: Int) {
    val id = display.display.displayId
    var latest: Image? = null
    /** Pictures so far: one more each time something on the display changes. */
    @Volatile var pictures = 0
    var awake: PowerManager.WakeLock? = null
  }

  private var screen: Screen? = null
  @Volatile private var used = 0L

  /** One request about the hidden display (`do`), answered as a command is: exit code, message, bytes. */
  fun answer(request: JSONObject): Triple<Int, ByteArray, String> = try {
    val bytes = when (val what = request.optString("do")) {
      "display" -> display(request)
      "frame" -> return frame(request)
      "pictures" -> "${synchronized(this) { screen }?.pictures ?: -1}".toByteArray()
      "read" -> read(request.getInt("display")).toString().toByteArray()
      "tasks" -> tasks().toString().toByteArray()
      "type" -> { type(request.getInt("display"), request.getString("text")); ByteArray(0) }
      "release" -> { release(); ByteArray(0) }
      else -> throw IllegalArgumentException("unknown request $what")
    }
    Triple(0, bytes, "")
  } catch (e: Throwable) {
    val cause = generateSequence(e) { it.cause }.last()
    Triple(1, ByteArray(0), "${cause.javaClass.simpleName}: ${cause.message}")
  }

  private fun now() = System.currentTimeMillis()

  /** The display there is, or with `create` a new one of that size; its id and size, or nothing. */
  @Synchronized
  private fun display(request: JSONObject): ByteArray {
    val current = screen ?: if (request.optBoolean("create")) create(request.getInt("width"), request.getInt("height"), request.getInt("dpi")) else return ByteArray(0)
    var awake = true
    if (!request.optBoolean("peek")) { used = now(); awake = wake(current) }
    return JSONObject().put("id", current.id).put("awake", awake).put("width", current.width).put("height", current.height).toString().toByteArray()
  }

  private fun create(width: Int, height: Int, dpi: Int): Screen {
    val images = HandlerThread("hidden-screen").also { it.start() }
    val reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3)
    val manager = DisplayManager::class.java.getDeclaredConstructor(Context::class.java).apply { isAccessible = true }.newInstance(Shell.context)
    val display = try {
      manager.createVirtualDisplay("Clawpage Agent", width, height, dpi, reader.surface, FLAGS) ?: throw IllegalStateException("no display")
    } catch (e: Throwable) {
      reader.close()
      images.quitSafely()
      throw e
    }
    val made = Screen(display, reader, images, width, height)
    reader.setOnImageAvailableListener({ source ->
      synchronized(made) {
        val image = try { source.acquireLatestImage() } catch (_: IllegalStateException) { null }
        if (image != null) { made.latest?.close(); made.latest = image; made.pictures++ }
      }
    }, Handler(images.looper))
    screen = made
    used = now()
    wake(made)
    hideKeyboard(made.id)
    // An app that turns the screen would change the display's size under the picture: it stays upright.
    ProcessBuilder("wm", "fixed-to-user-rotation", "-d", "${made.id}", "enabled").start().waitFor()
    thread(isDaemon = true) {
      var empty = 0
      while (screen === made) {
        Thread.sleep(LOOK_MS)
        // Its last app closed or was gone back out of: nothing is left to see. Asked twice, for one screen may be giving way to the next.
        empty = if (now() - used > EMPTY_MS && !holdsApp(made.id)) empty + 1 else 0
        if (empty > 1 || now() - used > IDLE_MS) release(made)
      }
    }
    return made
  }

  /**
   * Keeps the display's group awake, and wakes it if it sleeps all the same (the lock wakes only the group of the display
   * it names). False when it still sleeps after a second.
   */
  private fun wake(on: Screen): Boolean {
    val power = Shell.context.getSystemService(Context.POWER_SERVICE) as PowerManager
    // Null where Android cannot tell for one display: then the lock is taken anew each time, which wakes it.
    val asleep = { try { PowerManager::class.java.getMethod("isInteractive", Int::class.java).invoke(power, on.id) == false } catch (_: Exception) { null } }
    if (on.awake?.isHeld == true && asleep() == false) return true
    val before = on.awake
    on.awake = try {
      (PowerManager::class.java.getMethod("newWakeLock", Int::class.java, String::class.java, Int::class.java).invoke(power, AWAKE, "clawpage:screen", on.id) as PowerManager.WakeLock)
        .apply { setReferenceCounted(false); acquire() }
    } catch (_: Exception) { null }
    try { if (before?.isHeld == true) before.release() } catch (_: RuntimeException) { }
    val end = now() + 1000
    while (asleep() == true) { if (now() > end) return false; Thread.sleep(50) }
    return true
  }

  private fun holdsApp(display: Int): Boolean = try {
    tasks().let { list -> (0 until list.length()).any { list.getJSONObject(it).run { getInt("display") == display && getBoolean("visible") } } }
  } catch (_: Exception) { true }

  private fun hideKeyboard(display: Int) {
    try {
      val binder = Class.forName("android.os.ServiceManager").getMethod("getService", String::class.java).invoke(null, "window")
      val windows = Class.forName("android.view.IWindowManager\$Stub").getMethod("asInterface", IBinder::class.java).invoke(null, binder)!!
      windows.javaClass.getMethod("setDisplayImePolicy", Int::class.java, Int::class.java).invoke(windows, display, IME_HIDE)
    } catch (_: Exception) { /* then the phone's keyboard may show while the agent types */ }
  }

  @Synchronized
  private fun release(which: Screen? = screen) {
    val gone = which?.takeIf { it === screen } ?: return
    screen = null
    try { gone.awake?.release() } catch (_: RuntimeException) { }
    gone.display.release()
    synchronized(gone) { gone.latest?.close(); gone.latest = null; gone.reader.close() }
    gone.images.quitSafely()
  }

  /**
   * The display's picture as a JPEG at most `max` pixels on its long side; the message says "black" when there is
   * nothing on it but black, once a display just woken had a second (`settle`) to draw.
   */
  private fun frame(request: JSONObject): Triple<Int, ByteArray, String> {
    val current = synchronized(this) { screen } ?: throw IllegalStateException("no display")
    val end = now() + if (request.optBoolean("settle")) 1000 else 0
    while (true) {
      val picture = picture(current, request.getInt("max"))
      val black = picture == null || isBlack(picture)
      if (black && now() < end) { Thread.sleep(100); continue }
      if (picture == null) throw IllegalStateException("no picture yet")
      val jpeg = ByteArrayOutputStream().also { picture.compress(Bitmap.CompressFormat.JPEG, request.optInt("quality", 75), it) }.toByteArray()
      return Triple(0, jpeg, if (black) "black" else "")
    }
  }

  private fun picture(current: Screen, max: Int): Bitmap? {
    val padded = synchronized(current) {
      val plane = (current.latest ?: return null).planes[0]
      // Rows may be longer than the picture.
      Bitmap.createBitmap(plane.rowStride / plane.pixelStride, current.height, Bitmap.Config.ARGB_8888).also { it.copyPixelsFromBuffer(plane.buffer.rewind()) }
    }
    val whole = Bitmap.createBitmap(padded, 0, 0, current.width, current.height)
    val scale = minOf(1.0, max / maxOf(whole.width, whole.height).toDouble())
    return if (scale < 1.0) Bitmap.createScaledBitmap(whole, (whole.width * scale).roundToInt(), (whole.height * scale).roundToInt(), true) else whole
  }

  private fun isBlack(picture: Bitmap): Boolean {
    val pixels = IntArray(picture.width * picture.height).also { picture.getPixels(it, 0, picture.width, 0, 0, picture.width, picture.height) }
    return pixels.all { (it shr 16 and 0xff) <= BLACK && (it shr 8 and 0xff) <= BLACK && (it and 0xff) <= BLACK }
  }

  /** The tasks there are: which app, on which display, and whether it is showing. */
  @Suppress("DEPRECATION")
  private fun tasks(): JSONArray {
    val display = TaskInfo::class.java.getDeclaredField("displayId").apply { isAccessible = true }
    val visible = TaskInfo::class.java.getDeclaredField("isVisible").apply { isAccessible = true }
    val out = JSONArray()
    for (task in (Shell.context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager).getRunningTasks(50)) {
      out.put(JSONObject().put("id", task.taskId).put("display", display.getInt(task)).put("visible", visible.getBoolean(task))
        .put("app", (task.baseIntent.component ?: task.baseActivity)?.packageName ?: "").put("top", task.topActivity?.packageName ?: ""))
    }
    return out
  }

  /**
   * Puts text (`input text` takes only ASCII) in the display's focused field, and looks that it is there: some apps and
   * phones ignore a paste without a word. An empty field is given the text itself; one with something in it gets a
   * paste first, which keeps what an app has there besides plain letters. Each is tried when the other did nothing.
   */
  private fun type(display: Int, text: String) = automation { automation ->
    automation.serviceInfo = automation.serviceInfo.apply { flags = flags or 0x40 or 0x2 or 0x10 }
    Thread.sleep(150)
    val field = automation.windowsOnAllDisplays[display].orEmpty().firstNotNullOfOrNull { it.root?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) }
    // Nothing that says what is in it (a game, a drawing): a paste is all there is.
    if (field?.isEditable != true) return@automation paste(display, text)
    val before = content(field)
    val arrived = {
      val end = now() + 2000
      while (field.refresh() && content(field) == before && now() < end) Thread.sleep(100)
      content(field) != before
    }
    val set = {
      val from = field.textSelectionStart.let { if (it in 0..before.length) it else before.length }
      val to = field.textSelectionEnd.let { if (it in from..before.length) it else from }
      field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
        putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, before.replaceRange(from, to, text))
      }) && arrived()
    }
    val pasted = { paste(display, text); arrived() }
    if (!(if (before.isEmpty()) set() || pasted() else pasted() || set())) {
      throw IllegalStateException("the field did not take the text and is as it was; tap into it and try once more, or ask the user to type it")
    }
  }

  /** What is in a field; the hint an empty one shows is not. */
  private fun content(field: AccessibilityNodeInfo): String = if (field.isShowingHintText) "" else field.text?.toString() ?: ""

  /**
   * Text the display's focused field gets as a paste. What the person had copied is
   * put back after, and Android's "copied" preview is told not to show.
   */
  private fun paste(display: Int, text: String) {
    val clipboard = Shell.context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    val before = try { clipboard.primaryClip } catch (_: Exception) { null }
    val quiet = { clip: ClipData ->
      clip.description.extras = (clip.description.extras ?: PersistableBundle()).apply { putBoolean("com.android.systemui.SUPPRESS_CLIPBOARD_OVERLAY", true) }
      clip
    }
    clipboard.setPrimaryClip(quiet(ClipData.newPlainText("", text)))
    try {
      if (ProcessBuilder("input", "-d", "$display", "keyevent", "KEYCODE_PASTE").start().waitFor() != 0) throw IllegalStateException("the paste failed")
      // The app reads the clipboard once it handles the key.
      Thread.sleep(500)
    } finally {
      if (before != null) clipboard.setPrimaryClip(quiet(before)) else clipboard.clearPrimaryClip()
    }
  }

  // What is on the display: read here and not with `uiautomator dump`, which waits for the whole phone to hold still
  // (it does not while the person uses it) and turns their accessibility services off meanwhile.

  private val reading = Any()

  /** Every node of the display's windows, back to front, once two readings agree (a page still loading changes). */
  private fun read(display: Int): JSONArray = automation { automation ->
    var last: String? = null
    var nodes = JSONArray()
    for (attempt in 0 until 12) {
      // Setting it again also empties the reader's cache.
      automation.serviceInfo = automation.serviceInfo.apply { flags = flags or 0x40 or 0x2 or 0x10 }
      Thread.sleep(if (attempt == 0) 150 else 300)
      nodes = JSONArray()
      for (window in automation.windowsOnAllDisplays[display].orEmpty().sortedBy { it.layer }) {
        val bounds = Rect().also { window.getBoundsInScreen(it) }
        // The one window without a frame of its own: Android's cover over a display's edges.
        if (window.type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY) continue
        window.root?.let { walk(it, bounds, nodes, 0) }
      }
      val now = nodes.toString()
      if (nodes.length() > 0 && now == last) break
      last = now
    }
    nodes
  }

  /** Runs something with Android's own view of what is on the displays; one at a time. */
  private fun <T> automation(use: (UiAutomation) -> T): T = synchronized(reading) {
    val connection = Class.forName("android.app.UiAutomationConnection").getDeclaredConstructor().apply { isAccessible = true }.newInstance()
    val looper = HandlerThread("read").also { it.start() }
    val automation = UiAutomation::class.java.getDeclaredConstructor(Looper::class.java, Class.forName("android.app.IUiAutomationConnection"))
      .apply { isAccessible = true }.newInstance(looper.looper, connection)
    try {
      UiAutomation::class.java.getDeclaredMethod("connect", Int::class.java).apply { isAccessible = true }.invoke(automation, DONT_SUPPRESS_ACCESSIBILITY)
      use(automation)
    } finally {
      try { UiAutomation::class.java.getDeclaredMethod("disconnect").apply { isAccessible = true }.invoke(automation) } catch (_: Exception) { }
      looper.quitSafely()
    }
  }

  private fun walk(node: AccessibilityNodeInfo, within: Rect, out: JSONArray, depth: Int) {
    if (!node.isVisibleToUser || depth > 80 || out.length() > 3000) return
    val r = Rect().also { node.getBoundsInScreen(it) }
    if (!r.intersect(within)) r.setEmpty()
    out.put(JSONObject().put("class", node.className ?: "").put("text", node.text?.toString() ?: "").put("desc", node.contentDescription?.toString() ?: "")
      .put("hint", node.hintText?.toString() ?: "").put("id", node.viewIdResourceName ?: "")
      .put("x", r.left).put("y", r.top).put("width", r.width()).put("height", r.height())
      .put("focused", node.isFocused).put("selected", node.isSelected).put("checked", node.isChecked).put("enabled", node.isEnabled)
      .put("password", node.isPassword).put("actionable", node.isCheckable || node.isClickable))
    for (i in 0 until node.childCount) node.getChild(i)?.let { walk(it, within, out, depth + 1) }
  }

  /**
   * A context for Android's services in a process that is no app: the system's own, named as the shell's package
   * (what a caller with uid 2000 may claim).
   */
  private object Shell {
    val context: Context by lazy { onMain { make() } }

    private fun make(): Context {
      val type = Class.forName("android.app.ActivityThread")
      val thread = type.getDeclaredConstructor().apply { isAccessible = true }.newInstance()
      type.getDeclaredField("sCurrentActivityThread").apply { isAccessible = true }.set(null, thread)
      type.getDeclaredField("mSystemThread").apply { isAccessible = true }.setBoolean(thread, true)
      // Some makers' display code (Samsung's among them) asks the process for its configuration and application.
      try {
        val controller = Class.forName("android.app.ConfigurationController").getDeclaredConstructor(Class.forName("android.app.ActivityThreadInternal")).apply { isAccessible = true }
        type.getDeclaredField("mConfigurationController").apply { isAccessible = true }.set(thread, controller.newInstance(thread))
      } catch (_: Exception) { }
      try {
        val bind = Class.forName("android.app.ActivityThread\$AppBindData")
        val data = bind.getDeclaredConstructor().apply { isAccessible = true }.newInstance()
        bind.getDeclaredField("appInfo").apply { isAccessible = true }.set(data, ApplicationInfo().apply { packageName = SHELL })
        type.getDeclaredField("mBoundApplication").apply { isAccessible = true }.set(thread, data)
      } catch (_: Exception) { }
      return ShellContext(type.getDeclaredMethod("getSystemContext").apply { isAccessible = true }.invoke(thread) as Context)
    }

    private fun <T> onMain(make: () -> T): T = FutureTask(make).also { Handler(Looper.getMainLooper()).post(it) }.get()
  }

  private class ShellContext(base: Context) : ContextWrapper(base) {
    override fun getPackageName() = SHELL
    override fun getOpPackageName() = SHELL
    override fun getAttributionSource(): AttributionSource = AttributionSource.Builder(2000).setPackageName(SHELL).build()
    override fun getApplicationContext(): Context = this
    override fun getSystemService(name: String): Any? {
      val service = super.getSystemService(name) ?: return null
      // These say who is asking by the context they were made with.
      if (name == Context.CLIPBOARD_SERVICE || name == Context.ACTIVITY_SERVICE || name == Context.POWER_SERVICE) {
        service.javaClass.getDeclaredField("mContext").apply { isAccessible = true }.set(service, this)
      }
      return service
    }
  }
}
