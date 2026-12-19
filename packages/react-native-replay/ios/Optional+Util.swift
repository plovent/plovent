//
//  Optional+Util.swift
//  PostHog
//
//  Created by Yiannis Josephides on 20/01/2025.
//
//  Ported from posthog-ios 4.5.10 (MIT, (c) PostHog Inc.), PostHog/Replay/Optional+Util.swift.
//

extension Optional where Wrapped: Collection {
    var isNilOrEmpty: Bool {
        self?.isEmpty ?? true
    }
}
