package ai.clawpage.agent

import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.net.LocalServerSocket
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.os.Binder
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Process
import android.util.Log
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.util.concurrent.Executors
import kotlin.concurrent.thread

// While this phone's control runs, the device link lives in a process of its own (`:link`, ControlService.kt): Android,
// or the phone's maker, ends the big one (web view, pictures) far more often, and the connection used to go with it.
// The link process holds the socket and nothing else: what arrives goes to the app's process (LinkHost to RemoteLine),
// which answers as before. Each binds to the other, so whichever is ended is started again; a request that comes in
// between waits. The two talk over a local socket, on which each checks that the other is this app.

private const val TAG = "aio-link"
private fun socketName(context: Context) = "${context.packageName}.link"

/** One frame: a letter, a connection's number, and text. */
private class Pipe(private val socket: LocalSocket) {
  private val input = DataInputStream(socket.inputStream.buffered())
  private val output = DataOutputStream(socket.outputStream.buffered())
  private val writer = Executors.newSingleThreadExecutor()

  val mine: Boolean get() = socket.peerCredentials.uid == Process.myUid()

  fun write(kind: Char, on: Int, text: String) = later {
    val bytes = text.toByteArray()
    output.writeByte(kind.code)
    output.writeInt(on)
    output.writeInt(bytes.size)
    output.write(bytes)
    output.flush()
  }

  /** Frames until the other end is gone. */
  fun read(each: (Char, Int, String) -> Unit) {
    while (true) {
      val kind = input.readByte().toInt().toChar()
      val on = input.readInt()
      val bytes = ByteArray(input.readInt()).also { input.readFully(it) }
      each(kind, on, String(bytes))
    }
  }

  /** After what is still to be written. */
  fun close() {
    later { shut() }
    writer.shutdown()
  }

  private fun shut() {
    // A read that waits on the other thread ends only by this.
    try { socket.shutdownInput(); socket.shutdownOutput() } catch (_: IOException) { }
    try { socket.close() } catch (_: IOException) { }
  }

  private fun later(work: () -> Unit) {
    try { writer.execute { try { work() } catch (_: IOException) { shut() } } } catch (_: java.util.concurrent.RejectedExecutionException) { }
  }
}

private const val DIAL = 'd'
private const val TEXT = 't'
private const val STATE = 's'
private const val CLOSE = 'c'

/** The app's process: the line whose socket is in the link process. */
class RemoteLine(private val app: Context, private val target: LineTarget, private val events: LineEvents) : Line {
  private val main = Handler(Looper.getMainLooper())
  @Volatile private var closed = false
  @Volatile private var pipe: Pipe? = null
  private val bound = object : ServiceConnection {
    override fun onServiceConnected(name: ComponentName, service: IBinder) {}
    override fun onServiceDisconnected(name: ComponentName) {}
  }

  init {
    app.bindService(Intent(app, ControlService::class.java), bound, Context.BIND_AUTO_CREATE)
    thread(name = "link", isDaemon = true) {
      while (!closed) {
        try {
          val socket = LocalSocket().apply { connect(LocalSocketAddress(socketName(app))) }
          val made = Pipe(socket)
          if (!made.mine) { made.close(); throw IOException("not this app") }
          pipe = made
          if (closed) { made.close(); break }
          made.write(DIAL, 0, listOf(target.url, target.token, target.name).joinToString("\n"))
          made.read { kind, on, text -> main.post { if (!closed) { if (kind == STATE) events.state(on, text) else events.text(on, text) } } }
        } catch (_: IOException) { }
        if (pipe != null) { pipe?.close(); pipe = null; main.post { if (!closed) events.state(-1, "offline") } }
        if (!closed) Thread.sleep(300)
      }
    }
  }

  override fun send(on: Int, text: String) { pipe?.write(TEXT, on, text) }

  override fun close() {
    if (closed) return
    closed = true
    pipe?.run { write(CLOSE, 0, ""); close() }
    app.unbindService(bound)
  }
}

/** The link process: the socket to the control plane, for the app's process that is connected now or comes back soon. */
class LinkHost(private val app: Context) : LineEvents {
  private val main = Handler(Looper.getMainLooper())
  @Volatile private var closed = false
  @Volatile private var server: LocalServerSocket? = null
  private var dialer: Dialer? = null
  private var target: LineTarget? = null
  private var now = 0 to "connecting"
  private var client: Pipe? = null
  private val waiting = ArrayList<Pair<Int, String>>()
  private val giveUp = Runnable { Log.i(TAG, "the app did not come back"); hangUp() }

  init {
    thread(name = "link-host", isDaemon = true) {
      while (!closed) {
        try {
          // The name is still taken for a moment after an earlier link process ended.
          val made = server ?: LocalServerSocket(socketName(app)).also { server = it }
          val pipe = Pipe(made.accept())
          if (pipe.mine && !closed) thread(name = "link-client", isDaemon = true) { serve(pipe) } else pipe.close()
        } catch (_: IOException) { if (!closed) Thread.sleep(300) }
      }
    }
  }

  private fun serve(pipe: Pipe) {
    try {
      pipe.read { kind, on, text ->
        main.post {
          if (kind == DIAL) attach(pipe, text.split("\n", limit = 3).let { LineTarget(it[0], it[1], it[2]) })
          else if (pipe === client) { if (kind == CLOSE) { client = null; hangUp() } else dialer?.send(on, text) }
        }
      }
    } catch (_: IOException) { }
    pipe.close()
    main.post {
      if (pipe !== client) return@post
      Log.i(TAG, "the app's process ended")
      client = null
      dialer?.abandoned()
      main.postDelayed(giveUp, GIVE_UP_MS)
    }
  }

  private fun attach(pipe: Pipe, wanted: LineTarget) {
    if (closed) return pipe.close()
    main.removeCallbacks(giveUp)
    client?.close()
    client = pipe
    if (dialer != null && wanted == target) {
      // Still connected, for an app that started again.
      pipe.write(STATE, now.first, if (now.second == "online") "resumed" else now.second)
      waiting.forEach { (on, text) -> pipe.write(TEXT, on, text) }
      waiting.clear()
      return
    }
    hangUp()
    target = wanted
    dialer = Dialer(app, wanted, this)
  }

  private fun hangUp() {
    main.removeCallbacks(giveUp)
    dialer?.close()
    dialer = null
    target = null
    waiting.clear()
  }

  override fun state(on: Int, next: String) {
    now = on to next
    client?.write(STATE, on, next)
    if (next == "offline") waiting.clear()
    if (next == "revoked") { dialer = null; target = null }
  }

  override fun text(on: Int, text: String) { client?.write(TEXT, on, text) ?: waiting.add(on to text) }

  fun close() {
    closed = true
    hangUp()
    client?.close()
    client = null
    // Closing does not end an accept that waits: a last visitor does.
    try { LocalSocket().use { it.connect(LocalSocketAddress(socketName(app))) } } catch (_: IOException) { }
    try { server?.close() } catch (_: IOException) { }
  }

  private companion object {
    /** How long the link stays up for an app's process that ended: then the phone is honestly away. */
    const val GIVE_UP_MS = 60_000L
  }
}

/** In the app's process, for the link process to hold on to: being bound keeps it running, and starts it again when it was ended. */
class AppService : Service() {
  override fun onCreate() { DeviceTools.start(this) }
  override fun onBind(intent: Intent?): IBinder = Binder()
}
