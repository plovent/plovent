//
//  PloventReplayModule.swift
//
//  The Expo module `@plovent/react-native` finds at `globalThis.expo.modules.PloventReplay`. It only captures:
//  the client decides when, and sends what it is given.
//

import ExpoModulesCore

struct PloventReplayOptions: Record {
    @Field var maskAllTextInputs: Bool = true
    @Field var maskAllImages: Bool = true
    @Field var maskAllSandboxedViews: Bool = true
    @Field var captureTouches: Bool = true
    /// Milliseconds between captures at most.
    @Field var throttleDelayMs: Double = 1000
    /// Upload pixels per point as a share of the screen's; unset uploads at one pixel per point.
    @Field var screenshotScale: Double?
    @Field var debug: Bool = false
}

public class PloventReplayModule: Module {
    /// Read from the JavaScript thread and main: made with the module, never replaced.
    private let capture = PloventReplayCapture()

    public func definition() -> ModuleDefinition {
        Name("PloventReplay")

        /// What the client checks before it uses the module: a client that knows another protocol leaves it alone.
        Constant("protocol") { 1 }

        Events("onRecords")

        OnCreate { [weak self] in
            self?.capture.onRecords = { [weak self] records in
                self?.sendEvent("onRecords", ["records": records])
            }
        }

        Function("start") { (options: PloventReplayOptions) in
            PloventLogSettings.isEnabled = options.debug
            var settings = PloventReplayCapture.Options()
            settings.maskAllTextInputs = options.maskAllTextInputs
            settings.maskAllImages = options.maskAllImages
            settings.maskAllSandboxedViews = options.maskAllSandboxedViews
            settings.captureTouches = options.captureTouches
            settings.throttleDelay = options.throttleDelayMs / 1000
            settings.screenshotScale = options.screenshotScale.map { CGFloat($0) }
            DispatchQueue.main.async { [capture] in
                capture.start(options: settings)
            }
        }

        Function("stop") {
            DispatchQueue.main.async { [capture] in
                capture.stop()
            }
        }

        Function("newSession") {
            self.capture.newSession()
        }

        Function("setScreenName") { (name: String?) in
            self.capture.setScreenName(name)
        }

        OnDestroy {
            DispatchQueue.main.async { [capture] in
                capture.stop()
            }
        }
    }
}
