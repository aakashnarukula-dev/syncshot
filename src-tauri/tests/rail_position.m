// Exercise AppKit geometry without showing a window or changing focus.
#import "../src/rail_mouse.m"
#include <assert.h>

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        // Use distinct screen identities so this can run on a single-display Mac.
        NSScreen *source = (NSScreen *)[NSObject new];
        NSScreen *destination = (NSScreen *)[NSObject new];
        assert(railPlacementScreen(source, destination, YES) == source);
        assert(railPlacementScreen(source, destination, NO) == destination);
        assert(railPlacementScreen(nil, destination, YES) == destination);
        assert(railPlacementScreen(source, nil, YES) == source);
        NSRect launcherBounds = NSMakeRect(0, 0, 40, 38);
        NSRect laptop = NSMakeRect(0,0,1710,1112);
        NSRect leftArea = NSMakeRect(0,1074.5,751,37.5);
        NSRect tab = launcherFrame(laptop, laptop, leftArea);
        assert(NSEqualRects(tab, NSMakeRect(666,1074,40,38)));
        CGFloat joinWidth = launcherJoinWidth(tab, leftArea);
        NSBezierPath *notched = launcherBackgroundPath(launcherBounds, joinWidth);
        NSBezierPath *standalone = launcherBackgroundPath(launcherBounds, 0);
        assert([notched containsPoint:NSMakePoint(39, 1)]);
        assert(![notched containsPoint:NSMakePoint(1, 1)]);
        assert([notched containsPoint:NSMakePoint(50.75, .25)]);
        assert([notched containsPoint:NSMakePoint(46, 1.25)]);
        assert(![notched containsPoint:NSMakePoint(41, 7)]);
        assert(![standalone containsPoint:NSMakePoint(39, 1)]);
        assert([standalone containsPoint:NSMakePoint(20, 1)]);
        NSRect narrowArea = NSMakeRect(0,1074.5,710,37.5);
        NSRect narrowTab = launcherFrame(laptop, laptop, narrowArea);
        assert(NSMaxX(narrowTab) + launcherJoinWidth(narrowTab, narrowArea) <= NSMaxX(narrowArea));
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 40, 38)
            styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
        WKWebView *view = [[WKWebView alloc] initWithFrame:window.contentView.bounds
            configuration:[WKWebViewConfiguration new]];
        view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [window.contentView addSubview:view];
        void *raw = (__bridge void *)view;
        NSWindowLevel level = window.level;
        syncshot_set_rail_mouse_monitor(raw, true);
        SyncShotRailMouse *mouse = objc_getAssociatedObject(view, &key);
        NSScreen *screen = railScreenAtPoint(NSEvent.mouseLocation) ?: NSScreen.mainScreen;
        leftArea = notchLeftArea(screen);
        NSRect expected = launcherFrame(screen.frame, screen.visibleFrame, leftArea);
        joinWidth = launcherJoinWidth(expected, leftArea);
        for (NSNumber *width in @[@40, @1024, @1024, @40, @680, @40]) {
            BOOL collapsed = width.intValue == 40;
            assert(syncshot_place_rail(raw, width.doubleValue, collapsed ? 38 : 214, false));
            SyncShotLauncher *handle = mouse.handle;
            assert(handle.joinWidth == joinWidth);
            NSRect rect = [window convertRectToScreen:[handle convertRect:handle.iconBounds toView:nil]];
            NSLog(@"Window %@ launcher %@", NSStringFromRect(window.frame), NSStringFromRect(rect));
            assert(NSEqualRects(expected, rect));
            NSRect paintRect = [window convertRectToScreen:[handle convertRect:handle.bounds toView:nil]];
            assert(NSContainsRect(window.frame, paintRect));
            assert(window.level > NSStatusWindowLevel);
            assert([mouse isPillPoint:[handle convertPoint:NSMakePoint(20, 15) toView:view]]);
            assert(![mouse isPillPoint:[handle convertPoint:NSMakePoint(42, 1) toView:view]]);
            if (!collapsed) assert(![mouse isPillPoint:NSMakePoint(20, 95)]);
            assert([handle hitTest:NSMakePoint(12,16)] == nil);
            assert(window.contentView.subviews.lastObject == handle);
        }
        syncshot_set_rail_mouse_monitor(raw, false);
        assert(window.level == level);
        assert(!mouse.handle.superview);
        NSRect external = NSMakeRect(-900,-80,900,700);
        NSRect usable = NSMakeRect(-850,-80,850,675);
        tab = launcherFrame(external, usable, NSZeroRect);
        assert(NSMidX(tab) == NSMidX(usable) && NSMaxY(tab) == NSMaxY(usable));
        assert(launcherJoinWidth(tab, NSZeroRect) == 0);
        assert(NSEqualRects(tab, shelfFrame(usable, tab, 0, 40, 32)));
        assert(NSContainsRect(usable, shelfFrame(usable, tab, 0, 1024, 214)));
    }
}
