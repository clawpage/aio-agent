package ai.clawpage.agent

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.DisplayMetrics
import android.util.Log
import android.util.Xml
import android.view.Display
import org.json.JSONArray
import org.json.JSONObject
import org.xmlpull.v1.XmlPullParser
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.StringReader
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

/** A tool that could not do what it was asked; the message is what the agent reads. */
class PhoneToolError(message: String) : Exception(message)

/**
 * aio_env's `apps` and `screen` tools on this phone, run through the shell helper (ShellHelper.kt) with the shell
 * commands mobile-mcp runs over USB. Every answer is worded as the Mac's adapter (bin/mac-env.mjs) passes on
 * mobile-mcp 1.0.9's (with mobilecli) for the same phone, so the agent reads the same thing either way;
 * tests/devices/android-full.e2e.test.ts asks both on the emulator and compares.
 *
 * From Android 13 the apps open on a hidden display of the helper's (HiddenScreen.kt) and every `screen` tool works
 * there, so the phone's own screen stays the person's: a phone that will not make such a display says so, and nothing
 * opens. Older phones use the phone's own screen.
 */
class PhoneTools(private val app: Context, private val helper: HelperClient) {
  private val main = Handler(Looper.getMainLooper())

  private class Screen(val id: Int, val width: Int, val height: Int, val awake: Boolean)

  /** Whether this phone has hidden displays. */
  private val able = Build.VERSION.SDK_INT >= 33
  /** A debug build's tests ask for the phone's own screen with a file of this name. */
  private val hides get() = able && !(BuildConfig.DEBUG && File(app.noBackupFilesDir, "own-screen").exists())
  /** The app the person took over to their own screen (PhoneScreen.kt), until the agent opens one again. */
  @Volatile private var taken: String? = null
  /** The display a call works on; null: the phone's own screen. Calls come one at a time. */
  private var screen: Screen? = null

  @Synchronized

  fun call(tool: String, args: JSONObject): JSONObject {
    if (tool.startsWith("screen_")) {
      taken?.let { throw PhoneToolError("The user took over $it on the phone's own screen. Wait until they say they are done, then open it again with app_open.") }
      val there = if (hides) hiddenScreen() else null
      // Asleep, the display shows nothing new and a touch goes nowhere; app_open makes a new one.
      if (there?.awake == false) throw PhoneToolError("Your screen of this phone is asleep and did not wake, so nothing was done. Open the app again with app_open.")
      screen = if (hides) there?.takeIf { holdsApp(it) } ?: throw PhoneToolError("No app is open on your screen of this phone: open one with app_open first. (You cannot see the user's own screen.)") else null
    }
    val on = screen
    // The volume shows on no screen of the agent's.
    if (on == null || tool !in ACTIONS || args.optString("key").startsWith("VOLUME")) return answer(tool, args)
    val before = pictures()
    val done = answer(tool, args)
    // It is done by now: a failure to look afterwards must not read as a failed action, which the agent would repeat.
    val after = try { outcome(on, before, leaving = args.optString("key") == "BACK") }
      catch (_: Exception) { "\nThis was done, but your screen could not be checked afterwards: read it before you go on, and do not repeat this." }
    return done.put("text", done.getString("text") + (taken?.let { "\nThe user has just taken over $it on the phone's own screen. Wait until they say they are done, then open it again with app_open." } ?: after))
  }

  /** What the agent should know after acting on the hidden display; nothing when its picture changed, as it should. */
  private fun outcome(on: Screen, before: Int, leaving: Boolean): String {
    val end = System.currentTimeMillis() + CHANGE_MS
    while (pictures() == before) {
      if (System.currentTimeMillis() > end) return "\nNothing on your screen has changed since: read it again before you go on, and do not just repeat this."
      Thread.sleep(100)
    }
    // The picture changes as soon as the app starts to go.
    if (leaving) Thread.sleep(500)
    return if (holdsApp(on)) "" else "\nThe app has closed and your screen is empty: open the app you need with app_open."
  }

  /** How many pictures the hidden display has shown. */
  private fun pictures(): Int = ok(ask("pictures")).toInt()

