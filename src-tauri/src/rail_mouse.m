#import <AppKit/AppKit.h>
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

// A fixed CSS element moves with the old WebKit surface for one or more
// frames while the window expands upwards. Paint the handle in the same
// AppKit layout pass as the window. The web button still handles accessibility,
// keyboard activation and focus, and the existing monitor handles mouse presses.
@interface SyncShotEdgePill : NSView
@property BOOL hovered;
@property BOOL expanded;
@end

static NSColor *pillColor(unsigned rgb) {
    return [NSColor colorWithSRGBRed:((rgb >> 16) & 255) / 255.0
                               green:((rgb >> 8) & 255) / 255.0
                                blue:(rgb & 255) / 255.0 alpha:1];
}

@implementation SyncShotEdgePill
- (NSView *)hitTest:(NSPoint)point { return nil; }
- (void)viewDidChangeEffectiveAppearance {
    if (@available(macOS 10.14, *)) [super viewDidChangeEffectiveAppearance];
    self.needsDisplay = YES;
}
- (void)drawRect:(NSRect)dirty {
    BOOL dark = NO;
    if (@available(macOS 10.14, *)) {
        dark = [[self.effectiveAppearance bestMatchFromAppearancesWithNames:
            @[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]] isEqual:NSAppearanceNameDarkAqua];
    }
    // Match the rail's secondary, hover and border colors in index.css.
    unsigned fill = self.hovered ? (dark ? 0x15477f : 0xd8e6ff) : (dark ? 0x39485c : 0xdce5f6);
    unsigned ink = self.hovered ? (dark ? 0xd8e6ff : 0x092c58) : (dark ? 0xdce5f6 : 0x263449);
    NSBezierPath *shape = [NSBezierPath bezierPathWithRoundedRect:NSMakeRect(-24, .5, 47.5, 71)
                                                         xRadius:23.5 yRadius:23.5];
    [pillColor(fill) setFill];
    [shape fill];
    [pillColor(dark ? 0x424853 : 0xc2c7d1) setStroke];
    [shape stroke];
    [pillColor(ink) set];
    NSBezierPath *icon = [NSBezierPath bezierPath];
    icon.lineWidth = 1.25;
    icon.lineJoinStyle = NSLineJoinStyleRound;
    icon.lineCapStyle = NSLineCapStyleRound;
    if (self.expanded) {
        [icon moveToPoint:NSMakePoint(13.5, 39)];
        [icon lineToPoint:NSMakePoint(10.5, 36)];
        [icon lineToPoint:NSMakePoint(13.5, 33)];
    } else {
        [icon appendBezierPathWithRoundedRect:NSMakeRect(9, 33, 8.5, 8.5) xRadius:1 yRadius:1];
        [icon moveToPoint:NSMakePoint(6.5, 38)];
        [icon lineToPoint:NSMakePoint(6.5, 30.5)];
        [icon lineToPoint:NSMakePoint(14, 30.5)];
        [icon moveToPoint:NSMakePoint(11, 35.5)];
        [icon lineToPoint:NSMakePoint(13, 37)];
        [icon lineToPoint:NSMakePoint(15.5, 35.5)];
    }
    [icon stroke];
}
@end

