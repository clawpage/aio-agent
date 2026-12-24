package ai.clawpage.agent

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PhoneToolsTest {
  /** One window as Android 15's `dumpsys window windows` prints it (shortened). */
  private fun window(n: Int, display: Int, flags: String, visible: Boolean) = """
  Window #$n Window{bebb82c u0 com.example/com.example.Page}:
    mDisplayId=$display rootTaskId=15 mSession=Session{daecb0a 6211:1000}
    mAttrs={(0,0)(fillxfill) sim={adjust=pan} ty=BASE_APPLICATION wanim=0x7f150018
      fl=LAYOUT_IN_SCREEN ${flags}HARDWARE_ACCELERATED
      pfl=NO_MOVE_ANIMATION HIDE_NON_SYSTEM_OVERLAY_WINDOWS}
    isOnScreen=$visible
    isVisible=$visible"""

  @Test
  fun knowsAProtectedPageOnItsOwnDisplay() {
    assertTrue(PhoneTools.protectedOn(window(0, 8, "SECURE ", true) + window(1, 8, "", false), 8))
    // Beneath the one showing, or on the person's own screen.
    assertFalse(PhoneTools.protectedOn(window(0, 8, "", true) + window(1, 8, "SECURE ", false), 8))
    assertFalse(PhoneTools.protectedOn(window(0, 0, "SECURE ", true) + window(1, 8, "", true), 8))
    assertFalse(PhoneTools.protectedOn("", 8))
  }
}
