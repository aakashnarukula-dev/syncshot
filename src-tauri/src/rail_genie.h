// Deform a single in-memory snapshot of the shelf. No screen capture, file
// access, duplicate WebViews or image decodes are needed for the animation.
#import <WebKit/WebKit.h>
#import <QuartzCore/QuartzCore.h>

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
@property(strong) NSTimer *clock;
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
    const uint32_t *source = (const uint32_t *)self.snapshot.bitmapData;
    // Core Animation may still be displaying the previous immutable image.
    // Give each frame its own backing and avoid a second CPU color conversion.
    NSBitmapImageRep *output = genieBuffer(w, h);
    uint32_t *dest = (uint32_t *)output.bitmapData;
    if (!dest) { self.finished(self.closing); return; }
    memset(dest, 0, h * w * sizeof(*dest));
    double remaining = 1 - genieClamp(t * 1.28);
    NSInteger rows = ceil(h * (1 - remaining * remaining * remaining));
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
        for (NSInteger x = x0; x < x1; ++x) {
            double sx = fmin(w - 1, fmax(0, (x + .5 - left) * step - .5));
            NSInteger a = (NSInteger)sx, b = MIN(w - 1, a + 1);
            unsigned weight = (unsigned)((sx - a) * 256);
            dest[y*w+x] = genieMix(genieMix(upper[a], upper[b], weight),
                                   genieMix(lower[a], lower[b], weight), fraction);
        }
    }
    self.surface.contents = (__bridge id)output.CGImage;
    self.surface.opacity = genieClamp(t * 14);
}
- (void)advance {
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
    self.surface = [CALayer layer];
    self.surface.frame = self.bounds;
    self.surface.actions = @{@"contents":NSNull.null, @"opacity":NSNull.null};
    [self.layer addSublayer:self.surface];
    self.lastTick = NSProcessInfo.processInfo.systemUptime;
    __weak SyncShotGenie *weakSelf = self;
    self.clock = [NSTimer timerWithTimeInterval:1.0 / 60 repeats:YES block:^(NSTimer *_) {
        [weakSelf advance];
    }];
    [[NSRunLoop mainRunLoop] addTimer:self.clock forMode:NSRunLoopCommonModes];
    [self renderFrame];
}
- (void)dealloc { [_clock invalidate]; }
@end
