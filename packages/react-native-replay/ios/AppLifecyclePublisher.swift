//
//  AppLifecyclePublisher.swift
//
//  Ported from posthog-ios 4.5.10 (MIT, (c) PostHog Inc.),
//  PostHog/AppLifeCycle/ApplicationLifecyclePublisher.swift. Changed for Plovent: iOS only, and
//  only what replay's capture reads.
//

#if os(iOS)
    import UIKit

    /// The app's background and foreground, for the capture scheduler and the frame-aligned starter.
    final class AppLifecyclePublisher {
        static let shared = AppLifecyclePublisher()

        let onDidBecomeActive = PloventMulticastCallback<Void>()
        let onDidEnterBackground = PloventMulticastCallback<Void>()
        let onDidFinishLaunching = PloventMulticastCallback<Void>()

        private let stateLock = NSLock()
        private var isBackgrounded = false

        /// On main, as UIKit says; elsewhere, as the last notification said.
        var isInBackground: Bool {
            if Thread.isMainThread {
                return UIApplication.shared.applicationState == .background
            }
            return stateLock.withLock { isBackgrounded }
        }

        init(notificationCenter: NotificationCenter = .default) {
            notificationCenter.addObserver(self, selector: #selector(appDidFinishLaunching),
                                           name: UIApplication.didFinishLaunchingNotification, object: nil)
            notificationCenter.addObserver(self, selector: #selector(appDidEnterBackground),
                                           name: UIApplication.didEnterBackgroundNotification, object: nil)
            notificationCenter.addObserver(self, selector: #selector(appDidBecomeActive),
                                           name: UIApplication.didBecomeActiveNotification, object: nil)
        }

        @objc private func appDidEnterBackground() {
            stateLock.withLock { isBackgrounded = true }
            onDidEnterBackground.invoke(())
        }

        @objc private func appDidBecomeActive() {
            stateLock.withLock { isBackgrounded = false }
            onDidBecomeActive.invoke(())
        }

        @objc private func appDidFinishLaunching() {
            onDidFinishLaunching.invoke(())
        }
    }
#endif
