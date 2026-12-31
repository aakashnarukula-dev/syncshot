#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>
#import "rail_genie.h"

static NSScreen *railScreenAtPoint(NSPoint point) {
    for (NSScreen *screen in NSScreen.screens) {
        if (NSPointInRect(point, screen.frame)) return screen;
    }
    return nil;
}

static NSScreen *railPlacementScreen(NSScreen *windowScreen, NSScreen *pointerScreen, BOOL anchored) {
    // An open shelf belongs to its launcher display until the close finishes.
    // The collapsed launcher can then follow the cursor to another display.
    return (anchored ? windowScreen ?: pointerScreen : pointerScreen ?: windowScreen) ?: NSScreen.mainScreen;
}

// Coordinates are AppKit points. Keep the launcher in the same screen
// position when the single capture-excluded window grows around it.
static NSRect launcherFrame(NSRect screen, NSRect usable, NSRect leftArea, BOOL sharedNotch) {
    CGFloat width = 40;
    if (NSIsEmptyRect(leftArea)) {
        // The usable desktop starts below this display's menu bar and can
        // be off-center with a side Dock. Keep a target when the bar auto-hides.
        CGFloat height = MAX(22, NSMaxY(screen) - NSMaxY(usable));
        // Nudge draws a 388-point notch on every display. Use its left
        // control slot, keeping Air Prompt's character and microphone clear.
        CGFloat x = sharedNotch ? NSMidX(screen) - 189 : NSMidX(screen) - width / 2;
        return NSMakeRect(floor(x), NSMaxY(screen) - height, width, height);
    }
    // Align with the adjacent notch controls while keeping clear of the camera.
    CGFloat x = MIN(NSMidX(screen) - 189, NSMaxX(leftArea) - width - 8);
    CGFloat height = ceil(NSHeight(leftArea));
    return NSMakeRect(floor(MAX(NSMinX(leftArea), x)), NSMaxY(screen) - height, width, height);
}

static NSRect notchLeftArea(NSScreen *screen) {
    if (@available(macOS 12.0, *)) return screen.auxiliaryTopLeftArea;
    return NSZeroRect;
}

static CGFloat launcherJoinWidth(NSRect launcher, NSRect leftArea) {
    if (NSIsEmptyRect(leftArea)) return 0;
    return MIN(18, MAX(0, NSMaxX(leftArea) - NSMaxX(launcher)));
}

static NSRect shelfFrame(NSRect usable, NSRect launcher, CGFloat joinWidth, CGFloat width, CGFloat height) {
    if (width <= NSWidth(launcher)) {
        launcher.size.width += joinWidth;
        return launcher;
    }
    CGFloat w = MIN(width, NSWidth(usable) - 16);
    CGFloat x = floor(NSMidX(usable) - w / 2);
    CGFloat h = MIN(height, NSMinY(launcher) - NSMinY(usable) - 8);
    return NSMakeRect(x, NSMinY(launcher) - h, w, h + NSHeight(launcher));
}

static NSBezierPath *launcherBackgroundPath(NSRect bounds, CGFloat joinWidth) {
    const CGFloat radius = 10;
    const CGFloat left = NSMinX(bounds), right = NSMaxX(bounds);
    const CGFloat bottom = NSMinY(bounds), top = NSMaxY(bounds);
    NSBezierPath *path = [NSBezierPath bezierPath];
    [path moveToPoint:NSMakePoint(left + radius, bottom)];
    if (joinWidth > 0) {
        // Fill beneath the adjacent rounded corner. The curve only overlaps
        // the bottom of the menu bar, below the neighboring controls.
        const CGFloat height = 7;
        [path lineToPoint:NSMakePoint(right + joinWidth, bottom)];
        [path curveToPoint:NSMakePoint(right, bottom + height)
            controlPoint1:NSMakePoint(right + joinWidth * .45, bottom)
            controlPoint2:NSMakePoint(right, bottom + height * .45)];
    } else {
        [path lineToPoint:NSMakePoint(right - radius, bottom)];
        [path appendBezierPathWithArcWithCenter:NSMakePoint(right - radius, bottom + radius)
            radius:radius startAngle:270 endAngle:360 clockwise:NO];
    }
    [path lineToPoint:NSMakePoint(right, top)];
    [path lineToPoint:NSMakePoint(left, top)];
    [path lineToPoint:NSMakePoint(left, bottom + radius)];
    [path appendBezierPathWithArcWithCenter:NSMakePoint(left + radius, bottom + radius)
        radius:radius startAngle:180 endAngle:270 clockwise:NO];
    [path closePath];
    return path;
}

