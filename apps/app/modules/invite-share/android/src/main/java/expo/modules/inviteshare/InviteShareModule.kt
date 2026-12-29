package expo.modules.inviteshare

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.service.chooser.ChooserResult
import android.view.ViewTreeObserver
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlin.coroutines.resume
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.suspendCancellableCoroutine

private const val CHOSEN_ACTION = "expo.modules.inviteshare.CHOSEN"
private const val DISMISS_GRACE_MS = 750L
private const val LAUNCH_WATCHDOG_MS = 4_000L
private const val SAFETY_TIMEOUT_MS = 180_000L

/**
 * Android Share.share reports sharedAction immediately, including a dismissal.
 * This module opens the chooser with a callback that receives EXTRA_CHOSEN_COMPONENT
 * only when a target is chosen. Returning to the foreground with no chosen target
 * resolves "dismissed" so the caller can revoke the invite. The callback intent
 * never carries the shared text.
 */
class InviteShareModule : Module() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var continuation: CancellableContinuation<String>? = null
  private var sawBackground = false
  private var shareStartedAtMs = 0L
  private var dismissRunnable: Runnable? = null
  private var launchWatchdogRunnable: Runnable? = null
  private var safetyRunnable: Runnable? = null
  private var focusObserver: ViewTreeObserver? = null
  private var focusListener: ViewTreeObserver.OnWindowFocusChangeListener? = null

  override fun definition() = ModuleDefinition {
    Name("InviteShare")

    OnCreate {
      active = this@InviteShareModule
    }

    OnDestroy {
      if (active === this@InviteShareModule) active = null
      finish("dismissed")
    }

    OnActivityEntersBackground {
      synchronized(this@InviteShareModule) {
        if (continuation != null) {
          sawBackground = true
          launchWatchdogRunnable?.let { mainHandler.removeCallbacks(it) }
          launchWatchdogRunnable = null
        }
      }
    }

    OnActivityEntersForeground {
      val shouldSchedule = synchronized(this@InviteShareModule) {
        continuation != null && sawBackground
      }
      if (!shouldSchedule) return@OnActivityEntersForeground
      scheduleDismiss()
    }

    OnActivityDestroys {
      finish("dismissed")
    }

    AsyncFunction("share") Coroutine { message: String ->
      shareMessage(message)
    }
  }

  private suspend fun shareMessage(message: String): String {
    finish("dismissed")
    val activity = appContext.currentActivity ?: return "dismissed"
    val context = appContext.reactContext ?: return "dismissed"
    return suspendCancellableCoroutine { cont ->
      val safety = Runnable { finish("dismissed") }
      val launchWatchdog = Runnable {
        val shouldAbort = synchronized(this) {
          continuation === cont && !sawBackground
        }
        if (shouldAbort) finish("dismissed")
      }
      synchronized(this) {
        clearTimers()
        continuation = cont
        sawBackground = false
        shareStartedAtMs = System.currentTimeMillis()
        launchWatchdogRunnable = launchWatchdog
        safetyRunnable = safety
        mainHandler.postDelayed(launchWatchdog, LAUNCH_WATCHDOG_MS)
        mainHandler.postDelayed(safety, SAFETY_TIMEOUT_MS)
      }
      cont.invokeOnCancellation {
        synchronized(this) {
          if (continuation === cont) {
            continuation = null
            clearTimers()
          }
        }
      }
      mainHandler.post {
        try {
          val decor = activity.window?.decorView
          val observer = decor?.viewTreeObserver
          if (observer != null && observer.isAlive) {
            val listener = ViewTreeObserver.OnWindowFocusChangeListener { hasFocus ->
              val shouldSchedule = synchronized(this@InviteShareModule) {
                if (continuation === null) return@synchronized false
                if (!hasFocus) {
                  sawBackground = true
                  launchWatchdogRunnable?.let { mainHandler.removeCallbacks(it) }
                  launchWatchdogRunnable = null
                  false
                } else {
                  sawBackground
                }
              }
              if (shouldSchedule) scheduleDismiss()
            }
            synchronized(this@InviteShareModule) {
              focusObserver = observer
              focusListener = listener
            }
            observer.addOnWindowFocusChangeListener(listener)
          }
          activity.startActivity(chooserIntent(context, message))
        } catch (_: Exception) {
          finish("dismissed")
        }
      }
    }
  }

  private fun clearTimers() {
    dismissRunnable?.let { mainHandler.removeCallbacks(it) }
    dismissRunnable = null
    launchWatchdogRunnable?.let { mainHandler.removeCallbacks(it) }
    launchWatchdogRunnable = null
    safetyRunnable?.let { mainHandler.removeCallbacks(it) }
    safetyRunnable = null
    val observer = focusObserver
    val listener = focusListener
    focusObserver = null
    focusListener = null
    if (observer != null && listener != null) {
      mainHandler.post {
        if (observer.isAlive) observer.removeOnWindowFocusChangeListener(listener)
      }
    }
    sawBackground = false
  }

  private fun clipboardUpdatedDuringShare(): Boolean {
    val context = appContext.reactContext ?: return false
    val startedAt = synchronized(this) { shareStartedAtMs }
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || startedAt <= 0L) return false
    return try {
      val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      val description = clipboard?.primaryClipDescription
      description != null && description.timestamp >= startedAt
    } catch (_: Exception) {
      false
    }
  }

  private fun scheduleDismiss() {
    synchronized(this) {
      if (continuation == null) return
      dismissRunnable?.let { mainHandler.removeCallbacks(it) }
      val runnable = Runnable {
        if (clipboardUpdatedDuringShare()) finish("copied")
        else finish("dismissed")
      }
      dismissRunnable = runnable
      mainHandler.postDelayed(runnable, DISMISS_GRACE_MS)
    }
  }

  private fun finish(outcome: String) {
    val cont = synchronized(this) {
      val current = continuation ?: return
      continuation = null
      clearTimers()
      current
    }
    if (cont.isActive) cont.resume(outcome)
  }

  companion object {
    @Volatile
    private var active: InviteShareModule? = null

    internal fun onChosen(outcome: String = "shared") {
      active?.finish(outcome)
    }
  }
}

class InviteShareChosenReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != CHOSEN_ACTION) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
      val result = intent.getParcelableExtra(Intent.EXTRA_CHOOSER_RESULT, ChooserResult::class.java)
      if (result != null) {
        when (result.type) {
          ChooserResult.CHOOSER_RESULT_COPY -> {
            InviteShareModule.onChosen("copied")
            return
          }
          ChooserResult.CHOOSER_RESULT_SELECTED_COMPONENT -> {
            InviteShareModule.onChosen("shared")
            return
          }
        }
      }
    }
    if (chosenComponent(intent) != null) InviteShareModule.onChosen("shared")
  }
}

private fun chooserIntent(context: Context, message: String): Intent {
  val send = Intent(Intent.ACTION_SEND).apply {
    type = "text/plain"
    putExtra(Intent.EXTRA_TEXT, message)
  }
  val callback = Intent(context, InviteShareChosenReceiver::class.java).apply {
    action = CHOSEN_ACTION
    setPackage(context.packageName)
  }
  val mutable = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
  val pending = PendingIntent.getBroadcast(
    context,
    0x4653,
    callback,
    PendingIntent.FLAG_UPDATE_CURRENT or mutable,
  )
  return Intent.createChooser(send, "Share invite", pending.intentSender)
}

private fun chosenComponent(intent: Intent): ComponentName? {
  return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
    intent.getParcelableExtra(Intent.EXTRA_CHOSEN_COMPONENT, ComponentName::class.java)
  } else {
    @Suppress("DEPRECATION")
    intent.getParcelableExtra(Intent.EXTRA_CHOSEN_COMPONENT) as? ComponentName
  }
}
