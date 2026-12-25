package ai.clawpage.agent

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.content.Context
import android.content.pm.PackageManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Base64
import android.util.Log
import android.webkit.WebView
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.lang.ref.WeakReference
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

// This phone as an execution environment (docs/EXEC-ENVS.md, protocol 1) for the agent of the account signed
// in here: the app's own browser (AIBrowser.kt) and folder (DeviceFiles.kt), and what the person turns on one by
// one in the console: the calendar (DeviceCalendar.kt, which is when Android asks for the permission) and the
// photos they pick for it (DevicePhotos.kt). The app dials the control plane
// itself (the device-link socket the Mac and iPhone apps use, kind `android`) with a device token its account
// issued, and answers the agent's calls while it is on screen; in the background the socket closes and the
// agent is told to ask the person to open the app, as on the iPhone (DeviceTools.swift).
//
// The side-loaded build adds the rest of the phone (PhoneControl.kt in src/full: other apps and the screen through
// a shell helper it starts over its own wireless debugging) and then keeps the link up in the background; the Play
// build's PhoneControl adds nothing.
//
// Only the console's main frame may talk to it (`aioDeviceTools`, JSON strings with a `seq` its answer
// repeats, answered with the state). The token is in a file of the app's that backups leave out; the account
// it belongs to is kept beside it, and a console signed in as anyone else makes the app forget both.

private const val CONSOLE_HOST = "agent.clawpage.ai"
private const val LINK_URL = "wss://agent.clawpage.ai/api/device-link/connect"
private const val TAG = "aio-device-tools"

private fun trace(message: String) { Log.i(TAG, message) }

private fun failure(code: String, message: String = "") = JSONObject().put("ok", false).put("code", code).put("message", message)

/** What the person turns on one by one; the browser and folder come with the link itself. */
private enum class Ability(val key: String) { PHOTOS("photos"), CALENDAR("calendar") }

/** What the activity does for the console: Android's permission prompt and the system photo picker. */
interface DeviceToolsHost {
  fun askCalendar(done: (Boolean) -> Unit)
  fun pickPhotos(done: (List<Uri>) -> Unit)
}

object DeviceTools {
  private val main = Handler(Looper.getMainLooper())
  private lateinit var app: Context
  private var console: WeakReference<WebView>? = null
  private var installed = false
  @Volatile private var foreground = false
  /** A debug build linked from its launch extras: the console's account does not turn that link off. */
  private var testLink = false
  private var testURL: String? = null
  private var activity: WeakReference<Activity>? = null
  private val work = Executors.newSingleThreadExecutor()

  // What the person chose, and the token: a file in the app's no-backup folder (a restored backup on another phone must not carry it).

  private object Store {
    private var cached: JSONObject? = null
    private val file get() = File(app.noBackupFilesDir, "device-link.json")
    private fun read(): JSONObject = cached ?: (try { JSONObject(file.readText()) } catch (_: Exception) { JSONObject() }).also { cached = it }
    private fun write(next: JSONObject) {
      cached = next
      val partial = File(file.path + ".part")
      partial.writeText(next.toString())
      partial.renameTo(file)
    }
    private fun value(key: String): String? = read().optString(key, "").ifEmpty { null }
    private fun keep(key: String, value: String?) = write(JSONObject(read().toString()).apply { if (value == null) remove(key) else put(key, value) })
    var token: String? get() = value("token"); set(v) = keep("token", v)
    var linkId: String? get() = value("linkId"); set(v) = keep("linkId", v)
    var account: String? get() = value("account"); set(v) = keep("account", v)
    /** Debug builds: the test's control plane, for a restart in the middle of a test. */
    var testURL: String? get() = value("testURL"); set(v) = keep("testURL", v)
    fun enabled(ability: Ability): Boolean = read().optBoolean("enabled.${ability.key}")
    fun setEnabled(ability: Ability, on: Boolean) = write(JSONObject(read().toString()).put("enabled.${ability.key}", on))
    /** Whether Android was asked for the calendar once (after that, a refusal can be for good). */
    var askedCalendar: Boolean get() = read().optBoolean("asked.calendar"); set(v) { write(JSONObject(read().toString()).put("asked.calendar", v)) }
    /** The newest end of one of this app's processes the server was told of. */
    var exitsTold: Long get() = read().optLong("exits.told"); set(v) = write(JSONObject(read().toString()).put("exits.told", v))
    /** Everything about the link goes, every ability is off and nothing stays shared: the next account starts from nothing. */
    fun forget() {
      write(JSONObject().put("asked.calendar", askedCalendar))
      DevicePhotos.remove(null)
      PhoneControl.forget()
    }
  }

