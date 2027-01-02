// Exercise the real WebKit hit test without ordering a window on screen,
// clicking, activating the app or moving the user's pointer.
#import "../src/rail_mouse.m"
#include <assert.h>

// Simulate a WebKit process that replies after the snapshot deadline.
@interface DelayedWebView : WKWebView
@property BOOL suspended;
@property(copy) void (^pending)(NSImage *, NSError *);
@end
@implementation DelayedWebView
- (void)takeSnapshotWithConfiguration:(WKSnapshotConfiguration *)config
                    completionHandler:(void (^)(NSImage *, NSError *))completion {
    if (self.suspended) self.pending = completion;
    else [super takeSnapshotWithConfiguration:config completionHandler:completion];
}
@end

@interface HoverProbe : SyncShotRailMouse
@property NSPoint testPoint;
@end
@implementation HoverProbe
- (NSPoint)screenPointer { return NSMakePoint(self.testPoint.x, 320 - self.testPoint.y); }
- (BOOL)cursorPoint:(NSPoint *)point at:(NSPoint)pointer {
    (void)pointer;
    *point = self.testPoint;
    return NSPointInRect(*point, self.view.bounds);
}
- (BOOL)isPillPoint:(NSPoint)point { return point.y < 38 && point.x < 40; }
- (void)applyRailCursor:(NSCursor *)cursor { self.railCursor = cursor; }
@end

static void waitFor(BOOL (^done)(void)) {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:10];
    while (!done()) {
        assert(deadline.timeIntervalSinceNow > 0);
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
}

static NSString *evaluate(WKWebView *view, NSString *js) {
    __block NSString *value;
    [view evaluateJavaScript:js completionHandler:^(id result, NSError *error) {
        if (error) NSLog(@"%@", error);
        assert(!error);
        value = [result description];
    }];
    waitFor(^BOOL{ return value != nil; });
    return value;
}

static void check(HoverProbe *probe, int x, int y, NSString *opacity) {
    probe.testPoint = NSMakePoint(x,y);
    [probe refreshCursor];
    waitFor(^BOOL{ return !probe.cursorProbePending; });
    NSString *values = evaluate(probe.view, @"Array.from(document.querySelectorAll('.rail-action'),"
        "b=>getComputedStyle(b).opacity).join(',')");
    if (![values isEqual:opacity]) NSLog(@"Expected %@, got %@ at %d,%d", opacity, values, x,y);
    assert([values isEqual:opacity]);
    assert(!probe.view.window.isKeyWindow);
}

// Restoring after the picker can move the window to a different display.
// Only a notched display needs the extra strip joining the icon to the notch.
static CGFloat collapsedWidth(NSScreen *screen) {
    NSRect area = notchLeftArea(screen);
    NSRect tab = launcherFrame(screen.frame, screen.visibleFrame, area, NO);
    return NSWidth(tab) + launcherJoinWidth(tab, area);
}