  /** Whether an app shows there: one on its way out is still a task for a moment, and between two screens none shows. */
  private fun holdsApp(on: Screen): Boolean {
    for (attempt in 0 until 10) {
      if (tasks().any { it.getInt("display") == on.id && it.getBoolean("visible") }) return true
      Thread.sleep(100)
    }
    return false
  }

  /** Why the hidden display's picture is black. */
  private fun blackness(on: Screen): String =
    if (protectedOn(run("dumpsys", "window", "windows").text, on.id)) "The app protects this page: Android gives no picture of it. screen_read may still list what is on it; for anything you would need to see, ask the user to take the app over in the Clawpage Agent app."
    else "Your screen is all black: the app may still be loading. Look again in a few seconds with screen_read; if it stays black, close the app and open it again. Do not tap by guess."

  private fun answer(tool: String, args: JSONObject): JSONObject = when (tool) {
    "apps_list" -> text("Found these apps on device: ${apps().joinToString(", ") { "${it.second} (${it.first})" }}")
    "app_open" -> {
      val app = packageName(args)
      if (!hides && run("monkey", "-p", app, "-c", "android.intent.category.LAUNCHER", "1").exit != 0) {
        throw PhoneToolError("Failed launching app with package name \"$app\", please make sure it exists")
      }
      text(if (hides) openHidden(app) else "Launched app $app")
    }
    "app_close" -> {
      val app = packageName(args)
      if (app == this.app.packageName) throw PhoneToolError("That is the app you work through: it stays open.")
      val here = screen?.let { on -> tasks().filter { it.getInt("display") == on.id && it.getString("app") == app } } ?: emptyList()
      ok(run("am", "force-stop", app))
      // Screens of other apps opened on top of it there would stay, and the app come back underneath them.
      here.forEach { run("am", "stack", "remove", "${it.getInt("id")}") }
      text("Terminated app $app")
    }
    "screen_read" -> text(formatElements(dump().filter { it.listed }))
    "screen_tap" -> {
      val x = number(args, "x")
      val y = number(args, "y")
      val (px, py) = Pair(x.roundToInt().toString(), y.roundToInt().toString())
      when (args.optString("mode", "tap")) {
        "double" -> {
          ok(input("tap", px, py))
          ok(input("tap", px, py))
          text("Double-tapped on screen at coordinates: ${js(x)}, ${js(y)}")
        }
        "long" -> {
          ok(input("swipe", px, py, px, py, "500"))
          text("Long pressed on screen at coordinates: ${js(x)}, ${js(y)} for 500ms")
        }
        else -> {
          ok(input("tap", px, py))
          text("Clicked on screen at coordinates: ${js(x)}, ${js(y)}")
        }
      }
    }
    "screen_type" -> {
      val value = args.optString("text")
      refusal("screen_type", args)?.let { throw PhoneToolError(it) }
      type(value)
      if (args.optBoolean("submit", false)) ok(input("keyevent", "KEYCODE_ENTER"))
      text("Typed text: $value")
    }
    "screen_swipe" -> swipe(args)
    "screen_key" -> {
      val key = args.optString("key")
      val code = KEYS[key] ?: throw PhoneToolError("Button \"$key\" is not supported")
      if (key == "HOME" && screen != null) throw PhoneToolError("Your screen of this phone has no home screen: open the app you need with app_open.")
      ok(input("keyevent", code))
      text("Pressed the button: $key")
    }
    "screen_shot" -> screenshot()
    else -> throw PhoneToolError("unknown tool $tool")
  }

  /**
   * The one place a step is held back before it runs. Today: no typing into a password field (the person types
   * passwords; PHONE_POLICY tells the agent so). A confirmation on the phone for steps such as paying or sending
   * would go here.
   */
  private fun refusal(tool: String, args: JSONObject): String? {
    // Any focused password field, also an empty one (which screen_read does not list).
    if (tool == "screen_type" && dump().any { it.focused && it.password }) {
      return "This is a password field: the user types passwords themselves. Ask them to type it on the phone."
    }
    return null
  }

  // Apps

