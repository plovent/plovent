// Ported from posthog-android 4.4.0 (MIT, (c) PostHog Inc.):
// posthog-android/src/main/java/com/posthog/android/internal/PostHogAndroidUtils.kt, MainHandler.kt and
// ComposeConstants.kt, the parts session replay uses.
// Changed for Plovent: one file; a log of its own in place of the SDK's logger, and the clock read
// directly in place of its date provider; a frame's base64 written without line breaks.

package com.plovent.replay.internal

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Point
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Base64OutputStream
import android.util.DisplayMetrics
import android.util.Log
import android.view.WindowManager
import java.io.ByteArrayOutputStream

internal const val ANDROID_COMPOSE_VIEW_CLASS_NAME: String = "androidx.compose.ui.platform.AndroidComposeView"

internal class MainHandler(
    val mainLooper: Looper = Looper.getMainLooper(),
) {
    val handler: Handler = Handler(mainLooper)
}

/** What posthog-android reads from its date provider: the wall clock and the monotonic one. */
internal object Clock {
    fun currentTimeMillis(): Long = System.currentTimeMillis()

    fun nanoTime(): Long = System.nanoTime()
}

/** Logs to Logcat while the client's `debug` is on. */
internal object PloventLog {
    @Volatile
    var isEnabled: Boolean = false

    fun log(message: String) {
        if (isEnabled) Log.d("PloventReplay", message)
    }
}

internal class ScreenSize(
    val width: Int,
    val height: Int,
    val density: Float,
)

internal fun Context.displayMetrics(): DisplayMetrics = resources.displayMetrics

private fun Context.windowManager(): WindowManager? = getSystemService(Context.WINDOW_SERVICE) as? WindowManager

internal fun Int.densityValue(density: Float): Int = (this / density).toInt()

@Suppress("DEPRECATION")
internal fun Context.screenSize(): ScreenSize? {
    val windowManager = windowManager() ?: return null
    val density = displayMetrics().density
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        val bounds = windowManager.currentWindowMetrics.bounds
        ScreenSize(
            width = (bounds.right - bounds.left).densityValue(density),
            height = (bounds.bottom - bounds.top).densityValue(density),
            density = density,
        )
    } else {
        val size = Point()
        windowManager.defaultDisplay.getSize(size)
        ScreenSize(width = size.x.densityValue(density), height = size.y.densityValue(density), density = density)
    }
}

internal fun Bitmap.isValid(): Boolean = !isRecycled && width > 0 && height > 0

@Suppress("DEPRECATION")
private fun webpLossyFormat(): Bitmap.CompressFormat =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) Bitmap.CompressFormat.WEBP_LOSSY else Bitmap.CompressFormat.WEBP

// Sizing this from allocationByteCount reserves a second uncompressed frame, about 10 MB on a
// 1080x2400 screen, on every capture. A lossy frame of a UI needs well under a sixteenth of a byte
// per pixel, and Base64 adds a third on top.
private fun Bitmap.base64BufferSize(): Int =
    (width.toLong() * height.toLong() / 12)
        .coerceAtLeast(4L * 1024)
        .toInt()

/** A data URL of the bitmap as lossy WebP, as posthog-ios and posthog-android send a screenshot. */
internal fun Bitmap.webpBase64(quality: Int = 30): String? {
    if (!isValid()) return null
    ByteArrayOutputStream(base64BufferSize()).use { out ->
        out.write("data:image/webp;base64,".toByteArray(Charsets.US_ASCII))
        Base64OutputStream(out, Base64.NO_WRAP or Base64.NO_CLOSE).use {
            compress(webpLossyFormat(), quality, it)
        }
        return out.toString("US-ASCII")
    }
}
