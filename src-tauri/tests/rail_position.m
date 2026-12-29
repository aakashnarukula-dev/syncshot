// Run on a Mac with a display:
// xcrun clang -fobjc-arc -framework AppKit -framework WebKit src-tauri/tests/rail_position.m -o /tmp/rail-test && /tmp/rail-test
#import "../src/rail_mouse.m"
#include <assert.h>

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 24, 72)
            styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
        WKWebView *view = [[WKWebView alloc] initWithFrame:window.contentView.bounds
            configuration:[WKWebViewConfiguration new]];
        view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [window.contentView addSubview:view];
        void *raw = (__bridge void *)view;
        syncshot_set_rail_mouse_monitor(raw, true);
        SyncShotRailMouse *mouse = objc_getAssociatedObject(view, &key);
        // Keep WebKit idle during each resize. Native placement must not depend
        // on a DOM layout, a timer tick or the preview channel winning a race.
        CGFloat center = NSMidY((railScreenAtPoint(NSEvent.mouseLocation) ?: NSScreen.mainScreen).frame);
        for (NSNumber *height in @[@72, @908, @908, @72, @228, @72, @1200, @72]) {
            BOOL collapsed = height.intValue == 72;
            assert(syncshot_place_rail(raw, collapsed ? 24 : 240, height.doubleValue, false));
            NSView *handle = mouse.handle;
            NSRect rect = [window convertRectToScreen:[handle convertRect:handle.bounds toView:nil]];
            printf("height=%.1f pillCenter=%.1f delta=%.1f\n", NSHeight(window.frame), NSMidY(rect), NSMidY(rect)-center);
            assert(fabs(NSMidY(rect) - center) <= 0.5);
            assert(NSWidth(rect) == 24 && NSHeight(rect) == 72);
            assert(mouse.handle.expanded == !collapsed);
            assert([mouse isPillPoint:NSMakePoint(12, NSMidY(view.bounds))]);
            assert([handle hitTest:NSMakePoint(12,36)] == nil);
            assert(window.contentView.subviews.lastObject == handle);
        }
        syncshot_set_rail_mouse_monitor(raw, false);
        assert(!mouse.handle.superview);
        assert(window.contentView.subviews.lastObject == view);
        for (NSValue *bounds in @[[NSValue valueWithRect:NSMakeRect(-1920, -80, 1920, 1080)],
                                 [NSValue valueWithRect:NSMakeRect(0, 0, 1280, 720)]]) {
            NSRect screen = bounds.rectValue;
            NSRect usable = NSMakeRect(screen.origin.x, screen.origin.y + 100, NSWidth(screen), NSHeight(screen)-138);
            NSRect expanded = centeredRailFrame(screen, usable, 240, 908);
            assert(NSContainsRect(usable, expanded));
            assert(NSMidY(expanded) == NSMidY(centeredRailFrame(screen, usable, 24, 72)));
        }
    }
}