  /** (package, name) of each app with a launcher entry, in the order Android resolves them (mobilecli's order too). */
  private fun apps(): List<Pair<String, String>> {
    val pm = app.packageManager
    val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
    return pm.queryIntentActivities(launcher, 0).map { it.activityInfo.applicationInfo }.distinctBy { it.packageName }
      .map { it.packageName to pm.getApplicationLabel(it).toString().ifEmpty { it.packageName } }
  }

  /**
   * Opens an app on the hidden display (made if there is none), taking it along from the phone's own screen if it was
   * open in the background there; never from under the person's fingers, and never on the person's screen instead.
   */
  private fun openHidden(name: String): String {
    if (name == app.packageName) throw PhoneToolError("That is the app you work through: it cannot open on your screen.")
    val entry = app.packageManager.getLaunchIntentForPackage(name)?.component
      ?: throw PhoneToolError("Failed launching app with package name \"$name\": it is not installed, or has nothing to open. Use a name from apps_list")
    val inUse = { tasks().any { it.getInt("display") == Display.DEFAULT_DISPLAY && it.getBoolean("visible") && it.getString("app") == name } }
    // An app they have just left still shows for the length of the animation.
    if (inUse() && run { Thread.sleep(1500); inUse() }) {
      throw PhoneToolError("The user has $name open on the phone's own screen right now, and it can only be on one screen. Ask them to leave it (or to do this step themselves), then open it again.")
    }
    // One that does not wake makes way for a new one.
    val on = hiddenScreen()?.takeIf { it.awake || run { ask("release"); false } } ?: try { makeScreen() } catch (e: PhoneToolError) {
      Log.i("aio-control", "no hidden display: ${e.message}")
      throw PhoneToolError("This phone could not make a screen of your own, so $name was not opened, and the user's own screen was left alone. Try once more; if it fails again, ask the user to do this step themselves.")
    }
    if (!on.awake) throw PhoneToolError("Your screen of this phone is asleep and does not wake, so $name was not opened. Ask the user to unlock the phone, then open it again.")
    // As the launcher starts it: a new task, or the one it already has.
    val opens = {
      val out = ok(run("am", "start", "-W", "--display", "${on.id}", "-a", Intent.ACTION_MAIN, "-c", Intent.CATEGORY_LAUNCHER, "-f", "0x10200000", "-n", entry.flattenToString()))
      if (out.contains("Error")) throw PhoneToolError("Failed launching app with package name \"$name\": ${out.lines().first { it.contains("Error") }}")
      tasks().any { it.getInt("display") == on.id && it.getString("app") == name }
    }
    // Right after the app was closed, Android may take the start for done and let it go with what it is still closing.
    if (!opens() && !opens()) throw PhoneToolError("$name does not open on your screen of this phone. Ask the user to do this step themselves.")
    taken = null
    val black = ask("frame") { put("max", SHOT_MAX.toInt()).put("settle", true) }.let { it.exit != 0 || it.err == "black" }
    return "Launched app $name on your own screen of this phone (${on.width}x${on.height}). The user's screen is not affected; they can watch yours in the Clawpage Agent app.${if (black) " ${blackness(on)}" else ""}"
  }

  /**
   * The person takes the app on the hidden display over: it moves, as it is, to the phone's own screen, and the
   * agent's `screen` tools wait until it opens an app again. False when no app is there.
   */
  fun takeOver(): Boolean {
    val on = hiddenScreen(peek = true) ?: return false
    val task = tasks().firstOrNull { it.getInt("display") == on.id && it.getBoolean("visible") && launchable(it.getString("app")) } ?: return false
    taken = task.getString("app")
    if (run("am", "display", "move-stack", "${task.getInt("id")}", "${Display.DEFAULT_DISPLAY}").exit != 0) { taken = null; return false }
    return true
  }

  private fun launchable(name: String) = name.isNotEmpty() && app.packageManager.getLaunchIntentForPackage(name) != null

  private fun tasks(): List<JSONObject> = JSONArray(ok(ask("tasks"))).let { list -> (0 until list.length()).map { list.getJSONObject(it) } }

  /** The hidden display there is (`peek`: without counting as use of it). */
  private fun hiddenScreen(peek: Boolean = false): Screen? = screenOf(ok(ask("display") { put("peek", peek) }))

