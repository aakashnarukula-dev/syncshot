#import <AppKit/AppKit.h>

extern void syncshot_drag_ended(void *context, bool dropped);

// Called on a worker. AppKit's pasteboard callbacks can run in the middle
// of tracking a drop, so the file and its image representation must be ready.
void *syncshot_load_drag_data(const char *path) {
    @autoreleasepool {
        NSURL *url = [NSURL fileURLWithFileSystemRepresentation:path isDirectory:NO relativeToURL:nil];
        NSData *data = [NSData dataWithContentsOfURL:url options:0 error:nil];
        return data.length > 0 ? (__bridge_retained void *)data : NULL;
    }
}

void syncshot_release_drag_data(void *data) {
    CFRelease(data);
}

@interface SyncShotStagedDrag : NSObject <NSPasteboardItemDataProvider, NSDraggingSource>
@property(strong) NSData *imageData;
@property(assign) void *completion;
@end

@implementation SyncShotStagedDrag
- (void)pasteboard:(NSPasteboard *)pasteboard item:(NSPasteboardItem *)item provideDataForType:(NSPasteboardType)type {
    [item setData:self.imageData forType:type];
}

- (NSDragOperation)draggingSession:(NSDraggingSession *)session sourceOperationMaskForDraggingContext:(NSDraggingContext)context {
    return NSDragOperationCopy;
}

- (void)draggingSession:(NSDraggingSession *)session endedAtPoint:(NSPoint)point operation:(NSDragOperation)operation {
    void *completion = self.completion;
    self.completion = NULL;
    if (completion) syncshot_drag_ended(completion, operation != NSDragOperationNone);
}

- (void)dealloc {
    if (_completion) syncshot_drag_ended(_completion, false);
}
@end

static NSPasteboardItem *stagedDragItem(NSURL *file, SyncShotStagedDrag *source) {
    NSDictionary *types = @{
        @"png": NSPasteboardTypePNG, @"jpg": @"public.jpeg", @"jpeg": @"public.jpeg",
        @"gif": @"com.compuserve.gif", @"webp": @"org.webmproject.webp",
        @"heic": @"public.heic", @"heif": @"public.heif", @"avif": @"public.avif",
        @"tiff": NSPasteboardTypeTIFF, @"tif": NSPasteboardTypeTIFF, @"bmp": @"com.microsoft.bmp",
    };
    NSPasteboardItem *item = [NSPasteboardItem new];
    [item setString:file.absoluteString forType:NSPasteboardTypeFileURL];
    NSPasteboardType type = types[file.pathExtension.lowercaseString];
    if (type && source.imageData) [item setDataProvider:source forTypes:@[type]];
    return item;
}

// Quartz counts physical and synthetic left presses in the current session.
bool syncshot_drag_press_id(uint32_t *press) {
    if (!(NSEvent.pressedMouseButtons & 1)) return false;
    *press = CGEventSourceCounterForEventType(kCGEventSourceStateCombinedSessionState, kCGEventLeftMouseDown);
    return true;
}

bool syncshot_begin_staged_drag(void *rawView, const char *path, void *data,
                                const unsigned char *icon, size_t iconLength, uint32_t expectedPress, void *completion) {
    NSView *view = (__bridge NSView *)rawView;
    NSWindow *window = view.window;
    uint32_t press;
    if (!window || !syncshot_drag_press_id(&press) || press != expectedPress) return false;

    NSURL *file = [NSURL fileURLWithFileSystemRepresentation:path isDirectory:NO relativeToURL:nil];
    SyncShotStagedDrag *source = [SyncShotStagedDrag new];
    source.imageData = (__bridge NSData *)data;
    NSDraggingItem *item = [[NSDraggingItem alloc] initWithPasteboardWriter:stagedDragItem(file, source)];
    NSPoint mouse = window.mouseLocationOutsideOfEventStream;
    NSEvent *event = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDragged location:mouse modifierFlags:0
        timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber context:nil
        eventNumber:0 clickCount:1 pressure:1];
    NSImage *preview = iconLength ? [[NSImage alloc] initWithData:[NSData dataWithBytes:icon length:iconLength]] : nil;
    NSPoint point = [view convertPoint:mouse fromView:nil];
    [item setDraggingFrame:NSMakeRect(point.x - 24, point.y - 24, 48, 48)
                  contents:preview ?: NSApp.applicationIconImage];
    if (![view beginDraggingSessionWithItems:@[item] event:event source:source]) return false;
    source.completion = completion;
    return true;
}