  // Permissions: the calendar's is Android's; photos need none (the person picks each one).

  private fun calendarGranted(): Boolean = listOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)
    .all { app.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

  /** "authorized", "notDetermined" (Android will ask) or "denied" (only the app's system settings can allow it now). */
  private fun permission(ability: Ability): String = when {
    ability == Ability.PHOTOS || calendarGranted() -> "authorized"
    !Store.askedCalendar -> "notDetermined"
    activity?.get()?.shouldShowRequestPermissionRationale(Manifest.permission.READ_CALENDAR) == true -> "notDetermined"
    else -> "denied"
  }

  private fun usable(ability: Ability) = permission(ability) == "authorized"

  /** This phone, the same across launches and reinstalls of this app (ANDROID_ID is per app signing key), hashed. */
  private val deviceId: String by lazy {
    val raw = Settings.Secure.getString(app.contentResolver, Settings.Secure.ANDROID_ID) ?: "android"
    MessageDigest.getInstance("SHA-256").digest("aio-android:$raw".toByteArray()).joinToString("") { "%02x".format(it) }.take(32)
  }

  private val name: String
    get() = (if (Build.VERSION.SDK_INT >= 25) Settings.Global.getString(app.contentResolver, Settings.Global.DEVICE_NAME) else null)
      ?.takeIf { it.isNotBlank() } ?: Build.MODEL

  fun install(activity: Activity) {
    AIBrowser.attach(activity)
    this.activity = WeakReference(activity)
    if (!installed) foreground = true
    start(activity)
    PhoneControl.attach(activity)
  }

  /** The part that needs no activity: Android may start the app only for its control of this phone (PhoneControl.kt). */
  fun start(context: Context) {
    if (installed) return
    installed = true
    app = context.applicationContext
    DeviceFiles.init(app)
    DeviceCalendar.init(app)
    DevicePhotos.init(app)
    PhoneControl.init(app) { main.post { link.controlChanged() } }
    ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
      override fun onStart(owner: LifecycleOwner) { foreground = true; link.cameToFront() }
      override fun onStop(owner: LifecycleOwner) { foreground = false; link.wentToBack() }
    })
    // A link made earlier connects for its account again; the console's next `account` confirms or forgets it.
    if (BuildConfig.DEBUG && Store.testURL != null) { testURL = Store.testURL; testLink = true }
    if (Store.token != null) link.wanted = true
  }

  /**
   * Debug builds only: `--es AIODeviceToolsLinkURL ws://localhost:<port>/api/device-link/connect
   * --es AIODeviceToolsLinkToken dl_… [--es AIOConfirmSeconds 4]` links the app to a local control plane without
   * the console. Release builds never read these extras (BuildConfig.DEBUG is a constant, so R8 removes this).
   */
  fun debugLink(intent: Intent?) {
    if (!BuildConfig.DEBUG || intent == null) return
    intent.getStringExtra("AIOConfirmSeconds")?.toDoubleOrNull()?.let { AIBrowser.confirmSeconds = it }
    val token = intent.getStringExtra("AIODeviceToolsLinkToken") ?: return
    testURL = intent.getStringExtra("AIODeviceToolsLinkURL")
    Store.testURL = testURL
    testLink = true
    link.wanted = false
    Store.token = token
    Store.linkId = "debug"
    Store.account = "debug"
    for (ability in Ability.values()) Store.setEnabled(ability, usable(ability))
    link.wanted = true
  }

  // What the agent may do here, and how a call reaches it

  private fun manifest(): JSONObject {
    val abilities = Ability.values().filter { Store.enabled(it) && usable(it) }.map { it.key }
    // The browser is a panel over the console: not there while the app is in the background (side-loaded build only; the Play build is offline then).
    val browser = if (foreground || !PhoneControl.keepsLink) listOf("browser") else emptyList()
    val env = JSONObject().put("deviceId", deviceId).put("kind", "android").put("name", name)
      .put("capabilities", JSONArray(browser + listOf("files") + abilities + PhoneControl.capabilities())).put("foreground", foreground)
    PhoneControl.aliases().takeIf { it.isNotEmpty() }?.let { env.put("aliases", JSONArray(it)) }
    return JSONObject().put("protocol", 1).put("envs", JSONArray().put(env))
  }

  /** One call (off the main thread); the browser's tools run on the main thread and are waited for here. */
  private fun call(body: JSONObject): JSONObject {
    val tool = body.optString("tool")
    if (body.optString("env") != deviceId || tool.isEmpty()) return failure("not_found", "not this phone")
    val args = body.optJSONObject("arguments") ?: JSONObject()
    if (tool.startsWith("files_")) {
      return try {
        val result = when (tool) {
          "files_list" -> DeviceFiles.list(args)
          "files_pull" -> DeviceFiles.pull(args)
          "files_push" -> DeviceFiles.push(args)
          else -> return failure("unknown_tool", tool)
        }
        JSONObject().put("ok", true).put("result", result)
      } catch (e: FilesError) {
        failure(e.code, e.message)
      } catch (e: Exception) {
        failure("failed", e.message ?: e.javaClass.simpleName)
      }
    }
    val ability = when { tool.startsWith("calendar_") -> Ability.CALENDAR; tool.startsWith("photos_") -> Ability.PHOTOS; else -> null }
    if (ability != null) {
      if (!Store.enabled(ability)) return failure("off", "${ability.key} is off")
      if (!usable(ability)) return failure("denied", permission(ability))
      return try {
        val result = when (tool) {
          "calendar_calendars" -> DeviceCalendar.list()
          "calendar_events" -> DeviceCalendar.events(args)
          "calendar_create_event" -> DeviceCalendar.create(args)
          "photos_albums" -> DevicePhotos.albums()
          "photos_list" -> DevicePhotos.list(args)
          "photos_get" -> DevicePhotos.fetch(args)
          else -> return failure("unknown_tool", tool)
        }
        JSONObject().put("ok", true).put("result", result)
      } catch (e: ToolError) {
        failure(e.code, e.message)
      } catch (e: SecurityException) {
        failure("denied", e.message ?: "")
      } catch (e: Exception) {
        failure("failed", e.message ?: e.javaClass.simpleName)
      }
    }
    if (tool.startsWith("apps_") || tool.startsWith("app_") || tool.startsWith("screen_")) return PhoneControl.call(tool, args) ?: failure("unknown_tool", tool)
    if (!tool.startsWith("browser_")) return failure("unknown_tool", tool)
    val latch = CountDownLatch(1)
    val answered = AtomicBoolean(false)
    var answer = failure("failed", "no answer")
    val done: BrowserDone = { result, error ->
      if (answered.compareAndSet(false, true)) {
        answer = if (error != null) failure(error.code, error.message) else JSONObject().put("ok", true).put("result", result ?: JSONObject())
        latch.countDown()
      }
    }
    main.post {
      try {
        when (tool) {
          "browser_open" -> AIBrowser.open(args.optString("url"), done)
          "browser_read" -> AIBrowser.read(done)
          "browser_click" -> AIBrowser.click(args.optString("ref"), done)
          "browser_type" -> AIBrowser.type(args.optString("ref"), args.optString("text"), args.optBoolean("submit", false), done)
          "browser_scroll" -> AIBrowser.scroll(args.optString("direction", "down"), done)
          "browser_back" -> AIBrowser.back(done)
          "browser_screenshot" -> AIBrowser.screenshot(done)
          "browser_request_human" -> AIBrowser.requestHuman(args.optString("reason"), done)
          else -> done(null, BrowserError("unknown_tool", tool))
        }
      } catch (e: BrowserError) {
        done(null, e)
      }
    }
    // A person asked to act gets ten minutes; anything else is a page, which answers well within two.
    latch.await(if (tool == "browser_request_human") 610 else 120, TimeUnit.SECONDS)
    return answer
  }

  /** The endpoints this app has (protocol 1); anything else is not found. */
  private fun answer(method: String, path: String, body: ByteArray): Pair<Int, JSONObject> {
    if (method == "GET" && path == "/env/manifest") return 200 to manifest()
    if (method == "POST" && path == "/env/call") {
      val request = try { JSONObject(String(body)) } catch (_: JSONException) { return 200 to failure("invalid", "not JSON") }
      val started = System.currentTimeMillis()
      val answer = call(request)
      // The tool and how it went, never what it returned.
      val ms = System.currentTimeMillis() - started
      trace("env call ${request.optString("tool", "-")} ok=${answer.optBoolean("ok")} code=${answer.optString("code", "-")} ms=$ms")
      // For the control plane's log: how much of a slow call was the phone, and how much the way there.
      return 200 to answer.put("ms", ms)
    }
    return 404 to JSONObject()
  }

  // The socket to the control plane

  /** The device link's policy (when to be connected) and answers to its `req` frames (deviceLink.ts); its Line does the connecting. Main thread, except where it says. */
  class Link : LineEvents {
    var state = "off"
      private set
    private val calls = Executors.newCachedThreadPool()
    private var line: Line? = null
    /** Whether `line` is the one PhoneControl gave. */
    private var controls = false
    /** The connection's number, for what is said unasked. */
    private var on = 0
    private var inflight = 0
    /** Whether the console here is signed in as the link's account (nothing connects before it says so). */
    var wanted = false
      set(value) { field = value; if (value) connect() else disconnect("off") }

    private val url: String get() = (if (BuildConfig.DEBUG) testURL else null) ?: LINK_URL

    fun connect() {
      val token = Store.token
      // In the background only once this phone's apps and screen are there to offer.
      if (!wanted || line != null || token == null || !(foreground || PhoneControl.capabilities().isNotEmpty())) return
      val target = LineTarget(url, token, name)
      set("connecting")
      val given = PhoneControl.line(target, this)
      controls = given != null
      line = given ?: Dialer(app, target, this)
    }

    private fun set(next: String) {
      if (state == next) return
      state = next
      trace("link $next")
      publish()
    }

    /** Something the server should know unasked (`manifest`: what this phone offers changed). */
    fun event(name: String, data: JSONObject) {
      if (state != "online") return
      line?.send(on, JSONObject().put("t", "event").put("name", name).put("data", data).toString())
    }

    fun disconnect(next: String) {
      line?.close()
      line = null
      set(next)
    }

    fun cameToFront() {
      if (!wanted) return
      // Back on screen while still connected: the agent's brief should say so now.
      if (line != null) event("manifest", manifest()) else connect()
    }

    /** In the background the socket closes, after the calls in flight are answered, so the server says "open the app" at once. */
    fun wentToBack() {
      if (line == null) return
      // Unless this phone's apps and screen are the agent's (side-loaded build): then it only says it is not on screen.
      if (PhoneControl.keepsLink) { event("manifest", manifest()); return }
      if (inflight == 0) finishBackground() else main.postDelayed({ finishBackground() }, 5000)
    }

    private fun finishBackground() {
      if (foreground || line == null || PhoneControl.keepsLink) return
      disconnect(if (wanted) "offline" else "off")
    }

    /** The phone's control started or stopped: what it offers changed, who holds the connection, and whether it may stay in the background. */
    fun controlChanged() {
      publish()
      if (line == null) return connect()
      if (!foreground && !PhoneControl.keepsLink) return finishBackground()
      if (controls != PhoneControl.keepsLink) { disconnect("offline"); connect() } else event("manifest", manifest())
    }

    // From the line.

    override fun state(on: Int, next: String) {
      this.on = on
      when (next) {
        "revoked" -> { Store.forget(); disconnect("revoked") }
        "online", "resumed" -> {
          set("online")
          // On a new connection the server asks; this one went on while the app started again.
          if (next == "resumed") event("manifest", manifest())
          exits()?.let { event("exits", it) }
        }
        else -> set(next)
      }
    }

    override fun text(on: Int, text: String) {
      val line = line ?: return
      val frame = try { JSONObject(text) } catch (_: JSONException) { return }
      // This app offers no channels (no live screen): any that is asked for closes at once.
      if (frame.optString("t") == "open" && frame.has("ch")) {
        line.send(on, JSONObject().put("t", "closed").put("ch", frame.getInt("ch")).put("code", 1011).toString())
        return
      }
      if (frame.optString("t") != "req" || !frame.has("id")) return
      val id = frame.getInt("id")
      val body = try { Base64.decode(frame.optString("body", ""), Base64.DEFAULT) } catch (_: IllegalArgumentException) { ByteArray(0) }
      inflight++
      calls.execute {
        val (status, answer) = answer(frame.optString("method"), frame.optString("path"), body)
        val reply = JSONObject().put("t", "res").put("id", id).put("status", status)
          .put("headers", JSONObject().put("content-type", "application/json"))
          .put("body", Base64.encodeToString(answer.toString().toByteArray(), Base64.NO_WRAP))
        main.post {
          inflight--
          line.send(on, reply.toString())
          if (inflight == 0 && !foreground) finishBackground()
        }
      }
    }
  }

  /** How this app's processes ended since it last said so (Android 11+), for the server's log: that is what cuts the link most. */
  private fun exits(): JSONObject? {
    if (Build.VERSION.SDK_INT < 30) return null
    val told = Store.exitsTold
    val new = try { app.getSystemService(ActivityManager::class.java).getHistoricalProcessExitReasons(null, 0, 8) } catch (_: Exception) { return null }
      .filter { it.timestamp > told }
    if (new.isEmpty()) return null
    Store.exitsTold = new.maxOf { it.timestamp }
    return JSONObject().put("exits", JSONArray(new.map {
      JSONObject().put("process", it.processName.substringAfter(':', "app")).put("reason", it.reason).put("status", it.status)
        .put("importance", it.importance).put("ago", (System.currentTimeMillis() - it.timestamp) / 1000).put("mb", it.pss / 1024)
    }))
  }

  val link = Link()

  // The console's bridge

  private fun status(): JSONObject = JSONObject()
    .put("linked", Store.token != null)
    .put("linkId", Store.linkId ?: JSONObject.NULL)
    .put("state", if (Store.token == null) (if (link.state == "revoked") "revoked" else "off") else link.state)
    .put("name", name)
    .put("abilities", JSONObject().apply {
      for (ability in Ability.values()) put(ability.key, JSONObject().put("enabled", Store.enabled(ability)).put("permission", permission(ability)))
      getJSONObject("photos").put("shared", DevicePhotos.count)
    })
    .put("app", try { app.packageManager.getPackageInfo(app.packageName, 0).versionName ?: "" } catch (_: Exception) { "" })
    .also { state ->
      PhoneControl.status()?.let { state.put("control", it) }
      PhoneControl.update()?.let { state.put("update", it) }
    }

  private fun onConsole(webView: WebView): Boolean = Uri.parse(webView.url ?: "").let { it.scheme == "https" && it.host == CONSOLE_HOST }

  /** The state as it changes, for a settings page that is open. */
  fun publish() {
    val webView = console?.get() ?: return
    if (!onConsole(webView)) return
    webView.evaluateJavascript("if(location.origin==='https://$CONSOLE_HOST'){window.dispatchEvent(new CustomEvent('aio-device-tools',{detail:${status()}}));}", null)
  }

  fun attachConsole(webView: WebView) { console = WeakReference(webView) }

  /** One message from the console's main frame; `reply` gets the state after it, or `{error}`. */
  fun fromConsole(text: String?, reply: (JSONObject) -> Unit) {
    val body = try { JSONObject(text ?: "") } catch (_: JSONException) { return }
    val seq = body.optInt("seq")
    val answer = { reply(status().put("seq", seq)) }
    val refuse = { code: String -> reply(JSONObject().put("error", code).put("seq", seq)) }
    when (body.optString("type")) {
      "status" -> answer()
      "account" -> {
        // The console says who is signed in (nobody: null). Another account makes this phone forget the link.
        val account = if (body.isNull("account")) null else body.optString("account")
        if (testLink) return answer()
        val stored = Store.account
        if (stored != null && account != null && stored != account) {
          link.wanted = false
          Store.forget()
        }
        link.wanted = account != null && account == Store.account && Store.token != null
        answer()
      }
      "link" -> {
        val token = body.optString("token")
        val linkId = body.optString("linkId")
        val account = body.optString("account")
        if (!Regex("^dl_[A-Za-z0-9_-]{43}$").matches(token) || linkId.isEmpty() || account.isEmpty()) return refuse("invalid")
        link.wanted = false
        Store.token = token
        Store.linkId = linkId
        Store.account = account
        testLink = false
        link.wanted = true
        answer()
      }
      "unlink" -> {
        link.wanted = false
        Store.forget()
        answer()
      }
      "enable", "disable" -> {
        val ability = Ability.values().firstOrNull { it.key == body.optString("ability") } ?: return refuse("invalid")
        val changed = {
          link.event("manifest", manifest())
          answer()
        }
        if (body.optString("type") == "disable") { Store.setEnabled(ability, false); return changed() }
        // The calendar's permission is asked now, while the person is turning it on, and only if Android still asks.
        val host = activity?.get() as? DeviceToolsHost
        if (ability == Ability.CALENDAR && permission(ability) == "notDetermined" && host != null) {
          Store.askedCalendar = true
          host.askCalendar { Store.setEnabled(ability, usable(ability)); changed() }
        } else {
          Store.setEnabled(ability, usable(ability))
          changed()
        }
      }
      "control" -> if (!PhoneControl.fromConsole(body, activity?.get(), answer)) refuse("unknown")
      "update" -> if (PhoneControl.startUpdate(body.optString("version"))) answer() else refuse("unknown")
      "settings" -> {
        app.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", app.packageName, null)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        answer()
      }
      "photosAdd" -> {
        val host = activity?.get() as? DeviceToolsHost ?: return refuse("failed")
        host.pickPhotos { uris ->
          work.execute {
            DevicePhotos.add(uris)
            main.post { link.event("manifest", manifest()); answer() }
          }
        }
      }
      "photosShared" -> work.execute {
        val thumbs = DevicePhotos.thumbnails()
        main.post { reply(status().put("photos", thumbs).put("seq", seq)) }
      }
      "photosRemove" -> {
        val ids = body.optJSONArray("ids") ?: return refuse("invalid")
        work.execute {
          DevicePhotos.remove((0 until ids.length()).map { ids.optString(it) }.toSet())
          main.post { link.event("manifest", manifest()); answer() }
        }
      }
      else -> refuse("unknown")
    }
  }
}