  /** A hidden display shaped as the phone's own screen, upright, at most 2400 pixels long. */
  private fun makeScreen(): Screen {
    val own = DisplayMetrics()
    @Suppress("DEPRECATION")
    app.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(own)
    val (short, long) = minOf(own.widthPixels, own.heightPixels) to maxOf(own.widthPixels, own.heightPixels)
    val scale = minOf(1.0, 2400.0 / long)
    // Video-sized steps of 8 pixels: some graphics chips give a skewed picture otherwise.
    val size = { pixels: Int -> (pixels * scale / 8).roundToInt() * 8 }
    return screenOf(ok(ask("display") { put("create", true).put("width", size(short)).put("height", size(long)).put("dpi", (own.densityDpi * scale).roundToInt()) }))
      ?: throw PhoneToolError("no display")
  }

  private fun screenOf(answer: String): Screen? = if (answer.isEmpty()) null else JSONObject(answer).let { Screen(it.getInt("id"), it.getInt("width"), it.getInt("height"), it.optBoolean("awake", true)) }

  private fun packageName(args: JSONObject): String {
    val app = args.optString("app")
    if (!Regex("^[a-zA-Z0-9._]+$").matches(app)) throw PhoneToolError("Invalid package name: \"$app\"")
    return app
  }

  // The screen

  private class Element(
    val type: String, val text: String, val label: String, val id: String,
    val x: Int, val y: Int, val width: Int, val height: Int,
    val focused: Boolean, val selected: Boolean, val checked: Boolean, val enabled: Boolean, val password: Boolean,
    /** What mobile-mcp lists: something to read or to name it by, and a size. */
    val listed: Boolean,
  )

  /**
   * Every node in every window of the main display, as mobilecli reads the screen: the other windows (status bar,
   * keyboard) as `uiautomator dump --windows` has them, and the window in use as a plain `uiautomator dump` has it,
   * which also keeps the views not marked important for accessibility.
   */
  private fun dump(): List<Element> {
    screen?.let { return hiddenElements(it) }
    val all = "/data/local/tmp/aio-ui-windows.xml"
    val active = "/data/local/tmp/aio-ui.xml"
    var windows = ""
    var main = ""
    // uiautomator answers "null root node" while the screen changes; mobile-mcp tries ten times too.
    for (attempt in 0 until 10) {
      val out = run("sh", "-c", "uiautomator dump --windows $all >/dev/null 2>&1; uiautomator dump $active >/dev/null 2>&1; cat $all; echo '$SPLIT'; cat $active; rm -f $all $active").text
      windows = xmlIn(out.substringBefore(SPLIT))
      main = xmlIn(out.substringAfter(SPLIT, ""))
      if (windows.isNotEmpty() && main.isNotEmpty()) break
    }
    if (windows.isEmpty() || main.isEmpty()) throw PhoneToolError("No UI hierarchy was returned for this device - its screen is most likely off or locked. Wake it up (for example with mobile_press_button using HOME, or POWER when that is supported) and try again")
    val elements = mutableListOf<Element>()
    var display = "0"
    var skipping = false
    val parser = Xml.newPullParser()
    parser.setInput(StringReader(windows))
    while (parser.next() != XmlPullParser.END_DOCUMENT) {
      if (parser.eventType == XmlPullParser.END_TAG && parser.name == "window") skipping = false
      if (parser.eventType != XmlPullParser.START_TAG) continue
      when (parser.name) {
        "display" -> display = parser.getAttributeValue(null, "id") ?: "0"
        "window" -> if (display == "0" && parser.getAttributeValue(null, "active") == "true") { skipping = true; elements += nodes(main) }
        "node" -> if (display == "0" && !skipping) element(parser)?.let { elements += it }
      }
    }
    return elements
  }

