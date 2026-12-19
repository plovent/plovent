//
//  UIImage+Util.swift
//  PostHog
//
//  Created by Manoel Aranda Neto on 27.11.24.
//
//  Ported from posthog-ios 4.5.10 (MIT, (c) PostHog Inc.), PostHog/Replay/UIImage+Util.swift.
//  Changed for Plovent: WebP in every build, and no data-URL helper for other callers.
//

#if os(iOS)
    import Foundation
    import UIKit

    extension UIImage {
        func toBase64(_ compressionQuality: CGFloat = 0.3) -> String? {
            autoreleasepool {
                toWebPBase64(compressionQuality) ?? toJpegBase64(compressionQuality)
            }
        }

        private func toWebPBase64(_ compressionQuality: CGFloat) -> String? {
            toImageBase64(mimeType: "webp", data: webpData(compressionQuality: compressionQuality))
        }

        private func toJpegBase64(_ compressionQuality: CGFloat) -> String? {
            toImageBase64(mimeType: "jpeg", data: jpegData(compressionQuality: compressionQuality))
        }

        private func toImageBase64(mimeType: String, data: Data?) -> String? {
            data.map { "data:image/\(mimeType);base64,\($0.base64EncodedString())" }
        }
    }

#endif