// WebKit can consume a mouse-down to end scrolling or a previous native drag.
// Observe events delivered to this rail window only. The webview still owns
// hit testing and actions for each thumbnail, including its corner buttons.
@interface SyncShotRailMouse : NSObject
@property(weak) WKWebView *view;
@property(strong) SyncShotEdgePill *handle;
@property(strong) id token;
@property(strong) NSTimer *followTimer;
@property(strong) NSTrackingArea *cursorArea;
// Retain the requested size so it can be restored on a larger display.
@property CGFloat preferredWidth;
@property CGFloat preferredHeight;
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
- (void)placeHandle {
    NSView *host = self.view.window.contentView;
    if (!host) return;
    if (!self.handle) {
        self.handle = [[SyncShotEdgePill alloc] initWithFrame:NSMakeRect(0, 0, 24, 72)];
        self.handle.wantsLayer = YES;
        self.handle.autoresizingMask = NSViewMinYMargin | NSViewMaxYMargin | NSViewMaxXMargin;
        [host addSubview:self.handle positioned:NSWindowAbove relativeTo:nil];
        [self.view evaluateJavaScript:@"document.documentElement.setAttribute('data-native-pill','')" completionHandler:nil];
    }
    self.handle.frame = NSMakeRect(0, NSMidY(host.bounds) - 36, 24, 72);
    BOOL expanded = self.preferredWidth > 24;
    if (expanded != self.handle.expanded) {
        self.handle.expanded = expanded;
        self.handle.needsDisplay = YES;
    }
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
    BOOL inside = [self cursorPoint:&point];
    BOOL overHandle = inside && [self isPillPoint:point];
    if (overHandle != self.handle.hovered) {
        self.handle.hovered = overHandle;
        self.handle.needsDisplay = YES;
    }
    if (!inside) {
        [self setPointingCursor:NO];
        return;
    }
    if (overHandle) {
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
    if (!window.isVisible) return;
    NSPoint pointer = NSEvent.mouseLocation;
    [self isHoveredAt:pointer];
    if (window.attachedSheet || NSEvent.pressedMouseButtons || self.preferredHeight <= 0) return;
    NSRect frame = window.frame;
    NSScreen *screen = NSPointInRect(pointer, frame) ? window.screen : railScreenAtPoint(pointer);
    screen = screen ?: window.screen;
    if (!screen) return;
    NSRect target = centeredRailFrame(screen.frame, screen.visibleFrame,
                                     self.preferredWidth, self.preferredHeight);
    if (!NSEqualRects(frame, target)) {
        [window setFrame:target display:NO];
        [self placeHandle];
        [window displayIfNeeded];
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

bool syncshot_rail_hover_blocks_close(void *rawView, double idleSeconds) {
    SyncShotRailMouse *mouse = objc_getAssociatedObject((__bridge WKWebView *)rawView, &key);
    // Sample again on the actual close path, including re-entry between ticks.
    return [mouse isHoveredAt:NSEvent.mouseLocation] ||
        (mouse.lastHover > 0 && NSProcessInfo.processInfo.systemUptime - mouse.lastHover < idleSeconds);
}

bool syncshot_place_rail(void *rawView, double width, double height, bool reveal) {
    WKWebView *view = (__bridge WKWebView *)rawView;
    NSWindow *window = view.window;
    if (!window) return false;
    NSScreen *screen = railScreenAtPoint(NSEvent.mouseLocation) ?: window.screen ?: NSScreen.mainScreen;
    if (!screen) return false;

    SyncShotRailMouse *mouse = objc_getAssociatedObject(view, &key);
    mouse.preferredWidth = width;
    mouse.preferredHeight = height;
    NSRect target = centeredRailFrame(screen.frame, screen.visibleFrame, width, height);
    if (!NSEqualRects(window.frame, target)) [window setFrame:target display:NO];
    [mouse placeHandle];
    [window displayIfNeeded];
    if (reveal) [window orderFrontRegardless];
    return true;
}

// Read the ID before an optional orderOut so it can be excluded by the capture worker.
uint32_t syncshot_capture_window_number(void *rawView, bool hide) {
    NSWindow *window = ((__bridge WKWebView *)rawView).window;
    NSInteger number = window.windowNumber;
    if (hide) [window orderOut:nil];
    return number > 0 ? (uint32_t)number : 0;
}

bool syncshot_window_is_onscreen(uint32_t number) {
    CFArrayRef windows = CGWindowListCreate(kCGWindowListOptionOnScreenOnly, kCGNullWindowID);
    if (!windows) return false;
    BOOL found = CFArrayContainsValue(windows, CFRangeMake(0, CFArrayGetCount(windows)),
                                      (const void *)(uintptr_t)number);
    CFRelease(windows);
    return found;
}

void syncshot_set_rail_mouse_monitor(void *rawView, bool enabled) {
    WKWebView *view = (__bridge WKWebView *)rawView;
    SyncShotRailMouse *existing = objc_getAssociatedObject(view, &key);
    if (!enabled) {
        [existing setPointingCursor:NO];
        if (existing.handle) {
            [existing.handle removeFromSuperview];
            [view evaluateJavaScript:@"document.documentElement.removeAttribute('data-native-pill')" completionHandler:nil];
        }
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
    mouse.followTimer.tolerance = 0.05;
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