  /** The hidden display's nodes, from the helper itself: `uiautomator` would wait for the person's screen to hold still. */
  private fun hiddenElements(on: Screen): List<Element> {
    val nodes = JSONArray(ok(ask("read") { put("display", on.id) }))
    return (0 until nodes.length()).map { nodes.getJSONObject(it) }.map { n ->
      val (text, label, id) = Triple(n.getString("text"), n.getString("desc").ifEmpty { n.getString("hint") }, n.getString("id"))
      val (width, height) = n.getInt("width") to n.getInt("height")
      Element(
        type = n.getString("class").ifEmpty { "text" }, text = text, label = label, id = id,
        x = n.getInt("x"), y = n.getInt("y"), width = width, height = height,
        focused = n.getBoolean("focused"), selected = n.getBoolean("selected"), checked = n.getBoolean("checked"),
        enabled = n.getBoolean("enabled"), password = n.getBoolean("password"),
        listed = (text.isNotEmpty() || label.isNotEmpty() || id.isNotEmpty() || n.getBoolean("actionable")) && width > 0 && height > 0,
      )
    }
  }

  private fun xmlIn(text: String) = text.substringAfter("<?xml", "").let { if (it.isEmpty()) "" else "<?xml$it" }

  private fun nodes(xml: String): List<Element> {
    val parser = Xml.newPullParser()
    parser.setInput(StringReader(xml))
    val elements = mutableListOf<Element>()
    while (parser.next() != XmlPullParser.END_DOCUMENT) {
      if (parser.eventType == XmlPullParser.START_TAG && parser.name == "node") element(parser)?.let { elements += it }
    }
    return elements
  }

  private fun element(parser: XmlPullParser): Element? {
    val a = { name: String -> parser.getAttributeValue(null, name) ?: "" }
    val bounds = Regex("^\\[(-?\\d+),(-?\\d+)\\]\\[(-?\\d+),(-?\\d+)\\]$").find(a("bounds"))?.groupValues?.drop(1)?.map { it.toInt() } ?: return null
    val text = a("text")
    val label = a("content-desc").ifEmpty { a("hint") }
    val id = a("resource-id")
    val width = bounds[2] - bounds[0]
    val height = bounds[3] - bounds[1]
    return Element(
      type = a("class").ifEmpty { "text" }, text = text, label = label, id = id,
      x = bounds[0], y = bounds[1], width = width, height = height,
      focused = a("focused") == "true", selected = a("selected") == "true", checked = a("checked") == "true",
      enabled = a("enabled") != "false", password = a("password") == "true",
      listed = (text.isNotEmpty() || label.isNotEmpty() || id.isNotEmpty() || a("checkable") == "true" || a("clickable") == "true") && width > 0 && height > 0,
    )
  }

  private fun formatElements(elements: List<Element>): String {
    val lines = elements.mapIndexed { i, e ->
      buildList {
        add("@e${i + 1}")
        add(e.type.substringAfterLast('.'))
        if (e.text.isNotEmpty()) add("text=${quote(e.text)}")
        if (e.label.isNotEmpty()) add("label=${quote(e.label)}")
        if (e.id.isNotEmpty()) add("id=${quote(e.id)}")
        add("at=${e.x},${e.y}")
        add("size=${e.width}x${e.height}")
        if (e.focused) add("focused")
        if (e.selected) add("selected")
        if (e.checked) add("checked")
        if (!e.enabled) add("disabled")
      }.joinToString(" ")
    }
    return (listOf(ELEMENTS_HEADER) + lines).joinToString("\n")
  }

  /** mobilecli's swipes: 400 pixels through the middle of the screen, or from a point (distance 400 unless given). */
  private fun swipe(args: JSONObject): JSONObject {
    val direction = args.optString("direction")
    if (direction !in listOf("up", "down", "left", "right")) throw PhoneToolError("Swipe direction \"$direction\" is not supported")
    val hasPoint = args.has("x") && args.has("y")
    val distance = if (args.has("distance")) number(args, "distance") else 0.0
    val (sx, sy) = if (hasPoint) number(args, "x") to number(args, "y") else screenSize().let { (w, h) -> (w / 2).toDouble() to (h / 2).toDouble() }
    val reach = if (hasPoint) (if (distance != 0.0) distance else 400.0) else 200.0
    val (fromX, fromY) = if (hasPoint) sx to sy else when (direction) {
      "up" -> sx to sy + reach; "down" -> sx to sy - reach; "left" -> sx + reach to sy; else -> sx - reach to sy
    }
    val span = if (hasPoint) reach else reach * 2
    val (toX, toY) = when (direction) {
      "up" -> fromX to fromY - span; "down" -> fromX to fromY + span; "left" -> fromX - span to fromY; else -> fromX + span to fromY
    }
    ok(input("swipe", fromX.roundToInt().toString(), fromY.roundToInt().toString(), toX.roundToInt().toString(), toY.roundToInt().toString(), "300"))
    return if (hasPoint) text("Swiped $direction${if (distance != 0.0) " ${js(distance)} pixels" else ""} from coordinates: ${js(sx)}, ${js(sy)}")
    else text("Swiped $direction on screen")
  }

