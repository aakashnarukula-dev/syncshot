#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

// Called only on the capture blocking pool. No capture stream stays alive.
bool syncshot_capture_display_png(uint32_t displayID, uint32_t windowToExclude, const char *path) {
    if (@available(macOS 14.0, *)) {
        @autoreleasepool {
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

            // Encode on the caller's worker, after the image has arrived. A
            // timed-out request therefore can't race the CLI fallback's file.
            NSURL *url = [NSURL fileURLWithFileSystemRepresentation:path isDirectory:NO relativeToURL:nil];
            CGImageDestinationRef destination = CGImageDestinationCreateWithURL(
                (__bridge CFURLRef)url, CFSTR("public.png"), 1, NULL);
            if (!destination) return false;
            CGImageDestinationAddImage(destination, (__bridge CGImageRef)image, NULL);
            bool saved = CGImageDestinationFinalize(destination);
            CFRelease(destination);
            return saved;
        }
    }
    return false;
}