@interface SyncShotLauncher : NSView
@property BOOL hovered;
@property CGFloat joinWidth;
- (NSRect)iconBounds;
@end

@implementation SyncShotLauncher
- (NSView *)hitTest:(NSPoint)point { return nil; }
- (NSRect)iconBounds {
    NSRect bounds = self.bounds;
    bounds.size.width -= self.joinWidth;
    return bounds;
}
- (void)drawRect:(NSRect)dirty {
    NSRect iconBounds = self.iconBounds;
    CGFloat mid = NSMidX(iconBounds), y = NSMidY(iconBounds);
    NSBezierPath *background = launcherBackgroundPath(iconBounds, self.joinWidth);
    [NSColor.blackColor setFill];
    [background fill];
    if (self.hovered) {
        [NSGraphicsContext saveGraphicsState];
        NSRectClip(iconBounds);
        [[NSColor colorWithWhite:.15 alpha:1] setFill];
        [background fill];
        [NSGraphicsContext restoreGraphicsState];
    }
    // SyncShot's white crop mark, drawn at display scale.
    [NSColor.whiteColor setStroke];
    NSBezierPath *icon = [NSBezierPath bezierPath];
    icon.lineWidth = 1.8;
    icon.lineJoinStyle = NSLineJoinStyleRound;
    icon.lineCapStyle = NSLineCapStyleRound;
    [icon moveToPoint:NSMakePoint(mid-5, y+9)];
    [icon lineToPoint:NSMakePoint(mid-5, y-3)];
    [icon curveToPoint:NSMakePoint(mid-3, y-5) controlPoint1:NSMakePoint(mid-5, y-5)
         controlPoint2:NSMakePoint(mid-5, y-5)];
    [icon lineToPoint:NSMakePoint(mid+9, y-5)];
    [icon moveToPoint:NSMakePoint(mid+5, y-9)];
    [icon lineToPoint:NSMakePoint(mid+5, y+3)];
    [icon curveToPoint:NSMakePoint(mid+3, y+5) controlPoint1:NSMakePoint(mid+5, y+5)
         controlPoint2:NSMakePoint(mid+5, y+5)];
    [icon lineToPoint:NSMakePoint(mid-9, y+5)];
    [icon stroke];
}
@end

typedef NS_ENUM(NSUInteger, SyncShotHoverZone) {
    SyncShotOutside, SyncShotIcon, SyncShotRow
};

// In screen coordinates the row starts at the bottom edge of the icon.
// Only protect the triangle from the last point in the icon to that edge
// of the row. Sideways exits and movement back up from the row are exits.
static BOOL headingToRow(NSPoint origin, NSPoint pointer, NSRect icon, NSRect frame) {
    CGFloat distance = origin.y - NSMinY(icon);
    CGFloat down = origin.y - pointer.y;
    if (!NSPointInRect(origin, icon) || down <= 0 || down > distance) return NO;
    CGFloat fraction = down / distance;
    return pointer.x >= origin.x + (NSMinX(frame) - origin.x) * fraction &&
           pointer.x <= origin.x + (NSMaxX(frame) - origin.x) * fraction;
}

// WebKit can consume a mouse-down to end scrolling or a previous native drag.
// Observe events delivered to this rail window only. The webview still owns
// hit testing and actions for each thumbnail, including its corner buttons.
@interface SyncShotRailMouse : NSObject
@property(weak) WKWebView *view;
@property(strong) SyncShotLauncher *handle;
@property(strong) SyncShotGenie *genie;
@property NSWindowLevel previousLevel;
@property NSRect launcher;
@property BOOL sharedNotch;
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
@property(strong) NSCursor *railCursor;
@property BOOL cursorProbePending;
@property BOOL cursorProbeQueued;
@property BOOL probingRail;
@property SyncShotHoverZone hoverZone;
@property NSPoint lastIconPoint;
@property BOOL cursorSuppressedForDrag;
@end

