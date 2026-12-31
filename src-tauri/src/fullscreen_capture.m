#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

extern bool syncshot_write_fullscreen_png(const char *path, uint8_t *pixels,
    uint32_t width, uint32_t height, const uint8_t *profile, size_t profileSize);

static bool writeFastPNG(CGImageRef image, const char *path) {
    size_t width = CGImageGetWidth(image), height = CGImageGetHeight(image);
    if (!width || !height || width > UINT32_MAX || height > UINT32_MAX) return false;
    CGColorSpaceRef color = CGImageGetColorSpace(image);
    if (!color || CGColorSpaceGetModel(color) != kCGColorSpaceModelRGB) return false;
    CGContextRef bitmap = CGBitmapContextCreate(NULL, width, height, 8, width * 4, color,
        (CGBitmapInfo)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    if (!bitmap) return false;
    CGContextSetBlendMode(bitmap, kCGBlendModeCopy);
    CGContextDrawImage(bitmap, CGRectMake(0, 0, width, height), image);
    CFDataRef profile = CGColorSpaceCopyICCData(color);
    bool saved = syncshot_write_fullscreen_png(path, CGBitmapContextGetData(bitmap),
        (uint32_t)width, (uint32_t)height, profile ? CFDataGetBytePtr(profile) : NULL,
        profile ? (size_t)CFDataGetLength(profile) : 0);
    if (profile) CFRelease(profile);
    CGContextRelease(bitmap);
    return saved;
}

static CGImageRef scaledPreview(CGImageRef image, size_t w, size_t h, CGColorSpaceRef color) CF_RETURNS_RETAINED {
    CGContextRef bitmap = CGBitmapContextCreate(NULL, w, h, 8, 0, color,
        (CGBitmapInfo)kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little);
    if (!bitmap) return NULL;
    CGContextSetInterpolationQuality(bitmap, kCGInterpolationLow);
    CGContextDrawImage(bitmap, CGRectMake(0, 0, w, h), image);
    CGImageRef scaled = CGBitmapContextCreateImage(bitmap);
    CGContextRelease(bitmap);
    return scaled;
}

// Create the rail preview while the display pixels are resident. Returning a
// small JPEG avoids a second full-resolution PNG read and decode in WebKit.
static void makePreview(CGImageRef image, void *context,
                        void (*receive)(void *, const uint8_t *, size_t)) {
    size_t w = CGImageGetWidth(image), h = CGImageGetHeight(image);
    if (!w || !h || !receive) return;
    double scale = MIN(1.0, 512.0 / MAX(w, h));
    w = MAX(1, lround(w * scale));
    h = MAX(1, lround(h * scale));
    // Converting directly into a small sRGB bitmap can make Core Graphics
    // allocate a full-resolution color-converted copy. Resize RGB pixels
    // in their original space and color-manage just the thumbnail.
    CGColorSpaceRef srgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    if (!srgb) return;
    CGColorSpaceRef source = CGImageGetColorSpace(image);
    CGImageRef small = NULL;
    if (source && CGColorSpaceGetModel(source) == kCGColorSpaceModelRGB &&
        !CFEqual(source, srgb) && CGColorSpaceSupportsOutput(source)) {
        CGImageRef scaled = scaledPreview(image, w, h, source);
        if (scaled) {
            small = scaledPreview(scaled, w, h, srgb);
            CGImageRelease(scaled);
        }
    }
    if (!small) small = scaledPreview(image, w, h, srgb);
    CGColorSpaceRelease(srgb);
    if (!small) return;
    NSMutableData *bytes = [NSMutableData data];
    CGImageDestinationRef dest = CGImageDestinationCreateWithData(
        (__bridge CFMutableDataRef)bytes, CFSTR("public.jpeg"), 1, NULL);
    if (dest) {
        NSDictionary *properties = @{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @0.88};
        CGImageDestinationAddImage(dest, small, (__bridge CFDictionaryRef)properties);
        if (CGImageDestinationFinalize(dest)) receive(context, bytes.bytes, bytes.length);
        CFRelease(dest);
    }
    CGImageRelease(small);
}

// The only inputs needed to exclude our rail are a display and our own
// window. Never substitute another display or an unfiltered screenshot.
API_AVAILABLE(macos(14.0))
static SCContentFilter *railFilter(SCShareableContent *content, uint32_t displayID, uint32_t windowID, BOOL local) {
    if (!displayID || !windowID) return nil;
    SCDisplay *display = nil;
    for (SCDisplay *candidate in content.displays) {
        if (candidate.displayID == displayID) {
            display = candidate;
            break;
        }
    }
    if (!display) return nil;
    // The requested rail must still exist. Exclude its sibling launchers
    // too, including when capturing a different display from the open row.
    NSMutableArray<SCWindow *> *excluded = [NSMutableArray array];
    SCWindow *rail = nil;
    for (SCWindow *window in content.windows) {
        if (window.windowID == windowID) { rail = window; break; }
    }
    if (!rail) return nil;
    pid_t pid = NSProcessInfo.processInfo.processIdentifier;
    for (SCWindow *window in content.windows) {
        // The process-only lookup can redact owningApplication. In the
        // global list, never match a third-party window just by its level.
        if (window == rail || (window.windowLayer == rail.windowLayer &&
                              (local || window.owningApplication.processID == pid)))
            [excluded addObject:window];
    }
    return [[SCContentFilter alloc] initWithDisplay:display excludingWindows:excluded];
}

// Run on the blocking capture worker. Only metadata is queried here. A
// suspended lookup cannot initiate a second, late screenshot after timeout.
API_AVAILABLE(macos(14.0))
static SCContentFilter *lookupRailFilter(uint32_t displayID, uint32_t windowID,
                                          BOOL local, dispatch_time_t deadline) {
    dispatch_semaphore_t ready = dispatch_semaphore_create(0);
    __block SCContentFilter *filter = nil;
    void (^receive)(SCShareableContent *, NSError *) = ^(SCShareableContent *content, NSError *error) {
        if (!error) filter = railFilter(content, displayID, windowID, local);
        dispatch_semaphore_signal(ready);
    };
    if (local) {
        if (@available(macOS 14.4, *)) {
            [SCShareableContent getCurrentProcessShareableContentWithCompletionHandler:receive];
        } else return nil;
    } else {
        [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
            completionHandler:receive];
    }
    if (dispatch_semaphore_wait(ready, deadline)) return nil;
    return filter;
}

API_AVAILABLE(macos(14.0))
static CGImageRef captureWithFilter(SCContentFilter *filter, dispatch_time_t deadline) CF_RETURNS_RETAINED {
    if (!filter) return NULL;
    SCStreamConfiguration *config = [SCStreamConfiguration new];
    config.width = (size_t)round(filter.contentRect.size.width * filter.pointPixelScale);
    config.height = (size_t)round(filter.contentRect.size.height * filter.pointPixelScale);
    if (!config.width || !config.height) return NULL;
    config.showsCursor = NO;
    __block id image = nil;
    dispatch_semaphore_t finished = dispatch_semaphore_create(0);
    [SCScreenshotManager captureImageWithFilter:filter configuration:config
        completionHandler:^(CGImageRef captured, NSError *error) {
            if (!error && captured) image = (__bridge id)captured;
            dispatch_semaphore_signal(finished);
        }];
    if (dispatch_semaphore_wait(finished, deadline) || !image) return NULL;
    return CGImageRetain((__bridge CGImageRef)image);
}

// No prewarming, retained filter, or ongoing screen stream. The usual
// permission checks run before this entry point, and ScreenCaptureKit still
// authorizes the actual full-display capture independently.
bool syncshot_capture_display_png(uint32_t displayID, uint32_t windowToExclude, const char *path,
                                  uint64_t *pixelsReadyMs, uint64_t *filterMs, bool *usedLocal,
                                  void *context, void (*receive)(void *, const uint8_t *, size_t)) {
    if (@available(macOS 14.0, *)) {
        @autoreleasepool {
            double start = NSProcessInfo.processInfo.systemUptime;
            dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC);
            __attribute__((objc_precise_lifetime)) id image = nil;
            // Some systems omit the target from the redacted list. Keep
            // the original authorized lookup and the same total timeout.
            for (int pass = 0; pass < 2 && !image; ++pass) {
                if (NSProcessInfo.processInfo.systemUptime - start >= 2) break;
                @autoreleasepool {
                    SCContentFilter *filter = lookupRailFilter(displayID, windowToExclude, pass == 0, deadline);
                    if (!filter) continue;
                    if (NSProcessInfo.processInfo.systemUptime - start >= 2) break;
                    *filterMs = (uint64_t)((NSProcessInfo.processInfo.systemUptime - start) * 1000);
                    *usedLocal = pass == 0;
                    image = CFBridgingRelease(captureWithFilter(filter, deadline));
                }
            }
            if (!image) return false;
            *pixelsReadyMs = (uint64_t)((NSProcessInfo.processInfo.systemUptime - start) * 1000);
            CGImageRef screenshot = (__bridge CGImageRef)image;
            // Release JPEG scratch objects before allocating the PNG bitmap.
            @autoreleasepool { makePreview(screenshot, context, receive); }
            if (writeFastPNG(screenshot, path)) return true;

            // Keep ImageIO as a fallback for unsupported bitmap layouts.
            NSURL *url = [NSURL fileURLWithFileSystemRepresentation:path isDirectory:NO relativeToURL:nil];
            CGImageDestinationRef destination = CGImageDestinationCreateWithURL(
                (__bridge CFURLRef)url, CFSTR("public.png"), 1, NULL);
            if (!destination) return false;
            CGImageDestinationAddImage(destination, screenshot, NULL);
            bool saved = CGImageDestinationFinalize(destination);
            CFRelease(destination);
            return saved;
        }
    }
    return false;
}
