package dev.happier.fileactions

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.view.View
import android.view.inputmethod.InputMethodManager
import androidx.core.view.ViewCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import android.util.Log
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UIManager
import com.facebook.react.bridge.UIManagerListener
import com.facebook.react.common.annotations.UnstableReactNativeAPI
import com.facebook.react.uimanager.IllegalViewOperationException
import com.facebook.react.uimanager.UIManagerHelper
import expo.modules.kotlin.activityresult.AppContextActivityResultContract
import expo.modules.kotlin.activityresult.AppContextActivityResultLauncher
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.sync.Mutex
import java.io.Serializable

internal data class SaveDocumentOptions(val name: String, val mimeType: String) : Serializable

internal class SaveDocumentContract : AppContextActivityResultContract<SaveDocumentOptions, String?> {
  override fun createIntent(context: Context, input: SaveDocumentOptions): Intent =
    AndroidFileActions.documentIntent(input.name, input.mimeType)

  override fun parseResult(input: SaveDocumentOptions, resultCode: Int, intent: Intent?): String? {
    if (resultCode != Activity.RESULT_OK) return null
    return requireNotNull(intent?.data) { "Save destination is unavailable" }.toString()
  }
}

private const val IMAGE_PASTE_LOG_TAG = "HappierImagePaste"

class HappierFileActionsModule : Module() {
  private lateinit var saveLauncher: AppContextActivityResultLauncher<SaveDocumentOptions, String?>
  private val saveMutex = Mutex()
  private val imagePasteScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val imagePasteTargets = mutableMapOf<Int, View>()
  private val imagePasteMounts = MountedViewResolver(::findMountedView, ::subscribeToMounts)

  override fun definition() = ModuleDefinition {
    Name("HappierFileActions")

    Events("imagePaste")

    OnDestroy {
      imagePasteScope.cancel()
      imagePasteMounts.cancelAll()
      imagePasteTargets.values.forEach { view ->
        view.post { ViewCompat.setOnReceiveContentListener(view, null, null) }
      }
      imagePasteTargets.clear()
    }

    AsyncFunction("setImagePasteTarget") { target: Int, enabled: Boolean ->
      imagePasteMounts.cancel(target)
      val previous = imagePasteTargets.remove(target)
      if (!enabled) {
        previous?.let { ViewCompat.setOnReceiveContentListener(it, null, null) }
      } else {
        // The input's effect can run before Fabric mounts its view; attach on that mount.
        var waited = false
        val mounted = imagePasteMounts.whenMounted(target) { view ->
          attachImagePasteReceiver(target, view)
          if (waited) Log.i(IMAGE_PASTE_LOG_TAG, "Image paste input $target attached after its view mounted")
        }
        if (!mounted) {
          waited = true
          Log.i(IMAGE_PASTE_LOG_TAG, "Image paste input $target is not mounted yet; waiting for its mount")
        }
      }
    }.runOnQueue(Queues.MAIN)

    RegisterActivityContracts {
      saveLauncher = registerForActivityResult(SaveDocumentContract()) { _, _ -> }
    }

    AsyncFunction("saveFile") Coroutine { fileUri: String, name: String ->
      check(saveMutex.tryLock()) { "Another save is already in progress" }
      try {
        val context = requireNotNull(appContext.reactContext) { "App context is unavailable" }
        val file = AndroidFileActions.checkedDownloadFile(context, fileUri)
        val selectedUri = saveLauncher.launch(SaveDocumentOptions(name, AndroidFileActions.mimeType(name)))
        if (selectedUri == null) {
          mapOf("canceled" to true)
        } else {
          AndroidFileActions.copyToDocument(context, file, selectedUri)
          mapOf("canceled" to false, "uri" to selectedUri)
        }
      } finally {
        saveMutex.unlock()
      }
    }

    AsyncFunction("openFile") { fileUri: String, name: String ->
      launchFileIntent(fileUri, name, share = false)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("shareFile") { fileUri: String, name: String, dialogTitle: String? ->
      launchFileIntent(fileUri, name, share = true, dialogTitle = dialogTitle)
    }.runOnQueue(Queues.MAIN)
  }

  private fun attachImagePasteReceiver(target: Int, view: View) {
    imagePasteTargets[target] = view
    ViewCompat.setOnReceiveContentListener(view, arrayOf("image/*")) { _, payload ->
      val resolver = view.context.contentResolver
      val split = payload.partition { item ->
        item.uri?.let { uri -> resolver.getType(uri)?.startsWith("image/") } == true
      }
      split.first?.let { images ->
        // Keep the payload alive until copying finishes: it owns temporary IME URI grants.
        imagePasteScope.launch {
          for (index in 0 until images.clip.itemCount) {
            try {
              val attachment = AndroidImagePaste.copyToCache(view.context, images.clip.getItemAt(index).uri)
              withContext(Dispatchers.Main) {
                if (imagePasteTargets[target] === view) {
                  sendEvent("imagePaste", mapOf("target" to target, "attachment" to attachment))
                }
              }
            } catch (failure: CancellationException) {
              throw failure
            } catch (failure: Exception) {
              Log.e(IMAGE_PASTE_LOG_TAG, "Unable to attach pasted image", failure)
              withContext(Dispatchers.Main) {
                if (imagePasteTargets[target] === view) {
                  sendEvent("imagePaste", mapOf("target" to target, "error" to "image_read_failed"))
                }
              }
            }
          }
        }
      }
      // Leave text and unsupported content to AppCompatEditText.
      split.second
    }
    // A focused autoFocus input may already have an IME connection without the MIME types.
    if (view.hasFocus()) {
      (view.context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).restartInput(view)
    }
  }

  private fun findMountedView(tag: Int): View? =
    try {
      appContext.findView<View>(tag)
    } catch (_: IllegalViewOperationException) {
      null // Fabric knows the surface but has not created this view yet.
    }

  @OptIn(UnstableReactNativeAPI::class)
  private fun subscribeToMounts(tag: Int, onMount: () -> Unit): () -> Unit {
    val reactContext = requireNotNull(appContext.reactContext as? ReactContext) { "App context is unavailable" }
    val uiManager = requireNotNull(UIManagerHelper.getUIManagerForReactTag(reactContext, tag)) {
      "Image paste input is unavailable"
    }
    val listener = object : UIManagerListener {
      override fun willDispatchViewUpdates(uiManager: UIManager) = Unit
      override fun willMountItems(uiManager: UIManager) = Unit
      override fun didMountItems(uiManager: UIManager) = onMount()
      override fun didDispatchMountItems(uiManager: UIManager) = Unit
      override fun didScheduleMountItems(uiManager: UIManager) = Unit
    }
    uiManager.addUIManagerEventListener(listener)
    return { uiManager.removeUIManagerEventListener(listener) }
  }

  private fun launchFileIntent(fileUri: String, name: String, share: Boolean, dialogTitle: String? = null) {
    val context = requireNotNull(appContext.reactContext) { "App context is unavailable" }
    val file = AndroidFileActions.checkedDownloadFile(context, fileUri)
    val uri = AndroidFileActions.contentUri(context, file, name)
    val intent = AndroidFileActions.fileIntent(uri, name, share)
    val chooser = AndroidFileActions.chooserIntent(intent, dialogTitle)
    appContext.throwingActivity.startActivity(chooser)
  }
}
