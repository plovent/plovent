#import "PLVWebP.h"

#if __has_include("webp/encode.h")
#import "webp/encode.h"
#elif __has_include(<webp/encode.h>)
#import <webp/encode.h>
#else
#import <libwebp/encode.h>
#endif

@implementation PLVWebP

+ (nullable NSData *)encodePixels:(const uint8_t *)pixels
                            width:(int)width
                           height:(int)height
                      bytesPerRow:(int)bytesPerRow
                         channels:(int)channels
                          quality:(float)quality {
    if (width <= 0 || height <= 0 || width > WEBP_MAX_DIMENSION || height > WEBP_MAX_DIMENSION) {
        return nil;
    }
    uint8_t *output = NULL;
    size_t size = channels == 4 ? WebPEncodeRGBA(pixels, width, height, bytesPerRow, quality, &output)
                                : WebPEncodeRGB(pixels, width, height, bytesPerRow, quality, &output);
    if (size == 0 || output == NULL) {
        if (output != NULL) WebPFree(output);
        return nil;
    }
    return [[NSData alloc] initWithBytesNoCopy:output
                                        length:size
                                   deallocator:^(void *bytes, NSUInteger __unused length) {
                                       WebPFree(bytes);
                                   }];
}

+ (int)maxDimension {
    return WEBP_MAX_DIMENSION;
}

@end
