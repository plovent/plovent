// Ported from posthog-android 4.4.0 (MIT, (c) PostHog Inc.),
// posthog-android/src/main/java/com/posthog/android/replay/PostHogReplayIntegration.kt: its screenshot capture.
// A frame is a scene: the activity's window and the dialogs over it, each a screenshot masked on the device,
// taken after a draw at most once per throttle interval, kept only when the masks were where the pixels
// were, and sent as a meta and a full snapshot when the scene changed.
//
// Changed for Plovent:
// - It only captures. The JavaScript client decides when to record (remote config, sampling, linked flags,
//   triggers, minimum duration, consent), and batches and sends what it is given, so none of
//   posthog-android's remote config, sampling, triggers, queue, buffering, batching or Logcat capture is
//   here. Records go to [onRecords] as posthog-android puts them in `$snapshot_data`.
// - A session is the client's: [newSession] starts the next scene over, with a meta and a full snapshot.
// - The meta's href is the screen the client last named, else the window's title, and a new name sends one.
// - Masks: React Native's prepared-layout text and react-native-svg's root by class; `plovent-no-mask` and
//   `plovent-no-capture` beside `ph-`; React Native's test id read beside the tag; and in Compose, a test tag
//   in place of posthog-android's postHogMask() and postHogUnmask() modifiers.
// - Screenshots ARGB_8888 at quality 30, posthog-android's defaults, with no option for either; mask alignment
//   verified only where it verifies it by default, in a window with Compose.
// - Every touch's id is 0, as posthog-ios sends it, where posthog-android sends the pointer's.
// - Its older single-window capture, which scenes replaced, is left out.

package com.plovent.replay

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Point
import android.graphics.PorterDuff
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.graphics.drawable.LayerDrawable
import android.graphics.drawable.VectorDrawable
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.text.InputType
import android.view.MotionEvent
import android.view.PixelCopy
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.view.Window
import android.view.WindowManager
import android.view.WindowManager.LayoutParams.FLAG_SECURE
import android.webkit.WebView
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.Spinner
import android.widget.TextView
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.LayoutInfo
import androidx.compose.ui.node.RootForTest
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsConfiguration
import androidx.compose.ui.semantics.SemanticsModifier
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.SemanticsPropertyKey
import androidx.compose.ui.semantics.SemanticsPropertyReceiver
import androidx.compose.ui.semantics.getAllSemanticsNodes
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.plovent.replay.internal.ANDROID_COMPOSE_VIEW_CLASS_NAME
import com.plovent.replay.internal.BaselineResult
import com.plovent.replay.internal.Clock
import com.plovent.replay.internal.IntHashSet
import com.plovent.replay.internal.MainHandler
import com.plovent.replay.internal.MaskCaptureToken
import com.plovent.replay.internal.NextDrawListener.Companion.onNextDraw
import com.plovent.replay.internal.PixelCopyBitmapBuffer
import com.plovent.replay.internal.PloventLog
import com.plovent.replay.internal.ViewTreeSnapshotStatus
import com.plovent.replay.internal.WindowDrawState
import com.plovent.replay.internal.collectComposeImageRects
import com.plovent.replay.internal.densityValue
import com.plovent.replay.internal.displayMetrics
import com.plovent.replay.internal.downscaledWebpBase64
import com.plovent.replay.internal.hasChildLayouts
import com.plovent.replay.internal.isAlive
import com.plovent.replay.internal.isAliveAndAttachedToWindow
import com.plovent.replay.internal.isValid
import com.plovent.replay.internal.paintsSolidFill
import com.plovent.replay.internal.resolveScreenshotScale
import com.plovent.replay.internal.scaledScreenshotDimension
import com.plovent.replay.internal.screenSize
import com.plovent.replay.internal.twoStageCopySize
import com.plovent.replay.internal.webpBase64
import curtains.Curtains
import curtains.DispatchState
import curtains.OnRootViewsChangedListener
import curtains.TouchEventInterceptor
import curtains.onDecorViewReady
import curtains.phoneWindow
import curtains.touchEventInterceptors
import curtains.windowAttachCount
import java.lang.ref.WeakReference
import java.util.Collections
import java.util.IdentityHashMap
import java.util.WeakHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

