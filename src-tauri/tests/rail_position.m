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
        NSRect tab = launcherFrame(laptop, laptop, leftArea, NO);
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
        NSRect narrowTab = launcherFrame(laptop, laptop, narrowArea, NO);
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
        NSRect expected = launcherFrame(screen.frame, screen.visibleFrame, leftArea, mouse.sharedNotch);
        joinWidth = launcherJoinWidth(expected, leftArea);
        for (NSNumber *width in @[@40, @1024, @1024, @40, @680, @40]) {
            BOOL collapsed = width.intValue == 40;
            assert(syncshot_place_rail(raw, width.doubleValue, collapsed ? 38 : 214, false, false));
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
        // Move the same hidden window between real displays, including changes in scale.
        for (NSScreen *display in NSScreen.screens) {
            for (NSNumber *width in @[@40, @1024, @40]) {
                mouse.preferredWidth = width.doubleValue;
                mouse.preferredHeight = 214;
                [mouse placeOnScreen:display];
                NSRect icon = [window convertRectToScreen:
                    [mouse.handle convertRect:mouse.handle.iconBounds toView:nil]];
                assert(NSMaxY(icon) == NSMaxY(display.frame));
                assert(NSContainsRect(window.frame, icon));
                if (NSIsEmptyRect(notchLeftArea(display))) {
                    CGFloat center = NSMidX(display.frame) - (mouse.sharedNotch ? 66 : 0);
                    assert(fabs(NSMidX(icon) - center) <= .5);
                    if (NSMaxY(display.frame) - NSMaxY(display.visibleFrame) >= 22)
                        assert(NSMinY(icon) == NSMaxY(display.visibleFrame));
                }
                if (width.intValue > 40)
                    assert(NSMinY(icon) - NSMinY(window.frame) == 214);
            }
        }
        syncshot_set_rail_mouse_monitor(raw, false);
        assert(window.level == level);
        assert(!mouse.handle.superview);

        // Two monitors above the laptop, with 30-point menu bars.
        for (NSNumber *x in @[@(-122), @1798]) {
            NSRect external = NSMakeRect(x.doubleValue,1112,1920,1080);
            NSRect usable = NSMakeRect(x.doubleValue,1112,1920,1050);
            tab = launcherFrame(external, usable, NSZeroRect, NO);
            assert(NSEqualRects(tab, NSMakeRect(x.doubleValue + 940,2162,40,30)));
            assert(launcherJoinWidth(tab, NSZeroRect) == 0);
            assert(NSEqualRects(tab, shelfFrame(usable, tab, 0, 40, 38)));
            NSRect open = shelfFrame(usable, tab, 0, 1024, 214);
            assert(NSContainsRect(open, tab));
            assert(NSMinY(open) == NSMaxY(usable) - 214);
            NSRect shared = launcherFrame(external, usable, NSZeroRect, YES);
            assert(NSEqualRects(shared, NSMakeRect(x.doubleValue + 874,2162,40,30)));
            assert(NSMinX(shared) >= NSMidX(external) - 88);
            assert(NSMaxX(shared) <= NSMidX(external) - 44); // character slot
            assert(NSEqualRects(open, shelfFrame(usable, shared, 0, 1024, 214)));
        }
        // A side Dock must not shift the icon away from the screen center.
        NSRect external = NSMakeRect(-900,-80,900,700);
        NSRect usable = NSMakeRect(-850,-80,850,675);
        tab = launcherFrame(external, usable, NSZeroRect, NO);
        assert(NSEqualRects(tab, NSMakeRect(-470,595,40,25)));
        NSRect open = shelfFrame(usable, tab, 0, 1024, 214);
        assert(NSContainsRect(open, tab));
        open.size.height -= NSHeight(tab);
        assert(NSContainsRect(usable, open));
        // Auto-hide may leave no reserved strip or just a one-point reveal edge.
        for (int inset = 0; inset <= 1; inset++) {
            usable = external;
            usable.size.height -= inset;
            tab = launcherFrame(external, usable, NSZeroRect, NO);
            assert(NSMaxY(tab) == NSMaxY(external) && NSHeight(tab) >= 22);
        }
    }
}
