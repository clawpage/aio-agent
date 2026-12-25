package ai.clawpage.agent

import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

// The side-loaded app updates itself, as no store does it: the console knows the newest version
// (src/ui/src/androidUpdate.ts) and asks for it here; this downloads that package from clawpage.ai's download host
// and hands it to Android's own installer, which asks the person (and, the first time, for leave to install from
// this app). The console only names a version: where it comes from is fixed here, the package must be a newer one
// of this very app, and Android itself refuses one not signed with the same key.

private const val DOWNLOADS = "https://blob.clawpage.ai/downloads/clawpage-agent-"
private const val TAG = "aio-update"

object AppUpdate {
  private lateinit var app: Context
  private val main = Handler(Looper.getMainLooper())
  private val work = Executors.newSingleThreadExecutor()
  // Main thread only.
  private var state = "idle"
  private var version: String? = null
  private var percent = 0

  /** In the cache: Android may clear it, and it is downloaded again then. */
  private val folder get() = File(app.cacheDir, "update")
  private fun packageOf(version: String) = File(folder, "clawpage-agent-$version.apk")

  @Suppress("DEPRECATION")
  private val installedCode by lazy { app.packageManager.getPackageInfo(app.packageName, 0).versionCode }

  /** Whether this file is a whole package of this app, newer than the one installed. */
  @Suppress("DEPRECATION")
  private fun newer(file: File): Boolean = app.packageManager.getPackageArchiveInfo(file.path, 0)
    ?.let { it.packageName == app.packageName && it.versionCode > installedCode } ?: false

  /** What an earlier run left: a package not installed yet is offered again, anything else goes. */
  fun init(context: Context) {
    if (::app.isInitialized) return
    app = context
    work.execute {
      val ready = folder.listFiles()?.filter { file -> (file.name.endsWith(".apk") && newer(file)).also { if (!it) file.delete() } }?.maxByOrNull { it.lastModified() } ?: return@execute
      main.post { if (state == "idle") { version = ready.name.removePrefix("clawpage-agent-").removeSuffix(".apk"); set("ready") } }
    }
  }

  fun status(): JSONObject = JSONObject().put("state", state).put("version", version ?: JSONObject.NULL).put("percent", percent)

  private fun set(next: String, at: Int = 0) {
    state = next
    percent = at
    DeviceTools.publish()
  }

  /** Downloads this version, or installs it when it is already here; false: not a version. */
  fun start(wanted: String): Boolean {
    if (!Regex("^\\d{1,4}\\.\\d{1,4}\\.\\d{1,4}$").matches(wanted)) return false
    if (state == "downloading") return true
    if (state == "ready" && version == wanted && packageOf(wanted).exists()) { install(); return true }
    version = wanted
    set("downloading")
    work.execute {
      val ok = try { download(wanted); true } catch (e: Exception) { Log.w(TAG, "download failed: ${e.javaClass.simpleName} ${e.message}"); false }
      main.post {
        set(if (ok) "ready" else "failed")
        // Android lets only an app on screen open the installer; otherwise the console offers it when it is back.
        if (ok && ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) install()
      }
    }
    return true
  }

  private fun download(wanted: String) {
    folder.deleteRecursively()
    if (!folder.mkdirs()) throw IOException("mkdirs")
    val part = File(folder, "part")
    val connection = URL("$DOWNLOADS$wanted.apk").openConnection() as HttpURLConnection
    try {
      connection.connectTimeout = 15_000
      connection.readTimeout = 30_000
      connection.instanceFollowRedirects = false
      if (connection.responseCode != 200) throw IOException("status ${connection.responseCode}")
      val total = connection.contentLength
      var read = 0L
      var shown = 0
      connection.inputStream.use { source -> part.outputStream().use { sink ->
        val buffer = ByteArray(64 * 1024)
        while (true) {
          val n = source.read(buffer)
          if (n < 0) break
          sink.write(buffer, 0, n)
          read += n
          val now = if (total > 0) (read * 100 / total).toInt() else 0
          if (now > shown) { shown = now; main.post { set("downloading", now) } }
        }
      } }
      if (total > 0 && read != total.toLong()) throw IOException("cut short at $read of $total")
    } finally { connection.disconnect() }
    if (!newer(part)) { part.delete(); throw IOException("not a newer package of this app") }
    if (!part.renameTo(packageOf(wanted))) throw IOException("rename")
  }

  private fun install() {
    val uri = FileProvider.getUriForFile(app, "${app.packageName}.fileprovider", packageOf(version ?: return))
    val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    try { app.startActivity(intent) } catch (e: Exception) { Log.w(TAG, "no installer: ${e.message}"); set("failed") }
  }
}
