//
//  ViewTreeSnapshotStatus.swift
//  PostHog
//
//  Created by Manoel Aranda Neto on 20.03.24.
//
//  Ported from posthog-ios 4.5.10 (MIT, (c) PostHog Inc.). Changed for Plovent: a session is the capture's
//  `newSession()` count, not an id, and only the fields the capture reads are kept.
//

import Foundation

/// One window's state between frames. Confined to `PloventReplayCapture.dispatchQueue`.
final class ViewTreeSnapshotStatus {
    var sentMetaEvent: Bool = false
    var metaEventSize: CGSize?
    var metaEventScreenName: String?
    var lastImageHash: Int?
    var sessionEpoch: Int = 0
}
