#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>

static NSScreen *railScreenAtPoint(NSPoint point) {
    for (NSScreen *screen in NSScreen.screens) {
        if (NSPointInRect(point, screen.frame)) return screen;
    }
    return nil;
}

static NSRect centeredRailFrame(NSRect screen, NSRect usable, CGFloat width, CGFloat height) {
    CGFloat center = NSMidY(screen);
    // Leave equal room on both sides of the display midpoint, even when the
    // Dock takes up more space than the menu bar.
    CGFloat room = MIN(center - NSMinY(usable), NSMaxY(usable) - center);
    if (room <= 0) {
        center = NSMidY(usable);
        room = NSHeight(usable) / 2;
    }
    height = MIN(height, 2 * room);
    return NSMakeRect(NSMinX(usable), center - height / 2, MIN(width, NSWidth(usable)), height);
}

static NSRect glassFrame(NSRect bounds, BOOL expanded) {
    if (expanded) return bounds;
    // Match the web panel's translateX(-16%) scaleX(0.55) scaleY(0.82).
    return NSMakeRect(NSMinX(bounds) - NSWidth(bounds) * 0.16,
                      NSMidY(bounds) - NSHeight(bounds) * 0.41,
                      NSWidth(bounds) * 0.55, NSHeight(bounds) * 0.82);
}

static NSImage *railGlassMask(void) {
    const CGFloat radius = 20;
    NSImage *mask = [NSImage imageWithSize:NSMakeSize(41, 41) flipped:NO drawingHandler:^BOOL(NSRect rect) {
        [NSColor.blackColor setFill];
        [[NSBezierPath bezierPathWithRoundedRect:rect xRadius:radius yRadius:radius] fill];
        NSRectFill(NSMakeRect(NSMinX(rect), NSMinY(rect), radius, NSHeight(rect)));
        return YES;
    }];
    mask.capInsets = NSEdgeInsetsMake(radius, radius, radius, radius);
    mask.resizingMode = NSImageResizingModeStretch;
    return mask;
}

// WebKit can consume a mouse-down to end scrolling or a previous native drag.
// Observe events delivered to this rail window only. The webview still owns
// hit testing and actions for each thumbnail, including its corner buttons.
@interface SyncShotRailMouse : NSObject
@property(weak) WKWebView *view;
@property(strong) id token;
@property(strong) NSTimer *followTimer;
@property(strong) NSTrackingArea *cursorArea;
// Retain the requested size so it can be restored on a larger display.
@property CGFloat preferredWidth;
@property CGFloat preferredHeight;
@property(strong) NSVisualEffectView *glass;
@property BOOL glassExpanded;
@property BOOL glassAnimating;
@property BOOL tracking;
@property BOOL pill;
@property NSPoint origin;
@property NSTimeInterval lastHover;
@property BOOL ownsPointingCursor;
@property BOOL cursorProbePending;
@property BOOL cursorProbeQueued;
@property BOOL cursorSuppressedForDrag;
@end

@implementation SyncShotRailMouse
- (void)removeGlass {
    [self.glass removeFromSuperview];
    self.glass = nil;
    self.glassExpanded = NO;
    self.glassAnimating = NO;
}
- (void)layoutGlass {
    if (!self.glassAnimating && self.glassExpanded) {
        self.glass.frame = self.glass.superview.bounds;
    }
}
- (void)showGlass:(BOOL)expanded duration:(double)duration {
    NSView *container = self.view.window.contentView;
    if (!container || self.preferredWidth <= 24 || (!expanded && !self.glass)) return;

    NSVisualEffectView *glass = self.glass;
    if (!glass) {
        glass = [[NSVisualEffectView alloc] initWithFrame:glassFrame(container.bounds, NO)];
        glass.material = NSVisualEffectMaterialPopover;
        glass.blendingMode = NSVisualEffectBlendingModeBehindWindow;
        glass.state = NSVisualEffectStateActive;
        glass.maskImage = railGlassMask();
        glass.alphaValue = 0;
        [container addSubview:glass positioned:NSWindowBelow relativeTo:nil];
        self.glass = glass;
    }
    self.glassExpanded = expanded;
    NSRect target = glassFrame(container.bounds, expanded);
    CGFloat opacity = expanded ? 1 : 0;
    if (duration <= 0) {
        self.glassAnimating = NO;
        glass.frame = target;
        glass.alphaValue = opacity;
        return;
    }

    self.glassAnimating = YES;
    __weak SyncShotRailMouse *weakMouse = self;
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
        context.duration = duration;
        context.timingFunction = expanded
            ? [CAMediaTimingFunction functionWithControlPoints:0.16 :1 :0.3 :1]
            : [CAMediaTimingFunction functionWithControlPoints:0.7 :0 :0.84 :0];
        [glass.animator setFrame:target];
        [glass.animator setAlphaValue:opacity];
    } completionHandler:^{
        SyncShotRailMouse *mouse = weakMouse;
        if (mouse.glass != glass || mouse.glassExpanded != expanded) return;
        mouse.glassAnimating = NO;
        [mouse layoutGlass];
    }];
}

