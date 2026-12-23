package ai.clawpage.agent

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.RemoteInput

/**
 * This app's own notifications: the pairing code typed into one, and Stop on the other; and from Android, that the
 * phone started or this app was updated, after which a control that was on is started again.
 */
class ControlReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    // The app may not have been opened in this process. Starting it is what brings a control that was on back.
    DeviceTools.start(context)
    when (intent.action) {
      ACTION_PAIR -> RemoteInput.getResultsFromIntent(intent)?.getCharSequence(PAIR_CODE)?.let { PhoneControl.pairWith(it.toString()) }
      ACTION_STOP -> PhoneControl.stopSoon()
    }
  }
}