// One launcher per screen, regardless of which screen owns the WebView.
static void checkLaunchers(SyncShotRailMouse *mouse, BOOL visible) {
    NSWindow *main = mouse.view.window;
    NSUInteger count = 0;
    for (NSPanel *panel in mouse.otherLaunchers.allValues) {
        if (!panel.isVisible) continue;
        assert(panel.screen && panel.screen != main.screen);
        assert(panel.level > NSStatusWindowLevel && panel.ignoresMouseEvents == main.ignoresMouseEvents);
        assert([panel.contentView isKindOfClass:SyncShotLauncher.class]);
        assert(NSMaxY(panel.frame) == NSMaxY(panel.screen.frame));
        assert(NSWidth(panel.frame) == collapsedWidth(panel.screen));
        count++;
    }
    assert(count == (visible ? NSScreen.screens.count - 1 : 0));
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        NSRect icon = NSMakeRect(500, 862, 40, 38);
        NSRect expanded = NSMakeRect(180, 648, 1024, 252);
        NSPoint start = NSMakePoint(520, 880);
        assert(headingToRow(start, NSMakePoint(406, 872), icon, expanded));
        assert(headingToRow(start, NSMakePoint(770, 872), icon, expanded));
        assert(!headingToRow(start, NSMakePoint(560, 880), icon, expanded));
        assert(!headingToRow(start, NSMakePoint(560, 884), icon, expanded));
        assert(!headingToRow(start, NSMakePoint(160, 864), icon, expanded));
        assert(!headingToRow(start, NSMakePoint(1210, 864), icon, expanded));
        NSRect frame = NSMakeRect(0,0,240,320);
        NSWindow *window = [[NSWindow alloc] initWithContentRect:frame
            styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
        DelayedWebView *view = [[DelayedWebView alloc] initWithFrame:frame configuration:[WKWebViewConfiguration new]];
        [window.contentView addSubview:view];
        NSMutableString *css = [NSMutableString new];
        for (int i=1; i<argc; ++i) {
            [css appendString:[NSString stringWithContentsOfFile:@(argv[i]) encoding:NSUTF8StringEncoding error:nil]];
        }
        assert(css.length);
        NSString *card = @"<div data-rail-thumbnail style='position:relative;height:100px'>"
            "<button data-rail-image style='height:100%;width:100%'>Preview</button>"
            "<button style='position:absolute;top:0;right:0;width:32px;height:32px' class='rail-action opacity-0'>Copy</button></div>";
        NSString *html = [NSString stringWithFormat:@"<!DOCTYPE html><html data-native-pill><style>%@</style>"
            "<body style='margin:0'><main>%@%@</main></body></html>",css,card,card];
        [view loadHTMLString:html baseURL:nil];
        waitFor(^BOOL{ return !view.loading && view.estimatedProgress == 1; });
        // Even a fixed, oversized notification must be clipped out of the
        // menu strip. Exercise real WebKit layout at different notch heights.
        BOOL noticesClipped = evaluate(view, @"(()=>{"
            "const root=document.documentElement, host=document.createElement('div');"
            "host.className='bs-window-notices';document.body.append(host);"
            "const notice=document.createElement('div');host.append(notice);"
            "notice.style.cssText='position:fixed;inset:-100px 0 0;pointer-events:auto;z-index:100';"
            "root.classList.add('bs-transparent');"
            "const ok=[24,38,44].every(h=>{root.style.setProperty('--notch-height',h+'px');"
            "return document.elementFromPoint(120,h-1)!==notice && document.elementFromPoint(120,h+1)===notice});"
            "root.classList.remove('bs-transparent');root.style.removeProperty('--notch-height');"
            "const normal=document.elementFromPoint(120,4)===notice;host.remove();return ok&&normal})()").boolValue;
        assert(noticesClipped);
        HoverProbe *probe = [HoverProbe new];
        probe.view = view;
        probe.preferredWidth = 240;
        probe.launcher = NSMakeRect(0, 282, 40, 38);
        evaluate(view, @"window.zones=[];window.addEventListener('syncshot-rail-hover',"
            "e=>window.zones.push(e.detail));true");
        evaluate(view, @"window.visits=0;document.addEventListener('syncshot-image-hover',()=>window.visits++,true);true");
        check(probe, 90, 50, @"1,0");  // No prior click or mouse event.
        assert(probe.railCursor == NSCursor.pointingHandCursor);
        evaluate(view, @"document.querySelector('[data-rail-image]').setAttribute('data-drag-disabled','true');true");
        check(probe, 90, 50, @"1,0");
        assert(probe.railCursor == NSCursor.operationNotAllowedCursor);
        assert([evaluate(view, @"window.visits") isEqualToString:@"1"]);
        check(probe, 220, 14, @"1,0"); // Move from image to sibling action.
        assert(probe.railCursor == NSCursor.pointingHandCursor);
        evaluate(view, @"document.querySelector('[data-rail-image]').removeAttribute('data-drag-disabled');true");
        check(probe, 90, 50, @"1,0");
        assert(probe.railCursor == NSCursor.pointingHandCursor);
        check(probe, 95, 140, @"0,1");
        assert([evaluate(view, @"window.visits") isEqualToString:@"2"]);
        check(probe, 12, 16, @"0,0"); // Pill.
        check(probe, 90, 50, @"1,0");
        assert(evaluate(view, @"getComputedStyle(document.querySelectorAll('.rail-action')[1]).pointerEvents==='none'").boolValue);
        // No second native probe. The scroll listener must transfer hover
        // under a stationary cursor, including when WebKit is inactive.
        assert(evaluate(view, @"(()=>{const el=document.querySelector('main');"
            "el.style.transform='translateY(-100px)';el.dispatchEvent(new Event('scroll'));"
            "return getComputedStyle(document.querySelectorAll('.rail-action')[1]).pointerEvents==='auto' && "
            "document.querySelectorAll('[data-rail-thumbnail]')[1].hasAttribute('data-rail-hover')})()").boolValue);
        check(probe, 90, 50, @"0,1");
        probe.testPoint = NSMakePoint(90, 50);
        [probe refreshCursor];
        check(probe, -10, 50, @"0,0"); // Exit while a probe is in flight.
        assert(evaluate(view, @"!window.__syncshotPointer").boolValue);
        // Moving within a zone must not generate repeated open/close requests.
        evaluate(view, @"window.zones=[];true");
        probe.preferredWidth = 40;
        probe.testPoint = NSMakePoint(12, 16);
        [probe refreshCursor];
        [probe refreshCursor];
        probe.preferredWidth = 240;
        // The diagonal to a thumbnail passes through the clear strip.
        probe.testPoint = NSMakePoint(48, 23);
        [probe refreshCursor];
        probe.testPoint = NSMakePoint(80, 34);
        [probe refreshCursor];
        probe.testPoint = NSMakePoint(90, 38);
        [probe refreshCursor];
        probe.testPoint = NSMakePoint(100, 55);
        [probe refreshCursor];
        probe.testPoint = NSMakePoint(120, 60);
        [probe refreshCursor];
        probe.testPoint = NSMakePoint(120, 16); // clear strip beside the icon
        [probe refreshCursor];
        probe.testPoint = NSMakePoint(-5, 30);
        [probe refreshCursor];
        waitFor(^BOOL{ return !probe.cursorProbePending; });
        assert([evaluate(view, @"window.zones.join(',')") isEqual:@"icon,row,outside"]);
        // A horizontal departure from the icon must still close immediately.
        probe.testPoint = NSMakePoint(20, 15);
        [probe refreshCursor];
        probe.testPoint = NSMakePoint(52, 15);
        [probe refreshCursor];
        assert([evaluate(view, @"window.zones.slice(-2).join(',')") isEqual:@"icon,outside"]);
        assert(!window.isKeyWindow);
        // Use a non-interactive test window, never the user's screenshots.
        window.alphaValue = 0;
        window.ignoresMouseEvents = YES;
        view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [window orderBack:nil];
        void *raw = (__bridge void *)view;
        syncshot_set_rail_mouse_monitor(raw, true);
        SyncShotRailMouse *mouse = objc_getAssociatedObject(view, &key);
        assert(syncshot_place_rail(raw, 40, 38, false, false));
        assert(NSWidth(view.bounds) == collapsedWidth(window.screen));
        checkLaunchers(mouse, YES);
        for (NSScreen *display in NSScreen.screens) {
            [mouse placeOnScreen:display];
            NSRect fixed = window.frame;
            [mouse followPointer];
            assert(NSEqualRects(fixed, window.frame));
            checkLaunchers(mouse, YES);
        }
        // An icon press is consumed without sending a toggle to WebKit.
        evaluate(view, @"window.pillClicks=0;window.addEventListener('syncshot-rail-pill',()=>window.pillClicks++);true");
        NSRect iconBounds = mouse.handle.iconBounds;
        NSPoint button = [mouse.handle convertPoint:NSMakePoint(NSMidX(iconBounds), NSMidY(iconBounds)) toView:nil];
        for (NSUInteger i = 0; i < 2; i++) {
            NSEvent *press = [NSEvent mouseEventWithType:i == 0 ? NSEventTypeLeftMouseDown : NSEventTypeLeftMouseUp
                location:button modifierFlags:0 timestamp:0 windowNumber:window.windowNumber
                context:nil eventNumber:i clickCount:1 pressure:i == 0 ? 1 : 0];
            assert(press.window == window && [mouse handle:press] == nil);
        }
        assert([evaluate(view, @"window.pillClicks") isEqual:@"0"]);
        evaluate(view, @"document.body.innerHTML='<div class=\"bs-glass-rail fixed inset-x-0 bottom-0\" "
            "style=\"background:#03aaff\">Sample</div>';true");
        // Warm up the newly ordered WebKit fixture before timing reversals.
        __block BOOL ready = NO;
        [view takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *image, NSError *error) {
            assert(image && !error);
            ready = YES;
        }];
        waitFor(^BOOL{ return ready; });
        assert(syncshot_place_rail(raw, 1024, 214, false, false));
        if (!NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) {
            assert(mouse.genie);
            NSPoint anchorInWindow = [mouse.genie convertPoint:NSMakePoint(mouse.genie.anchor, 0) toView:nil];
            assert([window convertPointToScreen:anchorInWindow].x == NSMidX(mouse.launcher));
            waitFor(^BOOL{ return !mouse.genie || mouse.genie.progress > .25; });
            assert(mouse.genie.snapshot);
            assert(view.alphaValue == 0);
            assert(mouse.genie.surface);
            CGFloat mid = mouse.genie.progress;
            assert(syncshot_place_rail(raw, 40, 38, false, false));
            assert(mouse.genie.closing && mouse.genie.progress == mid);
            waitFor(^BOOL{ return mouse.genie.progress < mid; });
            assert(syncshot_place_rail(raw, 1024, 214, false, false));
            assert(mouse.genie && !mouse.genie.closing);
            waitFor(^BOOL{ return !mouse.genie; });
        } else assert(!mouse.genie);
        assert(view.alphaValue == 1 && NSWidth(view.bounds) > collapsedWidth(window.screen));
        assert(syncshot_place_rail(raw, 40, 38, false, false));
        if (!NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) {
            waitFor(^BOOL{ return !mouse.genie || mouse.genie.progress < .65; });
            assert(mouse.genie && mouse.genie.snapshot);
            // A capture may replace the contents while the shelf is shrinking.
            // Reverse from the current frame and refresh the image in flight.
            NSBitmapImageRep *old = mouse.genie.snapshot;
            evaluate(view, @"document.querySelector('.bs-glass-rail').style.background='#ff4422'");
            assert(syncshot_place_rail(raw, 1024, 214, true, false));
            assert(mouse.genie && !mouse.genie.closing);
            waitFor(^BOOL{ return mouse.genie.snapshot != old; });
            assert(mouse.genie.snapshot);
            NSColor *updated = [[mouse.genie.snapshot colorAtX:100 y:100] colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
            assert(updated.redComponent > .8 && updated.blueComponent < .5);
            waitFor(^BOOL{ return !mouse.genie; });
            assert(syncshot_place_rail(raw, 40, 38, false, false));
        }
        waitFor(^BOOL{ return !mouse.genie; });
        assert(NSWidth(view.bounds) == collapsedWidth(window.screen) && view.alphaValue == 1);
        checkLaunchers(mouse, YES);
        // An incoming phone preview reveals the live pixels immediately.
        assert(syncshot_place_rail(raw, 1024, 214, true, true));
        assert(!mouse.genie && view.alphaValue == 1 && NSWidth(view.bounds) == 1024);
        assert(syncshot_place_rail(raw, 40, 38, false, true));
        // Picker cancellation restores the same excluded window and launcher.
        uint32_t number = syncshot_capture_window_number(raw, false);
        assert(number && window.isVisible);
        assert(syncshot_capture_window_number(raw, true) == number && !window.isVisible);
        checkLaunchers(mouse, NO);
        assert(syncshot_place_rail(raw, 40, 38, true, false));
        checkLaunchers(mouse, YES);
        assert(window.isVisible && !mouse.genie && NSWidth(view.bounds) == collapsedWidth(window.screen));
        assert(syncshot_capture_window_number(raw, false) == number);
        NSWindow *keyBeforeCopy = NSApp.keyWindow;
        NSTimeInterval copyShownAt = NSProcessInfo.processInfo.systemUptime;
        syncshot_show_image_copied(raw);
        assert(mouse.copiedBanner.isVisible && mouse.copiedBanner.ignoresMouseEvents);
        assert(NSApp.keyWindow == keyBeforeCopy);
        assert(NSMaxY(mouse.copiedBanner.frame) <= NSMinY(mouse.launcher));
        waitFor(^BOOL{ return !mouse.copiedBanner.isVisible; });
        assert(NSProcessInfo.processInfo.systemUptime - copyShownAt >= 1.95);
        if (!NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) {
            view.suspended = YES;
            assert(syncshot_place_rail(raw, 1024, 214, false, false));
            assert(mouse.genie && view.pending);
            waitFor(^BOOL{ return !mouse.genie; });
            assert(view.alphaValue == 1 && NSWidth(view.bounds) > collapsedWidth(window.screen));
            assert(syncshot_place_rail(raw, 40, 38, true, false));
            view.suspended = NO;
            // Simulate a display link that stopped before its next frame.
            assert(syncshot_place_rail(raw, 1024, 214, false, false));
            view.pending(nil, nil);
            view.pending = nil;
            assert(mouse.genie);
            waitFor(^BOOL{ return mouse.genie.clock || !mouse.genie; });
            SyncShotGenie *stalled = mouse.genie;
            assert(stalled.clock);
            [stalled.clock invalidate];
            stalled.lastTick -= 1;
            [mouse followPointer];
            assert(!mouse.genie && !stalled.clock && view.alphaValue == 1);
            assert(syncshot_place_rail(raw, 40, 38, false, false));
            stalled.finished(NO);
            assert(mouse.genie.closing); // old callback cannot stop a new gesture
            waitFor(^BOOL{ return !mouse.genie; });
        }
        // Before WebKit's asynchronous snapshot returns, cancel twice.
        for (int attempt = 0; attempt < 2; attempt++) {
            assert(syncshot_place_rail(raw, 1024, 214, false, false));
            assert(syncshot_place_rail(raw, 40, 38, false, false));
            assert(NSWidth(view.bounds) == collapsedWidth(window.screen) && !mouse.genie && view.alphaValue == 1);
        }
        assert(syncshot_place_rail(raw, 1024, 214, false, false));
        syncshot_set_rail_mouse_monitor(raw, false);
        checkLaunchers(mouse, NO);
        assert(!mouse.genie && view.alphaValue == 1);
        [window orderOut:nil];
        CGRect neck = genieRow(.4, 0, 1024, 338);
        assert(CGRectGetMidX(neck) == 338 && neck.size.width == 32);
        assert(genieRow(.4, 1, 1024, 338).size.width > 800);
        assert(genieRow(1, 0, 1024, 338).size.width == 1024);
        puts("Inactive WebKit controls and reversible classic genie passed");
    }
}