- (BOOL)isPillPoint:(NSPoint)point {
    NSRect bounds = self.view.bounds;
    return NSPointInRect(point, bounds) && point.x < 24 && fabs(point.y - NSMidY(bounds)) <= 36;
}
- (void)setPointingCursor:(BOOL)pointing {
    if (pointing) {
        [NSCursor.pointingHandCursor set];
    } else if (self.ownsPointingCursor && NSCursor.currentCursor == NSCursor.pointingHandCursor) {
        [NSCursor.arrowCursor set];
    }
    self.ownsPointingCursor = pointing;
}
- (BOOL)cursorPoint:(NSPoint *)point {
    WKWebView *view = self.view;
    NSWindow *window = view.window;
    NSPoint pointer = NSEvent.mouseLocation;
    if (!window.isVisible || !window.isOnActiveSpace || window.attachedSheet ||
        !NSPointInRect(pointer, window.frame) ||
        [NSWindow windowNumberAtPoint:pointer belowWindowWithWindowNumber:0] != window.windowNumber) return NO;
    *point = [view convertPoint:[window convertPointFromScreen:pointer] fromView:nil];
    return NSPointInRect(*point, view.bounds);
}
- (void)refreshCursor {
    if (self.cursorSuppressedForDrag && (NSEvent.pressedMouseButtons & 1)) return;
    self.cursorSuppressedForDrag = NO;
    NSPoint point;
    if (![self cursorPoint:&point]) {
        [self setPointingCursor:NO];
        return;
    }
    if ([self isPillPoint:point]) {
        [self setPointingCursor:YES];
        return;
    }
    WKWebView *view = self.view;
    if (NSWidth(view.bounds) < 40) {
        [self setPointingCursor:NO];
        return;
    }
    if (self.cursorProbePending) {
        self.cursorProbeQueued = YES;
        return;
    }

    // Ask WebKit about the actual target so scrolling, clipped thumbnails and
    // overlays use the same hit testing as clicks. Keep one probe in flight.
    self.cursorProbePending = YES;
    CGFloat y = view.isFlipped ? point.y : NSHeight(view.bounds) - point.y;
    NSString *script = [NSString stringWithFormat:
        @"!!document.elementFromPoint(%ld,%ld)?.closest('[data-rail-image]')",
        (long)floor(point.x), (long)floor(y)];
    __weak SyncShotRailMouse *weakMouse = self;
    [view evaluateJavaScript:script completionHandler:^(id result, NSError *error) {
        SyncShotRailMouse *mouse = weakMouse;
        if (!mouse) return;
        mouse.cursorProbePending = NO;
        NSPoint current;
        if (!mouse.cursorSuppressedForDrag && [mouse cursorPoint:&current]) {
            [mouse setPointingCursor:[mouse isPillPoint:current] ||
                (!error && [result isKindOfClass:NSNumber.class] && [result boolValue])];
        } else {
            [mouse setPointingCursor:NO];
        }
        if (mouse.cursorProbeQueued) {
            mouse.cursorProbeQueued = NO;
            [mouse refreshCursor];
        }
    }];
}
- (void)mouseMoved:(__unused NSEvent *)event { [self refreshCursor]; }
- (void)mouseEntered:(__unused NSEvent *)event { [self refreshCursor]; }
- (void)mouseExited:(__unused NSEvent *)event { [self refreshCursor]; }
- (BOOL)isHoveredAt:(NSPoint)pointer {
    NSWindow *window = self.view.window;
    if (!window.isVisible || !window.isOnActiveSpace || fabs(NSWidth(window.frame) - 240) > 1) {
        self.lastHover = 0;
        return NO;
    }
    if (!NSPointInRect(pointer, window.frame)) return NO;
    self.lastHover = NSProcessInfo.processInfo.systemUptime;
    return YES;
}
- (void)followPointer {
    NSWindow *window = self.view.window;
    NSPoint pointer = NSEvent.mouseLocation;
    [self isHoveredAt:pointer];
    [self refreshCursor];
    if (!window.isVisible || window.attachedSheet || NSEvent.pressedMouseButtons ||
        self.preferredHeight <= 0) return;
    NSRect frame = window.frame;
    NSScreen *screen = NSPointInRect(pointer, frame) ? window.screen : railScreenAtPoint(pointer);
    screen = screen ?: window.screen;
    if (!screen) return;
    NSRect target = centeredRailFrame(screen.frame, screen.visibleFrame,
                                     self.preferredWidth, self.preferredHeight);
    if (!NSEqualRects(frame, target)) {
        [window setFrame:target display:YES];
        [self layoutGlass];
    }
}
- (NSEvent *)handle:(NSEvent *)event {
    WKWebView *view = self.view;
    if (!view || !view.window || event.window != view.window) return event;
    NSPoint point = [view convertPoint:event.locationInWindow fromView:nil];
    CGFloat y = view.isFlipped ? point.y : NSHeight(view.bounds) - point.y;
    if (event.type == NSEventTypeLeftMouseUp) {
        BOOL clicked = self.tracking && NSPointInRect(point, view.bounds) &&
                       hypot(point.x - self.origin.x, point.y - self.origin.y) < 5;
        BOOL handled = self.pill;
        self.pill = NO;
        self.tracking = NO;
        self.cursorSuppressedForDrag = NO;
        [self refreshCursor];
        NSString *script = [NSString stringWithFormat:@"window.dispatchEvent(new CustomEvent('syncshot-rail-release',{detail:{click:%@,x:%ld,y:%ld}}))",
                            clicked ? @"true" : @"false", (long)floor(point.x), (long)floor(y)];
        [view evaluateJavaScript:script completionHandler:nil];
        return handled ? nil : event;
    }
    if (event.type == NSEventTypeLeftMouseDown) {
        NSRect bounds = view.bounds;
        self.origin = point;
        self.tracking = NSPointInRect(point, bounds);
        self.pill = [self isPillPoint:point];
        [self refreshCursor];
        if (self.pill) {
            self.tracking = NO;
            [view evaluateJavaScript:@"window.dispatchEvent(new Event('syncshot-rail-pill'))" completionHandler:nil];
            return nil;
        }
        if (self.tracking) {
            NSString *script = [NSString stringWithFormat:@"window.dispatchEvent(new CustomEvent('syncshot-rail-press',{detail:{x:%ld,y:%ld}}))",
                (long)floor(point.x), (long)floor(y)];
            [view evaluateJavaScript:script completionHandler:nil];
        }
    } else if (self.tracking && hypot(point.x - self.origin.x, point.y - self.origin.y) >= 5) {
        self.tracking = NO;
        // The native drag session owns the pointer and drop badges now.
        self.cursorSuppressedForDrag = YES;
        [self setPointingCursor:NO];
        [view evaluateJavaScript:@"window.dispatchEvent(new Event('syncshot-rail-drag'))" completionHandler:nil];
    }
    return self.pill ? nil : event;
}
- (void)dealloc {
    [_followTimer invalidate];
    if (_token) [NSEvent removeMonitor:_token];
}
@end

