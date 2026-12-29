// Deform a single in-memory snapshot of the shelf. No screen capture, file
// access, duplicate WebViews or image decodes are needed for the animation.
#import <WebKit/WebKit.h>
#import <QuartzCore/QuartzCore.h>
#import "rail_metal.h"

static const double genieDuration = 0.420;

static CGFloat genieClamp(CGFloat value) {
    return MAX(0, MIN(1, value));
}

// Classic genie (A). The bottom opens before the neck leaves the launcher.
// Progress is reversible, so even a mid-flight reversal follows the same path.
static CGRect genieRow(CGFloat t, CGFloat v, CGFloat width, CGFloat anchor) {
    CGFloat s = genieClamp((t - .44 * (1 - v)) / .56);
    CGFloat spread = s * s * (3 - 2 * s);
    CGFloat w = 32 + (width - 32) * spread;
    CGFloat center = anchor + (width / 2 - anchor) * spread;
    return CGRectMake(center - w / 2, 0, w, 1);
}

@interface SyncShotGenie : NSView
@property(strong) NSBitmapImageRep *snapshot;
@property(strong) CALayer *surface;
@property CGFloat anchor;
@property CGFloat progress;
@property BOOL closing;
@property NSTimeInterval lastTick;
@property(strong) id clock;
@property(nonatomic, assign) CGContextRef output;
@property NSUInteger snapshotRequest;
@property(strong) id<MTLTexture> texture;
@property BOOL inFlight;
@property(strong) NSMutableArray<id<MTLBuffer>> *buffers;
@property(copy) void (^finished)(BOOL);
@end

// Use premultiplied RGBA buffers. Cropping and
// color-converting a CGImage for every horizontal line misses the frame budget.
static NSBitmapImageRep *genieBuffer(NSInteger w, NSInteger h) {
    return [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL pixelsWide:w pixelsHigh:h
        bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO
        colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:4*w bitsPerPixel:32];
}

// Interpolate pairs of 8-bit channels independently in 16-bit lanes.
static inline uint32_t genieMix(uint32_t a, uint32_t b, unsigned weight) {
    const uint32_t mask = 0x00ff00ff;
    unsigned inv = 256 - weight;
    uint32_t even = (a & mask) * inv + (b & mask) * weight;
    uint32_t odd = ((a >> 8) & mask) * inv + ((b >> 8) & mask) * weight;
    return ((even >> 8) & mask) | (odd & ~mask);
}

