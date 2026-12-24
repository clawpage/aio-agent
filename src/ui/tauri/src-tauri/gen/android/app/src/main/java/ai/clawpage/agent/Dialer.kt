package ai.clawpage.agent

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

/** Where the device link goes, and as whom. */
data class LineTarget(val url: String, val token: String, val name: String)

/** The device link's connection as DeviceTools uses it: its own Dialer, or the one in the link process (src/full). Main thread. */
interface Line {
  /** Sends on connection number `on`; an answer to a request that came on an earlier one goes nowhere. */
  fun send(on: Int, text: String)
  fun close()
}

/** What a line tells, on the main thread. */
interface LineEvents {
  /** "connecting", "online", "offline" (it tries again by itself), "revoked" (the server knows the token no longer: it is over). */
  fun state(on: Int, next: String)
  fun text(on: Int, text: String)
}

/**
 * Keeps one WebSocket to the control plane open: dials again when it fails, sooner when the phone gets a network, and moves
 * to the new network when the phone changes to another. Main thread of whichever process it is in.
 */
class Dialer(context: Context, private val target: LineTarget, private val events: LineEvents) : Line {
  private val main = Handler(Looper.getMainLooper())
  private val client = OkHttpClient.Builder().connectTimeout(20, TimeUnit.SECONDS).pingInterval(25, TimeUnit.SECONDS).build()
  private val connectivity = context.getSystemService(ConnectivityManager::class.java)
  private val awake = context.getSystemService(PowerManager::class.java)
    .takeIf { context.checkSelfPermission(android.Manifest.permission.WAKE_LOCK) == android.content.pm.PackageManager.PERMISSION_GRANTED }
    ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "clawpage:link")?.apply { setReferenceCounted(false) }
  private var socket: WebSocket? = null
  private var network: Network? = null
  private var on = 0
  private var retry = 1L
  private var closed = false
  /** The requests of this connection that are not answered yet. */
  private val open = HashSet<String>()
  /** Why the last connection ended, for the server's log. */
  private var why = "start"
  private val again = Runnable { dial() }
  private val watcher = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(network: Network) { main.post { arrived(network, System.currentTimeMillis() + MOVE_MS) } }
  }

  init {
    dial()
    connectivity.registerDefaultNetworkCallback(watcher)
  }

  private fun dial() {
    main.removeCallbacks(again)
    if (closed || socket != null) return
    network = connectivity.activeNetwork
    val mine = ++on
    open.clear()
    events.state(mine, "connecting")
    val request = Request.Builder().url(target.url)
      .header("Authorization", "Bearer ${target.token}")
      .header("x-aio-device-name", URLEncoder.encode(target.name, "UTF-8").replace("+", "%20"))
      .header("x-aio-link-why", why.filter { it in ' '..'~' }.take(120))
      .build()
    socket = client.newWebSocket(request, object : WebSocketListener() {
      private fun here(webSocket: WebSocket, then: () -> Unit) { main.post { if (!closed && webSocket === socket) then() } }
      override fun onOpen(webSocket: WebSocket, response: Response) = here(webSocket) { retry = 1; if (awake?.isHeld == true) awake.release(); events.state(mine, "online") }
      override fun onMessage(webSocket: WebSocket, text: String) = here(webSocket) {
        REQUEST.find(text)?.let { open.add(it.groupValues[1]) }
        events.text(mine, text)
      }
      override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(1000, null)
        // 4001: the console removed this phone.
        here(webSocket) { if (code == 4001) revoked() else failed("closed $code $reason") }
      }
      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = here(webSocket) {
        // A token the server no longer knows (removed while this app was away).
        if (response?.code == 401) revoked() else failed("${t.javaClass.simpleName} ${t.message ?: ""}")
      }
    })
  }

  private fun failed(reason: String) {
    Log.i("aio-link", "down: $reason")
    why = reason
    socket?.cancel()
    socket = null
    events.state(on, "offline")
    // A sleeping phone counts no seconds: it stays awake for the first tries, not through a long time without a server.
    if (retry <= 8) awake?.acquire(30_000)
    main.postDelayed(again, retry * 1000)
    retry = minOf(retry * 2, 30)
  }

  private fun redial(reason: String) {
    retry = 1
    failed(reason)
    main.removeCallbacks(again)
    dial()
  }

  /** The phone has a network, maybe another one: a connection on the old one is as good as gone, but is given a moment to finish a call. */
  private fun arrived(now: Network, until: Long) {
    if (closed) return
    if (socket == null) { retry = 1; return dial() }
    if (now == network || now != connectivity.activeNetwork) return
    if (open.isNotEmpty() && System.currentTimeMillis() < until) { main.postDelayed({ arrived(now, until) }, 500); return }
    redial("another network")
  }

  /** Whoever answered is gone: a request it had is never answered on this connection, which the server hears by its end. */
  fun abandoned() { if (open.isNotEmpty()) redial("app process ended") }

  private fun revoked() {
    close()
    events.state(on, "revoked")
  }

  override fun send(on: Int, text: String) {
    if (on != this.on) return
    ANSWER.find(text)?.let { open.remove(it.groupValues[1]) }
    socket?.send(text)
  }

  override fun close() {
    if (closed) return
    closed = true
    main.removeCallbacks(again)
    try { connectivity.unregisterNetworkCallback(watcher) } catch (_: IllegalArgumentException) { }
    socket?.close(1000, null)
    socket = null
    if (awake?.isHeld == true) awake.release()
  }

  private companion object {
    const val MOVE_MS = 10_000L
    /** Both ends write `t` and `id` first (deviceLink.ts, DeviceTools.kt). */
    val REQUEST = Regex("^\\{\"t\":\"req\",\"id\":(\\d+)")
    val ANSWER = Regex("^\\{\"t\":\"res\",\"id\":(\\d+)")
  }
}
