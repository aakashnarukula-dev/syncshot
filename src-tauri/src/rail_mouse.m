#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>

// WebKit can consume a mouse-down to end scrolling or a previous native drag.
// Observe events delivered to this rail window only. The webview still owns
// hit testing and actions for each thumbnail, including its corner buttons.
@interface SyncShotRailMouse : NSObject
@property(weak) WKWebView *view;
@property(strong) id token;
@property BOOL tracking;
@property BOOL pill;
@property NSPoint origin;
@end

@implementation SyncShotRailMouse
- (NSEvent *)handle:(NSEvent *)event {
    WKWebView *view = self.view;
    if (!view || !view.window || event.window != view.window) return event;
    if (event.type == NSEventTypeLeftMouseUp) {
        BOOL handled = self.pill;
        self.pill = NO;
        self.tracking = NO;
        [view evaluateJavaScript:@"window.dispatchEvent(new Event('syncshot-rail-release'))" completionHandler:nil];
        return handled ? nil : event;
    }
    NSPoint point = [view convertPoint:event.locationInWindow fromView:nil];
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
            CGFloat y = view.isFlipped ? point.y : NSHeight(bounds) - point.y;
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
- (void)dealloc { if (_token) [NSEvent removeMonitor:_token]; }
@end

void syncshot_set_rail_mouse_monitor(void *rawView, bool enabled) {
    static char key;
    WKWebView *view = (__bridge WKWebView *)rawView;
    if (!enabled) { objc_setAssociatedObject(view, &key, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC); return; }
    if (objc_getAssociatedObject(view, &key)) return;
    SyncShotRailMouse *mouse = [SyncShotRailMouse new];
    mouse.view = view;
    __weak SyncShotRailMouse *weakMouse = mouse;
    mouse.token = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskLeftMouseDown | NSEventMaskLeftMouseDragged | NSEventMaskLeftMouseUp
        handler:^NSEvent *(NSEvent *event) {
            SyncShotRailMouse *current = weakMouse;
            return current ? [current handle:event] : event;
        }];
    objc_setAssociatedObject(view, &key, mouse, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}
