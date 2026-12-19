//
//  CGSize+Util.swift
//  PostHog
//
//  Created by Manoel Aranda Neto on 24.07.24.
//
//  Ported from posthog-ios 4.5.10 (MIT, (c) PostHog Inc.), PostHog/Replay/CGSize+Util.swift.
//

#if os(iOS)
    import Foundation

    extension CGSize {
        func hasSize() -> Bool {
            if width == 0 || height == 0 {
                return false
            }
            return true
        }
    }
#endif