static char key;

void syncshot_set_rail_glass(void *rawView, bool expanded, double duration) {
    SyncShotRailMouse *mouse = objc_getAssociatedObject((__bridge WKWebView *)rawView, &key);
    [mouse showGlass:expanded duration:duration];
}

bool syncshot_rail_hover_blocks_close(void *rawView, double idleSeconds) {
    SyncShotRailMouse *mouse = objc_getAssociatedObject((__bridge WKWebView *)rawView, &key);
    // Sample again on the actual close path, including re-entry between ticks.
    return [mouse isHoveredAt:NSEvent.mouseLocation] ||
        (mouse.lastHover > 0 && NSProcessInfo.processInfo.systemUptime - mouse.lastHover < idleSeconds);
}

bool syncshot_place_rail(void *rawView, double width, double height, double x, double y) {
    WKWebView *view = (__bridge WKWebView *)rawView;
    NSWindow *window = view.window;
    if (!window) return false;
    NSPoint anchor = isfinite(x) && isfinite(y)
        ? NSMakePoint(x, NSMaxY(NSScreen.screens.firstObject.frame) - y) : NSEvent.mouseLocation;
    NSScreen *screen = railScreenAtPoint(anchor) ?: window.screen ?: NSScreen.mainScreen;
    if (!screen) return false;

    SyncShotRailMouse *mouse = objc_getAssociatedObject(view, &key);
    mouse.preferredWidth = width;
    mouse.preferredHeight = height;
    if (width <= 24) [mouse removeGlass];
    NSRect target = centeredRailFrame(screen.frame, screen.visibleFrame, width, height);
    if (!NSEqualRects(window.frame, target)) [window setFrame:target display:YES];
    [mouse layoutGlass];
    return true;
}

