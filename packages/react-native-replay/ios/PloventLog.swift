//
//  PloventLog.swift
//
//  posthog-ios's `hedgeLog`, for Plovent: printed only when the app turns on the client's `debug`.
//

import Foundation

enum PloventLogSettings {
    private static let lock = NSLock()
    private static var enabled = false

    static var isEnabled: Bool {
        get { lock.withLock { enabled } }
        set { lock.withLock { enabled = newValue } }
    }
}

func ploventLog(_ message: @autoclosure () -> String) {
    guard PloventLogSettings.isEnabled else { return }
    print("[Plovent replay] \(message())")
}
