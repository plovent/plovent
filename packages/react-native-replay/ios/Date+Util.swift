//
//  Date+Util.swift
//  PostHog
//
//  Created by Manoel Aranda Neto on 21.03.24.
//
//  Ported from posthog-ios 4.5.10 (MIT, (c) PostHog Inc.), PostHog/Replay/Date+Util.swift.
//  Changed for Plovent: only the extension.
//

import Foundation

extension Date {
    func toMillis() -> Int64 {
        Int64(timeIntervalSince1970 * 1000)
    }
}

/// Converts a date to milliseconds since the Unix epoch.
///
/// - Parameter date: Date to convert.
/// - Returns: Milliseconds since 1970-01-01 00:00:00 UTC.