  /** ASCII goes in as key presses; anything else as the field's text, or through the clipboard and a paste, as mobile-mcp's device kit does. */
  private fun type(value: String) {
    if (value.isEmpty()) return
    if (value.all { it.code < 128 }) { ok(input("text", value)); return }
    // The helper does it on the hidden display itself, sees that it is there, and leaves what the person had copied as it was.
    screen?.let { on -> ok(ask("type") { put("display", on.id).put("text", value) }); return }
    val set = CountDownLatch(1)
    main.post {
      (app.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("", value))
      set.countDown()
    }
    set.await(5, TimeUnit.SECONDS)
    ok(input("keyevent", "KEYCODE_PASTE"))
  }

  /** The screen's size in pixels (an override, as from `wm size`, wins). */
  private fun screenSize(): Pair<Int, Int> {
    screen?.let { return it.width to it.height }
    val size = ok(run("wm", "size")).trim().lines().last().substringAfterLast(' ')
    val (w, h) = size.split('x').map { it.trim().toIntOrNull() ?: 0 }.let { (it.getOrElse(0) { 0 }) to (it.getOrElse(1) { 0 }) }
    return w to h
  }

  /** A JPEG at most 1024 pixels on its long side (quality 75), and how its positions map to the screen's. */
  private fun screenshot(): JSONObject {
    // A black picture shows the agent nothing: it gets the reason instead.
    val (jpeg, width, height) = screen?.let { hiddenPicture() ?: return text("No picture. ${blackness(it)}") } ?: ownPicture()
    val (sw, sh) = screenSize()
    val mapping = when {
      width <= 0 || height <= 0 || sw <= 0 || sh <= 0 -> null
      width == sw && height == sh -> "Screenshot is ${width}x$height and its coordinates match the screen."
      else -> "Screenshot is ${width}x$height. Screen coordinates are ${sw}x$sh. To tap something you see in this screenshot, multiply its x by ${ratio(sw.toDouble() / width)} and y by ${ratio(sh.toDouble() / height)}."
    }
    val result = JSONObject().put("image", Base64.encodeToString(jpeg, Base64.NO_WRAP)).put("mimeType", "image/jpeg")
    if (mapping != null) result.put("text", mapping)
    return result
  }

  /** Null when it is all black. */
  private fun hiddenPicture(): Triple<ByteArray, Int, Int>? {
    val frame = ask("frame") { put("max", SHOT_MAX.toInt()).put("settle", true) }.also { ok(it) }
    if (frame.err == "black") return null
    val jpeg = frame.out
    val size = BitmapFactory.Options().apply { inJustDecodeBounds = true }.also { BitmapFactory.decodeByteArray(jpeg, 0, jpeg.size, it) }
    return Triple(jpeg, size.outWidth, size.outHeight)
  }

  private fun ownPicture(): Triple<ByteArray, Int, Int> {
    val png = run("screencap", "-p")
    val bitmap = BitmapFactory.decodeByteArray(png.out, 0, png.out.size) ?: throw PhoneToolError("Screenshot is invalid. Please try again.")
    val scale = minOf(1.0, SHOT_MAX / maxOf(bitmap.width, bitmap.height).toDouble())
    val width = (bitmap.width * scale).roundToInt()
    val height = (bitmap.height * scale).roundToInt()
    val small = if (scale < 1.0) Bitmap.createScaledBitmap(bitmap, width, height, true) else bitmap
    return Triple(ByteArrayOutputStream().also { small.compress(Bitmap.CompressFormat.JPEG, 75, it) }.toByteArray(), width, height)
  }

