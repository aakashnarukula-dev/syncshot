#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>

// Called from the capture blocking pool. The Onyx instance handling this
// request must be frontmost and own the reported WindowServer window.
uint32_t syncshot_onyx_pane(double *bounds) {
    __block id observer;
    __block BOOL acceptingReply = YES;
    __block uint32_t windowID = 0;
    dispatch_semaphore_t reply = dispatch_semaphore_create(0);
    NSDistributedNotificationCenter *center = NSDistributedNotificationCenter.defaultCenter;
    dispatch_sync(dispatch_get_main_queue(), ^{
        NSRunningApplication *app = NSWorkspace.sharedWorkspace.frontmostApplication;
        if (![app.bundleIdentifier isEqualToString:@"com.onyx.terminal"]) return;
        NSPoint pointer = NSEvent.mouseLocation;
        NSInteger target = [NSWindow windowNumberAtPoint:pointer belowWindowWithWindowNumber:0];
        if (target <= 0) return;
        NSString *request = NSUUID.UUID.UUIDString;
        observer = [center addObserverForName:@"com.aakashnarukula.syncshot.onyx-pane-reply"
                                       object:request queue:NSOperationQueue.mainQueue
                                   usingBlock:^(NSNotification *notification) {
            if (!acceptingReply || windowID != 0) return;
            NSDictionary *info = notification.userInfo;
            NSNumber *candidate = info[@"window"];
            if ([candidate isKindOfClass:NSNumber.class] && candidate.integerValue == target &&
                NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == app.processIdentifier) {
                NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
                    kCGWindowListOptionIncludingWindow, candidate.unsignedIntValue));
                NSNumber *owner = windows.firstObject[(__bridge NSString *)kCGWindowOwnerPID];
                if (owner.intValue == app.processIdentifier) {
                    NSArray<NSString *> *keys = @[@"left", @"top", @"right", @"bottom"];
                    for (NSUInteger i = 0; i < keys.count; ++i) {
                        NSNumber *value = info[keys[i]];
                        bounds[i] = [value isKindOfClass:NSNumber.class] ? value.doubleValue : NAN;
                    }
                    windowID = candidate.unsignedIntValue;
                }
            }
            dispatch_semaphore_signal(reply);
        }];
        [center postNotificationName:@"com.aakashnarukula.syncshot.onyx-pane-request"
                               object:request userInfo:@{
                                   @"pid": @(app.processIdentifier),
                                   @"x": @(pointer.x),
                                   @"y": @(pointer.y)
                               } deliverImmediately:YES];
    });
    if (observer) {
        dispatch_semaphore_wait(reply, dispatch_time(DISPATCH_TIME_NOW, 300 * NSEC_PER_MSEC));
        dispatch_sync(dispatch_get_main_queue(), ^{
            acceptingReply = NO;
            [center removeObserver:observer];
        });
    }
    return windowID;
}