@implementation SyncShotRailMouse
- (void)updateNotch:(NSNotification *)notification {
    NSRunningApplication *app = notification.userInfo[NSWorkspaceApplicationKey];
    NSString *identifier = @"dev.aakashnarukula.nudge";
    if (app && ![app.bundleIdentifier isEqualToString:identifier]) return;
    // Cache changes on launch/quit, never enumerate processes on pointer ticks.
    self.sharedNotch = [NSRunningApplication runningApplicationsWithBundleIdentifier:identifier].count > 0;
}
- (void)placeHandle:(NSRect)launcher joinWidth:(CGFloat)joinWidth {
    NSWindow *window = self.view.window;
    NSView *host = window.contentView;
    if (!host) return;
    NSRect local = [window convertRectFromScreen:launcher];
    if (!self.handle) {
        self.handle = [[SyncShotLauncher alloc] initWithFrame:NSZeroRect];
        self.handle.wantsLayer = YES;
        [host addSubview:self.handle positioned:NSWindowAbove relativeTo:nil];
    }
    if (self.handle.joinWidth != joinWidth) {
        self.handle.joinWidth = joinWidth;
        self.handle.needsDisplay = YES;
    }
    self.launcher = launcher;
    NSRect paintRect = local;
    paintRect.size.width += joinWidth;
    self.handle.frame = [host convertRect:paintRect fromView:nil];
    NSString *script = [NSString stringWithFormat:
        @"(()=>{const root=document.documentElement;root.setAttribute('data-native-pill','');"
         "root.style.setProperty('--notch-center','%ldpx');root.style.setProperty('--notch-height','%ldpx')})()",
         (long)NSMidX(local), (long)NSHeight(local)];
    [self.view evaluateJavaScript:script completionHandler:nil];
}
- (BOOL)isPillPoint:(NSPoint)point {
    NSPoint local = [self.view convertPoint:point toView:self.handle];
    return self.handle && NSPointInRect(local, self.handle.iconBounds);
}
- (void)placeOnScreen:(NSScreen *)screen {
    NSWindow *window = self.view.window;
    NSRect leftArea = notchLeftArea(screen);
    NSRect launcher = launcherFrame(screen.frame, screen.visibleFrame, leftArea, self.sharedNotch);
    CGFloat joinWidth = launcherJoinWidth(launcher, leftArea);
    NSRect target = shelfFrame(screen.visibleFrame, launcher, joinWidth, self.preferredWidth, self.preferredHeight);
    window.level = NSStatusWindowLevel + 2;
    if (!NSEqualRects(window.frame, target)) [window setFrame:target display:NO];
    [self placeHandle:launcher joinWidth:joinWidth];
    [window displayIfNeeded];
}
- (void)stopGenie {
    if (!self.genie) return;
    [self.genie.clock invalidate];
    [self.genie removeFromSuperview];
    self.genie = nil;
    self.view.alphaValue = 1;
}
- (void)finishGenie:(BOOL)closing {
    if (closing) {
        self.preferredWidth = 40;
        self.preferredHeight = NSHeight(self.launcher);
        [self placeOnScreen:self.view.window.screen ?: NSScreen.mainScreen];
    }
    [self stopGenie];
    [self refreshCursor];
}
- (void)animateShelf:(BOOL)closing {
    WKWebView *view = self.view;
    NSView *host = view.window.contentView;
    CGFloat top = NSHeight(self.launcher);
    NSRect shelf = NSMakeRect(0, top, NSWidth(view.bounds), NSHeight(view.bounds) - top);
    SyncShotGenie *genie = [[SyncShotGenie alloc] initWithFrame:[host convertRect:shelf fromView:view]];
    [self clearRailHover];
    self.genie = genie;
    genie.progress = closing ? 1 : 0;
    genie.closing = closing;
    genie.anchor = NSMinX(self.handle.frame) + NSMidX(self.handle.iconBounds) - NSMinX(genie.frame);
    genie.wantsLayer = YES;
    [host addSubview:genie positioned:NSWindowBelow relativeTo:self.handle];
    __weak SyncShotRailMouse *weakMouse = self;
    __weak SyncShotGenie *weakGenie = genie;
    genie.finished = ^(BOOL close) {
        SyncShotGenie *current = weakGenie;
        if (current && weakMouse.genie == current) [weakMouse finishGenie:close];
    };
    [self snapshotShelf:genie];
}
- (void)snapshotShelf:(SyncShotGenie *)genie {
    // A second capture or a reversal can arrive before WebKit calls back.
    // Only the latest request for the current animation may update the image.
    NSUInteger request = ++genie.snapshotRequest;
    __weak SyncShotRailMouse *weakMouse = self;
    __weak SyncShotGenie *weakGenie = genie;
    WKSnapshotConfiguration *config = [WKSnapshotConfiguration new];
    config.rect = [self.view convertRect:genie.bounds fromView:genie];
    // afterScreenUpdates defaults to YES. This also flushes the newly
    // expanded layout when WebKit has suspended animation frame callbacks.
    [self.view takeSnapshotWithConfiguration:config completionHandler:^(NSImage *image, NSError *error) {
        SyncShotGenie *current = weakGenie;
        SyncShotRailMouse *owner = weakMouse;
        if (!current || owner.genie != current || current.snapshotRequest != request) return;
        if (!image || error) {
            [owner finishGenie:current.closing];
            return;
        }
        owner.view.alphaValue = 0;
        [current start:image];
    }];
    // Count from submission, and only expire the request we actually sent.
    // A late response must never interrupt a newer reveal or leave a blank row.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 180 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        SyncShotGenie *current = weakGenie;
        if (current && weakMouse.genie == current && current.snapshotRequest == request && !current.snapshot)
            [weakMouse finishGenie:current.closing];
    });
}
- (void)applyRailCursor:(NSCursor *)cursor {
    if (cursor) {
        [cursor set];
    } else if (self.railCursor && NSCursor.currentCursor == self.railCursor) {
        [NSCursor.arrowCursor set];
    }
    self.railCursor = cursor;
}
- (void)setPointingCursor:(BOOL)pointing {
    [self applyRailCursor:pointing ? NSCursor.pointingHandCursor : nil];
}
- (NSPoint)screenPointer { return NSEvent.mouseLocation; }
- (BOOL)cursorPoint:(NSPoint *)point at:(NSPoint)pointer {
    WKWebView *view = self.view;
    NSWindow *window = view.window;
    if (!window.isVisible || !window.isOnActiveSpace || window.attachedSheet ||
        !NSPointInRect(pointer, window.frame) ||
        [NSWindow windowNumberAtPoint:pointer belowWindowWithWindowNumber:0] != window.windowNumber) return NO;
    *point = [view convertPoint:[window convertPointFromScreen:pointer] fromView:nil];
    return NSPointInRect(*point, view.bounds);
}
- (void)clearRailHover {
    if (!self.probingRail) return;
    self.probingRail = NO;
    self.cursorProbeQueued = NO;
    // WebKit executes these messages in order, including after an in-flight hit test.
    [self.view evaluateJavaScript:
        @"(()=>{const p=window.__syncshotPointer;"
         "if(p){document.removeEventListener('scroll',p.hit,true);delete window.__syncshotPointer}"
         "document.querySelector('[data-rail-hover]')?.removeAttribute('data-rail-hover')})()"
        completionHandler:nil];
}
- (void)refreshCursor {
    if (self.cursorSuppressedForDrag && (NSEvent.pressedMouseButtons & 1)) return;
    self.cursorSuppressedForDrag = NO;
    NSPoint point;
    NSPoint pointer = [self screenPointer];
    BOOL inside = [self cursorPoint:&point at:pointer];
    BOOL overHandle = inside && [self isPillPoint:point];
    // The menu-bar strip beside the icon is transparent, outside the row.
    CGFloat fromTop = inside ? (self.view.isFlipped ? point.y : NSHeight(self.view.bounds) - point.y) : 0;
    BOOL overRow = inside && self.preferredWidth > 40 && fromTop >= NSHeight(self.launcher);
    SyncShotHoverZone zone = overHandle ? SyncShotIcon : overRow ? SyncShotRow : SyncShotOutside;
    if (overHandle) self.lastIconPoint = pointer;
    if (self.hoverZone == SyncShotIcon && zone == SyncShotOutside) {
        // During the initial resize the pointer may already be outside the
        // small window. placeOnScreen rechecks it against the actual row.
        NSWindow *window = self.view.window;
        NSRect frame = self.preferredWidth <= 40 ? window.screen.visibleFrame : window.frame;
        if (headingToRow(self.lastIconPoint, pointer, self.launcher, frame)) zone = SyncShotIcon;
    }
    if (self.hoverZone != zone) {
        self.hoverZone = zone;
        NSString *name = zone == SyncShotIcon ? @"icon" : zone == SyncShotRow ? @"row" : @"outside";
        NSString *script = [NSString stringWithFormat:
            @"window.dispatchEvent(new CustomEvent('syncshot-rail-hover',{detail:'%@'}))", name];
        [self.view evaluateJavaScript:script completionHandler:nil];
    }
    if (overHandle != self.handle.hovered) {
        self.handle.hovered = overHandle;
        self.handle.needsDisplay = YES;
    }
    if (!inside || overHandle || self.genie || self.preferredWidth <= 40) [self clearRailHover];
    if (!inside) {
        [self setPointingCursor:NO];
        return;
    }
    if (overHandle) {
        [self setPointingCursor:YES];
        return;
    }
    WKWebView *view = self.view;
    if (self.genie || self.preferredWidth <= 40) {
        [self setPointingCursor:NO];
        return;
    }
    if (self.cursorProbePending) {
        self.cursorProbeQueued = YES;
        return;
    }

    // Ask WebKit about the actual target so scrolling, clipped thumbnails and
    // overlays use the same hit testing as clicks. Keep one probe in flight.
    self.probingRail = YES;
    self.cursorProbePending = YES;
    CGFloat y = view.isFlipped ? point.y : NSHeight(view.bounds) - point.y;
    NSString *script = [NSString stringWithFormat:
        // Inactive WKWebViews can miss :hover until the first click. Use the
        // same hit for the image and its sibling controls, without focusing it.
        // Keep the pointer location in this WebView only while hovering.
        // Scrolling under a parked pointer must update before the next click,
        // not on the next native mouse move or the display-follow timer.
        @"(()=>{let p=window.__syncshotPointer;"
         "if(!p){p=window.__syncshotPointer={};p.hit=()=>{"
         "const hit=document.elementFromPoint(p.x,p.y);"
         "const old=document.querySelector('[data-rail-hover]'),next=hit?.closest('[data-rail-thumbnail]');"
         "if(old!==next){old?.removeAttribute('data-rail-hover');next?.setAttribute('data-rail-hover','');"
         "next?.querySelector('[data-rail-image]')?.dispatchEvent(new Event('syncshot-image-hover'))}"
         "if(hit?.closest('[data-rail-image][data-drag-disabled]'))return 2;"
         "return next?1:0};document.addEventListener('scroll',p.hit,{capture:true,passive:true})}"
         "p.x=%ld;p.y=%ld;return p.hit()})()",
        (long)floor(point.x), (long)floor(y)];
    __weak SyncShotRailMouse *weakMouse = self;
    [view evaluateJavaScript:script completionHandler:^(id result, NSError *error) {
        SyncShotRailMouse *mouse = weakMouse;
        if (!mouse) return;
        mouse.cursorProbePending = NO;
        NSPoint current;
        if (!mouse.cursorSuppressedForDrag && [mouse cursorPoint:&current at:[mouse screenPointer]]) {
            NSInteger hit = mouse.probingRail && !error && [result isKindOfClass:NSNumber.class] ? [result integerValue] : 0;
            if ([mouse isPillPoint:current]) [mouse setPointingCursor:YES];
            else if (hit == 2) [mouse applyRailCursor:NSCursor.operationNotAllowedCursor];
            else [mouse setPointingCursor:hit == 1];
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
    if (!window.isVisible || !window.isOnActiveSpace || self.preferredWidth <= 40) {
        self.lastHover = 0;
        return NO;
    }
    if (!NSPointInRect(pointer, window.frame) ||
        (pointer.y >= NSMinY(self.launcher) && !NSPointInRect(pointer, self.launcher))) return NO;
    self.lastHover = NSProcessInfo.processInfo.systemUptime;
    return YES;
}
- (void)followPointer {
    NSWindow *window = self.view.window;
    // A disconnected or sleeping display may stop ticking. Reuse the
    // existing monitor to retire its link and restore the live WebView.
    if (self.genie.clock && NSProcessInfo.processInfo.systemUptime - self.genie.lastTick > genieDuration) {
        [self finishGenie:self.genie.closing];
    }
    if (!window.isVisible) {
        self.hoverZone = SyncShotOutside;
        [self clearRailHover];
        [self setPointingCursor:NO];
        return;
    }
    NSPoint pointer = NSEvent.mouseLocation;
    // Reuse the existing display-follow tick for stationary pointers after a
    // scroll, layout change or missed entry/exit. No WebKit work while idle.
    if ([self isHoveredAt:pointer] || self.probingRail || self.hoverZone != SyncShotOutside ||
        NSPointInRect(pointer, self.launcher)) [self refreshCursor];
    if (window.attachedSheet || NSEvent.pressedMouseButtons || self.preferredHeight <= 0) return;
    NSRect frame = window.frame;
    NSScreen *screen = railPlacementScreen(window.screen, railScreenAtPoint(pointer), self.preferredWidth > 40);
    if (!screen) return;
    NSRect leftArea = notchLeftArea(screen);
    NSRect launcher = launcherFrame(screen.frame, screen.visibleFrame, leftArea, self.sharedNotch);
    CGFloat joinWidth = launcherJoinWidth(launcher, leftArea);
    NSRect target = shelfFrame(screen.visibleFrame, launcher, joinWidth, self.preferredWidth, self.preferredHeight);
    if (!NSEqualRects(frame, target) || !NSEqualRects(launcher, self.launcher) || self.handle.joinWidth != joinWidth) {
        if (self.genie.closing) self.preferredWidth = 40;
        [self stopGenie];
        [self placeOnScreen:screen];
    }
}
- (NSEvent *)handle:(NSEvent *)event {
    WKWebView *view = self.view;
    if (!view || !view.window || event.window != view.window) return event;
    // Momentum delivered after a press must not recycle the selected tile.
    if (event.type == NSEventTypeScrollWheel) {
        return (NSEvent.pressedMouseButtons & 1) && (self.tracking || self.cursorSuppressedForDrag) ? nil : event;
    }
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
            return nil;
        }
        // The snapshot is curved, while the hidden DOM still has the
        // rectangular layout. Never dispatch a click to an invisible tile.
        if (self.genie) {
            self.tracking = NO;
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
        [self clearRailHover];
        [self setPointingCursor:NO];
        [view evaluateJavaScript:@"window.dispatchEvent(new Event('syncshot-rail-drag'))" completionHandler:nil];
    }
    return self.pill ? nil : event;
}
- (void)dealloc {
    [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:self];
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
    SyncShotRailMouse *mouse = objc_getAssociatedObject(view, &key);
    if (!mouse) return false;
    BOOL anchored = window.isVisible && (!reveal || mouse.preferredWidth > 40);
    NSScreen *screen = railPlacementScreen(window.screen, railScreenAtPoint(NSEvent.mouseLocation), anchored);
    if (!screen) return false;
    BOOL closing = width <= 40;
    BOOL animate = window.isVisible && view != window.contentView &&
                   !NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
    // Reveal requests for the small frame are immediate restores after a
    // capture or mode switch, not user-initiated closes.
    if (animate && mouse.genie && !(closing && reveal)) {
        mouse.genie.closing = closing;
        if (!mouse.genie.snapshot && mouse.genie.progress == (closing ? 0 : 1)) {
            [mouse finishGenie:closing];
        } else if (reveal && !closing) {
            [mouse snapshotShelf:mouse.genie];
        }
        return true;
    }
    [mouse stopGenie];
    if (animate && closing && !reveal && mouse.preferredWidth > 40) {
        [mouse animateShelf:YES];
        return true;
    }
    BOOL opening = animate && !closing && mouse.preferredWidth == 40;
    if (opening) view.alphaValue = 0;
    mouse.preferredWidth = width;
    mouse.preferredHeight = height;
    [mouse placeOnScreen:screen];
    if (opening) [mouse animateShelf:NO];
    if (reveal) [window orderFrontRegardless];
    [mouse refreshCursor];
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
        [existing stopGenie];
        if (existing) view.window.level = existing.previousLevel;
        [existing clearRailHover];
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
    [SyncShotGenieGPU prepare];
    SyncShotRailMouse *mouse = [SyncShotRailMouse new];
    mouse.view = view;
    mouse.previousLevel = view.window.level;
    NSNotificationCenter *workspace = NSWorkspace.sharedWorkspace.notificationCenter;
    for (NSString *name in @[NSWorkspaceDidLaunchApplicationNotification, NSWorkspaceDidTerminateApplicationNotification]) {
        [workspace addObserver:mouse selector:@selector(updateNotch:) name:name object:nil];
    }
    [mouse updateNotch:nil];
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
    mouse.token = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskLeftMouseDown | NSEventMaskLeftMouseDragged | NSEventMaskLeftMouseUp | NSEventMaskScrollWheel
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
