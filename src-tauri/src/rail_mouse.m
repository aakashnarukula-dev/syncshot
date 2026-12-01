#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>

// WebKit can consume a mouse-down to end scrolling or a previous native drag.
// Observe events delivered to this rail window only. The webview still owns
// hit testing and actions for each thumbnail, including its corner buttons.
@interface SyncShotRailMouse : NSObject
@property(weak) WKWebView *view;
@property(strong) id token;
@property(strong) id globalToken;
@property(strong) NSTimer *followTimer;
// Zero fills the work area. A positive height fits the pill or clipboard list.
@property CGFloat preferredHeight;
@property BOOL tracking;
@property BOOL pill;
@property NSPoint origin;
@property NSTimeInterval lastActivity;
@end

@implementation SyncShotRailMouse
- (void)reportMovementAt:(NSPoint)pointer {
    NSWindow *window = self.view.window;
    if (!window.isVisible || NSWidth(window.frame) <= 40 || !NSPointInRect(pointer, window.frame)) return;
    NSTimeInterval now = NSDate.timeIntervalSinceReferenceDate;
    if (now - self.lastActivity < 0.15) return;
    self.lastActivity = now;
    [self.view evaluateJavaScript:@"window.dispatchEvent(new Event('syncshot-rail-activity'))" completionHandler:nil];
}
- (void)followPointer {
    NSWindow *window = self.view.window;
    if (!window.isVisible || window.attachedSheet || NSEvent.pressedMouseButtons) return;
    NSPoint pointer = NSEvent.mouseLocation;
    NSRect frame = window.frame;
    if ((fabs(NSWidth(frame) - 24) > 1 && fabs(NSWidth(frame) - 240) > 1) ||
        NSPointInRect(pointer, frame)) return;
    for (NSScreen *screen in NSScreen.screens) {
        if (!NSPointInRect(pointer, screen.frame)) continue;
        NSRect work = screen.visibleFrame;
        CGFloat height = NSWidth(frame) < 40 ? 72 :
            (self.preferredHeight > 0 ? MIN(self.preferredHeight, NSHeight(work)) : NSHeight(work));
        NSRect target = NSMakeRect(NSMinX(work), round(NSMidY(work) - height / 2), NSWidth(frame), height);
        if (!NSEqualRects(frame, target)) [window setFrame:target display:YES];
        break;
    }
}
- (NSEvent *)handle:(NSEvent *)event {
    WKWebView *view = self.view;
    if (!view || !view.window || event.window != view.window) return event;
    NSPoint point = [view convertPoint:event.locationInWindow fromView:nil];
    CGFloat y = view.isFlipped ? point.y : NSHeight(view.bounds) - point.y;
    if (event.type == NSEventTypeMouseMoved) {
        // Borderless WKWebViews occasionally drop DOM pointermove events while
        // scrolling or decoding thumbnails. Native movement remains reliable.
        // Throttle bridge traffic while retaining a fresh idle deadline during
        // continuous pointer movement over an expanded rail.
        [self reportMovementAt:NSEvent.mouseLocation];
        return event;
    }
    if (event.type == NSEventTypeLeftMouseUp) {
        BOOL clicked = self.tracking && NSPointInRect(point, view.bounds) &&
                       hypot(point.x - self.origin.x, point.y - self.origin.y) < 5;
        BOOL handled = self.pill;
        self.pill = NO;
        self.tracking = NO;
        NSString *script = [NSString stringWithFormat:@"window.dispatchEvent(new CustomEvent('syncshot-rail-release',{detail:{click:%@,x:%ld,y:%ld}}))",
                            clicked ? @"true" : @"false", (long)floor(point.x), (long)floor(y)];
        [view evaluateJavaScript:script completionHandler:nil];
        return handled ? nil : event;
    }
    if (event.type == NSEventTypeLeftMouseDown) {
        NSRect bounds = view.bounds;
        self.origin = point;
        self.tracking = NSPointInRect(point, bounds);
        self.pill = self.tracking && point.x < 24 && fabs(point.y - NSMidY(bounds)) <= 36;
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
        [view evaluateJavaScript:@"window.dispatchEvent(new Event('syncshot-rail-drag'))" completionHandler:nil];
    }
    return self.pill ? nil : event;
}
- (void)dealloc {
    [_followTimer invalidate];
    if (_token) [NSEvent removeMonitor:_token];
    if (_globalToken) [NSEvent removeMonitor:_globalToken];
}
@end

static char key;

void syncshot_set_rail_preferred_height(void *rawView, double height) {
    SyncShotRailMouse *mouse = objc_getAssociatedObject((__bridge WKWebView *)rawView, &key);
    mouse.preferredHeight = height;
}

void syncshot_set_rail_mouse_monitor(void *rawView, bool enabled) {
    WKWebView *view = (__bridge WKWebView *)rawView;
    if (!enabled) { objc_setAssociatedObject(view, &key, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC); return; }
    if (objc_getAssociatedObject(view, &key)) return;
    SyncShotRailMouse *mouse = [SyncShotRailMouse new];
    mouse.view = view;
    __weak SyncShotRailMouse *weakMouse = mouse;
    mouse.followTimer = [NSTimer timerWithTimeInterval:0.25 repeats:YES block:^(__unused NSTimer *timer) {
        [weakMouse followPointer];
    }];
    [[NSRunLoop mainRunLoop] addTimer:mouse.followTimer forMode:NSRunLoopCommonModes];
    mouse.token = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskMouseMoved | NSEventMaskLeftMouseDown | NSEventMaskLeftMouseDragged | NSEventMaskLeftMouseUp
        handler:^NSEvent *(NSEvent *event) {
            SyncShotRailMouse *current = weakMouse;
            return current ? [current handle:event] : event;
        }];
    mouse.globalToken = [NSEvent addGlobalMonitorForEventsMatchingMask:NSEventMaskMouseMoved
        handler:^(__unused NSEvent *event) {
            SyncShotRailMouse *current = weakMouse;
            if (!current) return;
            dispatch_async(dispatch_get_main_queue(), ^{
                [current reportMovementAt:NSEvent.mouseLocation];
            });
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
