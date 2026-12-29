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

// Create the rail preview while the display pixels are resident. Returning a
// small JPEG avoids a second full-resolution PNG read and decode in WebKit.
static void makePreview(CGImageRef image, void *context,
                        void (*receive)(void *, const uint8_t *, size_t)) {
    size_t w = CGImageGetWidth(image), h = CGImageGetHeight(image);
    if (!w || !h || !receive) return;
    double scale = MIN(1.0, 512.0 / MAX(w, h));
    w = MAX(1, lround(w * scale));
    h = MAX(1, lround(h * scale));
    CGColorSpaceRef color = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef bitmap = CGBitmapContextCreate(NULL, w, h, 8, 0, color,
        (CGBitmapInfo)kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little);
    CGColorSpaceRelease(color);
    if (!bitmap) return;
    CGContextSetInterpolationQuality(bitmap, kCGInterpolationLow);
    CGContextDrawImage(bitmap, CGRectMake(0, 0, w, h), image);
    CGImageRef small = CGBitmapContextCreateImage(bitmap);
    CGContextRelease(bitmap);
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

// Called only on the capture blocking pool. No capture stream stays alive.
bool syncshot_capture_display_png(uint32_t displayID, uint32_t windowToExclude, const char *path, uint64_t *pixelsReadyMs,
                                  void *context, void (*receive)(void *, const uint8_t *, size_t)) {
    if (@available(macOS 14.0, *)) {
        @autoreleasepool {
            double start = NSProcessInfo.processInfo.systemUptime;
            __block id image = nil;
            dispatch_semaphore_t finished = dispatch_semaphore_create(0);
            [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                onScreenWindowsOnly:YES
                completionHandler:^(SCShareableContent *content, NSError *error) {
                    SCDisplay *display = nil;
                    for (SCDisplay *candidate in content.displays) {
                        if (candidate.displayID == displayID) {
                            display = candidate;
                            break;
                        }
                    }
                    if (error || !display) {
                        dispatch_semaphore_signal(finished);
                        return;
                    }

                    NSArray<SCWindow *> *excluded = @[];
                    if (windowToExclude != 0) {
                        for (SCWindow *window in content.windows) {
                            if (window.windowID == windowToExclude) {
                                excluded = @[window];
                                break;
                            }
                        }
                        // Never silently capture our own rail when the window
                        // list races a display or space transition. Let Rust
                        // use its hide-and-capture fallback.
                        if (!excluded.count) {
                            dispatch_semaphore_signal(finished);
                            return;
                        }
                    }
                    SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display
                                                                       excludingWindows:excluded];
                    SCStreamConfiguration *config = [SCStreamConfiguration new];
                    config.width = (size_t)round(filter.contentRect.size.width * filter.pointPixelScale);
                    config.height = (size_t)round(filter.contentRect.size.height * filter.pointPixelScale);
                    config.showsCursor = NO;
                    [SCScreenshotManager captureImageWithFilter:filter configuration:config
                        completionHandler:^(CGImageRef captured, NSError *captureError) {
                            if (!captureError && captured) image = (__bridge id)captured;
                            dispatch_semaphore_signal(finished);
                        }];
                }];

            if (dispatch_semaphore_wait(finished, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC))
                || !image) return false;

            *pixelsReadyMs = (uint64_t)((NSProcessInfo.processInfo.systemUptime - start) * 1000);
            CGImageRef screenshot = (__bridge CGImageRef)image;
            // Never pass borrowed Rust pointers to asynchronous completion blocks.
            makePreview(screenshot, context, receive);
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