  // Plumbing

  /** Something the helper does itself (HiddenScreen.kt). */
  private fun ask(what: String, more: JSONObject.() -> Unit = {}) = helper.ask(JSONObject().put("do", what).apply(more))

  /** `input`, on the display this call works on. */
  private fun input(vararg argv: String) = helper.exec(listOf("input") + (screen?.let { listOf("-d", "${it.id}") } ?: emptyList()) + argv)

  private fun run(vararg argv: String) = helper.exec(argv.toList())

  private fun ok(out: HelperClient.Out): String {
    if (out.exit != 0) throw PhoneToolError(out.err.trim().ifEmpty { out.text.trim() }.ifEmpty { "the command failed (${out.exit})" })
    return out.text
  }

  private fun text(value: String) = JSONObject().put("text", value)

  private fun number(args: JSONObject, key: String): Double {
    val v = args.opt(key)
    return (v as? Number)?.toDouble() ?: v?.toString()?.toDoubleOrNull() ?: throw PhoneToolError("$key must be a number")
  }

  companion object {
    private const val SHOT_MAX = 1024.0
    private val ACTIONS = setOf("screen_tap", "screen_type", "screen_swipe", "screen_key")
    /** How long the screen may take to answer an action before the agent hears that nothing changed. */
    private const val CHANGE_MS = 1000L
    private const val SPLIT = "<!-- aio: active window -->"
    const val ELEMENTS_HEADER = "One element per line: @ref Type text= label= name= value= id= at=x,y size=WxH [focused] [selected] [checked] [disabled]"
    private val KEYS = mapOf(
      "BACK" to "KEYCODE_BACK", "HOME" to "KEYCODE_HOME", "VOLUME_UP" to "KEYCODE_VOLUME_UP",
      "VOLUME_DOWN" to "KEYCODE_VOLUME_DOWN", "ENTER" to "KEYCODE_ENTER",
    )

    /** Whether a window showing on that display is one its app protects (FLAG_SECURE), by `dumpsys window windows`. */
    fun protectedOn(dump: String, display: Int): Boolean = dump.split(Regex("(?m)^ {2}Window #\\d+ ")).drop(1).any { window ->
      Regex("mDisplayId=(\\d+)").find(window)?.groupValues?.get(1) == "$display" && window.contains("isVisible=true") &&
        Regex("(?m)^\\s*fl=(.*)$").find(window)?.groupValues?.get(1)?.split(' ')?.contains("SECURE") == true
    }

    /** A number as JavaScript prints it (120, 120.5): mobile-mcp's texts are template strings. */
    fun js(value: Double): String = if (value == Math.floor(value) && !value.isInfinite() && Math.abs(value) < 1e15) value.toLong().toString() else value.toString()

    /** `Number(r.toFixed(3)).toString()`. */
    fun ratio(value: Double): String = java.math.BigDecimal(value).setScale(3, java.math.RoundingMode.HALF_UP).stripTrailingZeros().toPlainString()

    /** JSON.stringify of a string (org.json's quote escapes more, such as the hyphen in "Wi‑Fi"). */
    fun quote(value: String): String = buildString {
      append('"')
      for ((i, c) in value.withIndex()) {
        when {
          c == '"' -> append("\\\"")
          c == '\\' -> append("\\\\")
          c == '\b' -> append("\\b")
          c == '\u000C' -> append("\\f")
          c == '\n' -> append("\\n")
          c == '\r' -> append("\\r")
          c == '\t' -> append("\\t")
          c.code < 0x20 -> append("\\u%04x".format(c.code))
          c.isHighSurrogate() && !(value.getOrNull(i + 1)?.isLowSurrogate() ?: false) -> append("\\u%04x".format(c.code))
          c.isLowSurrogate() && !(value.getOrNull(i - 1)?.isHighSurrogate() ?: false) -> append("\\u%04x".format(c.code))
          else -> append(c)
        }
      }
      append('"')
    }
  }
}
