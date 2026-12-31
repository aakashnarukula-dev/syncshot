// Metadata only. Verify the real macOS exclusion filter without prompting
// for Screen Recording or reading the contents of the user's display.
#import <AppKit/AppKit.h>
#import "../src/fullscreen_capture.m"
#include <assert.h>

bool syncshot_write_fullscreen_png(const char *path, uint8_t *pixels, uint32_t width,
    uint32_t height, const uint8_t *profile, size_t profileSize) {
    abort(); // This test must never encode a real screenshot.
}

static void collectPreview(void *context, const uint8_t *bytes, size_t length) {
    [(__bridge NSMutableData *)context appendBytes:bytes length:length];
}

// Compare the JPEG as rendered in sRGB to known source colors. Only
// sample solid interiors, away from JPEG edges and chroma subsampling.
static void checkPreview(CFStringRef colorSpace, size_t width, size_t height) {
    CGColorSpaceRef rgb = CGColorSpaceCreateWithName(colorSpace);
    CGContextRef bitmap = CGBitmapContextCreate(NULL, width, height, 8, 0, rgb,
        (CGBitmapInfo)kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
    assert(bitmap);
    CGColorSpaceRelease(rgb);
    CGContextSetRGBFillColor(bitmap, .72, .35, .25, 1);
    CGContextFillRect(bitmap, CGRectMake(0, 0, width, height));
    CGContextSetRGBFillColor(bitmap, .20, .54, .80, 1);
    CGContextFillRect(bitmap, CGRectMake(width/2, 0, width/2, height));
    CGImageRef original = CGBitmapContextCreateImage(bitmap);
    CGContextRelease(bitmap);
    NSMutableData *jpeg = [NSMutableData data];
    makePreview(original, (__bridge void *)jpeg, collectPreview);
    NSBitmapImageRep *result = [NSBitmapImageRep imageRepWithData:jpeg];
    // Render the reference directly into sRGB, as in 0.2.54. AppKit's
    // colorAtX can otherwise report device-space values for a P3 bitmap.
    CGColorSpaceRef srgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGImageRef direct = scaledPreview(original, 32, 16, srgb);
    CGColorSpaceRelease(srgb);
    NSBitmapImageRep *reference = [[NSBitmapImageRep alloc] initWithCGImage:direct];
    CGImageRelease(direct);
    CGImageRelease(original);
    CGFloat scale = MIN(1.0, 512.0 / MAX(width, height));
    assert(result && result.pixelsWide == lround(width * scale));
    assert(result.pixelsHigh == lround(height * scale));
    for (int x = 1; x <= 3; x += 2) {
        NSColor *a = [[reference colorAtX:x * 8 y:8] colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
        NSColor *b = [[result colorAtX:x * result.pixelsWide/4 y:result.pixelsHigh/2] colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
        assert(a && b);
        assert(fabs(a.redComponent - b.redComponent) < .025);
        assert(fabs(a.greenComponent - b.greenComponent) < .025);
        assert(fabs(a.blueComponent - b.blueComponent) < .025);
    }
}

int main(void) {
    @autoreleasepool {
        checkPreview(kCGColorSpaceDisplayP3, 3420, 2224);
        checkPreview(kCGColorSpaceSRGB, 640, 960);
        checkPreview(kCGColorSpaceDisplayP3, 320, 180);
        puts("Display P3 and sRGB preview size and colors passed");
        if (@available(macOS 14.4, *)) {
            [NSApplication sharedApplication];
            NSWindow *rail = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 40, 38)
                styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
            rail.alphaValue = 0;
            rail.ignoresMouseEvents = YES;
            [rail orderBack:nil];
            NSWindow *other = [[NSWindow alloc] initWithContentRect:NSMakeRect(60, 0, 40, 30)
                styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
            other.alphaValue = 0;
            other.ignoresMouseEvents = YES;
            [other orderBack:nil];
            uint32_t otherID = (uint32_t)other.windowNumber;
            uint32_t windowID = (uint32_t)rail.windowNumber;
            uint32_t displayID = CGMainDisplayID();
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                @autoreleasepool {
                    dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC);
                    SCContentFilter *filter = lookupRailFilter(displayID, windowID, YES, deadline);
                    assert(filter && filter.pointPixelScale > 0);
                    if (@available(macOS 15.2, *)) {
                        for (SCWindow *included in filter.includedWindows) {
                            assert(included.windowID != windowID && included.windowID != otherID);
                        }
                    }
                    assert(CGSizeEqualToSize(filter.contentRect.size, CGDisplayBounds(displayID).size));
                    assert(!lookupRailFilter(displayID, UINT32_MAX, YES, deadline));
                    assert(!lookupRailFilter(UINT32_MAX, windowID, YES, deadline));
                    dispatch_async(dispatch_get_main_queue(), ^{
                        [other orderOut:nil];
                        [rail orderOut:nil];
                        puts("Own-window lookup matched the display and refused missing IDs");
                        exit(0);
                    });
                }
            });
            [NSApp run];
        }
    }
}
