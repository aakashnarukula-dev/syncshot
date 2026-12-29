// Exercise the real WebKit hit test without ordering a window on screen,
// clicking, activating the app or moving the user's pointer.
#import "../src/rail_mouse.m"
#include <assert.h>

@interface HoverProbe : SyncShotRailMouse
@property NSPoint testPoint;
@end
@implementation HoverProbe
- (BOOL)cursorPoint:(NSPoint *)point {
    *point = self.testPoint;
    return NSPointInRect(*point, self.view.bounds);
}
- (BOOL)isPillPoint:(NSPoint)point { return point.y < 38 && point.x < 40; }
- (void)setPointingCursor:(BOOL)pointing { (void)pointing; }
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

int main(int argc, const char **argv) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        NSRect frame = NSMakeRect(0,0,240,320);
        NSWindow *window = [[NSWindow alloc] initWithContentRect:frame
            styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
        WKWebView *view = [[WKWebView alloc] initWithFrame:frame configuration:[WKWebViewConfiguration new]];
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
        HoverProbe *probe = [HoverProbe new];
        probe.view = view;
        check(probe, 90, 50, @"1,0");  // No prior click or mouse event.
        check(probe, 220, 14, @"1,0"); // Move from image to sibling action.
        check(probe, 95, 140, @"0,1");
        check(probe, 12, 16, @"0,0"); // Pill.
        check(probe, 90, 50, @"1,0");
        evaluate(view, @"document.querySelector('main').style.transform='translateY(-100px)'");
        check(probe, 90, 50, @"0,1");  // Scroll under stationary pointer.
        probe.testPoint = NSMakePoint(90, 50);
        [probe refreshCursor];
        check(probe, -10, 50, @"0,0"); // Exit while a probe is in flight.
        // Test the shipping CSS in WebKit. No motion should be started when
        // the user has requested Reduce Motion.
        NSString *motion = evaluate(view, @"(()=>{const el=document.createElement('div');"
            "el.className='bs-glass-rail fixed inset-x-0 bottom-0';document.body.append(el);"
            "const a=el.getAnimations().find(a=>a.animationName==='syncshot-genie');"
            "if(matchMedia('(prefers-reduced-motion:reduce)').matches)return !a;"
            "if(!a)return false; a.pause();a.currentTime=75;"
            "const mid=el.getBoundingClientRect().height; a.finish();"
            "const full=el.getBoundingClientRect().height; a.reverse();"
            "a.finish(); return mid>0 && mid<full && a.currentTime===0})()");
        assert(motion.boolValue);
        puts("Inactive WebKit controls and reversible shelf animation passed");
    }
}
