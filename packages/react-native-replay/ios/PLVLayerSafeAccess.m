//
//  Ported from posthog-ios 4.5.10 (MIT, (c) PostHog Inc.), PostHog/ObjCExceptionSupport/PHLayerSafeAccess.m.
//  Changed for Plovent: renamed from PHLayerSafeAccess, so it links beside posthog-ios.
//

#import "PLVLayerSafeAccess.h"

#if TARGET_OS_IOS
@implementation PLVLayerSafeAccess

+ (BOOL)canReadPresentationOfLayer:(CALayer *)layer {
    @try {
        [layer presentationLayer];
        return YES;
    } @catch (__unused NSException *exception) {
        return NO;
    }
}

@end
#endif