void syncshot_set_rail_mouse_monitor(void *rawView, bool enabled) {
    WKWebView *view = (__bridge WKWebView *)rawView;
    SyncShotRailMouse *existing = objc_getAssociatedObject(view, &key);
    if (!enabled) {
        [existing setPointingCursor:NO];
        [existing removeGlass];
        if (existing.cursorArea) [view removeTrackingArea:existing.cursorArea];
        objc_setAssociatedObject(view, &key, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        return;
    }
    if (existing) return;
    SyncShotRailMouse *mouse = [SyncShotRailMouse new];
    mouse.view = view;
    mouse.cursorArea = [[NSTrackingArea alloc] initWithRect:NSZeroRect
        options:NSTrackingMouseEnteredAndExited | NSTrackingMouseMoved | NSTrackingActiveAlways | NSTrackingInVisibleRect
        owner:mouse userInfo:nil];
    [view addTrackingArea:mouse.cursorArea];
    __weak SyncShotRailMouse *weakMouse = mouse;
    mouse.followTimer = [NSTimer timerWithTimeInterval:0.25 repeats:YES block:^(__unused NSTimer *timer) {
        [weakMouse followPointer];
    }];
    [[NSRunLoop mainRunLoop] addTimer:mouse.followTimer forMode:NSRunLoopCommonModes];
    mouse.token = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskLeftMouseDown | NSEventMaskLeftMouseDragged | NSEventMaskLeftMouseUp
        handler:^NSEvent *(NSEvent *event) {
            SyncShotRailMouse *current = weakMouse;
            return current ? [current handle:event] : event;
        }];
    objc_setAssociatedObject(view, &key, mouse, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

// Both the rail and the editor use AppKit points, even across mixed Retina scales.
void syncshot_center_editor(void *rawView, double width, double height, double x, double y) {
    NSWindow *window = ((__bridge WKWebView *)rawView).window;
    if (!window) return;
    NSPoint anchor = isfinite(x) && isfinite(y)
        ? NSMakePoint(x, NSMaxY(NSScreen.screens.firstObject.frame) - y) : NSEvent.mouseLocation;
    NSScreen *display = window.screen ?: NSScreen.mainScreen;
    for (NSScreen *screen in NSScreen.screens) {
        if (NSPointInRect(anchor, screen.frame)) { display = screen; break; }
    }
    if (!display || (window.isVisible && window.screen == display && width <= 0 && height <= 0)) return;
    NSRect work = display.visibleFrame;
    NSSize size = window.frame.size;
    size.width = MIN(width > 0 ? width : size.width, NSWidth(work));
    size.height = MIN(height > 0 ? height : size.height, NSHeight(work));
    NSRect frame = NSMakeRect(round(NSMidX(work) - size.width / 2),
                              round(NSMidY(work) - size.height / 2), size.width, size.height);
    [window setFrame:frame display:YES];
}
