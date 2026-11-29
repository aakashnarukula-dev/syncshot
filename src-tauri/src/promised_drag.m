#import <AppKit/AppKit.h>

extern bool syncshot_write_promised_image(const char *url, const char *path);
extern void syncshot_drag_ended(void *context, bool dropped);

// Offer the same file URL as a warm drag, plus image bytes for image-only
// receivers. AppKit can begin tracking before either representation is needed.
@interface SyncShotDragFile : NSObject <NSPasteboardItemDataProvider, NSDraggingSource>
@property(copy) NSString *remoteURL;
@property(copy) NSString *filename;
@property(strong) NSURL *localURL;
@property(assign) void *completion;
@end

@implementation SyncShotDragFile
- (void)pasteboard:(NSPasteboard *)pasteboard item:(NSPasteboardItem *)item provideDataForType:(NSPasteboardType)type {
    @synchronized(self) {
        if (!self.localURL) {
            NSString *name = [NSString stringWithFormat:@"syncshot-cloud-%@-%@", NSUUID.UUID.UUIDString, self.filename];
            NSURL *file = [NSURL fileURLWithPath:[NSTemporaryDirectory() stringByAppendingPathComponent:name]];
            if (!syncshot_write_promised_image(self.remoteURL.UTF8String, file.fileSystemRepresentation)) return;
            self.localURL = file;
        }
        if ([type isEqualToString:NSPasteboardTypeFileURL]) {
            [item setString:self.localURL.absoluteString forType:type];
        } else {
            NSData *data = [NSData dataWithContentsOfURL:self.localURL options:NSDataReadingMappedIfSafe error:nil];
            if (data) [item setData:data forType:type];
        }
    }
}
- (NSDragOperation)draggingSession:(NSDraggingSession *)session sourceOperationMaskForDraggingContext:(NSDraggingContext)context {
    return NSDragOperationCopy;
}
- (void)draggingSession:(NSDraggingSession *)session endedAtPoint:(NSPoint)point operation:(NSDragOperation)operation {
    if (self.completion) {
        syncshot_drag_ended(self.completion, operation != NSDragOperationNone);
        self.completion = NULL;
    }
}
- (void)dealloc {
    if (_completion) syncshot_drag_ended(_completion, false);
    NSURL *file = _localURL;
    if (file) dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 120 * NSEC_PER_SEC), dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        [[NSFileManager defaultManager] removeItemAtURL:file error:nil];
    });
}
@end

bool syncshot_begin_file_promise(void *rawView, const char *remote, const char *name, void *completion) {
    NSView *view = (__bridge NSView *)rawView;
    NSWindow *window = view.window;
    if (!window || !(NSEvent.pressedMouseButtons & 1)) return false;
    SyncShotDragFile *source = [SyncShotDragFile new];
    source.remoteURL = [NSString stringWithUTF8String:remote];
    source.filename = [NSString stringWithUTF8String:name];
    NSDictionary *types = @{@"png":NSPasteboardTypePNG, @"jpg":@"public.jpeg", @"jpeg":@"public.jpeg",
                            @"gif":@"com.compuserve.gif", @"webp":@"org.webmproject.webp", @"heic":@"public.heic", @"heif":@"public.heif"};
    NSString *imageType = types[source.filename.pathExtension.lowercaseString];
    NSPasteboardItem *pasteItem = [NSPasteboardItem new];
    [pasteItem setDataProvider:source forTypes:imageType ? @[NSPasteboardTypeFileURL, imageType] : @[NSPasteboardTypeFileURL]];
    NSDraggingItem *item = [[NSDraggingItem alloc] initWithPasteboardWriter:pasteItem];
    NSPoint mouse = window.mouseLocationOutsideOfEventStream;
    NSEvent *event = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDragged location:mouse modifierFlags:0
        timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber context:nil eventNumber:0 clickCount:1 pressure:1];
    NSPoint p = [view convertPoint:mouse fromView:nil];
    [item setDraggingFrame:NSMakeRect(p.x - 16, p.y - 16, 32, 32) contents:NSApp.applicationIconImage];
    if (![view beginDraggingSessionWithItems:@[item] event:event source:source]) return false;
    source.completion = completion;
    return true;
}
