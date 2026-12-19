// The Expo module `@plovent/react-native` finds at `globalThis.expo.modules.PloventReplay`, as on iOS. It only
// captures: the client decides when, and sends what it is given.

package com.plovent.replay

import com.plovent.replay.internal.MainHandler
import com.plovent.replay.internal.PloventLog
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

class PloventReplayOptions : Record {
    @Field val maskAllTextInputs: Boolean = true

    @Field val maskAllImages: Boolean = true

    // Read on iOS only: an Android app's views are all its own process's.
    @Field val maskAllSandboxedViews: Boolean = true

    @Field val captureTouches: Boolean = true

    /** Milliseconds between captures at most. */
    @Field val throttleDelayMs: Double = 1000.0

    /** Upload pixels as a share of the screen's; unset uploads at one pixel a density-independent pixel. */
    @Field val screenshotScale: Double? = null

    @Field val debug: Boolean = false
}

class PloventReplayModule : Module() {
    private val mainHandler = MainHandler()

    // Made on the JavaScript thread when the module is, used on main.
    @Volatile
    private var capture: PloventReplayCapture? = null

    override fun definition() =
        ModuleDefinition {
            Name("PloventReplay")

            /** What the client checks before it uses the module: a client that knows another protocol leaves it alone. */
            Constant("protocol") { 1 }

            Events("onRecords")

            OnCreate {
                val context = appContext.reactContext?.applicationContext ?: return@OnCreate
                capture =
                    PloventReplayCapture(context).also { capture ->
                        capture.onRecords = { records -> sendEvent("onRecords", mapOf("records" to records)) }
                    }
            }

            Function("start") { options: PloventReplayOptions ->
                PloventLog.isEnabled = options.debug
                val settings =
                    PloventReplayCapture.Options(
                        maskAllTextInputs = options.maskAllTextInputs,
                        maskAllImages = options.maskAllImages,
                        captureTouches = options.captureTouches,
                        throttleDelayMs = options.throttleDelayMs.toLong(),
                        screenshotScale = options.screenshotScale?.toFloat(),
                    )
                onMain { it.start(settings) }
            }

            Function("stop") {
                onMain { it.stop() }
            }

            Function("newSession") {
                capture?.newSession()
            }

            Function("setScreenName") { name: String? ->
                capture?.setScreenName(name)
            }

            OnDestroy {
                val capture = capture ?: return@OnDestroy
                this@PloventReplayModule.capture = null
                mainHandler.handler.post { capture.destroy() }
            }
        }

    private fun onMain(block: (PloventReplayCapture) -> Unit) {
        mainHandler.handler.post {
            try {
                capture?.let(block)
            } catch (e: Throwable) {
                PloventLog.log("Session Replay failed: $e.")
            }
        }
    }
}
