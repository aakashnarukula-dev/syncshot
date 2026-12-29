// Deterministic offscreen frames. The release Mac must exercise both paths.
#import <AppKit/AppKit.h>
#import "../src/rail_genie.h"
#include <assert.h>

static void waitFor(BOOL (^done)(void)) {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:30];
    while (!done()) {
        assert(deadline.timeIntervalSinceNow > 0);
        [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.002]];
    }
}

static NSBitmapImageRep *frame(SyncShotGenie *view, double progress) {
    view.progress = progress;
    [view renderFrame];
    waitFor(^BOOL{ return !view.inFlight; });
    CGImageRef result = (__bridge CGImageRef)view.surface.contents;
    assert(result);
    return [[NSBitmapImageRep alloc] initWithCGImage:result];
}

static void checkScale(NSInteger scale) {
    NSBitmapImageRep *pattern = genieBuffer(1024*scale, 214*scale);
    // Directional pattern catches flipped, stretched or stale frame contents.
    NSInteger w = pattern.pixelsWide, h = pattern.pixelsHigh;
    unsigned char *bytes = pattern.bitmapData;
    for (NSInteger y = 0; y < h; y++) {
        for (NSInteger x = 0; x < w; x++) {
            unsigned char *pixel = bytes + y * w * 4 + x * 4;
            pixel[0] = x * 255 / w;
            pixel[1] = y * 255 / h;
            pixel[2] = 192;
            pixel[3] = 255;
        }
    }
    NSImage *image = [[NSImage alloc] initWithCGImage:pattern.CGImage size:NSMakeSize(1024, 214)];
    SyncShotGenie *view = [[SyncShotGenie alloc] initWithFrame:NSMakeRect(0, 0, 1024, 214)];
    view.wantsLayer = YES;
    view.anchor = 338;
    [view start:image];
    [view.clock invalidate];
    view.clock = nil;
    id<MTLTexture> texture = view.texture;
    assert(texture);
    for (NSNumber *t in @[@.08, @.25, @.4, @.65, @.85, @1]) {
        @autoreleasepool {
            view.texture = texture;
            NSBitmapImageRep *gpu = frame(view, t.doubleValue);
            assert(view.texture == texture);
            view.texture = nil;
            NSBitmapImageRep *cpu = frame(view, t.doubleValue);
            assert(cpu.pixelsWide == gpu.pixelsWide && cpu.pixelsHigh == gpu.pixelsHigh);
            for (NSInteger y = 5; y < cpu.pixelsHigh; y += 31) {
                for (NSInteger x = 5; x < cpu.pixelsWide; x += 41) {
                    NSColor *a = [[cpu colorAtX:x y:y] colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
                    NSColor *b = [[gpu colorAtX:x y:y] colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
                    assert(fabs(a.alphaComponent - b.alphaComponent) < .01);
                    assert(fabs(a.redComponent - b.redComponent) < .025);
                    assert(fabs(a.greenComponent - b.greenComponent) < .025);
                    assert(fabs(a.blueComponent - b.blueComponent) < .025);
                }
            }
            if (t.doubleValue == .4) {
                assert([gpu colorAtX:338*scale y:100*scale].alphaComponent > .99);
                assert([gpu colorAtX:5 y:5].alphaComponent == 0);
                assert([gpu colorAtX:338*scale y:gpu.pixelsHigh-2].alphaComponent == 0);
            }
        }
    }
}

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [SyncShotGenieGPU prepare];
        waitFor(^BOOL{ return genieGPU != nil; });
        checkScale(1);
        checkScale(2);
        puts("Metal and CPU classic genie frames match at 1x and 2x");
    }
}