@implementation SyncShotGenie
- (NSView *)hitTest:(NSPoint)point { return nil; }
- (void)renderFrame {
    double t = self.progress;
    if (!self.snapshot || t <= 0) return;
    NSInteger w = self.snapshot.pixelsWide, h = self.snapshot.pixelsHigh;
    double remaining = 1 - genieClamp(t * 1.28);
    NSInteger rows = ceil(h * (1 - remaining * remaining * remaining));
    if (self.texture) {
        // Drop obsolete ticks under pressure. Never queue work behind a
        // slow frame or wait for the GPU on the input thread.
        if (self.inFlight) return;
        __weak SyncShotGenie *weakSelf = self;
        id<MTLTexture> texture = self.texture;
        float args[] = {t, rows, 32 / NSWidth(self.bounds), self.anchor / NSWidth(self.bounds)};
        self.inFlight = [genieGPU render:texture args:args buffers:self.buffers completion:^(id frame) {
            SyncShotGenie *current = weakSelf;
            if (!current || current.texture != texture) return;
            current.inFlight = NO;
            if (!frame) { current.texture = nil; return; }
            current.surface.contents = frame;
            current.surface.opacity = genieClamp(t * 14);
        }];
        if (self.inFlight) return;
        self.texture = nil;
    }
    const uint32_t *source = (const uint32_t *)self.snapshot.bitmapData;
    // Reuse one context. Core Graphics preserves any immutable frames still
    // owned by Core Animation when we begin writing the next frame.
    if (!_output) {
        CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
        _output = CGBitmapContextCreate(NULL, w, h, 8, 0, rgb,
            kCGBitmapByteOrder32Big | (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
        CGColorSpaceRelease(rgb);
        if (!_output) { self.finished(self.closing); return; }
    }
    CGContextClearRect(self.output, CGRectMake(0, 0, w, h));
    uint32_t *dest = CGBitmapContextGetData(self.output);
    NSInteger pitch = CGBitmapContextGetBytesPerRow(self.output) / sizeof(*dest);
    double stretch = .11 * sin(M_PI * t), scale = w / NSWidth(self.bounds);
    for (NSInteger y = 0; y < rows; ++y) {
        double v = (y + .5) / rows;
        CGRect line = genieRow(t, v, NSWidth(self.bounds), self.anchor);
        double left = CGRectGetMinX(line) * scale, right = CGRectGetMaxX(line) * scale;
        NSInteger x0 = MAX(0, lround(left)), x1 = MIN(w, lround(right));
        double sy = fmin(h - 1, fmax(0, (v + stretch * sin(M_PI * v)) * h - .5));
        NSInteger iy = (NSInteger)sy;
        unsigned fraction = (unsigned)((sy - iy) * 256);
        const uint32_t *upper = source + iy * w;
        const uint32_t *lower = source + MIN(h - 1, iy + 1) * w;
        double step = w / (right - left);
        // Fixed-point horizontal interpolation avoids two floating-point
        // clamps and conversions per Retina pixel on the AppKit thread.
        int64_t offset = llround(((x0 + .5 - left) * step - .5) * 65536);
        int64_t stride = llround(step * 65536);
        for (NSInteger x = x0; x < x1; ++x, offset += stride) {
            int64_t sx = MAX(0, MIN(offset, (w - 1) * 65536));
            NSInteger a = sx >> 16, b = MIN(w - 1, a + 1);
            unsigned weight = (sx >> 8) & 255;
            dest[y*pitch+x] = genieMix(genieMix(upper[a], upper[b], weight),
                                   genieMix(lower[a], lower[b], weight), fraction);
        }
    }
    CGImageRef frame = CGBitmapContextCreateImage(self.output);
    if (!frame) { self.finished(self.closing); return; }
    self.surface.contents = (__bridge id)frame;
    CGImageRelease(frame);
    self.surface.opacity = genieClamp(t * 14);
}
- (void)advance:(__unused id)sender {
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    double step = (now - self.lastTick) / genieDuration;
    self.lastTick = now;
    self.progress = genieClamp(self.progress + (self.closing ? -step : step));
    if (self.closing ? self.progress <= 0 : self.progress >= 1) {
        self.finished(self.closing);
    } else {
        [self renderFrame];
    }
}
- (void)start:(NSImage *)image {
    CGImageRef pixels = [image CGImageForProposedRect:NULL context:nil hints:nil];
    if (!pixels) { self.finished(self.closing); return; }
    NSInteger w = CGImageGetWidth(pixels), h = CGImageGetHeight(pixels);
    if (self.snapshot && (self.snapshot.pixelsWide != w || self.snapshot.pixelsHigh != h)) {
        self.finished(self.closing);
        return;
    }
    self.snapshot = genieBuffer(w, h);
    if (!self.snapshot.bitmapData) { self.finished(self.closing); return; }
    CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(self.snapshot.bitmapData, w, h, 8, w * 4,
                                             rgb, (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
    CGColorSpaceRelease(rgb);
    if (!ctx) { self.finished(self.closing); return; }
    CGContextSetBlendMode(ctx, kCGBlendModeCopy);
    CGContextDrawImage(ctx, CGRectMake(0, 0, w, h), pixels);
    CGContextRelease(ctx);
    if (!self.buffers) self.buffers = [NSMutableArray array];
    self.texture = [genieGPU texture:self.snapshot];
    self.inFlight = NO;
    // Replacing a snapshot during a capture must not reset the timeline.
    if (self.surface) { [self renderFrame]; return; }
    self.surface = [CALayer layer];
    self.surface.frame = self.bounds;
    self.surface.actions = @{@"contents":NSNull.null, @"opacity":NSNull.null};
    if (self.closing) self.surface.contents = (__bridge id)pixels;
    [self.layer addSublayer:self.surface];
    self.lastTick = NSProcessInfo.processInfo.systemUptime;
    // Match the actual display cadence. A screen link continues to tick
    // when a capture temporarily orders the window out.
    if (@available(macOS 14.0, *)) {
        if (self.window.screen) {
            self.clock = [self.window.screen displayLinkWithTarget:self selector:@selector(advance:)];
            [self.clock addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
        }
    }
    if (!self.clock) {
        self.clock = [NSTimer timerWithTimeInterval:1.0 / 60 target:self selector:@selector(advance:)
                                          userInfo:nil repeats:YES];
        [NSRunLoop.mainRunLoop addTimer:self.clock forMode:NSRunLoopCommonModes];
    }
    [self renderFrame];
}
- (void)viewWillMoveToWindow:(NSWindow *)newWindow {
    if (!newWindow) {
        self.texture = nil;
        self.buffers = nil;
        [self.clock invalidate];
        self.clock = nil;
    }
    [super viewWillMoveToWindow:newWindow];
}
- (void)dealloc { if (_output) CGContextRelease(_output); }
@end
