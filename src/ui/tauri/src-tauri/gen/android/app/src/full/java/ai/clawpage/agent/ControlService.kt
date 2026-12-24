package ai.clawpage.agent

import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.ServiceInfo
import android.os.Binder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log

/**
 * While the shell helper runs (PhoneControl.kt): holds the device link in a process of its own (LinkProcess.kt) and keeps
 * both processes running in the background, so the agent can use the phone's other apps, and shows that it does, with
 * Stop. Started while the person is using the app or its notification, or after the phone or the app restarted (the
 * moments Android lets an app start one).
 */
class ControlService : Service() {
  private var host: LinkHost? = null
  private val main = Handler(Looper.getMainLooper())
  private var holding = false
  private val bindAgain = Runnable { holdApp() }
  private val app = object : ServiceConnection {
    override fun onServiceConnected(name: ComponentName, service: IBinder) {}
    override fun onServiceDisconnected(name: ComponentName) = lost()
    override fun onBindingDied(name: ComponentName) = lost()
  }

  override fun onCreate() {
    PhoneControl.here(applicationContext)
    host = LinkHost(applicationContext)
    holdApp()
  }

  private fun holdApp() {
    if (holding || host == null) return
    holding = bindService(Intent(this, AppService::class.java), app, Context.BIND_AUTO_CREATE or Context.BIND_IMPORTANT)
  }

  /** Android would start the app again by itself, but later each time: bound anew, it starts now. */
  private fun lost() {
    if (holding) { holding = false; unbindService(app) }
    main.postDelayed(bindAgain, 1000)
  }

  override fun onBind(intent: Intent?): IBinder = Binder()

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent == null && !PhoneControl.wanted) { stopSelf(); return START_NOT_STICKY }
    val notification = PhoneControl.controlNotification()
    if (Build.VERSION.SDK_INT >= 34) startForeground(CONTROL_NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
    else startForeground(CONTROL_NOTIFICATION, notification)
    return START_STICKY
  }

  override fun onDestroy() {
    main.removeCallbacks(bindAgain)
    host?.close()
    host = null
    if (holding) { holding = false; unbindService(app) }
  }

  companion object {
    fun start(context: Context) {
      try { context.startForegroundService(Intent(context, ControlService::class.java)) } catch (e: Exception) {
        // Not allowed from the background now: the helper still runs, and the link stays while the app is on screen.
        Log.i("aio-control", "no foreground service: ${e.javaClass.simpleName}")
      }
    }

    fun stop(context: Context) { context.stopService(Intent(context, ControlService::class.java)) }
  }
}