internal class PloventReplayCapture(
    private val context: Context,
) {
    /** What the client asks for; each as posthog-android has it by default. */
    data class Options(
        val maskAllTextInputs: Boolean = true,
        val maskAllImages: Boolean = true,
        val captureTouches: Boolean = true,
        val throttleDelayMs: Long = 1000,
        // A share of the screen's pixels, 0.1 to 1; null is one pixel a density-independent pixel.
        val screenshotScale: Float? = null,
    )

    /** Called on the capture thread with records as posthog-android sends them in `$snapshot_data`. */
    @Volatile
    var onRecords: ((List<Map<String, Any>>) -> Unit)? = null

    @Volatile
    private var options = Options()

    @Volatile
    private var screenName: String? = null

    private val mainHandler = MainHandler()

    // Main-thread writes race the capture executor's reads, and even WeakHashMap.get()
    // structurally modifies the map (stale-entry expunge), so accesses must be synchronized
    // and iteration must hold the map's monitor.
    internal val decorViews: MutableMap<View, ViewTreeSnapshotStatus> =
        Collections.synchronizedMap(WeakHashMap<View, ViewTreeSnapshotStatus>())

    // Guarded by decorViews, together with snapshot-state commits. Stop, start and a new session
    // invalidate work in flight.
    private var snapshotGeneration: Long = 0

    // Scene state is committed under decorViews, like the existing per-root snapshot history.
    private val sceneImages = WeakHashMap<View, SceneImage>()
    private val sceneDirtyViews = Collections.newSetFromMap(IdentityHashMap<View, Boolean>())
    private val sceneIds = WeakHashMap<View, Int>()
    private var nextSceneId = FIRST_SCENE_IMAGE_ID
    private var lastScene: List<Wireframe>? = null
    private var sceneViewport: Pair<Int, Int>? = null
    private var sceneHref: String? = null

    /** A screenshot node, as posthog-android's RRWireframe carries one. */
    internal data class Wireframe(
        val id: Int,
        val x: Int,
        val y: Int,
        val width: Int,
        val height: Int,
        val type: String = "screenshot",
        val base64: String? = null,
    ) {
        fun toRecord(): Map<String, Any> {
            val record = mutableMapOf<String, Any>("id" to id, "x" to x, "y" to y, "width" to width, "height" to height, "type" to type)
            base64?.let { record["base64"] = it }
            return record
        }
    }

    private data class SceneLayer(
        val view: View,
        val window: Window,
        val status: ViewTreeSnapshotStatus,
        val x: Int,
        val y: Int,
        val width: Int,
        val height: Int,
        val dimAmount: Float,
        val windowAlpha: Float,
    )

    private data class SceneImage(
        val wireframe: Wireframe,
        val windowWidth: Int,
        val windowHeight: Int,
        val windowAlpha: Float,
        val bitmapConfig: Bitmap.Config,
        val maskAllTextInputs: Boolean,
        val maskAllImages: Boolean,
        val maskRects: List<Rect>?,
        val secure: Boolean,
    )

    private data class Screenshot(
        val wireframe: Wireframe,
        val maskRects: List<Rect>?,
        val secure: Boolean = false,
    )

    private data class SceneMetadata(
        val viewport: Pair<Int, Int>,
        val title: String,
        val keyboardVisible: Boolean,
        val keyboardEvent: Map<String, Any>?,
    )

    private val textPasswordVariations =
        setOf(
            InputType.TYPE_TEXT_VARIATION_PASSWORD,
            InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD,
            InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD,
        )

    // Its thread starts with the first task.
    private val executor: ExecutorService =
        Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "PloventReplayThread").apply { isDaemon = true }
        }

    // Reuse a single HandlerThread for PixelCopy callbacks instead of
    // creating and destroying one per screenshot.
    private var pixelCopyThread: HandlerThread? = null
    private var pixelCopyHandler: Handler? = null
    private val pixelCopyBitmapBuffer = PixelCopyBitmapBuffer()

    private fun ensurePixelCopyHandler(): Handler {
        pixelCopyThread?.let { thread ->
            if (thread.isAlive) {
                pixelCopyHandler?.let { return it }
            }
        }
        val thread = HandlerThread("PloventReplayScreenshot").apply { start() }
        val handler = Handler(thread.looper)
        pixelCopyThread = thread
        pixelCopyHandler = handler
        return handler
    }

    private val displayMetrics by lazy {
        context.displayMetrics()
    }

    // Cache density to avoid repeated property access through displayMetrics
    private val screenDensity by lazy {
        displayMetrics.density
    }

    private val paint =
        Paint().apply {
            color = Color.BLACK
        }

    @Volatile
    private var isSessionReplayActive: Boolean = false

    // Main thread only.
    private var installed = false

    fun isActive(): Boolean = isSessionReplayActive

    /** Main thread. Captures with [newOptions] from a new scene; the windows are watched from the first start. */
    fun start(newOptions: Options) {
        if (!isSupported()) {
            PloventLog.log("Session Replay needs Android 8.0 or later.")
            return
        }
        install()
        synchronized(pixelCopyBitmapBuffer) {
            synchronized(decorViews) {
                options = newOptions
                clearSnapshotStates()
                pixelCopyBitmapBuffer.open()
                isSessionReplayActive = true
            }
        }
        requestKeyframe()
    }

    /** Main thread. Captures nothing more until the next start; the windows stay watched. */
    fun stop() {
        synchronized(pixelCopyBitmapBuffer) {
            synchronized(decorViews) {
                isSessionReplayActive = false
                snapshotGeneration++
                pixelCopyBitmapBuffer.close()
                sceneImages.clear()
                sceneDirtyViews.clear()
                lastScene = null
                sceneViewport = null
                sceneHref = null
                decorViews.values.forEach { it.drawState.invalidateMaskCapture() }
            }
        }
    }

    /** The client's session changed: the next scene starts with a meta and a full snapshot. */
    fun newSession() {
        clearSnapshotStates()
        if (isActive()) requestKeyframe()
    }

    /** The meta's href from the next scene on: the screen the client named, or the window's title for null. */
    fun setScreenName(name: String?) {
        screenName = name
        if (isActive()) mainHandler.handler.post { requestSceneCapture() }
    }

    /** Main thread, when the module goes: stops and lets go of every window. */
    fun destroy() {
        try {
            stop()
            if (installed) {
                Curtains.onRootViewsChangedListeners -= onRootViewsChangedListener
                // Snapshot first: clearViewListeners removes entries, which would structurally
                // modify the map mid-iteration.
                val decorViewsSnapshot = synchronized(decorViews) { decorViews.entries.map { it.toPair() } }
                decorViewsSnapshot.forEach { (view, status) ->
                    clearViewListeners(view, status)
                    status.drawState.invalidateMaskCapture()
                }
            }
            pixelCopyThread?.quitSafely()
            pixelCopyThread = null
            pixelCopyHandler = null
            clearSnapshotStates()
            decorViews.clear()
            executor.shutdown()
        } catch (e: Throwable) {
            PloventLog.log("Session Replay teardown failed: $e.")
        } finally {
            installed = false
        }
    }

    private fun install() {
        if (installed) return
        installed = true
        // A React Native app starts after its window is added.
        Curtains.rootViews.forEach { view ->
            addView(view)
        }
        try {
            Curtains.onRootViewsChangedListeners += onRootViewsChangedListener
        } catch (e: Throwable) {
            PloventLog.log("Session Replay setup failed: $e.")
        }
    }

    // On a static screen the next draw can be far off, so ask for one now.
    private fun requestKeyframe() {
        mainHandler.handler.post { requestSceneCapture() }
        mainHandler.handler.post {
            synchronized(decorViews) {
                decorViews.keys.forEach { it.postInvalidate() }
            }
        }
    }

    private fun clearSnapshotStates() {
        // clear state so it starts with a full snapshot again
        synchronized(decorViews) {
            snapshotGeneration++
            sceneImages.clear()
            sceneDirtyViews.clear()
            sceneIds.clear()
            nextSceneId = FIRST_SCENE_IMAGE_ID
            lastScene = null
            sceneViewport = null
            sceneHref = null
            decorViews.entries.forEach {
                resetViewSnapshotStates(it.value)
            }
        }
    }

    private fun emit(records: List<Map<String, Any>>) {
        if (records.isEmpty()) return
        try {
            onRecords?.invoke(records)
        } catch (e: Throwable) {
            PloventLog.log("Session Replay could not hand its records over: $e.")
        }
    }

    private fun metaRecord(
        width: Int,
        height: Int,
        href: String,
        timestamp: Long,
    ): Map<String, Any> = mapOf("type" to 4, "data" to mapOf("href" to href, "width" to width, "height" to height), "timestamp" to timestamp)

    private fun fullSnapshotRecord(
        wireframes: List<Wireframe>,
        timestamp: Long,
    ): Map<String, Any> =
        mapOf(
            "type" to 2,
            "data" to mapOf("wireframes" to wireframes.map { it.toRecord() }, "initialOffset" to mapOf("top" to 0, "left" to 0)),
            "timestamp" to timestamp,
        )

    private fun customRecord(
        tag: String,
        payload: Map<String, Any>,
        timestamp: Long,
    ): Map<String, Any> = mapOf("type" to 5, "data" to mapOf("tag" to tag, "payload" to payload), "timestamp" to timestamp)

    // A touch, as rrweb's mouse interaction from a touch pointer.
    private fun touchRecord(
        id: Int,
        type: Int,
        x: Int,
        y: Int,
        timestamp: Long,
    ): Map<String, Any> =
        mapOf(
            "type" to 3,
            "data" to mapOf("id" to id, "type" to type, "x" to x, "y" to y, "source" to 2, "pointerType" to 2),
            "timestamp" to timestamp,
        )

    internal fun onDrawCallback(drawState: WindowDrawState) {
        drawState.recordDraw()
    }

    // Reused across frames; draw-time walks only ever run on the main thread.
    private val drawSampleWalk = MaskWalk(reuseTextLayouts = true)

    internal fun onDrawCallback(
        view: View,
        drawState: WindowDrawState,
    ) {
        // Keep this first so a draw that overlaps the verified pre-walk cannot go unnoticed.
        drawState.recordDraw()
        // A text style change only shows up in a new layout result, and it has to draw to reach pixels.
        textPaintedBoundsCache.clear()

        val classifyLegacyDraw =
            !shouldVerifyMaskAlignment(view, drawState) ||
                drawState.isLegacyCaptureActive
        if (classifyLegacyDraw) {
            val isOnlyAnimationRedraw =
                !drawState.didLayoutSinceReset &&
                    // The surface scan walks the whole tree, so it runs only while a legacy
                    // capture can read the verdict; beginLegacyCapture resets it anyway.
                    (
                        view.hasTransientState() ||
                            (drawState.isLegacyCaptureActive && view.hasActiveSurfaceRendering())
                    ) &&
                    !view.isAnimationRunning()
            drawState.recordLegacyAnimationRedraw(isOnlyAnimationRedraw)
        }

        val session = drawState.beginDrawSample() ?: return
        val walk = drawSampleWalk
        walk.resetForCompareAgainst(session.compareBaseline)
        var misaligned: Boolean
        try {
            findMaskableWidgets(view, walk)
            misaligned = walk.poisoned || walk.isMisaligned()
        } catch (e: Throwable) {
            PloventLog.log("Session Replay draw-time mask walk failed: $e.")
            misaligned = true
        }
        drawState.recordMaskWalk(session.token, misaligned)
    }

    /**
     * Looks for a visible surface-backed view whose pixels can change without moving its masks.
     * This keeps the legacy screenshot redraw guard compatible when direct mask verification is off.
     */
    private fun View.hasActiveSurfaceRendering(): Boolean {
        return try {
            when {
                visibility != View.VISIBLE ||
                    alpha <= 0f ||
                    (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && transitionAlpha <= 0f) -> false
                this is TextureView -> isAvailable && width > 0 && height > 0
                this is SurfaceView -> width > 0 && height > 0
                this is ViewGroup -> {
                    for (i in 0 until childCount) {
                        if (getChildAt(i).hasActiveSurfaceRendering()) {
                            return true
                        }
                    }
                    false
                }
                else -> false
            }
        } catch (e: Throwable) {
            PloventLog.log("Session Replay surface rendering check failed: $e.")
            false
        }
    }

    private fun addView(
        view: View,
        added: Boolean = true,
    ) {
        try {
            view.phoneWindow?.let { window ->
                var hasDecorView = false

                // react native already has the window attached
                // so we check if the decor view exists otherwise we need the onDecorViewReady anyways
                window.peekDecorView()?.let { decorView ->
                    hasDecorView = decorViews[decorView] != null
                }
                if (added) {
                    if (view.windowAttachCount == 0 || !hasDecorView) {
                        window.onDecorViewReady { decorView ->
                            try {
                                // Captured by the listeners directly so no draw can be missed
                                // before the decorViews map insertion.
                                val drawState = WindowDrawState()
                                val listener =
                                    decorView.onNextDraw(
                                        mainHandler,
                                        options.throttleDelayMs,
                                        { onDrawCallback(decorView, drawState) },
                                    ) {
                                        if (!isActive()) {
                                            return@onNextDraw
                                        }

                                        requestSceneCapture(decorView, drawState)
                                    }

                                val layoutListener =
                                    ViewTreeObserver.OnGlobalLayoutListener {
                                        // Invalidate immediately; the following draw requests the capture
                                        // through the same throttle as other ordinary view updates.
                                        drawState.recordLayout()
                                    }
                                decorView.viewTreeObserver?.addOnGlobalLayoutListener(layoutListener)

                                val status = ViewTreeSnapshotStatus(listener, layoutListener, drawState = drawState)
                                decorViews[decorView] = status
                                if (isActive()) {
                                    mainHandler.handler.post { requestSceneCapture(decorView, drawState) }
                                }
                            } catch (e: Throwable) {
                                PloventLog.log("Session Replay onDecorViewReady failed: $e.")
                            }
                        }

                        window.touchEventInterceptors += touchInterceptor(window)
                        // TODO: can check if user pressed hardware back button (KEYCODE_BACK)
                        // window.keyEventInterceptors
                    } else {
                        PloventLog.log("Session Replay already has onDecorViewReady.")
                    }
                } else {
                    window.peekDecorView()?.let { decorView ->
                        decorViews[decorView]?.let { status ->
                            clearViewListeners(decorView, status)
                        }
                    }
                }
            }
        } catch (e: Throwable) {
            PloventLog.log("Session Replay OnRootViewsChangedListener failed: $e.")
        }
    }

    // Acquire before submitting, not on the worker: a busy worker must not accumulate
    // redundant captures. Draw-time mask verification still runs for every draw.
    internal fun submitCapture(
        drawState: WindowDrawState,
        onAvailable: (() -> Unit)? = null,
        capture: () -> Unit,
    ): Boolean {
        if (!drawState.tryScheduleCapture(onAvailable)) return false
        try {
            executor.submit {
                try {
                    capture()
                } finally {
                    drawState.finishScheduledCapture()
                }
            }
        } catch (e: Throwable) {
            drawState.finishScheduledCapture()
            PloventLog.log("Session Replay capture submission failed: $e.")
            return false
        }
        return true
    }

    private fun requestSceneCapture(
        changedView: View? = null,
        drawState: WindowDrawState? = null,
    ) {
        try {
            val generation =
                synchronized(decorViews) {
                    if (!isActive()) return
                    if (changedView != null) {
                        val status = decorViews[changedView] ?: return
                        if (drawState != null && status.drawState !== drawState) return
                        sceneDirtyViews.add(changedView)
                    }
                    snapshotGeneration
                }
            // Pin the lease when selecting the topology, before any work can queue behind it.
            val layers = selectSceneLayers() ?: return
            val base = layers.first()
            submitCapture(
                base.status.drawState,
                onAvailable = { mainHandler.handler.post { requestSceneCapture() } },
            ) {
                try {
                    generateSceneSnapshot(layers, generation)
                } catch (e: Throwable) {
                    PloventLog.log("Session Replay scene capture failed: $e.")
                }
            }
        } catch (e: Throwable) {
            PloventLog.log("Session Replay scene capture request failed: $e.")
        }
    }

    private fun Context.activityOwner(): Activity? {
        var current: Context = this
        repeat(10) {
            if (current is Activity) return current
            current = (current as? ContextWrapper)?.baseContext ?: return null
        }
        return null
    }

    internal fun isSceneWindow(
        baseToken: IBinder,
        baseOwner: Activity?,
        params: WindowManager.LayoutParams,
        window: Window,
    ): Boolean = params.token == baseToken || (baseOwner != null && window.context.activityOwner() === baseOwner)

    // Curtains' root list is read on main, after its attachment callback completes.
    // A dialog can attach before its activity decor. On older Android versions its
    // public window token can differ from the activity's, so use the owning Activity
    // as well as the window token to associate ordinary PhoneWindow dialogs.
    private fun selectSceneLayers(): List<SceneLayer>? {
        val roots = Curtains.rootViews
        val base =
            roots.lastOrNull {
                it.isAliveAndAttachedToWindow() && it.isShown &&
                    (it.layoutParams as? WindowManager.LayoutParams)?.type == WindowManager.LayoutParams.TYPE_BASE_APPLICATION
            } ?: return null
        val token = (base.layoutParams as? WindowManager.LayoutParams)?.token ?: return null
        val displayId = base.display?.displayId
        val owner = base.phoneWindow?.context?.activityOwner()
        val layers = mutableListOf<SceneLayer>()
        for (view in listOf(base) + roots.filter { it !== base }) {
            if (!view.isAliveAndAttachedToWindow() || !view.isShown || view.display?.displayId != displayId) continue
            val params = view.layoutParams as? WindowManager.LayoutParams ?: continue
            if (view !== base && params.type != WindowManager.LayoutParams.TYPE_APPLICATION) continue
            val window = view.phoneWindow ?: continue
            if (view !== base && !isSceneWindow(token, owner, params, window)) {
                continue
            }
            val status = decorViews[view] ?: return null
            if (view.width <= 0 || view.height <= 0) return null
            val position = IntArray(2)
            view.getLocationOnScreen(position)
            val attributes = window.attributes
            layers.add(
                SceneLayer(
                    view,
                    window,
                    status,
                    position[0],
                    position[1],
                    view.width,
                    view.height,
                    if (attributes.flags and WindowManager.LayoutParams.FLAG_DIM_BEHIND != 0) attributes.dimAmount else 0f,
                    if (view !== base) attributes.alpha else 1f,
                ),
            )
        }
        return layers.takeIf { it.firstOrNull()?.view === base }
    }

    private fun generateSceneSnapshot(
        layers: List<SceneLayer>,
        generation: Long,
    ): Boolean {
        synchronized(decorViews) {
            if (!isActive() || snapshotGeneration != generation) return false
        }
        val timestamp = Clock.currentTimeMillis()
        val maskAllTextInputs = options.maskAllTextInputs
        val maskAllImages = options.maskAllImages
        val scene = mutableListOf<Wireframe>()
        val sceneMasks = IdentityHashMap<View, List<Rect>>()
        val unmaskedWindows = mutableListOf<Window>()

        fun maskingSettingsChanged(): Boolean =
            options.maskAllTextInputs != maskAllTextInputs ||
                options.maskAllImages != maskAllImages

        fun restoreDirty(layer: SceneLayer) {
            synchronized(decorViews) {
                if (isActive() && snapshotGeneration == generation && decorViews[layer.view] === layer.status) {
                    sceneDirtyViews.add(layer.view)
                }
            }
        }
        for (layer in layers) {
            val (id, cached, dirty) =
                synchronized(decorViews) {
                    val id = sceneIds.getOrPut(layer.view) { nextSceneId++ }
                    Triple(id, sceneImages[layer.view], sceneDirtyViews.remove(layer.view))
                }
            val isDialog = layer !== layers.first()
            val bitmapConfig = Bitmap.Config.ARGB_8888
            // Older dialog surfaces cannot be aligned with decor-coordinate masks. Recheck
            // privacy on every scene capture rather than reusing a previously unmasked image.
            val recheckDialogMasks = isDialog && Build.VERSION.SDK_INT < Build.VERSION_CODES.P
            val cacheCandidate =
                cached?.takeIf {
                    !recheckDialogMasks && !dirty &&
                        it.windowWidth == layer.width && it.windowHeight == layer.height &&
                        it.windowAlpha == layer.windowAlpha && it.bitmapConfig == bitmapConfig &&
                        it.maskAllTextInputs == maskAllTextInputs && it.maskAllImages == maskAllImages
                }
            // View tags and semantics can change without a draw. Validate masks only when
            // considering reuse; fresh captures supply their actual painted mask baseline.
            val reuseImage =
                if (cacheCandidate != null) {
                    runOnMainThreadBlocking {
                        if (cacheCandidate.secure != layer.window.isSecure()) {
                            false
                        } else if (cacheCandidate.secure) {
                            true
                        } else {
                            val maskRects = layer.view.collectSceneMaskRects() ?: return@runOnMainThreadBlocking null
                            cacheCandidate.maskRects == maskRects
                        }
                    } ?: run {
                        restoreDirty(layer)
                        return false
                    }
                } else {
                    false
                }
            val image =
                if (cacheCandidate != null && reuseImage) {
                    Screenshot(cacheCandidate.wireframe, cacheCandidate.maskRects, cacheCandidate.secure)
                } else {
                    val drawState = layer.status.drawState
                    // The Activity owns the scene worker; dialogs also need their own copy gate.
                    if (isDialog &&
                        !drawState.tryScheduleCapture {
                            mainHandler.handler.post { requestSceneCapture() }
                        }
                    ) {
                        restoreDirty(layer)
                        return false
                    }
                    try {
                        layer.view.captureScreenshot(
                            layer.window,
                            drawState,
                            isDialog = isDialog,
                            bitmapConfig = bitmapConfig,
                            windowAlpha = layer.windowAlpha,
                        )
                            ?: run {
                                restoreDirty(layer)
                                return false
                            }
                    } finally {
                        if (isDialog) drawState.finishScheduledCapture()
                    }
                }
            val positioned =
                image.wireframe.copy(
                    id = id,
                    x = layer.x.densityValue(screenDensity),
                    y = layer.y.densityValue(screenDensity),
                    width = layer.width.densityValue(screenDensity),
                    height = layer.height.densityValue(screenDensity),
                )
            val cachedImage =
                runOnMainThreadBlocking {
                    synchronized(decorViews) {
                        if (!isActive() || snapshotGeneration != generation ||
                            decorViews[layer.view] !== layer.status || !layer.view.isShown ||
                            layer.view.width != layer.width || layer.view.height != layer.height || maskingSettingsChanged() ||
                            (!image.secure && layer.window.isSecure()) ||
                            (image.maskRects != null && layer.view.collectSceneMaskRects() != image.maskRects)
                        ) {
                            return@runOnMainThreadBlocking false
                        }
                        // Keep each validated image even if a later layer fails. Draws arriving after
                        // this layer's dirty flag was consumed remain pending for the next capture.
                        sceneImages[layer.view] =
                            SceneImage(
                                positioned,
                                layer.width,
                                layer.height,
                                layer.windowAlpha,
                                bitmapConfig,
                                maskAllTextInputs,
                                maskAllImages,
                                image.maskRects,
                                image.secure,
                            )
                        true
                    }
                }
            if (cachedImage != true) {
                restoreDirty(layer)
                return false
            }
            scene.add(positioned)
            image.maskRects?.let { sceneMasks[layer.view] = it }
            if (!image.secure) unmaskedWindows.add(layer.window)
        }

        // Android applies the topmost requesting window's dim to the scene beneath it.
        val dimIndex = layers.indexOfLast { it.dimAmount > 0f }
        if (dimIndex >= 0) {
            val base = scene.first()
            // 4.0 wireframes carry no style, so the dim is a small translucent image the player stretches.
            dimScreenshotBase64(layers[dimIndex].dimAmount)?.let { dim ->
                scene.add(
                    dimIndex,
                    Wireframe(
                        id = DIM_LAYER_ID,
                        x = base.x,
                        y = base.y,
                        width = base.width,
                        height = base.height,
                        type = "screenshot",
                        base64 = dim,
                    ),
                )
            }
        }
        // Do not hold the producer lock while waiting for main: start/stop also need it.
        val metadata =
            runOnMainThreadBlocking {
                val base = layers.first()
                val screenSize = base.view.context.screenSize() ?: return@runOnMainThreadBlocking null
                val viewport = screenSize.width to screenSize.height
                synchronized(decorViews) {
                    if (!isActive() || snapshotGeneration != generation ||
                        layers.any { layer ->
                            decorViews[layer.view] !== layer.status || !layer.view.isShown ||
                                layer.view.width != layer.width || layer.view.height != layer.height
                        } || layers.drop(1).any { it.window.attributes.alpha != it.windowAlpha } || maskingSettingsChanged() ||
                        unmaskedWindows.any { it.isSecure() } ||
                        sceneMasks.any { (view, rects) -> view.collectSceneMaskRects() != rects }
                    ) {
                        return@runOnMainThreadBlocking null
                    }
                    // The screen the client last named, else the window's title, as posthog-android names it.
                    val title = screenName ?: base.window.attributes.title?.toString()?.substringAfter("/") ?: ""
                    val (visible, keyboardEvent) = detectKeyboardVisibility(base.view, base.status.keyboardVisible)
                    SceneMetadata(viewport, title, visible, keyboardEvent)
                }
            } ?: return false
        // Only the worker that received the result may consume snapshot history. A main-thread
        // task can finish after its waiter times out; it must leave the keyframe available to retry.
        val events =
            synchronized(decorViews) {
                if (!isActive() || snapshotGeneration != generation ||
                    layers.any { decorViews[it.view] !== it.status } || maskingSettingsChanged()
                ) {
                    return false
                }
                val result = mutableListOf<Map<String, Any>>()
                val sceneChanged = lastScene != scene
                // A new name for the screen is a meta of its own, as posthog-ios sends one.
                if (sceneViewport != metadata.viewport || sceneHref != metadata.title || sceneChanged) {
                    result.add(metaRecord(metadata.viewport.first, metadata.viewport.second, metadata.title, timestamp))
                    sceneViewport = metadata.viewport
                    sceneHref = metadata.title
                }
                if (sceneChanged) {
                    result.add(fullSnapshotRecord(scene, timestamp))
                    lastScene = scene
                }
                layers.first().status.keyboardVisible = metadata.keyboardVisible
                metadata.keyboardEvent?.let { result.add(it) }
                result
            }
        emit(events)
        return true
    }

    // Called on main, including for cached windows. A partial or failed walk cannot
    // establish that a previously redacted image is still safe to reuse.
    private fun View.collectSceneMaskRects(): List<Rect>? {
        if (isRenderedButUnplaceable()) return null
        val walk = MaskWalk()
        findMaskableWidgets(this, walk)
        return walk.rects.takeUnless { walk.poisoned || walk.aborted }
    }

    private val onRootViewsChangedListener =
        OnRootViewsChangedListener { view, added ->
            addView(view, added)
            if (isActive()) {
                // Curtains notifies before it updates rootViews. Read the completed topology later.
                mainHandler.handler.post { requestSceneCapture() }
            }
        }

    private fun detectKeyboardVisibility(
        view: View,
        visible: Boolean,
    ): Pair<Boolean, Map<String, Any>?> {
        val insets = ViewCompat.getRootWindowInsets(view) ?: return Pair(visible, null)
        val imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime())
        if (visible == imeVisible) {
            return Pair(visible, null)
        }

        val payload = mutableMapOf<String, Any>()
        if (imeVisible) {
            val imeHeight = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            payload["open"] = true
            payload["height"] = imeHeight.densityValue(screenDensity)
        } else {
            payload["open"] = false
        }

        val event = customRecord("keyboard", payload, Clock.currentTimeMillis())

        return Pair(imeVisible, event)
    }

    // Window callbacks add these on the main thread; install() and uninstall() remove them on the caller's.
    private val touchInterceptors = Collections.synchronizedMap(WeakHashMap<Window, TouchEventInterceptor>())

    // A FLAG_SECURE window is recorded fully masked, so its touches aren't recorded either.
    // The flag is read per touch because apps toggle it at runtime.
    internal fun touchInterceptor(window: Window): TouchEventInterceptor =
        touchInterceptors.getOrPut(window) {
            val windowRef = WeakReference(window)
            val gesture = TouchGesture()
            TouchEventInterceptor { motionEvent, dispatch ->
                val currentWindow = windowRef.get()
                if (currentWindow?.isSecure() == true) {
                    dispatch(motionEvent)
                } else {
                    interceptTouch(motionEvent, dispatch, currentWindow?.peekDecorView(), gesture)
                }
            }
        }

    private val listenerGesture = TouchGesture()

    internal val onTouchEventListener =
        TouchEventInterceptor { motionEvent, dispatch ->
            interceptTouch(motionEvent, dispatch, null, listenerGesture)
        }

    // Main-thread only. Once a gesture starts inside an explicit mask, its later events stay
    // unrecorded even if the masked view is gone, so the TouchEnd can't reveal the key.
    private class TouchGesture {
        var masked = false
    }

    private fun interceptTouch(
        motionEvent: MotionEvent,
        dispatch: (MotionEvent) -> DispatchState,
        decorView: View?,
        gesture: TouchGesture,
    ): DispatchState {
        val action = motionEvent.action.and(MotionEvent.ACTION_MASK)
        // Decided before dispatch, while the view tree still shows what was touched.
        val record = shouldRecordTouch(action, motionEvent, decorView, gesture)
        try {
            val state = dispatch(motionEvent)
            try {
                if (!record) {
                    return state
                }
                val timestamp = Clock.currentTimeMillis()
                // 1. prevent MotionEvent Object Is Recycled or Invalid
                // 2. pointerCount Changed Between Checks and Access (since we call on a background thread)
                val safeMotionEvent = MotionEvent.obtain(motionEvent)

                executor.submit {
                    try {
                        if (!isActive()) {
                            return@submit
                        }
                        when (action) {
                            MotionEvent.ACTION_DOWN -> {
                                generateMouseInteractions(timestamp, safeMotionEvent, TOUCH_START)
                            }
                            MotionEvent.ACTION_UP -> {
                                generateMouseInteractions(timestamp, safeMotionEvent, TOUCH_END)
                            }
                        }
                    } catch (e: Throwable) {
                        PloventLog.log("Executor#OnTouchEventListener $safeMotionEvent failed: $e.")
                    } finally {
                        safeMotionEvent.recycle()
                    }
                }
            } catch (e: Throwable) {
                // does nothing
            }
            return state
        } catch (e: Throwable) {
            PloventLog.log("TouchEventInterceptor $motionEvent failed: $e.")
            throw e
        }
    }

    private fun shouldRecordTouch(
        action: Int,
        motionEvent: MotionEvent,
        decorView: View?,
        gesture: TouchGesture,
    ): Boolean {
        val gestureEnds = action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL
        try {
            if (!options.captureTouches || !isActive()) {
                gesture.masked = false
                return false
            }
            if (action == MotionEvent.ACTION_DOWN) {
                gesture.masked = decorView?.isTouchInsideExplicitMask(motionEvent) == true
            }
            val masked =
                gesture.masked ||
                    (action == MotionEvent.ACTION_UP && decorView?.isTouchInsideExplicitMask(motionEvent) == true)
            return !masked
        } catch (e: Throwable) {
            gesture.masked = action == MotionEvent.ACTION_DOWN || gesture.masked
            return false
        } finally {
            if (gestureEnds) {
                gesture.masked = false
            }
        }
    }

    private fun generateMouseInteractions(
        timestamp: Long,
        motionEvent: MotionEvent,
        type: Int,
    ) {
        val mouseInteractions = mutableListOf<Map<String, Any>>()
        for (index in 0 until motionEvent.pointerCount) {
            try {
                // The player points a touch of id 0 at the page's body, so every pointer is 0, as on iOS: a
                // second finger's own id would name another node.
                val id = 0
                val absX = motionEvent.getRawXCompat(index).toInt().densityValue(screenDensity)
                val absY = motionEvent.getRawYCompat(index).toInt().densityValue(screenDensity)

                mouseInteractions.add(touchRecord(id, type, absX, absY, timestamp))
            } catch (e: Throwable) {
                PloventLog.log("Reading MotionEvent pointers failed: $e.")
            }
        }

        emit(mouseInteractions)
    }

    private fun resetViewSnapshotStates(status: ViewTreeSnapshotStatus) {
        status.keyboardVisible = false
        status.drawState.resetSnapshotState()
    }

    private fun clearViewListeners(
        view: View,
        status: ViewTreeSnapshotStatus,
    ) {
        if (view.isAliveAndAttachedToWindow()) {
            mainHandler.handler.post {
                // 2nd check to avoid:
                // Exception java.lang.IllegalStateException: This ViewTreeObserver is not alive
                // Since the post might be executed a bit later if the thread is busy
                if (view.isAliveAndAttachedToWindow()) {
                    try {
                        // swallow the exception because we still wanna remove it from the decorViews
                        view.viewTreeObserver?.removeOnDrawListener(status.listener)
                        status.layoutListener?.let { view.viewTreeObserver?.removeOnGlobalLayoutListener(it) }
                    } catch (e: Throwable) {
                        PloventLog.log("Removing the viewTreeObserver failed: $e.")
                    }
                }
            }
        }

        view.phoneWindow?.let { window ->
            touchInterceptors.remove(window)?.let { window.touchEventInterceptors -= it }
        }

        decorViews.remove(view)
        synchronized(decorViews) {
            sceneImages.remove(view)
            sceneDirtyViews.remove(view)
        }
    }

    /**
     * Adapted from https://cs.android.com/android/platform/superproject/main/+/main:frameworks/base/core/java/android/view/View.java;l=11620;bpv=0;bpt=1
     */
    private fun View.isVisible(walk: MaskWalk? = null): Boolean {
        try {
            if (width <= 0 || height <= 0) return false

            if (isAttachedToWindow) {
                // Attached to invisible window means this view is not visible.
                if (windowVisibility != View.VISIBLE) {
                    return false
                }
                // An invisible predecessor or one with alpha zero means
                // that this view is not visible to the user.
                var current: Any? = this
                while (current is View) {
                    val view = current
                    val transitionAlpha = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) view.transitionAlpha else 1f
                    // We have attach info so this view is attached and there is no
                    // need to check whether we reach to ViewRootImpl on the way up.
                    if (view.alpha <= 0 || transitionAlpha <= 0 || view.visibility != View.VISIBLE) {
                        return false
                    }
                    current = view.parent
                }

                // Check if view is in a stable state before accessing matrix-dependent operations
                return hasGlobalVisibleRect(walk)

                // TODO: also check for getGlobalVisibleRect intersects the display
//            if (boundInView != null) {
//                visibleRect.offset(-offset.x, -offset.y)
//                return boundInView.intersect(visibleRect)
//            }
            }
        } catch (e: Throwable) {
            PloventLog.log("Session Replay isVisible failed: $e.")
            // if there's an exception, we just return true otherwise we might miss some views
            return true
        }
        return false
    }

    internal fun Drawable.shouldMaskDrawable(): Boolean {
        return when (this) {
            is ColorDrawable, is VectorDrawable, is GradientDrawable -> false
            is InsetDrawable -> drawable?.shouldMaskDrawable() == true
            is LayerDrawable -> hasMaskableLayer()
            // otherwise its not accessible anyway
            is BitmapDrawable -> bitmap?.isValid() == true
            else -> true
        }
    }

    private fun LayerDrawable.hasMaskableLayer(): Boolean {
        for (index in 0 until numberOfLayers) {
            if (getDrawable(index)?.shouldMaskDrawable() == true) return true
        }
        return false
    }

    /**
     * Checks whether the view has a non-empty visible rect. Walk callers pass their walk so
     * its scratch objects are reused; other callers allocate per call (see the concurrent
     * capture vs delayed-screenshot-walk race test).
     */
    private fun View.hasGlobalVisibleRect(walk: MaskWalk? = null): Boolean {
        return if (isViewStateStableForMatrixOperations()) {
            if (walk != null) {
                getGlobalVisibleRect(walk.scratchRect, walk.scratchPoint)
            } else {
                getGlobalVisibleRect(Rect(), Point())
            }
        } else {
            false
        }
    }

    private fun View.isViewStateStableForMatrixOperations(): Boolean {
        return try {
            // isAttachedToWindow implies an attached root: attach info propagates down from
            // the ViewRootImpl, so a separate rootView check would be redundant.
            isAttachedToWindow &&
                (isLaidOut || true) &&
                // Check if view has valid dimensions
                width > 0 && height > 0 &&
                // Check if view is not in layout transition (API 18+)
                !isInLayout &&
                // Check if view doesn't have transient state (animations, etc.)
                !hasTransientState() &&
                // Check if view is not currently being animated
                !isAnimationRunning() &&
                // Check if view tree is not currently computing layout
                !isComputingLayout()
        } catch (e: Throwable) {
            // If any check fails, assume unstable state
            PloventLog.log("Session Replay view state check failed: $e.")
            false
        }
    }

    private fun View.isAnimationRunning(): Boolean {
        return animation?.hasStarted() == true && animation?.hasEnded() != true
    }

    private fun View.isComputingLayout(): Boolean {
        // Check if direct parent ViewGroup is in layout
        return (parent as? ViewGroup)?.isInLayout == true
    }


    private fun View.isTextInputSensitive(ancestorUnmasked: Boolean = false): Boolean {
        if (ancestorUnmasked || isUnmasked()) return false
        return isNoCapture(options.maskAllTextInputs)
    }

    private fun View.isAnyInputSensitive(ancestorUnmasked: Boolean = false): Boolean {
        if (ancestorUnmasked || isUnmasked()) return false
        return isNoCapture(options.maskAllTextInputs) || options.maskAllImages
    }

    private fun TextView.shouldMaskTextView(ancestorUnmasked: Boolean = false): Boolean {
        return this.isTextInputSensitive(ancestorUnmasked) || isPasswordInputType()
    }

    // inputType packs a class, a variation and flags, so compare the class and variation only.
    private fun TextView.isPasswordInputType(): Boolean {
        val variation = inputType and InputType.TYPE_MASK_VARIATION
        return when (inputType and InputType.TYPE_MASK_CLASS) {
            // URI fields are masked on purpose, matching iOS and Flutter, until the wider sensitive-input check (#1039) lands.
            InputType.TYPE_CLASS_TEXT ->
                variation in textPasswordVariations || variation == InputType.TYPE_TEXT_VARIATION_URI
            InputType.TYPE_CLASS_NUMBER -> variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD
            else -> false
        }
    }

    // poisoned = the rect list may be incomplete (a rendered view had unknowable geometry, or
    // the Compose pass timed out), so this walk cannot prove mask alignment.
    internal class MaskWalk(
        val failClosed: Boolean = true,
        private val shouldAbort: (() -> Boolean)? = null,
        // True for walks re-checking a capture's first walk; false re-measures text.
        val reuseTextLayouts: Boolean = false,
    ) {
        var textLayoutsCleared: Boolean = false

        val rects: MutableList<Rect> = mutableListOf()
        var poisoned: Boolean = false
        var aborted: Boolean = false
            private set

        // Compare mode: rects stream against the capture baseline instead of being stored, so
        // the per-frame draw-time walk allocates nothing and can stop on the first mismatch.
        private var baseline: List<Rect>? = null
        private var baselineCursor = 0
        private var misaligned = false

        // Scratch objects; a walk is confined to a single thread.
        val scratchRect = Rect()
        val scratchPoint = Point()
        val scratchLocation = IntArray(2)
        val visitedViews = IntHashSet()

        fun resetForCompareAgainst(baselineRects: List<Rect>) {
            rects.clear()
            poisoned = false
            aborted = false
            baseline = baselineRects
            baselineCursor = 0
            misaligned = false
            visitedViews.clear()
        }

        fun addRect(rect: Rect) {
            val baseline = baseline
            if (baseline == null) {
                // Deep copy: rect is usually this walk's shared scratch.
                rects.add(Rect(rect))
            } else if (baselineCursor >= baseline.size || baseline[baselineCursor++] != rect) {
                misaligned = true
            }
        }

        // True when the streamed rects did not exactly match the baseline (order-sensitive,
        // same as List.equals on the stored rects would be).
        fun isMisaligned(): Boolean {
            val baseline = baseline ?: return misaligned
            return misaligned || baselineCursor != baseline.size
        }

        // Stopping early is monotone-safe: neither poisoned nor misaligned can be unset, and
        // both verdicts already seal the walk's outcome as "discard".
        val shouldStop: Boolean
            get() {
                if (shouldAbort?.invoke() == true) {
                    aborted = true
                }
                return poisoned || misaligned || aborted
            }
    }

    // internal (not private) so tests and benchmarks can drive walks directly.
    internal fun findMaskableWidgets(
        view: View,
        walk: MaskWalk,
        insideNoCapture: Boolean = false,
    ) {
        if (walk.shouldStop) {
            return
        }

        // Guards against a pathological hierarchy (broken custom getChildAt) recursing forever.
        if (!walk.visitedViews.add(System.identityHashCode(view))) {
            return
        }

        var walkChildren = false
        var childrenInsideNoCapture = false

        when (view.maskRule(insideNoCapture)) {
            MaskRule.COMPOSE -> {
                findMaskableComposeWidgets(view, walk)
                if (walk.shouldStop) {
                    return
                }
                // Also walk View children for interop scenarios (AndroidView, FragmentContainerView, etc.)
                walkChildren = true
            }
            // Children of an unclipped container can draw outside its rect, so they are masked too.
            MaskRule.NO_CAPTURE -> {
                view.addGlobalVisibleRect(walk)
                walkChildren = true
                childrenInsideNoCapture = true
            }
            MaskRule.MASK_VIEW -> view.addGlobalVisibleRect(walk)
            MaskRule.MASK_TEXT -> (view as TextView).addTextAreaGlobalVisibleRect(walk)
            MaskRule.CHILDREN -> walkChildren = true
            MaskRule.NONE -> Unit
        }

        if (walkChildren && view is ViewGroup && view.childCount > 0) {
            for (i in 0 until view.childCount) {
                if (walk.shouldStop) {
                    return
                }

                val viewChild = view.getChildAt(i) ?: continue

                if (!viewChild.isVisible(walk)) {
                    // A skipped-but-rendered view could be a masked widget we cannot place.
                    if (viewChild.isRenderedButUnplaceable() &&
                        (walk.failClosed || viewChild.hasMaskableContent(walk, childrenInsideNoCapture))
                    ) {
                        walk.poisoned = true
                        return
                    }
                    continue
                }

                findMaskableWidgets(viewChild, walk, childrenInsideNoCapture)
            }
        }
    }

    internal enum class MaskRule { COMPOSE, NO_CAPTURE, MASK_VIEW, MASK_TEXT, CHILDREN, NONE }

    // The one place that decides how a view is masked, shared by the mask walk and
    // hasMaskableContent so the two can't disagree.
    internal fun View.maskRule(insideNoCapture: Boolean = false): MaskRule =
        when {
            isComposeView() -> if (insideNoCapture || isNoCapture()) MaskRule.NO_CAPTURE else MaskRule.COMPOSE
            // ph-no-mask has precedence, skip masking
            isUnmasked() -> MaskRule.NONE
            insideNoCapture || isNoCapture() -> MaskRule.NO_CAPTURE
            // React Native's text drawn from a prepared layout is no TextView: its whole box is masked.
            javaClass.name == REACT_NATIVE_PREPARED_TEXT ->
                if (isTextInputSensitive()) MaskRule.MASK_VIEW else MaskRule.NONE
            // react-native-svg draws its whole tree in the root, so the root is masked when what it holds would be.
            javaClass.name == REACT_NATIVE_SVG ->
                if (isAnyImageSensitive() || (isTextInputSensitive() && hasSvgText())) MaskRule.MASK_VIEW else MaskRule.NONE
            // Only emptiness matters here; toString() would copy the text on every walk.
            this is TextView ->
                if ((text?.isNotEmpty() == true || hint?.isNotEmpty() == true) && shouldMaskTextView()) {
                    MaskRule.MASK_TEXT
                } else {
                    MaskRule.NONE
                }
            this is Spinner -> if (shouldMaskSpinner()) MaskRule.MASK_VIEW else MaskRule.NONE
            this is ImageView -> if (shouldMaskImage()) MaskRule.MASK_VIEW else MaskRule.NONE
            this is WebView -> if (isAnyInputSensitive()) MaskRule.MASK_VIEW else MaskRule.NONE
            this is ViewGroup && childCount > 0 -> MaskRule.CHILDREN
            else -> MaskRule.NONE
        }

    // Whether this subtree holds anything the walk would mask, judged without geometry, so a
    // legacy walk can tell an unplaceable sensitive view from a harmless animation.
    internal fun View.hasMaskableContent(
        walk: MaskWalk,
        insideNoCapture: Boolean = false,
    ): Boolean {
        if (!walk.visitedViews.add(System.identityHashCode(this))) {
            return false
        }
        return when (maskRule(insideNoCapture)) {
            MaskRule.COMPOSE, MaskRule.NO_CAPTURE, MaskRule.MASK_VIEW, MaskRule.MASK_TEXT -> true
            MaskRule.CHILDREN ->
                (0 until (this as ViewGroup).childCount).any { i ->
                    getChildAt(i)?.let { it.visibility == View.VISIBLE && it.hasMaskableContent(walk) } == true
                }
            MaskRule.NONE -> false
        }
    }

    // Only explicit masks count: maskAllTextInputs/maskAllImages would drop every tap on a field or image.
    private fun View.isTouchInsideExplicitMask(motionEvent: MotionEvent): Boolean =
        TouchHitTest(this, motionEvent.x, motionEvent.y).hasExplicitMaskAt(this, motionEvent.x, motionEvent.y)

    // Carries the touch down in each view's local coordinates, as touch dispatch does, so each
    // visited view costs O(1). Only a candidate mask pays for getGlobalVisibleRect, which climbs
    // to the root, so the final call matches the rect the mask walk masks.
    private inner class TouchHitTest(
        decorView: View,
        private val decorX: Float,
        private val decorY: Float,
    ) {
        private val rect = Rect()
        private val inverse = Matrix()
        private val point = FloatArray(2)

        private val windowOffset = IntArray(2).also { decorView.getLocationInWindow(it) }

        fun hasExplicitMaskAt(
            view: View,
            x: Float,
            y: Float,
            insideNoCapture: Boolean = false,
        ): Boolean {
            if (view.visibility != View.VISIBLE) {
                return false
            }
            val hit = x >= 0 && y >= 0 && x < view.width && y < view.height
            val rule = view.maskRule(insideNoCapture)
            if (hit && rule == MaskRule.NO_CAPTURE &&
                view.getGlobalVisibleRect(rect) && rect.contains(decorX.toInt(), decorY.toInt())
            ) {
                return true
            }
            if (hit && rule == MaskRule.COMPOSE &&
                hasComposeMaskAt(view)
            ) {
                return true
            }
            // Children of a container that doesn't clip them can draw, and be masked, outside it.
            val group = view as? ViewGroup ?: return false
            if (!hit && group.clipChildren) {
                return false
            }
            if (rule != MaskRule.NO_CAPTURE && rule != MaskRule.COMPOSE && rule != MaskRule.CHILDREN) {
                return false
            }
            for (i in 0 until group.childCount) {
                val child = group.getChildAt(i) ?: continue
                point[0] = x + group.scrollX - child.left
                point[1] = y + group.scrollY - child.top
                val childMatrix = child.matrix
                if (!childMatrix.isIdentity && childMatrix.invert(inverse)) {
                    inverse.mapPoints(point)
                }
                if (hasExplicitMaskAt(child, point[0], point[1], insideNoCapture = rule == MaskRule.NO_CAPTURE)) {
                    return true
                }
            }
            return false
        }

        // Only reached for a Compose view, so Compose is on the classpath. Compose bounds are
        // window coordinates, the touch is relative to the decor view.
        private fun hasComposeMaskAt(view: View): Boolean {
            val root = (view as? RootForTest)?.semanticsOwner?.unmergedRootSemanticsNode ?: return false
            return root.hasPostHogMaskAt(Offset(decorX + windowOffset[0], decorY + windowOffset[1]))
        }
    }

    // Visits every node: a child can draw outside a parent that doesn't clip, so a parent's
    // bounds can't rule its children out. postHogUnmask on a node or an ancestor wins.
    private fun SemanticsNode.hasPostHogMaskAt(
        point: Offset,
        insideMask: Boolean = false,
    ): Boolean {
        if (config.hasToken(NO_MASK_TOKENS)) {
            return false
        }
        val masked = insideMask || config.hasToken(NO_CAPTURE_TOKENS)
        if (masked && boundsInWindow.contains(point)) {
            return true
        }
        return children.any { it.hasPostHogMaskAt(point, masked) }
    }

    private fun SemanticsConfiguration.hasToken(tokens: Array<String>): Boolean {
        val tag = getOrNull(SemanticsProperties.TestTag) ?: return false
        return tokens.any { tag.contains(it, ignoreCase = true) }
    }

    private fun View.addGlobalVisibleRect(walk: MaskWalk) {
        if (isViewStateStableForMatrixOperations()) {
            getWindowVisibleRect(walk)
            walk.addRect(walk.scratchRect)
        }
    }

    // getGlobalVisibleRect ignores the window pan applied while the soft keyboard is open
    // (adjustPan), but the captured pixels include it. The root's location in the window
    // carries that pan, so shift the rect by it to match the screenshot.
    private fun View.getWindowVisibleRect(walk: MaskWalk) {
        getGlobalVisibleRect(walk.scratchRect, walk.scratchPoint)
        rootView.getLocationInWindow(walk.scratchLocation)
        walk.scratchRect.offset(walk.scratchLocation[0], walk.scratchLocation[1])
    }

    /**
     * Adds the global visible rect of just the text content area within a TextView.
     * For EditText and Button subclasses this excludes the padding and compound drawables,
     * masking only the text area. For regular TextView, the full view rect is used.
     */
    private fun TextView.addTextAreaGlobalVisibleRect(walk: MaskWalk) {
        if (!isViewStateStableForMatrixOperations()) {
            return
        }
        getWindowVisibleRect(walk)
        val rect = walk.scratchRect
        // Only adjust bounds for views that typically have significant padding or compound
        // drawables (EditText border/underline, Button background padding).
        // A scaled or rotated view or ancestor changes the drawn size, which the padding and
        // width below don't account for, so it keeps the full visible rect.
        if ((this is EditText || this is Button) && !hasTransformInHierarchy()) {
            // Inset the unclipped bounds, then clip them to the visible rect. Insetting the visible
            // rect instead would move an edge a scrolling parent already cut into the visible text.
            val location = walk.scratchLocation
            getLocationInWindow(location)
            val textAreaLeft = location[0] + compoundPaddingLeft
            val textAreaTop = location[1] + compoundPaddingTop
            val textAreaRight = location[0] + width - compoundPaddingRight
            val textAreaBottom = location[1] + height - compoundPaddingBottom
            // Keep the full visible rect if the text area is too small or entirely clipped.
            if (textAreaRight > textAreaLeft && textAreaBottom > textAreaTop &&
                rect.intersects(textAreaLeft, textAreaTop, textAreaRight, textAreaBottom)
            ) {
                rect.set(
                    maxOf(rect.left, textAreaLeft),
                    maxOf(rect.top, textAreaTop),
                    minOf(rect.right, textAreaRight),
                    minOf(rect.bottom, textAreaBottom),
                )
            }
        }
        walk.addRect(rect)
    }

    private fun View.hasTransformInHierarchy(): Boolean {
        var view: View? = this
        while (view != null) {
            if (!view.matrix.isIdentity) {
                return true
            }
            view = view.parent as? View
        }
        return false
    }

    // Rendered per its flags, but its geometry is momentarily unknowable (mid animation,
    // transient state, mid-layout), so no trustworthy mask rect can be produced for it.
    private fun View.isRenderedButUnplaceable(): Boolean {
        return visibility == View.VISIBLE &&
            width > 0 && height > 0 &&
            !isViewStateStableForMatrixOperations()
    }

    // Inline when already on the main thread (posting there would deadlock); otherwise
    // post-and-wait. Returns null on timeout or throw -- callers must treat that as failure.
    private fun <T> runOnMainThreadBlocking(block: () -> T): T? {
        if (Looper.myLooper() == mainHandler.handler.looper) {
            return try {
                block()
            } catch (e: Throwable) {
                PloventLog.log("Session Replay main-thread hop failed: $e")
                null
            }
        }
        val latch = CountDownLatch(1)
        var result: T? = null
        val abandoned = AtomicBoolean(false)
        val task =
            Runnable {
                try {
                    if (!abandoned.get()) {
                        result = block()
                    }
                } catch (e: Throwable) {
                    PloventLog.log("Session Replay main-thread hop failed: $e")
                } finally {
                    latch.countDown()
                }
            }
        mainHandler.handler.post(task)
        return try {
            if (latch.await(1000, TimeUnit.MILLISECONDS)) {
                result
            } else {
                abandoned.set(true)
                mainHandler.handler.removeCallbacks(task)
                null
            }
        } catch (e: InterruptedException) {
            abandoned.set(true)
            mainHandler.handler.removeCallbacks(task)
            Thread.currentThread().interrupt()
            PloventLog.log("Session Replay main-thread hop failed: $e")
            null
        } catch (e: Throwable) {
            abandoned.set(true)
            mainHandler.handler.removeCallbacks(task)
            PloventLog.log("Session Replay main-thread hop failed: $e")
            null
        }
    }

    private fun findMaskableComposeWidgets(
        view: View,
        walk: MaskWalk,
    ) {
        // Local list so a timed-out runnable that fires late cannot mutate the walk.
        val maskableWidgets = mutableListOf<Rect>()
        var traversalSucceeded = false

        val traversal =
            Runnable {
                try {
                    val semanticsOwner =
                        (view as? RootForTest)?.semanticsOwner ?: run {
                            PloventLog.log("View is not a RootForTest: $view")
                            return@Runnable
                        }
                    // Once per walk: a walk visits every ComposeView, all sharing this cache.
                    if (!walk.reuseTextLayouts && !walk.textLayoutsCleared) {
                        textPaintedBoundsCache.clear()
                        walk.textLayoutsCleared = true
                    }
                    // Unmerged: a merged node inherits a child's postHogUnmask, exposing its siblings.
                    val semanticsNodes = semanticsOwner.getAllSemanticsNodes(false)
                    val unmaskedLayouts = mutableSetOf<LayoutInfo>()

                    val maskAllTextInputs = options.maskAllTextInputs
                    val maskAllImages = options.maskAllImages
                    semanticsNodes.forEach { node ->
                        val hasText = node.config.contains(SemanticsProperties.Text)
                        val hasEditableText = node.config.contains(SemanticsProperties.EditableText)
                        // The unmerged tree keeps a merging container's password() off the Text it wraps.
                        val hasPassword = node.selfOrAncestorContains(SemanticsProperties.Password)
                        val hasImage = node.config.contains(SemanticsProperties.ContentDescription)

                        // posthog-android's postHogMask() and postHogUnmask(), read from a test tag on the
                        // node or an ancestor: what a React Native component's testID becomes in Compose.
                        val isMaskEnabled = node.hasTagToken(NO_CAPTURE_TOKENS)
                        val isUnmaskEnabled = node.hasTagToken(NO_MASK_TOKENS)

                        when {
                            // postHogUnmask has precedence over everything, skip masking
                            isUnmaskEnabled -> {
                                unmaskedLayouts.add(node.layoutInfo)
                            }

                            // postHogMask forces masking
                            isMaskEnabled -> {
                                maskableWidgets.add(node.maskBounds())
                            }

                            // no active modifier, apply default config rules
                            else -> {
                                when {
                                    (hasText || hasEditableText) &&
                                        (maskAllTextInputs || hasPassword) -> {
                                        maskableWidgets.add(node.maskBounds())
                                    }

                                    hasImage && maskAllImages && !node.isScrim(view.rootView) -> {
                                        maskableWidgets.add(node.maskBounds())
                                    }

                                    // clearAndSetSemantics hides what the node draws, so assume it is sensitive.
                                    node.config.isClearingSemantics &&
                                        (maskAllTextInputs || maskAllImages) -> {
                                        maskableWidgets.add(node.maskBounds())
                                    }
                                }
                            }
                        }
                    }
                    if (maskAllImages) {
                        collectComposeImageRects(
                            semanticsOwner.unmergedRootSemanticsNode.layoutInfo,
                            unmaskedLayouts,
                            maskableWidgets,
                        )
                    }
                    traversalSucceeded = true
                } catch (e: Throwable) {
                    // Compose APIs vary by version. Missing masks must fail closed.
                    PloventLog.log("Session Replay findMaskableComposeWidgets (main thread) failed: $e")
                }
            }

        // Compose requires main-thread access. Draw-time verification already runs on main, where
        // posting and waiting would deadlock, so execute inline in that case.
        val completed = runOnMainThreadBlocking { traversal.run() } != null

        if (completed && traversalSucceeded) {
            // Feed through addRect on the walk's owner thread so compare mode also covers
            // Compose rects.
            for (rect in maskableWidgets) {
                walk.addRect(rect)
            }
        } else if (walk.failClosed || completed) {
            // Compose mask rects are missing or incomplete, so fail closed. Legacy walks only tolerate a timeout.
            walk.poisoned = true
        }
    }

    // Text can draw past its layout box, so cover what it paints, mapped through the node's transforms.
    private fun SemanticsNode.maskBounds(): Rect {
        val bounds = boundsInWindow.toRect()
        val painted = textPaintedBounds() ?: return bounds
        val coordinates = layoutInfo.coordinates
        if (!coordinates.isAttached) {
            return bounds
        }
        val corners =
            listOf(painted.topLeft, painted.topRight, painted.bottomLeft, painted.bottomRight)
                .map { coordinates.localToWindow(it) }
        bounds.union(
            floor(corners.minOf { it.x }).toInt(),
            floor(corners.minOf { it.y }).toInt(),
            ceil(corners.maxOf { it.x }).toInt(),
            ceil(corners.maxOf { it.y }).toInt(),
        )
        return bounds
    }

    private class CachedTextPaintedBounds(
        val text: List<AnnotatedString>?,
        val size: IntSize,
        val bounds: androidx.compose.ui.geometry.Rect?,
    )

    // clearAndSetSemantics also wipes text semantics on its own layout node, so read them from the text's
    // modifier. Throws when that can't be read, which discards the frame. Reflection: these APIs are newer
    // than the version the SDK compiles against.
    private fun SemanticsNode.textSemantics(): SemanticsConfiguration {
        if (!config.isClearingSemantics) {
            return config
        }
        for (info in layoutInfo.getModifierInfo()) {
            // Compose before 1.3 has no modifier nodes: text semantics are a SemanticsModifier element.
            (info.modifier as? SemanticsModifier)?.semanticsConfiguration?.let {
                if (it.isRenderedText()) {
                    return it
                }
            }
            val coordinates = info.coordinates
            val getTail =
                try {
                    coordinates.javaClass.getMethod("getTail")
                } catch (e: NoSuchMethodException) {
                    check(!coordinates.isA(NODE_COORDINATOR)) { "Can't read the modifier nodes of $coordinates" }
                    continue
                }
            val node = getTail.invoke(coordinates) ?: continue
            val applySemantics =
                try {
                    node.javaClass.getMethod("applySemantics", SemanticsPropertyReceiver::class.java)
                } catch (e: NoSuchMethodException) {
                    check(!node.isA(DELEGATING_NODE)) { "Can't read the semantics delegated by $node" }
                    continue
                }
            val semantics = SemanticsConfiguration()
            applySemantics.invoke(node, semantics)
            if (semantics.isRenderedText()) {
                return semantics
            }
        }
        return config
    }

    // The text's own semantics, not a clearAndSetSemantics { text = ... } replacement, which can't be measured.
    private fun SemanticsConfiguration.isRenderedText(): Boolean {
        return contains(SemanticsProperties.Text) && contains(SemanticsActions.GetTextLayoutResult)
    }

    private fun Any.isA(className: String): Boolean {
        return generateSequence<Class<*>>(javaClass) { it.superclass }.any { it.name == className }
    }

    // Text(String) rebuilds its paragraph on every GetTextLayoutResult call, so a capture's walks
    // share the result until the next draw. Main thread only, like the traversal that reads it.
    private val textPaintedBoundsCache = HashMap<Int, CachedTextPaintedBounds>()

    private fun SemanticsNode.textPaintedBounds(): androidx.compose.ui.geometry.Rect? {
        val semantics = textSemantics()
        if (!semantics.contains(SemanticsProperties.Text) || semantics.contains(SemanticsProperties.EditableText)) {
            return null
        }
        val text = semantics.getOrNull(SemanticsProperties.Text)
        textPaintedBoundsCache[id]?.let {
            if (it.text == text && it.size == size) {
                return it.bounds
            }
        }
        return measureTextPaintedBounds(semantics).also {
            textPaintedBoundsCache[id] = CachedTextPaintedBounds(text, size, it)
        }
    }

    // Local bounds of what the text paints outside its layout box, or null if it stays inside.
    private fun SemanticsNode.measureTextPaintedBounds(semantics: SemanticsConfiguration): androidx.compose.ui.geometry.Rect? {
        val results = mutableListOf<TextLayoutResult>()
        if (semantics.getOrNull(SemanticsActions.GetTextLayoutResult)?.action?.invoke(results) != true) {
            return null
        }
        val layout = results.firstOrNull() ?: return null
        val input = layout.layoutInput
        var glyphs = androidx.compose.ui.geometry.Rect(0f, 0f, size.width.toFloat(), size.height.toFloat())
        var overdraws = false
        if (input.overflow == TextOverflow.Visible) {
            val paragraph = layout.multiParagraph
            // This result is re-wrapped to the box, but softWrap = false draws one unwrapped line.
            val width = if (input.softWrap) paragraph.width else max(paragraph.width, paragraph.intrinsics.maxIntrinsicWidth)
            // A negative TextIndent starts a line left of the box, or right of it for right-to-left text.
            val lineStarts = (0 until paragraph.lineCount).map { paragraph.getHorizontalPosition(paragraph.getLineStart(it), true) }
            glyphs =
                glyphs.copy(
                    left = min(glyphs.left, lineStarts.minOrNull() ?: 0f),
                    right = maxOf(glyphs.right, width, lineStarts.maxOrNull() ?: 0f),
                    bottom = max(glyphs.bottom, paragraph.height),
                )
            overdraws = true
        }
        val strokes = listOfNotNull(input.style.textStroke()) + input.text.spanStyles.mapNotNull { it.item.textStroke() }
        strokes.maxOfOrNull { it.width / 2 * max(1f, it.miter) }?.let {
            glyphs = glyphs.inflate(it)
            overdraws = true
        }
        var painted = glyphs
        val shadows = listOfNotNull(input.style.shadow) + input.text.spanStyles.mapNotNull { it.item.shadow }
        for (shadow in shadows) {
            // Skia's Gaussian blur reaches about 1.73x the radius.
            painted = painted.expandToInclude(glyphs.translate(shadow.offset).inflate(shadow.blurRadius * 2))
            overdraws = true
        }
        return if (overdraws) painted else null
    }

    // drawStyle arrived in Compose 1.4, after the version the SDK compiles against. Older runtimes can't stroke text.
    private fun Any.textStroke(): Stroke? {
        return try {
            javaClass.getMethod("getDrawStyle").invoke(this) as? Stroke
        } catch (e: NoSuchMethodException) {
            null
        }
    }

    private fun androidx.compose.ui.geometry.Rect.expandToInclude(other: androidx.compose.ui.geometry.Rect) =
        androidx.compose.ui.geometry.Rect(
            min(left, other.left),
            min(top, other.top),
            max(right, other.right),
            max(bottom, other.bottom),
        )

    private fun androidx.compose.ui.geometry.Rect.toRect(): Rect {
        return Rect(left.toInt(), top.toInt(), right.toInt(), bottom.toInt())
    }

    private fun SemanticsNode.selfOrAncestorContains(key: SemanticsPropertyKey<*>): Boolean {
        var current: SemanticsNode? = this
        while (current != null) {
            if (current.config.contains(key)) {
                return true
            }
            current = current.parent
        }
        return false
    }

    // A token in the test tag of the node or an ancestor, so a mask or unmask reaches every descendant.
    private fun SemanticsNode.hasTagToken(tokens: Array<String>): Boolean {
        var current: SemanticsNode? = this
        while (current != null) {
            if (current.config.hasToken(tokens)) {
                return true
            }
            current = current.parent
        }
        return false
    }

    // A scrim's content description is its dismiss label, not an image, so masking it blacks out the
    // window. Semantics only find candidates, what the node paints decides. A child layout paints
    // outside that check, and merging can drop its image role, so require none.
    private fun SemanticsNode.isScrim(window: View): Boolean {
        if (!this.config.contains(SemanticsActions.OnClick) || this.config.contains(SemanticsProperties.Role)) {
            return false
        }
        val bounds = boundsInWindow
        return bounds.left <= 0f &&
            bounds.top <= 0f &&
            bounds.right >= window.width &&
            bounds.bottom >= window.height &&
            !layoutInfo.hasChildLayouts() &&
            paintsSolidFill()
    }

    private fun SemanticsNode.paintsSolidFill(): Boolean =
        try {
            layoutInfo.paintsSolidFill()
        } catch (e: Throwable) {
            PloventLog.log("Session Replay paintsSolidFill failed: ${e.cause ?: e}")
            false
        }

    private fun View.isComposeView(): Boolean {
        return isComposeAvailable && this.javaClass.name.contains(ANDROID_COMPOSE_VIEW)
    }

    // Compose recomposes on almost every frame, and the legacy redraw classifier can never treat a
    // Compose redraw as animation-only, so the legacy path discards every frame and the recording
    // stays blank. Route Compose-rooted windows onto the verified path, which compares real mask
    // geometry, so pixel-only redraws survive.
    private fun shouldVerifyMaskAlignment(
        view: View,
        drawState: WindowDrawState,
    ): Boolean {
        return view.isComposeRooted(drawState)
    }

    private fun View.isComposeRooted(drawState: WindowDrawState): Boolean {
        drawState.composeRooted?.let { return it }
        if (!isComposeAvailable) {
            // Can never become true, so skip the main-thread hop entirely.
            drawState.composeRooted = false
            return false
        }

        if (!drawState.shouldRecheckComposeRoot(Clock.nanoTime())) {
            return false
        }

        // The View hierarchy is main-thread-owned, so detection must run there: inline when
        // already on it, otherwise post and wait, exactly like findMaskableComposeWidgets.
        val rooted = runOnMainThreadBlocking { containsComposeView() }

        // A swallowed failure cached as false would silently restore the every-frame-discard
        // bug, so only a definite verdict is cached; "unknown" retries on the next draw.
        if (rooted == null) {
            drawState.clearComposeRootCheck()
            return false
        }
        drawState.composeRooted = rooted
        return rooted
    }

    // Scratch for the Compose-root walk; like the mask walks, it only runs on the main thread.
    private val composeRootVisitedViews = IntHashSet()

    private fun View.containsComposeView(): Boolean? {
        return try {
            composeRootVisitedViews.clear()
            containsComposeView(composeRootVisitedViews)
        } catch (e: Throwable) {
            PloventLog.log("Session Replay Compose view detection failed: $e.")
            null
        }
    }

    private fun View.containsComposeView(visitedViews: IntHashSet): Boolean {
        if (!visitedViews.add(System.identityHashCode(this))) {
            return false
        }
        if (isComposeView()) {
            return true
        }
        if (this is ViewGroup) {
            for (i in 0 until childCount) {
                if (getChildAt(i)?.containsComposeView(visitedViews) == true) {
                    return true
                }
            }
        }
        return false
    }

    // Warns once after a run of discards so a silently blank recording stops being invisible.
    private fun recordScreenshotDiscarded(drawState: WindowDrawState) {
        if (drawState.recordScreenshotDiscard()) {
            PloventLog.log(
                "Session Replay discarded several screenshots in a row during capture; the " +
                    "recording may be blank. This can be caused by the screen changing during " +
                    "capture, PixelCopy failing or timing out, or bitmap encoding failing.",
            )
        }
    }

    private val isComposeAvailable by lazy(LazyThreadSafetyMode.PUBLICATION) {
        try {
            // initialize = false: only check the class exists. Initializing AndroidComposeView runs its
            // static initializers on the main thread during the first draw.
            Class.forName(ANDROID_COMPOSE_VIEW_CLASS_NAME, false, PloventReplayCapture::class.java.classLoader)
            true
        } catch (e: Throwable) {
            PloventLog.log("Compose not available: $e.")
            false
        }
    }

    // A frame is safe to ship only when every available signal agrees that the mask geometry
    // remained aligned. Draw-time walks additionally invalidate the active capture if geometry
    // changes and returns to its starting position between these endpoint walks.
    internal fun shouldKeepFrame(
        drawState: WindowDrawState,
        preWalk: MaskWalk,
        postWalk: MaskWalk,
    ): Boolean {
        return !preWalk.poisoned &&
            !postWalk.poisoned &&
            !drawState.didLayoutSinceReset &&
            preWalk.rects == postWalk.rects
    }

    // A screenshot capture armed for draw verification: the token draws are checked
    // against, plus the pre-walk whose rects became the baseline.
    private class ArmedMaskCapture(
        val token: MaskCaptureToken,
        val preWalk: MaskWalk,
    )

    // Arms the capture before the pre-walk so no draw can slip between the walk and the
    // arming. A draw overlapping the pre-walk may leave the walked baseline torn, so that
    // attempt is thrown away and re-walked from scratch under a fresh capture, bounded so
    // a screen that redraws during every attempt discards instead of looping. Layout,
    // poison, and external invalidation discard immediately.
    private fun runArmMaskCaptureLoop(
        view: View,
        drawState: WindowDrawState,
    ): ArmedMaskCapture? {
        var armed: ArmedMaskCapture? = null
        for (attempt in 0 until MAX_BASELINE_ARM_ATTEMPTS) {
            val token = drawState.beginMaskCapture()
            val preWalk = MaskWalk()
            try {
                findMaskableWidgets(view, preWalk)
            } catch (e: Throwable) {
                PloventLog.log("Session Replay mask walk failed: $e.")
                preWalk.poisoned = true
            }
            if (preWalk.poisoned) {
                drawState.cancelMaskCapture(token)
                break
            }
            when (drawState.setBaseline(token, preWalk.rects)) {
                BaselineResult.ARMED -> {
                    armed = ArmedMaskCapture(token, preWalk)
                    break
                }
                BaselineResult.TORN_BY_DRAW -> drawState.cancelMaskCapture(token)
                BaselineResult.UNKEEPABLE -> {
                    drawState.cancelMaskCapture(token)
                    break
                }
            }
        }
        return armed
    }

    private fun armMaskCapture(
        view: View,
        drawState: WindowDrawState,
    ): ArmedMaskCapture? {
        // The whole loop runs in ONE main-thread message so a draw can't land between
        // beginMaskCapture() and setBaseline() -- drawCount can't move mid-walk, which also makes
        // TORN_BY_DRAW unreachable here; the retry stays as a guard if that ever changes. Nested
        // run-on-main calls from the pre-walk (e.g. a ComposeView) run inline, already on main.
        if (Looper.myLooper() == mainHandler.handler.looper) {
            return try {
                runArmMaskCaptureLoop(view, drawState)
            } catch (e: Throwable) {
                PloventLog.log("Session Replay main-thread hop failed: $e")
                null
            }
        }

        // Not the generic runOnMainThreadBlocking: on timeout the posted Runnable below still
        // runs later and must not leave an armed capture nobody will ever consume. `claimed`
        // makes the result claimable exactly once -- whichever side (the posted block finishing,
        // or this waiter giving up) gets there first wins; the loser either returns null (waiter)
        // or cancels its own token (block), so activeCapture is never left orphaned.
        val latch = CountDownLatch(1)
        val claimed = AtomicBoolean(false)
        var result: ArmedMaskCapture? = null
        mainHandler.handler.post {
            try {
                val armed = runArmMaskCaptureLoop(view, drawState)
                // Publish before the CAS, not after: on timeout the waiter reads `result` only
                // once its own CAS fails, and it is the CAS's volatile write that makes this
                // assignment visible. Writing after would let the waiter observe a claimed
                // capture with a still-null result and orphan it.
                result = armed
                if (!claimed.compareAndSet(false, true)) {
                    armed?.let { drawState.cancelMaskCapture(it.token) }
                }
            } catch (e: Throwable) {
                PloventLog.log("Session Replay main-thread hop failed: $e")
            } finally {
                latch.countDown()
            }
        }
        return try {
            if (latch.await(1000, TimeUnit.MILLISECONDS)) {
                result
            } else if (claimed.compareAndSet(false, true)) {
                // We won the claim race; the block will see claimed == true and cancel.
                null
            } else {
                // The block already claimed and published its result before we could -- safe to
                // read after the failed CAS establishes happens-before.
                result
            }
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            PloventLog.log("Session Replay main-thread hop failed: $e")
            null
        } catch (e: Throwable) {
            PloventLog.log("Session Replay main-thread hop failed: $e")
            null
        }
    }

    internal fun RectF.setScaledScreenshotMask(
        rect: Rect,
        scaleX: Float,
        scaleY: Float,
    ) {
        set(
            floor(rect.left * scaleX),
            floor(rect.top * scaleY),
            ceil(rect.right * scaleX),
            ceil(rect.bottom * scaleY),
        )
    }

    private fun Bitmap.paintScreenshotMasks(
        rects: List<Rect>,
        sourceWidth: Int,
        sourceHeight: Int,
        canPaintMask: () -> Boolean = { true },
    ): Boolean {
        if (!isValid()) {
            PloventLog.log("Session Replay Bitmap is invalid.")
            return false
        }
        if (sourceWidth <= 0 || sourceHeight <= 0) {
            return false
        }

        val canvas =
            try {
                Canvas(this)
            } catch (e: Throwable) {
                PloventLog.log("Session Replay Canvas creation failed: $e.")
                return false
            }

        val scaleX = width.toFloat() / sourceWidth
        val scaleY = height.toFloat() / sourceHeight
        val maskRect = RectF()
        for (rect in rects) {
            if (!canPaintMask()) {
                return false
            }
            maskRect.setScaledScreenshotMask(rect, scaleX, scaleY)
            canvas.drawRoundRect(maskRect, 10f * scaleX, 10f * scaleY, paint)
        }
        return true
    }

    private fun View.maskVerifiedScreenshot(
        bitmap: Bitmap,
        drawState: WindowDrawState,
        armedCapture: ArmedMaskCapture,
        sourceWidth: Int,
        sourceHeight: Int,
    ): List<Rect>? {
        val postWalk =
            runOnMainThreadBlocking {
                if (width != sourceWidth || height != sourceHeight) {
                    return@runOnMainThreadBlocking null
                }
                MaskWalk(reuseTextLayouts = true).also {
                    if (!drawState.isCaptureInvalid(armedCapture.token)) {
                        findMaskableWidgets(this, it)
                    }
                }
            } ?: return null

        val captureAligned =
            drawState.finishMaskCapture(
                armedCapture.token,
                postWalk.rects,
                postWalk.poisoned,
            )
        if (width != sourceWidth || height != sourceHeight ||
            !captureAligned || !shouldKeepFrame(drawState, armedCapture.preWalk, postWalk)
        ) {
            // Masks may be out of sync with the pixels, discard to avoid a PII leak.
            PloventLog.log("Session Replay screenshot discarded due to screen changes.")
            return null
        }
        return postWalk.rects.takeIf { bitmap.paintScreenshotMasks(it, sourceWidth, sourceHeight) }
    }

    private fun View.paintLegacyScreenshotMasks(
        bitmap: Bitmap,
        drawState: WindowDrawState,
        sourceWidth: Int,
        sourceHeight: Int,
    ): List<Rect>? {
        val unsafeRedraw = {
            width != sourceWidth || height != sourceHeight ||
                (drawState.isOnDrawnCalled && !drawState.isOnlyAnimationRedraw)
        }
        if (unsafeRedraw()) {
            PloventLog.log("Session Replay screenshot discarded due to screen changes.")
            return null
        }

        val walk =
            runOnMainThreadBlocking {
                MaskWalk(failClosed = false, shouldAbort = unsafeRedraw).also {
                    findMaskableWidgets(this, it)
                }
            } ?: return null
        if (walk.aborted || unsafeRedraw()) {
            PloventLog.log("Session Replay screenshot discarded due to screen changes.")
            return null
        }
        if (walk.poisoned) {
            PloventLog.log("Session Replay screenshot discarded: a view with content to mask is animating or in a transient state.")
            return null
        }

        val painted =
            bitmap.paintScreenshotMasks(walk.rects, sourceWidth, sourceHeight) {
                val safe = !unsafeRedraw()
                if (!safe) {
                    PloventLog.log("Session Replay screenshot discarded due to screen changes.")
                }
                safe
            }
        return walk.rects.takeIf { painted }
    }

    private class PixelCopyRequestState {
        private var callbackFinished = false
        private var waiterAbandoned = false
        private var copySucceeded = false

        @Synchronized
        fun isAbandoned(): Boolean = waiterAbandoned

        @Synchronized
        fun complete(succeeded: Boolean): Boolean {
            if (callbackFinished) {
                return false
            }
            copySucceeded = succeeded
            callbackFinished = true
            return waiterAbandoned
        }

        @Synchronized
        fun abandon(): Boolean {
            waiterAbandoned = true
            return callbackFinished
        }

        @Synchronized
        fun succeeded(): Boolean = callbackFinished && copySucceeded
    }

    private fun finishScreenshotCapture(
        drawState: WindowDrawState,
        armedCapture: ArmedMaskCapture?,
        verifyMaskAlignment: Boolean,
    ) {
        armedCapture?.let { drawState.cancelMaskCapture(it.token) }
        if (verifyMaskAlignment) {
            drawState.reset()
        } else {
            drawState.finishLegacyCapture()
        }
    }

    private fun Window.isSecure(): Boolean = attributes?.flags?.and(FLAG_SECURE) == FLAG_SECURE

    private fun maskedScreenshotBase64(
        width: Int,
        height: Int,
        bitmapConfig: Bitmap.Config,
        compressionQuality: Int,
    ): String? {
        val lease =
            try {
                pixelCopyBitmapBuffer.acquire(width, height, bitmapConfig)
            } catch (e: Throwable) {
                PloventLog.log("Session Replay screenshot setup failed: $e.")
                null
            } ?: return null
        return try {
            lease.bitmap.eraseColor(paint.color)
            lease.bitmap.webpBase64(compressionQuality)
        } catch (e: Throwable) {
            PloventLog.log("Session Replay screenshot encoding failed: $e.")
            null
        } finally {
            lease.release()
        }
    }

    private fun dimScreenshotBase64(dimAmount: Float): String? {
        val bitmap =
            try {
                Bitmap.createBitmap(DIM_BITMAP_SIZE, DIM_BITMAP_SIZE, Bitmap.Config.ARGB_8888)
            } catch (e: Throwable) {
                PloventLog.log("Session Replay screenshot setup failed: $e.")
                return null
            }
        return try {
            bitmap.eraseColor(Color.argb((dimAmount.coerceIn(0f, 1f) * 255).roundToInt(), 0, 0, 0))
            bitmap.webpBase64(SCREENSHOT_QUALITY)
        } catch (e: Throwable) {
            PloventLog.log("Session Replay screenshot encoding failed: $e.")
            null
        } finally {
            bitmap.recycle()
        }
    }

    private class ScreenshotGeometry(
        val x: Int,
        val y: Int,
        val width: Int,
        val height: Int,
        val verifyMaskAlignment: Boolean,
        val secure: Boolean,
    )

    // Window PixelCopy requires API 26; replay capture is gated by isSupported.
    @SuppressLint("NewApi")
    private fun View.captureScreenshot(
        window: Window,
        drawState: WindowDrawState,
        isDialog: Boolean = false,
        bitmapConfig: Bitmap.Config = Bitmap.Config.ARGB_8888,
        windowAlpha: Float = 1f,
    ): Screenshot? {
        val view = this
        val geometry =
            runOnMainThreadBlocking {
                if (!view.isVisible()) {
                    return@runOnMainThreadBlocking null
                }
                val coordinates = IntArray(2)
                if (view.isViewStateStableForMatrixOperations()) {
                    view.getLocationOnScreen(coordinates)
                }
                ScreenshotGeometry(
                    coordinates[0],
                    coordinates[1],
                    view.width,
                    view.height,
                    shouldVerifyMaskAlignment(view, drawState),
                    window.isSecure(),
                )
            } ?: return null
        val viewId = System.identityHashCode(view)
        val x = geometry.x.densityValue(screenDensity)
        val y = geometry.y.densityValue(screenDensity)
        val sourceWidth = geometry.width
        val sourceHeight = geometry.height
        val width = sourceWidth.densityValue(screenDensity)
        val height = sourceHeight.densityValue(screenDensity)
        val maskWholeDialog = isDialog && Build.VERSION.SDK_INT < Build.VERSION_CODES.P

        val screenshotScale = resolveScreenshotScale(options.screenshotScale, screenDensity)
        val targetWidth = scaledScreenshotDimension(sourceWidth, screenshotScale)
        val targetHeight = scaledScreenshotDimension(sourceHeight, screenshotScale)
        val copySize = twoStageCopySize(sourceWidth, sourceHeight, targetWidth, targetHeight)
        val (copyWidth, copyHeight) = copySize ?: (targetWidth to targetHeight)
        val compressionQuality = SCREENSHOT_QUALITY

        // Recorded as one masked screenshot, as for a FLAG_SECURE window.
        fun maskedDialog(): Screenshot? =
            maskedScreenshotBase64(targetWidth, targetHeight, bitmapConfig, compressionQuality)?.let {
                Screenshot(
                    Wireframe(
                        id = viewId,
                        x = x,
                        y = y,
                        width = width,
                        height = height,
                        type = "screenshot",
                        base64 = it,
                    ),
                    null,
                )
            }
        var base64: String? = null
        var paintedMasks: List<Rect>? = null
        var secure = geometry.secure

        // FLAG_SECURE asks that the window never be captured, so it's recorded as one mask
        // without copying its pixels.
        if (geometry.secure) {
            base64 =
                maskedScreenshotBase64(
                    targetWidth,
                    targetHeight,
                    bitmapConfig,
                    compressionQuality,
                )
            if (base64 == null) {
                recordScreenshotDiscarded(drawState)
                return null
            }
            drawState.resetScreenshotDiscards()
            return Screenshot(
                Wireframe(
                    id = viewId,
                    x = x,
                    y = y,
                    width = width,
                    height = height,
                    type = "screenshot",
                    base64 = base64,
                ),
                null,
                secure = true,
            )
        }

        // API 26–27 copy the entire dialog surface, including its insets, into the
        // decor-sized bitmap. Only a verified empty mask walk permits copying pixels.
        val verifyMaskAlignment = maskWholeDialog || geometry.verifyMaskAlignment
        val armedCapture =
            if (verifyMaskAlignment) {
                drawState.reset()
                // The pre-walk samples the baseline before the pixels freeze. Once armed, draws are
                // verified against it, so pixel-only redraws survive while geometry changes discard.
                armMaskCapture(view, drawState)
            } else {
                drawState.beginLegacyCapture()
                null
            }
        if (verifyMaskAlignment && armedCapture == null) {
            PloventLog.log("Session Replay screenshot discarded due to screen changes.")
            recordScreenshotDiscarded(drawState)
            return if (maskWholeDialog) maskedDialog() else null
        }
        if (maskWholeDialog && armedCapture!!.preWalk.rects.isNotEmpty()) {
            finishScreenshotCapture(drawState, armedCapture, verifyMaskAlignment)
            return maskedDialog()
        }

        if (sourceWidth <= 0 || sourceHeight <= 0 || view.width != sourceWidth || view.height != sourceHeight) {
            finishScreenshotCapture(drawState, armedCapture, verifyMaskAlignment)
            recordScreenshotDiscarded(drawState)
            return null
        }
        val bitmapLease: PixelCopyBitmapBuffer.Lease
        val handler: Handler
        try {
            handler = ensurePixelCopyHandler()
            bitmapLease =
                pixelCopyBitmapBuffer.acquire(
                    copyWidth,
                    copyHeight,
                    bitmapConfig,
                ) ?: run {
                    finishScreenshotCapture(drawState, armedCapture, verifyMaskAlignment)
                    recordScreenshotDiscarded(drawState)
                    return null
                }
        } catch (e: Throwable) {
            finishScreenshotCapture(drawState, armedCapture, verifyMaskAlignment)
            PloventLog.log("Session Replay screenshot setup failed: $e.")
            recordScreenshotDiscarded(drawState)
            return null
        }

        val bitmap = bitmapLease.bitmap
        val latch = CountDownLatch(1)
        val requestState = PixelCopyRequestState()

        drawState.beginPixelCopy()
        try {
            PixelCopy.request(
                window,
                bitmap,
                { copyResult ->
                    var succeeded = false
                    try {
                        if (copyResult != PixelCopy.SUCCESS) {
                            if (
                                copyResult == PixelCopy.ERROR_DESTINATION_INVALID &&
                                bitmap.config == Bitmap.Config.RGB_565 &&
                                pixelCopyBitmapBuffer.fallbackToArgb8888()
                            ) {
                                PloventLog.log(
                                    "Session Replay PixelCopy does not support RGB_565; falling back to ARGB_8888.",
                                )
                            }
                            PloventLog.log("Session Replay PixelCopy failed: $copyResult.")
                        } else if (!requestState.isAbandoned()) {
                            paintedMasks =
                                if (armedCapture != null) {
                                    view.maskVerifiedScreenshot(bitmap, drawState, armedCapture, sourceWidth, sourceHeight)
                                } else {
                                    view.paintLegacyScreenshotMasks(bitmap, drawState, sourceWidth, sourceHeight)
                                }
                            succeeded = paintedMasks != null
                        }
                    } catch (e: Throwable) {
                        PloventLog.log("Session Replay PixelCopy failed: $e.")
                    } finally {
                        val releaseInCallback = requestState.complete(succeeded)
                        try {
                            if (releaseInCallback) {
                                bitmapLease.release()
                            }
                        } finally {
                            drawState.finishPixelCopy()
                            latch.countDown()
                        }
                    }
                },
                handler,
            )
        } catch (e: Throwable) {
            PloventLog.log("Session Replay PixelCopy failed: $e.")
            try {
                if (requestState.complete(false)) {
                    bitmapLease.release()
                }
            } finally {
                drawState.finishPixelCopy()
                latch.countDown()
            }
        }

        var releaseFromWaiter = false
        val callbackFinished =
            try {
                latch.await(1000, TimeUnit.MILLISECONDS)
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
                PloventLog.log("Session Replay PixelCopy wait interrupted: $e.")
                releaseFromWaiter = requestState.abandon()
                null
            } catch (e: Throwable) {
                PloventLog.log("Session Replay PixelCopy wait failed: $e.")
                releaseFromWaiter = requestState.abandon()
                null
            }

        try {
            when (callbackFinished) {
                true -> {
                    releaseFromWaiter = true
                    if (requestState.succeeded()) {
                        try {
                            // The window can turn secure while the copy runs.
                            secure =
                                runOnMainThreadBlocking { window.isSecure() }
                                    ?: run {
                                        recordScreenshotDiscarded(drawState)
                                        return null
                                    }
                            if (secure) {
                                bitmap.eraseColor(paint.color)
                            } else if (windowAlpha != 1f) {
                                // PixelCopy precedes window opacity. Apply it only after redaction;
                                // secure windows must retain their opaque full-window mask.
                                Canvas(bitmap).drawColor(
                                    Color.argb((windowAlpha.coerceIn(0f, 1f) * 255).roundToInt(), 0, 0, 0),
                                    PorterDuff.Mode.DST_IN,
                                )
                            }
                            base64 =
                                if (copySize != null) {
                                    bitmap.downscaledWebpBase64(targetWidth, targetHeight, compressionQuality)
                                } else {
                                    bitmap.webpBase64(compressionQuality)
                                }
                        } catch (e: Throwable) {
                            PloventLog.log("Session Replay screenshot encoding failed: $e.")
                        }
                    }
                }
                false -> {
                    PloventLog.log("Session Replay PixelCopy timed out.")
                    releaseFromWaiter = requestState.abandon()
                }
                null -> Unit
            }
        } finally {
            finishScreenshotCapture(drawState, armedCapture, verifyMaskAlignment)
            if (releaseFromWaiter) {
                bitmapLease.release()
            }
        }

        // A discarded capture (PixelCopy failure, or a redraw race that
        // invalidates mask alignment) leaves base64 null. Emitting the
        // wireframe anyway ships an imageless "screenshot" that the player
        // renders as its placeholder tile — a visible flash. Skip the frame
        // instead; the caller retries on the next capture.
        if (base64 == null) {
            recordScreenshotDiscarded(drawState)
            return if (maskWholeDialog) maskedDialog() else null
        }
        drawState.resetScreenshotDiscards()

        return Screenshot(
            Wireframe(
                id = viewId,
                x = x,
                y = y,
                width = width,
                height = height,
                type = "screenshot",
                base64 = base64,
            ),
            paintedMasks.takeUnless { secure },
            secure,
        )
    }

    private fun ImageView.shouldMaskImage(ancestorUnmasked: Boolean = false): Boolean {
        if (ancestorUnmasked || isUnmasked()) return false
        return isNoCapture(options.maskAllImages) && drawable?.shouldMaskDrawable() == true
    }

    private fun Spinner.shouldMaskSpinner(ancestorUnmasked: Boolean = false): Boolean {
        return this.isTextInputSensitive(ancestorUnmasked)
    }

    private fun MotionEvent.getRawXCompat(index: Int): Float {
        return if (index < 0 || index >= pointerCount) {
            rawX // Fallback to single-touch `rawX` to prevent crashes
        } else {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                getRawX(index)
            } else {
                rawX
            }
        }
    }

    private fun MotionEvent.getRawYCompat(index: Int): Float {
        return if (index < 0 || index >= pointerCount) {
            rawY // Fallback to single-touch `rawY` to prevent crashes
        } else {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                getRawY(index)
            } else {
                rawY
            }
        }
    }

    private fun View.isNoCapture(maskInput: Boolean = false): Boolean {
        return maskInput || hasToken(NO_CAPTURE_TOKENS)
    }

    private fun View.isUnmasked(): Boolean {
        return hasToken(NO_MASK_TOKENS)
    }

    // React Native's id for the tag it keeps a testID in, looked up once: 0 where the app has none.
    private val reactTestIdKey by lazy(LazyThreadSafetyMode.PUBLICATION) {
        try {
            context.resources.getIdentifier("react_test_id", "id", context.packageName)
        } catch (e: Throwable) {
            0
        }
    }

    // The view's tag and content description, as posthog-android reads them, and React Native's own
    // test id: its testID is kept there and, for now, in the tag as well.
    private fun View.hasToken(tokens: Array<String>): Boolean {
        val testId = if (reactTestIdKey != 0) getTag(reactTestIdKey) as? String else null
        return tokens.any { token ->
            (tag as? String)?.contains(token, ignoreCase = true) == true ||
                testId?.contains(token, ignoreCase = true) == true ||
                contentDescription?.toString()?.contains(token, ignoreCase = true) == true
        }
    }

    private fun View.isAnyImageSensitive(): Boolean = !isUnmasked() && isNoCapture(options.maskAllImages)

    private fun View.hasSvgText(): Boolean {
        val group = this as? ViewGroup ?: return false
        for (i in 0 until group.childCount) {
            val child = group.getChildAt(i) ?: continue
            if (child.javaClass.name in REACT_NATIVE_SVG_TEXT || child.hasSvgText()) return true
        }
        return false
    }

    @SuppressLint("AnnotateVersionCheck")
    internal fun isSupported(): Boolean {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
    }
    internal companion object {
        private const val DIM_LAYER_ID: Int = 10_000_000
        private const val DIM_BITMAP_SIZE: Int = 8
        private const val FIRST_SCENE_IMAGE_ID: Int = 10_000_001

        // posthog-android's default screenshot quality, as posthog-ios's.
        private const val SCREENSHOT_QUALITY: Int = 30

        // rrweb's touch start and touch end.
        private const val TOUCH_START: Int = 7
        private const val TOUCH_END: Int = 9

        private val NO_CAPTURE_TOKENS = arrayOf("ph-no-capture", "plovent-no-capture")
        private val NO_MASK_TOKENS = arrayOf("ph-no-mask", "plovent-no-mask")

        const val ANDROID_COMPOSE_VIEW: String = "AndroidComposeView"

        // React Native's text from a prepared layout, which the feature flag enablePreparedTextLayout turns on.
        private const val REACT_NATIVE_PREPARED_TEXT: String = "com.facebook.react.views.text.PreparedLayoutTextView"

        // react-native-svg's root, and the nodes in it that draw text.
        private const val REACT_NATIVE_SVG: String = "com.horcrux.svg.SvgView"
        private val REACT_NATIVE_SVG_TEXT = setOf("com.horcrux.svg.TextView", "com.horcrux.svg.TSpanView", "com.horcrux.svg.TextPathView")

        // Pre-walk re-arm attempts per capture: a screen that redraws during every attempt
        // discards this tick and retries at the next scheduled snapshot.
        private const val MAX_BASELINE_ARM_ATTEMPTS: Int = 3

        // Compose internals, matched by name in textSemantics(). Kept by consumer-rules.pro.
        private const val NODE_COORDINATOR: String = "androidx.compose.ui.node.NodeCoordinator"
        private const val DELEGATING_NODE: String = "androidx.compose.ui.node.DelegatingNode"
    }
}
