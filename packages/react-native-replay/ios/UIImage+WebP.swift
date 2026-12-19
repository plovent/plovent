//
//  UIImage+WebP.swift
//  PostHog
//
//  Created by Yiannis Josephides on 09/12/2024.
//
// Adapted from: https://github.com/SDWebImage/SDWebImageWebPCoder/blob/master/SDWebImageWebPCoder/Classes/SDImageWebPCoder.m
//
// Ported from posthog-ios 4.5.10 (MIT, (c) PostHog Inc.), PostHog/Utils/UIImage+WebP.swift. Changed for Plovent:
// encoded by the libwebp pod through PLVWebP, not by a vendored copy.

#if os(iOS)
    import Accelerate
    import CoreGraphics
    import Foundation
    import UIKit

    extension UIImage {
        static func webPColorSpace(for source: CGColorSpace?) -> CGColorSpace {
            guard let source, source.model == .rgb else {
                return CGColorSpace(name: CGColorSpace.linearSRGB)!
            }
            if source.isWideGamutRGB {
                return CGColorSpace(name: CGColorSpace.sRGB)!
            }
            return source
        }

        /**
         Returns a data object that contains the image in WebP format.

         - Parameters:
         - compressionQuality: desired compression quality [0...1] (0=max/lowest quality, 1=low/high quality)
         - Returns: A data object containing the WebP data, or nil if there’s a problem generating the data.
         */
        func webpData(compressionQuality: CGFloat) -> Data? {
            // Early exit if image is missing
            guard let cgImage = cgImage else {
                return nil
            }

            // validate dimensions
            let width = Int(cgImage.width)
            let height = Int(cgImage.height)

            guard width > 0, width <= Int(PLVWebP.maxDimension()), height > 0, height <= Int(PLVWebP.maxDimension()) else {
                return nil
            }

            let bitmapInfo = cgImage.bitmapInfo
            let alphaInfo = CGImageAlphaInfo(rawValue: bitmapInfo.rawValue & CGBitmapInfo.alphaInfoMask.rawValue)

            // Prepare destination format

            let hasAlpha = !(
                alphaInfo == CGImageAlphaInfo.none ||
                    alphaInfo == CGImageAlphaInfo.noneSkipFirst ||
                    alphaInfo == CGImageAlphaInfo.noneSkipLast
            )

            // use the image's color space if ~rgb, converting a wide gamut to sRGB
            let colorSpace = UIImage.webPColorSpace(for: cgImage.colorSpace)
            let renderingIntent = cgImage.renderingIntent

            guard let destFormat = vImage_CGImageFormat(
                bitsPerComponent: 8,
                bitsPerPixel: hasAlpha ? 32 : 24, // RGB888/RGBA8888
                colorSpace: colorSpace,
                bitmapInfo: hasAlpha
                    ? CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue | CGBitmapInfo.byteOrderDefault.rawValue)
                    : CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue | CGBitmapInfo.byteOrderDefault.rawValue),
                renderingIntent: renderingIntent
            ) else {
                return nil
            }

            guard let dest = try? vImage_Buffer(cgImage: cgImage, format: destFormat, flags: .noFlags) else {
                ploventLog("Error initializing WebP image buffer")
                return nil
            }
            defer { dest.data?.deallocate() }

            guard let rgba = dest.data else { // byte array
                ploventLog("Could not get rgba byte array from destination format")
                return nil
            }
            let bytesPerRow = dest.rowBytes

            let quality = Float(compressionQuality * 100) // WebP quality is 0-100
            guard let data = PLVWebP.encode(pixels: rgba.bindMemory(to: UInt8.self, capacity: bytesPerRow * height),
                                            width: Int32(width), height: Int32(height), bytesPerRow: Int32(bytesPerRow),
                                            channels: hasAlpha ? 4 : 3, quality: quality)
            else {
                ploventLog("Could not encode WebP image")
                return nil
            }
            return data
        }
    }
#endif
