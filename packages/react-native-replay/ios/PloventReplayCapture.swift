//
//  PloventReplayCapture.swift
//
//  Ported from posthog-ios 4.5.10 (MIT, (c) PostHog Inc.), PostHog/Replay/PostHogReplayIntegration.swift:
//  its standard capture path. A frame is a masked screenshot of the key window, and of the windows under
//  it when it sits above the app's own (React Native's alert), taken once the masks have held still for
//  one settle window, at most once per throttle interval, less often while the screen stays the same.
//
//  Changed for Plovent:
//  - It only captures. The JavaScript client decides when to record (remote config, sampling, linked
//    flags, triggers, minimum duration, consent) and sends what it is given, so none of posthog-ios's
//    remote config, sampling, triggers, queue, plugins or crash-report mirror is here.
//  - Records go to `onRecords` as posthog-ios puts them in `$snapshot_data`; the client stamps the
//    session. `newSession()` makes the next frame open with its meta event, as a session change does.
//  - The meta event's `href` is the screen the client last named (`screenName`), not a controller type.
//  - No GPU mirror capture: only the `.standard` method, posthog-ios's default.
//  - No `postHogMask()` registry or portals: React Native marks views by accessibility tokens.
//

#if os(iOS)
    import Foundation
    import UIKit
    import WebKit

    final class PloventReplayCapture {
        struct Options: Equatable {
            var maskAllTextInputs = true
            var maskAllImages = true
            var maskAllSandboxedViews = true
            var captureTouches = true
            /// Seconds between captures at most.
            var throttleDelay: TimeInterval = 1
            /// Upload pixels per point as a share of the screen's, 0.1 to 1; nil uploads at one pixel per point.
            var screenshotScale: CGFloat?

            func screenshotPixelScale(nativeScale: CGFloat) -> CGFloat {
                screenshotScale.map { nativeScale * min(max($0, 0.1), 1) } ?? 1
            }
        }

        /// Called on `dispatchQueue` with records as posthog-ios sends them in `$snapshot_data`.
        var onRecords: (([[String: Any]]) -> Void)?

        static let dispatchQueue = DispatchQueue(label: "com.plovent.replay", target: .global(qos: .utility))

        /// Main thread only: read by the mask walk.
        private var options = Options()

        private let stateLock = NSLock()
        /// Guarded by `stateLock`.
        private var recording = false
        /// Guarded by `stateLock`: bumped whenever masking changes, so a frame collected under the old rules is dropped.
        private var maskingGeneration = 0
        /// Guarded by `stateLock`: bumped by `newSession()`.
        private var sessionEpoch = 0
        /// Guarded by `stateLock`.
        private var currentScreenName: String?

        private let windowViewsLock = NSLock()
        private let windowViews = NSMapTable<UIWindow, ViewTreeSnapshotStatus>.weakToStrongObjects()
        /// Confined to dispatchQueue.
        private weak var lastSentSnapshotStatus: ViewTreeSnapshotStatus?

        private var applicationEventToken: RegistrationToken?
        private var applicationForegroundedToken: RegistrationToken?
        private var captureOpportunityToken: RegistrationToken?
        private var frameAlignedStarter: PloventFrameAlignedStarter?
        private let captureBackoff = PloventReplayCaptureBackoff()
        /// Touches that began inside an explicit mask. Main thread only.
        private var suppressedTouches = Set<ObjectIdentifier>()

        private let screenshotRenderLock = NSLock()
        private var isScreenshotRenderInFlight = false
        /// Main thread only. Motion frames skip until this `CACurrentMediaTime()`, see `presentationTreePauseFactor`.
        private var presentationTreeResumeTime: CFTimeInterval = 0
        /// Main thread only. Each window's occluders at the last settled capture, see `settledMasks(since:in:)`.
        var lastSettledOccluders: [ObjectIdentifier: [SettledOccluder]] = [:]

        /// `AsyncImage` and `Image`
        private static let swiftUIImageLayerTypes = [
            "SwiftUI.ImageLayer",
        ].compactMap(NSClassFromString)

        /// `Text`, `Button`, `TextEditor` views
        private static let swiftUITextBasedViewTypes = (iOS26OnlyClassNames([
            "_TtC7SwiftUIP33_863CCF9D49B535DAEB1C7D61BEE53B5914CGDrawingLayer", // Text, Button
        ]) + [
            "SwiftUI.CGDrawingView", // Text, Button
            "SwiftUI.TextEditorTextView", // TextEditor
            "SwiftUI.VerticalTextView", // TextField, vertical axis
        ]).compactMap(NSClassFromString)

        private let swiftUIGenericTypes = [
            "_TtC7SwiftUIP33_A34643117F00277B93DEBAB70EC0697122_UIShapeHitTestingView",
        ].compactMap(NSClassFromString)

        private let reactNativeTextView: AnyClass? = NSClassFromString("RCTTextView")
        private let reactNativeImageView: AnyClass? = NSClassFromString("RCTImageView")
        // React Native New Architecture (Fabric) renders text and images with these component views
        // instead of RCTTextView/RCTImageView; react-native-svg draws its node hierarchy into RNSVGSvgView
        private let reactNativeParagraphView: AnyClass? = NSClassFromString("RCTParagraphComponentView")
        private let reactNativeImageComponentView: AnyClass? = NSClassFromString("RCTImageComponentView")
        private let reactNativeSvgView: AnyClass? = NSClassFromString("RNSVGSvgView")
        private let reactNativeSvgRenderableView: AnyClass? = NSClassFromString("RNSVGRenderable")
        private let reactNativeSvgGroupView: AnyClass? = NSClassFromString("RNSVGGroup")
        private let reactNativeSvgTextView: AnyClass? = NSClassFromString("RNSVGText")
        // These are usually views that don't belong to the current process and are most likely sensitive
        private let systemSandboxedView: AnyClass? = NSClassFromString("_UIRemoteView")

        // These layer types should be safe to ignore while masking
        private let swiftUISafeLayerTypes: [AnyClass] = [
            "_TtC7SwiftUIP33_E19F490D25D5E0EC8A24903AF958E34115ColorShapeLayer", // Solid-color filled shapes (Circle, Rectangle, SF Symbols etc.)
            "SwiftUI.GradientLayer", // Views like LinearGradient, RadialGradient, or AngularGradient
        ].compactMap(NSClassFromString)

        private let maskWalkClassKindCache = PloventMaskWalkClassKindCache()

        /// After a presentation-tree render, motion frames skip for this many times its duration, so the CPU renderer
        /// holds at most 1/20 of the main thread. A 10ms render pauses it for less than the default throttle; a 2s
        /// render on a heavy screen pauses it for about 40s. Settled frames still capture with drawHierarchy meanwhile.
        static let presentationTreePauseFactor: CFTimeInterval = 19

        var isRecording: Bool {
            stateLock.withLock { recording }
        }

        private var currentMaskingGeneration: Int {
            stateLock.withLock { maskingGeneration }
        }

        // MARK: - Start and stop

        /// Main thread. Starts capturing, or applies new options to a capture already running.
        func start(options newOptions: Options) {
            let changed = newOptions != options
            options = newOptions
            let wasRecording = stateLock.withLock {
                if changed { maskingGeneration += 1 }
                let was = recording
                recording = true
                return was
            }
            if wasRecording {
                if changed {
                    // The throttle may have changed.
                    stopCaptureScheduler()
                    startCaptureScheduler()
                }
                return
            }

            startCaptureScheduler()
            // Before dispatch, so a touch handler can't hide a masked view ahead of the mask check
            applicationEventToken = ApplicationEventPublisher.shared.onApplicationEventWillDispatch.subscribe { [weak self] event, date in
                self?.captureBackoff.wake()
                self?.handleApplicationEvent(event: event, date: date)
            }
            applicationForegroundedToken = AppLifecyclePublisher.shared.onDidBecomeActive.subscribe { [weak self] in
                // The screen has almost certainly changed while the app was away, so the first frame
                // back must not wait out an idle interval accrued before backgrounding.
                self?.captureBackoff.wake()
            }
            ploventLog("Session replay capture started.")
        }

        /// Main thread. Frames already being encoded are dropped.
        func stop() {
            let wasRecording = stateLock.withLock {
                let was = recording
                recording = false
                return was
            }
            guard wasRecording else { return }
            stopCaptureScheduler()
            applicationEventToken = nil
            applicationForegroundedToken = nil
            suppressedTouches.removeAll()
            ploventLog("Session replay capture stopped.")
        }

        /// Any thread. The next frame opens a new session: its meta event first, and a full frame even if the screen
        /// is unchanged.
        func newSession() {
            stateLock.withLock { sessionEpoch += 1 }
            captureBackoff.wake()
        }

        /// Any thread. The screen the meta event names, from the next frame on.
        func setScreenName(_ name: String?) {
            stateLock.withLock { currentScreenName = name?.isEmpty == false ? name : nil }
            captureBackoff.wake()
        }

        private func emit(_ records: [[String: Any]]) {
            guard !records.isEmpty, isRecording else { return }
            onRecords?(records)
        }

        // MARK: - Touches

        func handleApplicationEvent(event: UIEvent, date: Date) {
            guard options.captureTouches, isRecording, event.type == .touches else {
                return
            }

            guard let window = UIApplication.getCurrentWindow(), let touches = event.touches(for: window) else {
                return
            }

            // capture necessary touch information on the main thread before performing any asynchronous operations
            // - this ensures that UITouch associated objects like UIView, UIWindow, or [UIGestureRecognizer] are still valid.
            // - these objects may be released or erased by the system if accessed asynchronously, resulting in invalid/zeroed-out touch coordinates
            // A layered frame is drawn in its base window's space, so its touches are too.
            let recorded = touches.compactMap { recordableTouch($0, in: window) }
            guard !recorded.isEmpty else { return }
            let space = Self.screenshotLayers(for: window).first ?? window
            let touchInfo = recorded.map {
                (phase: $0.phase, location: window.convert($0.location, to: space))
            }

            Self.dispatchQueue.async { [weak self] in
                var records: [[String: Any]] = []
                for touch in touchInfo {
                    let type = touch.phase == .began ? 7 : 9

                    // we keep a failsafe here just in case, but this will likely never be triggered
                    guard touch.location != .zero else {
                        continue
                    }

                    let posX = touch.location.x.toInt() ?? 0
                    let posY = touch.location.y.toInt() ?? 0

                    // if the id is 0, BE transformer will set it to the virtual bodyId
                    let touchData: [String: Any] = ["id": 0, "pointerType": 2, "source": 2, "type": type, "x": posX, "y": posY]
                    records.append(["type": 3, "data": touchData, "timestamp": date.toMillis()])
                }
                self?.emit(records)
            }
        }

        func unmaskedTouch(_ touch: UITouch, in window: UIWindow) -> (phase: UITouch.Phase, location: CGPoint)? {
            // Presentation-layer reads can trap on camera windows, and no frames are captured there.
            if window.hasCameraForReplay() || window.hasUnreadablePresentationForReplay() {
                return nil
            }
            let location = touch.location(in: window)
            return isInsideExplicitMask(location, in: window) ? nil : (phase: touch.phase, location: location)
        }

        /// Nil for other phases and for touches in an explicit mask. A touch that began masked stays dropped
        /// through its end, because a handler of its start may have removed or hidden the masked view.
        private func recordableTouch(_ touch: UITouch, in window: UIWindow) -> (phase: UITouch.Phase, location: CGPoint)? {
            let id = ObjectIdentifier(touch)
            switch touch.phase {
            case .began:
                guard let recordable = unmaskedTouch(touch, in: window) else {
                    suppressedTouches.insert(id)
                    return nil
                }
                suppressedTouches.remove(id)
                return recordable
            case .ended:
                if suppressedTouches.remove(id) != nil {
                    return nil
                }
                return unmaskedTouch(touch, in: window)
            case .cancelled:
                suppressedTouches.remove(id)
                return nil
            default:
                return nil
            }
        }

        /// Whether `point` lands on a `ph-no-capture` view. Masking heuristics such as `maskAllTextInputs` don't
        /// count, so taps on text fields are still recorded.
        private func isInsideExplicitMask(_ point: CGPoint, in window: UIWindow) -> Bool {
            guard let cover = PloventPresentationCover.frontmostFullWindowCover(in: window) else {
                return noCaptureViewExists(in: window, at: point, of: window, ancestorAnimating: false)
            }
            let ancestors = ancestorsTopDown(of: cover, in: window)
            if let decision = coverAncestorMaskDecision(ancestors) {
                return decision
            }
            return noCaptureViewExists(in: cover, at: point, of: window, ancestorAnimating: ancestors.contains(where: \.hasRunningAnimation))
        }

        /// The frame masker draws masks at the presentation rect, so an animating view also
        /// matches where it is drawn.
        private func noCaptureViewExists(in view: UIView, at windowPoint: CGPoint, of window: UIWindow, ancestorAnimating: Bool) -> Bool {
            let animating = ancestorAnimating || view.hasRunningAnimation
            let point = window.convert(windowPoint, to: view)
            guard view.bounds.contains(point) || (animating && view.toPresentationRect(window).contains(windowPoint)),
                  !view.isNoMask()
            else {
                return false
            }
            if view.isNoCapture() {
                return true
            }
            return view.subviews.contains { subview in
                subview.isVisibleForMasking()
                    && noCaptureViewExists(in: subview, at: windowPoint, of: window, ancestorAnimating: animating)
            }
        }

        /// The frame masker's subtree rules for the views above the cover, read top down so a
        /// `ph-no-mask` above a `ph-no-capture` ancestor wins. Nil when neither decides.
        private func coverAncestorMaskDecision(_ ancestors: [UIView]) -> Bool? {
            for ancestor in ancestors {
                if ancestor.isNoMask() {
                    return false
                }
                if ancestor.isNoCapture() {
                    return true
                }
            }
            return nil
        }

        // MARK: - Records

        /// `wireframes` are one screen's window layers, bottom first. `window` is the bottom one: the meta event and the
        /// unchanged-frame check belong to it.
        func captureSnapshot(
            _ wireframes: [RRScreenshotFrame],
            window: UIWindow,
            windowSize: CGSize,
            timestampDate: Date
        ) {
            let timestamp = timestampDate.toMillis()

            // Queued frames share this status; its fields are confined to dispatchQueue.
            let snapshotStatus = windowViewsLock.withLock {
                if let status = windowViews.object(forKey: window) {
                    return status
                }
                let status = ViewTreeSnapshotStatus()
                windowViews.setObject(status, forKey: window)
                return status
            }

            // Layers are stamped one by one, so a mask option can change between them.
            let frameGenerations = wireframes.map(\.maskingGeneration)
            guard !frameGenerations.isEmpty else {
                return
            }
            let (epoch, screenName) = stateLock.withLock { (sessionEpoch, currentScreenName) }

            Self.dispatchQueue.async { [weak self] in
                guard let self else { return }
                func maskChangedSinceCollection() -> Bool {
                    let current = currentMaskingGeneration
                    return frameGenerations.contains { $0 != current }
                }

                // Masking changed after a layer was collected, so it may show content the
                // options now mask (fail closed).
                if maskChangedSinceCollection() {
                    ploventLog("Skipping snapshot: masking changed after it was collected")
                    return
                }

                guard isRecording else {
                    return
                }

                // A session opens with its own meta event, whatever this window sent in the previous one.
                if snapshotStatus.sessionEpoch != epoch {
                    snapshotStatus.sessionEpoch = epoch
                    snapshotStatus.sentMetaEvent = false
                    snapshotStatus.metaEventScreenName = nil
                    snapshotStatus.lastImageHash = nil
                }

                let wireframeDicts = autoreleasepool { wireframes.map { $0.toDict() } }
                for wireframe in wireframes {
                    wireframe.image = nil
                    wireframe.maskableWidgets = nil
                }

                // Masking failed, so the only image left is the raw screenshot. Drop the
                // frame instead of sending content the options mask (fail closed).
                if wireframes.contains(where: \.maskRenderFailed) {
                    ploventLog("Skipping snapshot: the masked screenshot could not be rendered")
                    return
                }
                if wireframes.count > 1, !Self.canComposeLayers(wireframeDicts) {
                    ploventLog("Skipping snapshot: a window layer could not be encoded")
                    return
                }

                var records: [[String: Any]] = []
                let width = windowSize.width.toInt() ?? 0
                let height = windowSize.height.toInt() ?? 0
                // Re-send the meta event when the screen changes too, so its `href` follows navigation
                // on a window that keeps its size. A frame without a screen name keeps the last one.
                let screenNameChanged = screenName != nil && screenName != snapshotStatus.metaEventScreenName
                if !snapshotStatus.sentMetaEvent || snapshotStatus.metaEventSize != CGSize(width: width, height: height) || screenNameChanged {
                    var data: [String: Any] = ["width": width, "height": height]
                    if let screenName {
                        data["href"] = screenName
                        snapshotStatus.metaEventScreenName = screenName
                    }
                    records.append(["type": 4, "data": data, "timestamp": timestamp])
                    snapshotStatus.sentMetaEvent = true
                    snapshotStatus.metaEventSize = CGSize(width: width, height: height)
                }

                // Re-arm the hash when another window sent the last frame, since the replay is showing that window
                // and not this one's stored hash.
                if lastSentSnapshotStatus !== snapshotStatus {
                    snapshotStatus.lastImageHash = nil
                }
                let verdict = Self.frameVerdict(
                    wireframeDicts: wireframeDicts,
                    lastImageHash: snapshotStatus.lastImageHash,
                    hasPendingSnapshotData: !records.isEmpty
                )
                if verdict.unchanged {
                    captureBackoff.noteFrame(unchanged: true)
                    return
                }
                snapshotStatus.lastImageHash = verdict.hash
                lastSentSnapshotStatus = snapshotStatus
                captureBackoff.noteFrame(unchanged: false)

                let initialOffset = ["top": 0, "left": 0]
                let data: [String: Any] = ["initialOffset": initialOffset, "wireframes": wireframeDicts as [Any]]
                records.append(["type": 2, "data": data, "timestamp": timestamp])

                // The render above takes a while, so check again right before sending.
                if maskChangedSinceCollection() {
                    ploventLog("Skipping snapshot: masking changed after it was collected")
                    return
                }
                emit(records)
            }
        }

        static func shouldSkipUnchangedScreenshot(imageHash: Int?, lastImageHash: Int?, hasPendingSnapshotData: Bool) -> Bool {
            guard let imageHash, !hasPendingSnapshotData else { return false }
            return imageHash == lastImageHash
        }

        /// - Parameter maskingGeneration: read before the frame's mask options, so an option that changes in between drops the frame.
        private func createBasicWireframe(_ view: UIView, maskingGeneration: Int) -> RRScreenshotFrame {
            let wireframe = RRScreenshotFrame()
            wireframe.maskingGeneration = maskingGeneration

            // since FE will render each node of the wireframe with position: fixed
            // we need to convert bounds to global screen coordinates
            // otherwise each view of depth > 1 will likely have an origin of 0,0 (which is the local origin)
            let frame = view.toAbsoluteRect(view.window)

            wireframe.id = view.hash
            wireframe.posX = frame.origin.x.toInt() ?? 0
            wireframe.posY = frame.origin.y.toInt() ?? 0
            wireframe.width = frame.size.width.toInt() ?? 0
            wireframe.height = frame.size.height.toInt() ?? 0

            return wireframe
        }

        // MARK: - The mask walk

        private var maskAllTextInputs: Bool {
            options.maskAllTextInputs
        }

        private var maskAllImages: Bool {
            options.maskAllImages
        }

        private func reactNativeSvgContent(in view: UIView) -> (hasText: Bool, hasGraphic: Bool) {
            var hasText = false
            var hasGraphic = false

            for subview in view.subviews {
                if let reactNativeSvgTextView, subview.isKind(of: reactNativeSvgTextView) {
                    hasText = true
                    continue
                }

                if let reactNativeSvgRenderableView, subview.isKind(of: reactNativeSvgRenderableView) {
                    let isGroup = reactNativeSvgGroupView.map { subview.isKind(of: $0) } ?? false
                    if !isGroup {
                        hasGraphic = true
                    }
                }

                let nestedContent = reactNativeSvgContent(in: subview)
                hasText = hasText || nestedContent.hasText
                hasGraphic = hasGraphic || nestedContent.hasGraphic
            }

            return (hasText, hasGraphic)
        }

        private func findMaskableWidgets(_ view: UIView, _ window: UIWindow, _ maskableWidgets: inout [MaskedRegion], _ maskChildren: Bool) {
            // One read of the accessibility identifier and label answers both.
            let marks = view.noMaskAndNoCapture()
            // Checked first so an explicit unmask wins over the sensitive-type early-returns below.
            if marks.noMask {
                // Secure-entry fields stay masked even under an explicit unmask.
                findSecureTextEntries(view, window, &maskableWidgets)
                return
            }

            let kinds = maskWalkClassKindCache.kinds(of: view, compute: maskWalkClassKinds(computedFor:))

            if kinds.contains(.textView), let textView = view as? UITextView { // TextEditor, SwiftUI.TextEditorTextView, SwiftUI.UIKitTextView
                if isTextViewSensitive(textView, noCapture: marks.noCapture) {
                    maskableWidgets.append(.init(view, in: window))
                    // an unclipped subview can draw outside the text view's mask
                    findMaskableWidgets(inSubviewsOf: view, window, &maskableWidgets, maskChildren || marks.noCapture)
                    return
                }
            }

            /// SwiftUI: `TextField`, `SecureField` will land here
            if kinds.contains(.textField), let textField = view as? UITextField {
                if isTextFieldSensitive(textField, noCapture: marks.noCapture) {
                    maskableWidgets.append(.init(view, in: window))
                    // an unclipped subview can draw outside the text field's mask
                    findMaskableWidgets(inSubviewsOf: view, window, &maskableWidgets, maskChildren || marks.noCapture)
                    return
                }
            }

            if kinds.contains(.reactNativeText), maskAllTextInputs {
                maskableWidgets.append(.init(view, in: window))
                return
            }

            if kinds.contains(.reactNativeParagraph), maskAllTextInputs {
                maskableWidgets.append(.init(view, in: window))
                return
            }

            /// SwiftUI: Some control images like the ones in `Picker` view may land here
            if kinds.contains(.imageView), let image = view as? UIImageView {
                if isImageViewSensitive(image, noCapture: marks.noCapture) || showsReplacedImage(image, noCapture: marks.noCapture) {
                    maskableWidgets.append(.init(view, in: window))
                    // subviews can draw outside the image view's bounds, so its mask may not cover them
                    findMaskableWidgets(inSubviewsOf: view, window, &maskableWidgets, maskChildren || marks.noCapture)
                    return
                }
            }

            if kinds.contains(.reactNativeImage), maskAllImages {
                maskableWidgets.append(.init(view, in: window))
                return
            }

            if kinds.contains(.reactNativeImageComponent), maskAllImages {
                maskableWidgets.append(.init(view, in: window))
                return
            }

            if kinds.contains(.reactNativeSvg) {
                let content = reactNativeSvgContent(in: view)
                let shouldMaskText = content.hasText && maskAllTextInputs
                let shouldMaskGraphics = content.hasGraphic && maskAllImages
                if shouldMaskText || shouldMaskGraphics {
                    // SVG nodes share a drawing surface, so mask the root when enabled content is present.
                    maskableWidgets.append(.init(view, in: window))
                    return
                }
            }

            if kinds.contains(.label), let label = view as? UILabel { // Text, this code might never be reachable in SwiftUI, see swiftUIImageTypes instead
                if isLabelSensitive(label, noCapture: marks.noCapture) {
                    maskableWidgets.append(.init(view, in: window))
                    // an unclipped subview can draw outside the label's mask
                    findMaskableWidgets(inSubviewsOf: view, window, &maskableWidgets, maskChildren || marks.noCapture)
                    return
                }
            }

            if kinds.contains(.webView) { // Link, this code might never be reachable in SwiftUI, see swiftUIImageTypes instead
                // since we cannot mask the webview content, if masking texts or images are enabled
                // we mask the whole webview as well
                if isAnyInputSensitive(noCapture: marks.noCapture) {
                    maskableWidgets.append(.init(view, in: window))
                    return
                }
            }

            // Compose Multiplatform draws text fields, text and images into one surface with no UIKit
            // view per element, so like a web view, mask the whole of it
            if kinds.contains(.composeMultiplatform), isAnyInputSensitive(noCapture: marks.noCapture) {
                maskableWidgets.append(.init(view, in: window))
                // an unclipped subview, such as a UIKit interop view, can draw outside the view's mask
                findMaskableWidgets(inSubviewsOf: view, window, &maskableWidgets, maskChildren || marks.noCapture)
                return
            }

            /// SwiftUI: `SwiftUI.UIKitIconPreferringButton` and other subclasses will land here
            if kinds.contains(.button), let button = view as? UIButton {
                if isButtonSensitive(button, noCapture: marks.noCapture) {
                    maskableWidgets.append(.init(view, in: window))
                    // title and image insets can lay the button's subviews out past its bounds
                    findMaskableWidgets(inSubviewsOf: view, window, &maskableWidgets, maskChildren || marks.noCapture)
                    return
                }
            }

            /// SwiftUI: `Toggle` (no text, labels are just rendered to Text (swiftUIImageTypes))
            if kinds.contains(.uiSwitch), let theSwitch = view as? UISwitch {
                if isSwitchSensitive(theSwitch, noCapture: marks.noCapture) {
                    maskableWidgets.append(.init(view, in: window))
                    return
                }
            }

            // detect any views that don't belong to the current process (likely system views)
            if kinds.contains(.sandboxed), options.maskAllSandboxedViews {
                maskableWidgets.append(.init(view, in: window))
                return
            }

            // if its a generic type and has subviews, subviews have to be checked first
            let hasSubViews = !kinds.isDisjoint(with: .readsSubviews) && !view.subviews.isEmpty

            /// SwiftUI: `Picker` with .pickerStyle(.wheel) will land here
            if kinds.contains(.picker), let picker = view as? UIPickerView {
                if isTextInputSensitive(noCapture: marks.noCapture), !hasSubViews {
                    maskableWidgets.append(.init(picker, in: window))
                    return
                }
            }

            /// SwiftUI: Text based views like `Text`, `Button`, `TextEditor`
            if kinds.contains(.swiftUITextBased) {
                if isTextInputSensitive(noCapture: marks.noCapture), !hasSubViews {
                    maskableWidgets.append(.init(view, in: window))
                    return
                }
            }

            /// SwiftUI: Image based views like `Image`, `AsyncImage`. (Note: We check the layer type here)
            if kinds.contains(.swiftUIImageLayer) {
                if isSwiftUIImageSensitive(noCapture: marks.noCapture), !hasSubViews {
                    maskableWidgets.append(.init(view, in: window))
                    return
                }
            }

            /// SwiftUI: `.drawingGroup()` and `Canvas` content (up to iOS 18)
            if kinds.contains(.swiftUIFlattened), maskFlattenedContent(view, noCapture: marks.noCapture, window, &maskableWidgets) { return }

            // SwiftUI iOS 26 (new SwiftUI rendering engine in Xcode 26)
            //
            // Note: prior to iOS 26, primitive views like Text, Image, Button were drawn
            // inside a host view (subclass of UIView), however starting iOS 26 this seems
            // to no longer be the case and all SwiftUI primitives seem to be somehow drawn
            // without an underlying UIView host view (but as sublayers of other parent views).
            //
            // I could not find a consistent pattern to limit this layer search approach,
            // so for iOS 26 we'll need to iterate over the view's sublayers as well to find maskable elements.
            if #available(iOS 26.0, *) {
                findMaskableLayers(view.layer, view, noCapture: marks.noCapture, window, &maskableWidgets)
            }

            // this can be anything, so better to be conservative
            if kinds.contains(.swiftUIGenericUnsafeLayer) {
                if isTextInputSensitive(noCapture: marks.noCapture), !hasSubViews {
                    maskableWidgets.append(.init(view, in: window))
                    return
                }
            }

            // Masked whole, even when it fills the window, and so is every descendant: an
            // unclipped descendant can draw outside the view's rect.
            let maskDescendants = marks.noCapture || maskChildren
            if maskDescendants {
                maskableWidgets.append(.init(view, in: window))
            }

            findMaskableWidgets(inSubviewsOf: view, window, &maskableWidgets, maskDescendants)
        }

        private func findMaskableWidgets(inSubviewsOf view: UIView, _ window: UIWindow, _ maskableWidgets: inout [MaskedRegion],
                                         _ maskChildren: Bool)
        {
            for child in view.subviews {
                if !child.isVisibleForMasking() {
                    continue
                }

                findMaskableWidgets(child, window, &maskableWidgets, maskChildren)
            }
        }

        private func findSecureTextEntries(_ view: UIView, _ window: UIWindow, _ maskableWidgets: inout [MaskedRegion]) {
            if (view as? UITextInputTraits)?.isSecureTextEntry == true {
                maskableWidgets.append(.init(view, in: window))
                return
            }

            for child in view.subviews where child.isVisibleForMasking() {
                findSecureTextEntries(child, window, &maskableWidgets)
            }
        }

        /// Recursively iterate through layer hierarchy to find maskable layers (iOS 26+)
        ///
        /// On iOS 26, SwiftUI primitives (Text, Image, Button) are rendered as CALayer sublayers
        /// of parent views rather than having their own backing UIView, so the text/image
        /// heuristics below inspect layers as well.
        @available(iOS 26.0, *)
        private func findMaskableLayers(_ layer: CALayer, _ view: UIView, noCapture: Bool, _ window: UIWindow, _ maskableWidgets: inout [MaskedRegion]) {
            layer.forEachSublayer { sublayer in
                // Skip backing layers for child UIViews. Those are visited when
                // findMaskableWidgets recurses into the child view, so traversing
                // them here would duplicate large layer subtrees on iOS 26.
                if let sublayerView = sublayer.delegate as? UIView, sublayerView !== view {
                    return
                }

                maskLayerIfSensitive(sublayer, noCapture: noCapture, window, &maskableWidgets)
                findMaskableLayers(sublayer, view, noCapture: noCapture, window, &maskableWidgets)
            }
        }

        @available(iOS 26.0, *)
        private func maskLayerIfSensitive(_ sublayer: CALayer, noCapture: Bool, _ window: UIWindow, _ maskableWidgets: inout [MaskedRegion]) {
            // Text-based layers
            if Self.swiftUITextBasedViewTypes.contains(where: sublayer.isKind(of:)) {
                if isTextInputSensitive(noCapture: noCapture) {
                    maskableWidgets.append(.init(sublayer, in: window))
                }
            }

            // Image layers
            if Self.swiftUIImageLayerTypes.contains(where: sublayer.isKind(of:)) {
                if isSwiftUIImageSensitive(noCapture: noCapture) {
                    maskableWidgets.append(.init(sublayer, in: window))
                }
            }

            // `.drawingGroup()` and `Canvas` layers
            maskFlattenedContent(sublayer, noCapture: noCapture, window, &maskableWidgets)
        }

        /// Runs the heuristic walk over what the screen still draws: the whole window, or only
        /// `cover` when one holds it. The views between the window and the cover keep the masking
        /// rules for their subtree, and the cover sits inside that subtree, so the walk starting
        /// below them replays those rules first.
        private func findMaskableWidgets(under cover: UIView?, in window: UIWindow, _ maskableWidgets: inout [MaskedRegion]) {
            guard let cover else {
                findMaskableWidgets(window, window, &maskableWidgets, false)
                return
            }

            // Top down, the order the walk would have met them in. Only the two rules that reach
            // a whole subtree are replayed: the sensitive-type checks describe an ancestor's own
            // pixels, and the cover hides those.
            var maskChildren = false
            for ancestor in ancestorsTopDown(of: cover, in: window) {
                // `ph-no-mask` drops every heuristic mask below it, the cover included,
                // except for secure-entry fields.
                if ancestor.isNoMask() {
                    findSecureTextEntries(cover, window, &maskableWidgets)
                    return
                }
                guard ancestor.isNoCapture() || maskChildren else {
                    continue
                }
                // Redacted as one rect, and the cover it holds is masked with its descendants.
                maskableWidgets.append(.init(ancestor, in: window))
                maskChildren = true
            }

            findMaskableWidgets(cover, window, &maskableWidgets, maskChildren)
        }

        /// The views from the window down to `cover`'s superview.
        private func ancestorsTopDown(of cover: UIView, in window: UIWindow) -> [UIView] {
            var ancestors: [UIView] = []
            var view = cover.superview
            while let current = view {
                ancestors.append(current)
                if current === window {
                    break
                }
                view = current.superview
            }
            return ancestors.reversed()
        }

        /// All regions to redact in `window`, from the hierarchy walk. Nil when the window can't be read safely
        /// (a camera, a presentation that raises): the caller must skip the frame rather than capture it under-masked.
        func collectMaskedRegions(in window: UIWindow) -> [MaskedRegion]? {
            CALayer.memoizingChains {
                walkMaskedRegions(in: window)
            }
        }

        private func walkMaskedRegions(in window: UIWindow) -> [MaskedRegion]? {
            guard !window.hasCameraForReplay() else {
                return nil
            }
            // Under an app-defined layer, masks come from the model, which runs ahead of what's drawn until Core
            // Animation commits, so commit first.
            if window.layer.containsAppDefinedLayer {
                CATransaction.flush()
            }
            guard !window.hasUnreadablePresentationForReplay() else {
                return nil
            }

            // A cover such as a full-screen modal leaves the screen it hides attached to the window, and rects from
            // that screen would be redacted over the cover's own pixels. Everything still on screen sits inside the
            // cover, so the walk reads from it rather than from the window.
            let cover = PloventPresentationCover.frontmostFullWindowCover(in: window)
            var maskableWidgets: [MaskedRegion] = []
            findMaskableWidgets(under: cover, in: window, &maskableWidgets)
            return maskableWidgets
        }

        func collectMaskableRects(in window: UIWindow) -> [CGRect]? {
            collectMaskedRegions(in: window)?.map(\.rect)
        }

        // MARK: - Sensitivity

        private func isAssetsImage(_ image: UIImage) -> Bool {
            // https://github.com/daydreamboy/lldb_scripts#9-pimage
            // do not mask if its an asset image, likely not PII anyway
            image.imageAsset?.value(forKey: "_containingBundle") != nil
        }

        private func isAnyInputSensitive(noCapture: Bool) -> Bool {
            isTextInputSensitive(noCapture: noCapture) || maskAllImages
        }

        private func isTextInputSensitive(noCapture: Bool) -> Bool {
            maskAllTextInputs || noCapture
        }

        private func isLabelSensitive(_ view: UILabel, noCapture: Bool) -> Bool {
            // Cleared text stays on screen until the label redraws, and a content transition keeps drawing it after.
            (isTextInputSensitive(noCapture: noCapture) && (hasText(view.text) || view.layer.needsDisplay() || view.layer.animatesContents(outside: [])))
                || hasSensitiveImageAttachment(view.attributedText)
        }

        private func isButtonSensitive(_ view: UIButton, noCapture: Bool) -> Bool {
            isTextInputSensitive(noCapture: noCapture) && hasText(view.titleLabel?.text)
        }

        private func isTextViewSensitive(_ view: UITextView, noCapture: Bool) -> Bool {
            // textStorage rather than attributedText, which copies the whole text.
            // A content transition keeps drawing cleared text, as for labels.
            // Sensitive types are masked even when empty: autofill can fill them before the frame renders.
            view.isSensitiveText()
                || (isTextInputSensitive(noCapture: noCapture) && (hasText(view.text) || view.layer.animatesContents(outside: [])))
                || hasSensitiveImageAttachment(view.textStorage)
        }

        private func isSwitchSensitive(_ view: UISwitch, noCapture: Bool) -> Bool {
            isTextInputSensitive(noCapture: noCapture) && hasText(view.title)
        }

        private func isTextFieldSensitive(_ view: UITextField, noCapture: Bool) -> Bool {
            // Masked even when empty: autofill can fill the field after the mask rects are measured but before the frame renders.
            isTextInputSensitive(noCapture: noCapture) || view.isSensitiveText()
        }

        /// Image attachments in text are drawn by the label or text view itself, with no image view to
        /// mask, so masking images masks text that holds one. Like image views, symbols and
        /// asset-catalog images stay visible; an attachment whose image can't be read is masked.
        private func hasSensitiveImageAttachment(_ text: NSAttributedString?) -> Bool {
            guard maskAllImages, let text, text.length > 0 else {
                return false
            }
            var found = false
            text.enumerateAttribute(.attachment, in: NSRange(location: 0, length: text.length)) { value, _, stop in
                guard let attachment = value as? NSTextAttachment else {
                    return
                }
                if let image = attachment.image, image.isSymbolImage || isAssetsImage(image) {
                    return
                }
                found = true
                stop.pointee = true
            }
            return found
        }

        private func isSwiftUILayerSafe(_ layer: CALayer) -> Bool {
            swiftUISafeLayerTypes.contains(where: { layer.isKind(of: $0) })
        }

        /// The class checks `findMaskableWidgets` makes of `view`, uncached.
        private func maskWalkClassKinds(computedFor view: UIView) -> PloventMaskWalkClassKinds {
            func isKind(of cls: AnyClass?) -> Bool {
                cls.map { view.isKind(of: $0) } ?? false
            }
            var kinds: PloventMaskWalkClassKinds = []
            if view is UITextView { kinds.insert(.textView) }
            if view is UITextField { kinds.insert(.textField) }
            if isKind(of: reactNativeTextView) { kinds.insert(.reactNativeText) }
            if isKind(of: reactNativeParagraphView) { kinds.insert(.reactNativeParagraph) }
            if view is UIImageView { kinds.insert(.imageView) }
            if isKind(of: reactNativeImageView) { kinds.insert(.reactNativeImage) }
            if isKind(of: reactNativeImageComponentView) { kinds.insert(.reactNativeImageComponent) }
            if isKind(of: reactNativeSvgView) { kinds.insert(.reactNativeSvg) }
            if view is UILabel { kinds.insert(.label) }
            if view is WKWebView { kinds.insert(.webView) }
            if Self.isComposeMultiplatformView(type(of: view)) { kinds.insert(.composeMultiplatform) }
            if view is UIButton { kinds.insert(.button) }
            if view is UISwitch { kinds.insert(.uiSwitch) }
            if isKind(of: systemSandboxedView) { kinds.insert(.sandboxed) }
            if view is UIPickerView { kinds.insert(.picker) }
            if Self.swiftUITextBasedViewTypes.contains(where: view.isKind(of:)) { kinds.insert(.swiftUITextBased) }
            if Self.swiftUIImageLayerTypes.contains(where: view.layer.isKind(of:)) { kinds.insert(.swiftUIImageLayer) }
            if Self.swiftUIFlattenedContentTypes.contains(where: view.isKind(of:)) { kinds.insert(.swiftUIFlattened) }
            if swiftUIGenericTypes.contains(where: { view.isKind(of: $0) }), !isSwiftUILayerSafe(view.layer) {
                kinds.insert(.swiftUIGenericUnsafeLayer)
            }
            return kinds
        }

        private func hasText(_ text: String?) -> Bool {
            if let text = text, !text.isEmpty {
                return true
            } else {
                // if there's no text, there's nothing to mask
                return false
            }
        }

        private func isSwiftUIImageSensitive(noCapture: Bool) -> Bool {
            // No way of checking if this is an asset image or not
            // No way of checking if there's actual content in the image or not
            maskAllImages || noCapture
        }

        private func isImageViewSensitive(_ view: UIImageView, noCapture: Bool) -> Bool {
            // UIKit can draw any of these depending on highlight and animation state, and an
            // animating view may have no `image`. Masking fails closed if any of them is private.
            let sources = [view.image, view.highlightedImage].compactMap { $0 }
                + (view.animationImages ?? []) + (view.highlightedAnimationImages ?? [])

            if sources.isEmpty {
                return false
            }

            // sensitive, regardless
            if noCapture {
                return true
            }

            // asset images and symbols are probably not sensitive
            return maskAllImages
                && sources.contains { !$0.isSymbolImage && !isAssetsImage($0) }
        }

        /// An image replaced since the last commit stays on screen until then: the presentation layer still holds it.
        /// An animating view presents its current frames, which aren't replaced images.
        /// Once replaced, the old contents can't be classified, so even a symbol swapped for another symbol is masked
        /// until the commit. An animation drawing an image the view no longer holds, such as a transition from it,
        /// counts too.
        private func showsReplacedImage(_ view: UIImageView, noCapture: Bool) -> Bool {
            guard noCapture || maskAllImages else { return false }
            if view.animatesReplacedImage {
                return true
            }
            // presentation() copies the layer through init(layer:), which an app-defined layer class may not support
            guard type(of: view.layer) == CALayer.self else { return false }
            guard let presented = view.layer.presentation()?.contents else { return false }
            let shown = presented as AnyObject
            if view.layer.contents as AnyObject? === shown {
                return false
            }
            return !view.imageSources.contains { $0.cgImage === shown }
        }

        // MARK: - Screenshots

        func prepareScreenshotWireframe(_ window: UIWindow, overrideMaskRects: [CGRect]? = nil) -> RRScreenshotFrame? {
            // this will bail on view controller animations (interactive or not)
            if !window.isVisible() || isAnimatingTransition(window) || window.hasCameraForReplay() {
                return nil
            }
            // The mask walk checks the presentation tree can be read; rects passed in skip it, and the render still reads it.
            if overrideMaskRects != nil, window.hasUnreadablePresentationForReplay() {
                return nil
            }

            // nil = the window can't be read safely; capturing now could show content unmasked. Skip the tick (fail
            // closed), like the transition bail. overrideMaskRects: the settle check's drift band passes swept-region
            // rects measured moments ago, so masks cover the travel path instead of one instant; its still band can
            // pass rects cut where an opaque view in front hides a masked one.
            let maskingGeneration = currentMaskingGeneration
            guard let maskableWidgets = overrideMaskRects ?? collectMaskableRects(in: window) else {
                ploventLog("Skipping snapshot: the window can't be masked safely now")
                return nil
            }

            let wireframe = createBasicWireframe(window, maskingGeneration: maskingGeneration)
            wireframe.maskableWidgets = maskableWidgets
            wireframe.screenshotPixelScale = options.screenshotPixelScale(nativeScale: window.screen.scale)
            wireframe.type = "screenshot"
            return wireframe
        }

        private struct ScreenshotCapture {
            let wireframe: RRScreenshotFrame
            let windowSize: CGSize
            let timestampDate: Date
            let image: UIImage?
        }

        // To be called from main thread
        private func collectScreenshotMetadata(
            _ window: UIWindow,
            renderer: PloventScreenshotRenderer = .fidelity,
            overrideMaskRects: [CGRect]? = nil,
            renderImage: Bool = true
        ) -> ScreenshotCapture? {
            guard let wireframe = autoreleasepool(invoking: { prepareScreenshotWireframe(window, overrideMaskRects: overrideMaskRects) }) else {
                return nil
            }

            // The settled path renders here so the pixels come from the same main-thread tick that
            // measured the mask rects — any later and the presentation tree has moved on.
            let image = renderImage ? renderScreenshot(window, renderer: renderer, uploadScale: wireframe.screenshotPixelScale) : nil
            // A render that was attempted and failed skips the tick.
            if renderImage, image == nil {
                return nil
            }

            return ScreenshotCapture(wireframe: wireframe, windowSize: window.bounds.size, timestampDate: Date(), image: image)
        }

        /// Main thread. The presentation-tree renderer draws at upload scale, since nothing finer is uploaded, and
        /// its duration sets how long motion frames skip it after this one.
        private func renderScreenshot(_ window: UIWindow, renderer: PloventScreenshotRenderer, uploadScale: CGFloat) -> UIImage? {
            guard renderer == .presentationTree else {
                return window.toImage(renderer: renderer)
            }
            let start = CACurrentMediaTime()
            let image = window.toImage(renderer: renderer, presentationScale: uploadScale)
            let end = CACurrentMediaTime()
            presentationTreeResumeTime = end + (end - start) * Self.presentationTreePauseFactor
            return image
        }

        @discardableResult
        private func renderAndEnqueueScreenshot(
            _ wireframe: RRScreenshotFrame,
            window: UIWindow,
            windowSize: CGSize,
            timestampDate: Date,
            image collectedImage: UIImage?
        ) -> Bool {
            autoreleasepool {
                let image = collectedImage ?? window.toImage()
                guard let image, image.size.hasSize() else {
                    return false
                }
                wireframe.image = image
                captureSnapshot([wireframe], window: window, windowSize: windowSize, timestampDate: timestampDate)
                return true
            }
        }

        @discardableResult
        private func performScreenshotCapture(
            window: UIWindow,
            renderer: PloventScreenshotRenderer = .fidelity,
            overrideMaskRects: [CGRect]? = nil
        ) -> Bool {
            defer { finishScreenshotRender() }

            // Ahead of the render, not just after it: a capture that stopped between the snapshot trigger and here
            // would otherwise pay for a full-window render and throw it away.
            guard isRecording else {
                return false
            }

            func collect() -> ScreenshotCapture? {
                collectScreenshotMetadata(window, renderer: renderer, overrideMaskRects: overrideMaskRects, renderImage: true)
            }
            let screenshotCapture = Thread.isMainThread ? collect() : DispatchQueue.main.sync(execute: collect)

            guard let screenshotCapture, isRecording else {
                return false
            }

            return renderAndEnqueueScreenshot(
                screenshotCapture.wireframe,
                window: window,
                windowSize: screenshotCapture.windowSize,
                timestampDate: screenshotCapture.timestampDate,
                image: screenshotCapture.image
            )
        }

        /// Check if any view controller in the hierarchy is animating a transition
        private func isAnimatingTransition(_ window: UIWindow) -> Bool {
            guard let rootViewController = window.rootViewController else { return false }
            return isAnimatingTransition(rootViewController)
        }

        private func isAnimatingTransition(_ viewController: UIViewController) -> Bool {
            // Check if this view controller is animating
            if viewController.transitionCoordinator?.isAnimated ?? false {
                return true
            }

            // Check if presented view controller is animating
            if let presented = viewController.presentedViewController, isAnimatingTransition(presented) {
                return true
            }

            // Check if any of the child view controllers is animating
            if viewController.children.first(where: isAnimatingTransition) != nil {
                return true
            }

            return false
        }

        /// Settle-then-shoot: after one display-pipeline depth, unchanged mask geometry proves the
        /// displayed frame identical to the current tree, so full-fidelity drawHierarchy is safe
        /// (blur/video/Metal intact); drift within budget keeps drawHierarchy with masks swept to
        /// cover it, only motion or an unpairable sample drops to render(in:) for alignment, and
        /// skips instead until `presentationTreeResumeTime`. When still, and every window renders with
        /// drawHierarchy, masks are cut where an opaque view in front hides the masked view (see
        /// `maskOcclusion(of:in:)`).
        /// `layers` are the screen's windows, bottom first (see `screenshotLayers(for:)`); each is settle-checked on its
        /// own, and motion in any of them renders them all with the presentation tree.
        private func scheduleSettledCapture(layers: [UIWindow]) {
            // Same bails prepareScreenshotWireframe applies, hoisted ahead of the two sampling
            // walks: without this a view controller transition pays for both traversals and then
            // discards them.
            guard layers.allSatisfy({ $0.isVisible() && !isAnimatingTransition($0) }) else {
                finishScreenshotRender()
                return
            }

            let sentinels = settleSamples(of: layers)
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.settleWindowSeconds) { [weak self] in
                guard let self else { return }
                guard isRecording else {
                    finishScreenshotRender()
                    return
                }
                // Banded on mask geometry alone, not on layout-event counts: layout events arrive in
                // bursts, so a count false-positives on the very burst that triggered the capture.
                let (bands, maskRects, uncutMaskRects) = settledMasks(since: sentinels, in: layers)
                let renderer: PloventScreenshotRenderer = bands.allSatisfy(\.usesFidelity) ? .fidelity : .presentationTree
                if renderer == .presentationTree, CACurrentMediaTime() < presentationTreeResumeTime {
                    ploventLog("Skipping snapshot: the motion renderer is paused after a slow render")
                    finishScreenshotRender()
                    return
                }
                guard layers.count > 1 else {
                    performScreenshotCapture(window: layers[0], renderer: renderer, overrideMaskRects: maskRects[0])
                    return
                }
                performLayeredScreenshotCapture(layers: layers, renderer: renderer, overrideMaskRects: maskRects,
                                                upperMaskRects: uncutMaskRects)
            }
        }

        @objc private func snapshot() {
            guard isRecording, let window = UIApplication.getCurrentWindow() else {
                return
            }
            startScreenshotCapture(window: window)
        }

        private func tryStartScreenshotRender() -> Bool {
            // Drop overlapping screenshot renders instead of queueing them up behind slow renders.
            screenshotRenderLock.withLock {
                if isScreenshotRenderInFlight {
                    return false
                }

                isScreenshotRenderInFlight = true
                return true
            }
        }

        private func finishScreenshotRender() {
            screenshotRenderLock.withLock {
                isScreenshotRenderInFlight = false
            }
        }

        /// Main thread. Claims the render slot and starts a settled capture; false when one is already in flight.
        @discardableResult
        private func startScreenshotCapture(window: UIWindow) -> Bool {
            guard tryStartScreenshotRender() else {
                return false
            }
            scheduleSettledCapture(layers: Self.screenshotLayers(for: window))
            return true
        }

        // MARK: - Capture scheduling

        /// Clamps the throttle. A non-positive interval makes the trailing throttle re-dispatch to main on every
        /// opportunity, so an idle app never sleeps. Non-finite values fall back to 1.
        static func captureInterval(throttleDelay: TimeInterval) -> TimeInterval {
            guard throttleDelay.isFinite else { return 1 }
            return max(throttleDelay, PloventReplayCaptureBackoff.minimumBaseInterval)
        }

        /// Replay owns its capture cadence: the shared run-loop publisher supplies the opportunities and
        /// the throttle stays on the multicast.
        private func startCaptureScheduler() {
            let interval = Self.captureInterval(throttleDelay: options.throttleDelay)
            captureBackoff.setBaseInterval(interval)
            // `trailing: true` is load-bearing: its `main.asyncAfter` wake supplies the next opportunity, so an
            // idle screen keeps being offered frames.
            let starter = PloventFrameAlignedStarter()
            frameAlignedStarter = starter
            captureOpportunityToken = ApplicationRunLoopPublisher.shared.onOpportunity.subscribe(throttle: interval, trailing: true) { [weak self] in
                // called on main thread
                guard let self, captureBackoff.shouldCapture(structure: PloventReplayCapture.currentStructureFingerprint) else { return }
                // Turn 1 of a capture holds main for most of a 120 Hz frame: starting it just after a
                // commit gives it the whole interval.
                starter.schedule { [weak self] in self?.snapshot() }
            }
        }

        private func stopCaptureScheduler() {
            captureOpportunityToken = nil
            frameAlignedStarter?.cancel()
            frameAlignedStarter = nil
        }
    }

    /// Names of classes that only exist from iOS 26, or none below it. Looking up a mangled Swift name
    /// that isn't there makes the Swift runtime search every loaded image, and the miss isn't cached.
    private func iOS26OnlyClassNames(_ names: [String]) -> [String] {
        if #available(iOS 26.0, *) {
            return names
        }
        return []
    }

    // MARK: - Flattened SwiftUI content

    private extension PloventReplayCapture {
        /// `.drawingGroup()` and `Canvas` flatten their content (text, images, shapes) into one RenderBox surface
        static let swiftUIFlattenedContentTypes = (iOS26OnlyClassNames([
            "_TtC7SwiftUIP33_863CCF9D49B535DAEB1C7D61BEE53B5914RBDrawingLayer",
        ]) + [
            "SwiftUI.RBDrawingView", // up to iOS 18
        ]).compactMap(NSClassFromString)

        /// Whether `viewClass` is one of the views Compose Multiplatform draws its UI into: a container, a Metal
        /// surface and input views, all in the `androidx.compose.ui.window` Kotlin package. Kotlin/Native registers
        /// them under names such as `Sharedandroidx.compose.ui.window.ComposeContainerView3` (module name, Kotlin
        /// class name, counter), so they're matched by name.
        static func isComposeMultiplatformView(_ viewClass: AnyClass) -> Bool {
            let key = ObjectIdentifier(viewClass)
            if let cached = composeViewClasses[key] { return cached }
            let isCompose = NSStringFromClass(viewClass).contains("androidx.compose.ui.window.")
            // A class made at run time can be disposed and its address reused by another class.
            if class_getImageName(viewClass) != nil { composeViewClasses[key] = isCompose }
            return isCompose
        }

        /// Main thread only.
        private static var composeViewClasses: [ObjectIdentifier: Bool] = [:]

        /// Masks `content`, a view or a layer a view draws, when it is a `.drawingGroup()` or `Canvas` surface.
        /// `noCapture` is whether that view is marked `ph-no-capture`. Returns whether a mask was added.
        @discardableResult
        func maskFlattenedContent(_ content: NSObject, noCapture: Bool, _ window: UIWindow,
                                  _ maskableWidgets: inout [MaskedRegion]) -> Bool
        {
            guard Self.swiftUIFlattenedContentTypes.contains(where: content.isKind(of:)) else {
                return false
            }

            // The flattened surface can't be inspected and may hold text, images or both,
            // so like a web view, mask the whole of it when either category is masked
            guard isAnyInputSensitive(noCapture: noCapture) else {
                return false
            }

            if let layer = content as? CALayer {
                maskableWidgets.append(.init(layer, in: window))
            } else if let contentView = content as? UIView {
                maskableWidgets.append(.init(contentView, in: window))
            }
            return true
        }
    }

    // MARK: - Structure fingerprint

    extension PloventReplayCapture {
        /// Bounds the walk, shared by views and viewless layers, so a huge tree cannot stall main on every
        /// backed-off opportunity. Changes past the limit go unseen until the next idle render.
        static let structureFingerprintNodeLimit = 1000
        /// Stops a pathologically nested branch early, leaving node budget for its siblings.
        static let structureFingerprintDepthLimit = 64

        /// Render-free summary of what the view and layer tree would draw. Compare only within one process (`Hasher` is seeded).
        static func structureFingerprint(
            of window: UIView,
            nodeLimit: Int = structureFingerprintNodeLimit,
            depthLimit: Int = structureFingerprintDepthLimit
        ) -> Int {
            var hasher = Hasher()
            hasher.combine(ObjectIdentifier(window))
            var budget = nodeLimit
            hashStructure(window, into: &hasher, budget: &budget, depthRemaining: depthLimit)
            return hasher.finalize()
        }

        static func currentStructureFingerprint() -> Int? {
            UIApplication.getCurrentWindow().map { structureFingerprint(ofLayers: screenshotLayers(for: $0)) }
        }

        /// A window under an alert changes without the alert changing, so a layered screen hashes every layer.
        static func structureFingerprint(ofLayers layers: [UIWindow]) -> Int {
            if layers.count == 1 {
                return structureFingerprint(of: layers[0])
            }
            var hasher = Hasher()
            for layer in layers {
                hasher.combine(structureFingerprint(of: layer))
            }
            return hasher.finalize()
        }

        private static func hashStructure(_ view: UIView, into hasher: inout Hasher, budget: inout Int, depthRemaining: Int) {
            guard budget > 0, depthRemaining > 0 else { return }
            budget -= 1

            hasher.combine(ObjectIdentifier(type(of: view)))
            // Model values only: this runs with no camera check, and copying a presentation layer can trap there.
            let invisible = view.isHidden || view.alpha == 0
            hasher.combine(invisible)
            // A hidden subtree draws nothing, so its churn must not count as a change.
            guard !invisible else { return }

            hasher.combine(view.alpha)
            hasher.combine(view.backgroundColor)
            let frame = view.frame
            hasher.combine(frame.origin.x)
            hasher.combine(frame.origin.y)
            hasher.combine(frame.size.width)
            hasher.combine(frame.size.height)
            // Scroll offset lives in bounds, not frame.
            hasher.combine(view.bounds.origin.x)
            hasher.combine(view.bounds.origin.y)
            if let label = view as? UILabel {
                hasher.combine(label.text)
                hasher.combine(label.textColor)
            } else if let imageView = view as? UIImageView {
                hasher.combine(imageView.image.map(ObjectIdentifier.init))
            }

            hashLayerContent(view.layer, into: &hasher, budget: &budget, depthRemaining: depthRemaining)

            let subviews = view.subviews
            hasher.combine(subviews.count)
            for subview in subviews {
                hashStructure(subview, into: &hasher, budget: &budget, depthRemaining: depthRemaining - 1)
            }
        }

        /// SwiftUI updates reach the screen through layers without touching any `UIView` property.
        /// Layers a view owns are left to `hashStructure`. `animationKeys()` is excluded because a
        /// running animation must not leave backoff.
        private static func hashLayerContent(_ layer: CALayer, into hasher: inout Hasher, budget: inout Int, depthRemaining: Int) {
            hasher.combine(layer.backgroundColor)
            hasher.combine((layer.contents as AnyObject?).map(ObjectIdentifier.init))

            for sublayer in layer.sublayers ?? [] where !(sublayer.delegate is UIView) {
                guard budget > 0, depthRemaining > 1 else { return }
                budget -= 1

                hasher.combine(sublayer.isHidden)
                guard !sublayer.isHidden else { continue }

                hasher.combine(sublayer.opacity)
                let bounds = sublayer.bounds
                hasher.combine(bounds.origin.x)
                hasher.combine(bounds.origin.y)
                hasher.combine(bounds.size.width)
                hasher.combine(bounds.size.height)
                hasher.combine(sublayer.position.x)
                hasher.combine(sublayer.position.y)
                hashLayerContent(sublayer, into: &hasher, budget: &budget, depthRemaining: depthRemaining - 1)
            }
        }
    }

    // MARK: - Frame change verdict

    extension PloventReplayCapture {
        static func frameVerdict(
            wireframeDicts: [[String: Any]],
            lastImageHash: Int?,
            hasPendingSnapshotData: Bool
        ) -> (hash: Int?, unchanged: Bool) {
            let hash = frameHash(for: wireframeDicts)
            let unchanged = shouldSkipUnchangedScreenshot(
                imageHash: hash,
                lastImageHash: lastImageHash,
                hasPendingSnapshotData: hasPendingSnapshotData
            )
            return (hash, unchanged)
        }

        /// Hashes the frame's encoded screenshot; `nil` when the frame carries no image.
        static func frameHash(for wireframeDict: [String: Any]) -> Int? {
            (wireframeDict["base64"] as? String)?.hashValue
        }

        /// Layers hash in order with where each sits, so a change in any of them, the base under an alert included, is a
        /// changed frame.
        static func frameHash(for wireframeDicts: [[String: Any]]) -> Int? {
            if wireframeDicts.count == 1 {
                return frameHash(for: wireframeDicts[0])
            }
            var hasher = Hasher()
            for dict in wireframeDicts {
                hasher.combine(frameHash(for: dict))
                for key in ["x", "y", "width", "height"] {
                    hasher.combine(dict[key] as? Int)
                }
            }
            return hasher.finalize()
        }

        /// Layers above the base must be WebP: the JPEG fallback has no alpha and would paint over the windows below.
        static func canComposeLayers(_ wireframeDicts: [[String: Any]]) -> Bool {
            wireframeDicts.enumerated().allSatisfy { index, dict in
                guard let base64 = dict["base64"] as? String else { return false }
                return index == 0 || base64.hasPrefix("data:image/webp")
            }
        }
    }

    // MARK: - Window layers

    extension PloventReplayCapture {
        /// The windows a screenshot shows, bottom first. The key window alone, unless it sits above the app's own window, as
        /// React Native's alert does in a window of its own: then the app window and the windows between the two as well.
        static func screenshotLayers(for keyWindow: UIWindow) -> [UIWindow] {
            screenshotLayers(keyWindow: keyWindow, candidates: keyWindow.windowScene?.windows ?? [])
        }

        /// The base is the topmost visible `.normal` window. Windows above the key window are left out: nobody is using
        /// them, and an app with a permanent overlay window would otherwise pay for a second capture on every frame.
        static func screenshotLayers(keyWindow: UIWindow, candidates: [UIWindow]) -> [UIWindow] {
            guard keyWindow.windowLevel.rawValue > UIWindow.Level.normal.rawValue, candidates.count > 1 else {
                return [keyWindow]
            }
            let ordered = candidates.enumerated()
                .sorted { ($0.element.windowLevel.rawValue, $0.offset) < ($1.element.windowLevel.rawValue, $1.offset) }
                .map(\.element)
            guard let base = ordered.last(where: { $0.windowLevel == .normal && isLayerCandidate($0) }),
                  isLayerCandidate(keyWindow), keyWindow.screen === base.screen,
                  let keyIndex = ordered.firstIndex(where: { $0 === keyWindow })
            else {
                return [keyWindow]
            }
            let between = ordered[..<keyIndex].filter {
                $0.windowLevel.rawValue > base.windowLevel.rawValue && isLayerCandidate($0) && $0.screen === base.screen
            }
            let layers = [base] + between + [keyWindow]
            // A screen hidden behind an opaque window, such as a passcode cover, never leaves the device.
            guard let cover = layers.dropFirst().lastIndex(where: { isOpaqueCover($0, over: base) }) else { return layers }
            return Array(layers[cover...])
        }

        private static func isOpaqueCover(_ window: UIWindow, over base: UIWindow) -> Bool {
            // Failing closed: a window whose presentation can't be read hides what's under it, and its own capture is
            // skipped. A camera window is never walked: copying its layers traps.
            if !window.hasCameraForReplay(), window.hasUnreadablePresentationForReplay() { return true }
            if base.layer.hasUnreadableOwnPresentation { return true }
            guard isUnclippedCover(window, over: base) else { return false }
            if PloventPresentationCover.hasOpaqueBackground(window) { return true }
            if let root = window.rootViewController?.viewIfLoaded, root.window === window, !root.isHidden,
               isUnclippedCover(root, over: base), PloventPresentationCover.hasOpaqueBackground(root)
            {
                return true
            }
            return !window.hasCameraForReplay() && PloventPresentationCover.frontmostFullWindowCover(in: window) != nil
        }

        /// Checks the presentation as well as the model: a cover fading or sliding in doesn't hide the base yet.
        private static func isUnclippedCover(_ view: UIView, over base: UIWindow) -> Bool {
            let layer = view.layer
            guard PloventPresentationCover.isUnmodifiedRectangle(layer, in: base.layer),
                  view.convert(view.bounds, to: base).contains(base.bounds)
            else {
                return false
            }
            // Under an app-defined layer the presentation can't be read without copying it; the model is the screen only
            // while nothing in either chain animates.
            if layer.hasAppDefinedLayerInChain || base.layer.hasAppDefinedLayerInChain {
                return !layer.hasAnimationInChain && !base.layer.hasAnimationInChain
            }
            let presentation = layer.presentation() ?? layer
            let basePresentation = base.layer.presentation() ?? base.layer
            return PloventPresentationCover.isUnmodifiedRectangle(presentation, in: basePresentation)
                && presentation.convert(presentation.bounds, to: basePresentation).contains(basePresentation.bounds)
        }

        /// For each layer, the mask rects of every layer above it, converted into its own coordinates by `convert(rect,
        /// sourceLayer, targetLayer)` and clipped to its `bounds`.
        static func upperLayerMaskRects(_ maskRects: [[CGRect]], bounds: [CGRect],
                                        convert: (CGRect, _ source: Int, _ target: Int) -> CGRect) -> [[CGRect]]
        {
            maskRects.indices.map { lower in
                maskRects.indices.dropFirst(lower + 1).flatMap { upper in
                    maskRects[upper].compactMap { rect -> CGRect? in
                        let clipped = convert(rect, upper, lower).intersection(bounds[lower])
                        return clipped.isNull || clipped.isEmpty ? nil : clipped
                    }
                }
            }
        }

        private static func isLayerCandidate(_ window: UIWindow) -> Bool {
            guard !window.isHidden, window.alpha > 0, !window.bounds.isEmpty else { return false }
            return !window.isKeyboardWindow && !NSStringFromClass(type(of: window)).hasPrefix("_UI")
        }

        /// Main thread, settled path. A layer that can't be captured drops the frame, so a window is never sent without
        /// the ones under it. `upperMaskRects` are each layer's masks without occlusion cuts, carried to the layers below
        /// it, which are uploaded without its occluders; a nil entry carries that layer's own masks.
        fileprivate func performLayeredScreenshotCapture(layers: [UIWindow], renderer: PloventScreenshotRenderer,
                                                         overrideMaskRects: [[CGRect]?], upperMaskRects: [[CGRect]?])
        {
            defer { finishScreenshotRender() }
            guard isRecording else { return }

            let timestampDate = Date()
            var wireframes: [RRScreenshotFrame] = []
            for (layer, maskRects) in zip(layers, overrideMaskRects) {
                guard let capture = collectScreenshotMetadata(layer, renderer: renderer, overrideMaskRects: maskRects, renderImage: false) else {
                    return
                }
                wireframes.append(capture.wireframe)
            }

            // One pause covering every layer's render, so a slow scene backs the motion renderer off as a whole.
            let start = CACurrentMediaTime()
            defer {
                if renderer == .presentationTree {
                    let end = CACurrentMediaTime()
                    presentationTreeResumeTime = end + (end - start) * Self.presentationTreePauseFactor
                }
            }
            for (layer, wireframe) in zip(layers, wireframes) {
                guard let image = layer.toImage(renderer: renderer, presentationScale: wireframe.screenshotPixelScale),
                      image.size.hasSize()
                else {
                    return
                }
                wireframe.image = image
            }
            let carried = zip(wireframes, upperMaskRects).map { $1 ?? $0.maskableWidgets ?? [] }
            Self.addUpperLayerMasks(to: wireframes, of: layers, maskRects: carried, in: layers)
            enqueueLayers(wireframes, of: layers, timestampDate: timestampDate)
        }

        /// A mask hides what's under it, in the windows below too. A translucent or blur shield in an upper window isn't a
        /// mask, so the layers under it are still captured as drawn. `maskRects` are each of `maskLayers`' masked regions
        /// in its own coordinates; `maskLayers` are the windows picked for the frame, bottom first, any left out of
        /// `layers` included.
        static func addUpperLayerMasks(to wireframes: [RRScreenshotFrame], of layers: [UIWindow], maskRects: [[CGRect]],
                                       in maskLayers: [UIWindow])
        {
            let upperMaskRects = upperLayerMaskRects(maskRects, bounds: maskLayers.map(\.bounds)) { rect, source, target in
                maskLayers[target].convert(rect, from: maskLayers[source])
            }
            for (wireframe, layer) in zip(wireframes, layers) {
                guard let index = maskLayers.firstIndex(where: { $0 === layer }), !upperMaskRects[index].isEmpty else { continue }
                wireframe.maskableWidgets = (wireframe.maskableWidgets ?? []) + upperMaskRects[index]
            }
        }

        fileprivate func enqueueLayers(_ wireframes: [RRScreenshotFrame], of layers: [UIWindow], timestampDate: Date) {
            guard let base = layers.first, isRecording else { return }
            for (wireframe, layer) in zip(wireframes, layers).dropFirst() {
                let frame = layer.convert(layer.bounds, to: base)
                wireframe.posX = frame.origin.x.toInt() ?? 0
                wireframe.posY = frame.origin.y.toInt() ?? 0
            }
            captureSnapshot(wireframes, window: base, windowSize: base.bounds.size, timestampDate: timestampDate)
        }
    }
#endif
