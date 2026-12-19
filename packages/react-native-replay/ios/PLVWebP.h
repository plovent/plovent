// WebP for replay's screenshots, through the libwebp pod (BSD, (c) Google Inc.), as posthog-ios 4.5.10
// encodes them through its own copy of libwebp (UIImage+WebP.swift).

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface PLVWebP : NSObject

/// Lossy WebP of tightly or loosely packed 8-bit RGB (`channels` 3) or RGBA (4, straight alpha) pixels, at `quality`
/// from 0 to 100; nil when libwebp refuses them.
+ (nullable NSData *)encodePixels:(const uint8_t *)pixels
                            width:(int)width
                           height:(int)height
                      bytesPerRow:(int)bytesPerRow
                         channels:(int)channels
                          quality:(float)quality NS_SWIFT_NAME(encode(pixels:width:height:bytesPerRow:channels:quality:));

/// libwebp's largest width or height.
+ (int)maxDimension;

@end

NS_ASSUME_NONNULL_END
