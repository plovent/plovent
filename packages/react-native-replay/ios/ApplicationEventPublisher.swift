//
//  ApplicationEventPublisher.swift
//  PostHog
//
//  Created by Ioannis Josephides on 24/02/2025.
//
//  Ported from posthog-ios 4.5.10 (MIT, (c) PostHog Inc.), PostHog/Utils/ApplicationEventPublisher.swift.
//  Changed for Plovent: its own swizzled selector, so it runs beside posthog-ios.
//

import Foundation

#if os(iOS) || os(tvOS)
    import UIKit

    protocol ApplicationEventPublishing: AnyObject {
        /// Invoked for each `UIApplication.sendEvent`, before UIKit dispatches the event.
        var onApplicationEventWillDispatch: PloventMulticastCallback<ApplicationEventData> { get }
        /// Invoked for each `UIApplication.sendEvent`, after UIKit dispatches the event.
        var onApplicationEvent: PloventMulticastCallback<ApplicationEventData> { get }
    }

    typealias ApplicationEventData = (UIEvent, Date)

    final class ApplicationEventPublisher: ApplicationEventPublishing {
        static let shared = ApplicationEventPublisher()

        var onApplicationEventWillDispatch: PloventMulticastCallback<ApplicationEventData> { willDispatchCallbacks }
        var onApplicationEvent: PloventMulticastCallback<ApplicationEventData> { didDispatchCallbacks }
        private var willDispatchCallbacks: PloventMulticastCallback<ApplicationEventData>!
        private var didDispatchCallbacks: PloventMulticastCallback<ApplicationEventData>!

        private let swizzleLock = NSLock()
        private var hasSwizzled = false
        private let exchangeSendEvent: () -> Void

        init(exchangeSendEvent: @escaping () -> Void = ApplicationEventPublisher.exchangeSendEventImplementations) {
            self.exchangeSendEvent = exchangeSendEvent
            // Initialize before publication; Swift lazy properties are not safe on concurrent first access.
            willDispatchCallbacks = PloventMulticastCallback { [weak self] _ in
                self?.updateSwizzle()
            }
            didDispatchCallbacks = PloventMulticastCallback { [weak self] _ in
                self?.updateSwizzle()
            }
        }

        private func updateSwizzle() {
            swizzleLock.withLock {
                let hasSubscribers = willDispatchCallbacks.subscriberCount + didDispatchCallbacks.subscriberCount > 0
                guard hasSubscribers != hasSwizzled else { return }
                hasSwizzled = hasSubscribers
                exchangeSendEvent()
            }
        }

        // Exchanging twice restores the original implementation.
        /// posthog-ios's `swizzle(forClass:original:new:)`: exchanging again puts the original back.
        private static func exchangeSendEventImplementations() {
            guard let original = class_getInstanceMethod(UIApplication.self, #selector(UIApplication.sendEvent(_:))),
                  let override = class_getInstanceMethod(UIApplication.self, #selector(UIApplication.plovent_sendEventOverride))
            else { return }
            method_exchangeImplementations(original, override)
        }

        func publish(_ event: UIEvent, dispatch: () -> Void) {
            onApplicationEventWillDispatch.invoke((event, Date()))
            dispatch()
            onApplicationEvent.invoke((event, Date()))
        }
    }

    extension UIApplication {
        /// Prefixed, so an app with posthog-ios too, which exchanges its own `sendEventOverride`, gets both.
        @objc func plovent_sendEventOverride(_ event: UIEvent) {
            ApplicationEventPublisher.shared.publish(event) {
                plovent_sendEventOverride(event)
            }
        }
    }
#endif
