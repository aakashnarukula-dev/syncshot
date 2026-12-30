#import <AppKit/AppKit.h>

extern void syncshot_drag_ended(void *context, bool dropped);
extern void syncshot_fulfill_drag_promise(const char *url, uint64_t generation, void *context);

typedef void (^SyncShotPromiseResult)(NSData *);

void syncshot_complete_drag_promise(void *context, const uint8_t *bytes, size_t length) {
    @autoreleasepool {
        SyncShotPromiseResult finish = (__bridge_transfer SyncShotPromiseResult)context;
        // The Rust buffer stays alive until the write returns.
        finish(bytes && length ? [NSData dataWithBytesNoCopy:(void *)bytes length:length freeWhenDone:NO] : nil);
    }
}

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

@interface SyncShotStagedDrag : NSObject <NSPasteboardItemDataProvider, NSDraggingSource, NSFilePromiseProviderDelegate>
@property(strong) NSData *imageData;
@property(assign) void *completion;
@property(copy) NSString *remoteURL;
@property(copy) NSString *filename;
@property uint64_t accountGeneration;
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

- (NSString *)filePromiseProvider:(NSFilePromiseProvider *)provider fileNameForType:(NSString *)type {
    return self.filename;
}

- (NSOperationQueue *)operationQueueForFilePromiseProvider:(NSFilePromiseProvider *)provider {
    static NSOperationQueue *queue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        queue = [NSOperationQueue new];
        queue.maxConcurrentOperationCount = 2;
    });
    return queue;
}

- (void)filePromiseProvider:(NSFilePromiseProvider *)provider
          writePromiseToURL:(NSURL *)destination
          completionHandler:(void (^)(NSError *))completion {
    SyncShotPromiseResult finish = ^(NSData *data) {
        if (!data) {
            completion([NSError errorWithDomain:NSURLErrorDomain code:NSURLErrorResourceUnavailable userInfo:nil]);
            return;
        }
        // AppKit hands the provider the exact promised file URL. A second
        // coordination session on that URL can wait on the receiving process.
        NSError *writeError = nil;
        [data writeToURL:destination options:NSDataWritingAtomic error:&writeError];
        completion(writeError);
    };
    syncshot_fulfill_drag_promise(self.remoteURL.UTF8String, self.accountGeneration,
                                (__bridge_retained void *)[finish copy]);
}
@end

static NSString *screenshotFileType(NSString *extension) {
    NSDictionary *types = @{
        @"png": NSPasteboardTypePNG, @"jpg": @"public.jpeg", @"jpeg": @"public.jpeg",
        @"gif": @"com.compuserve.gif", @"webp": @"org.webmproject.webp",
        @"heic": @"public.heic", @"heif": @"public.heif", @"avif": @"public.avif",
        @"tiff": NSPasteboardTypeTIFF, @"tif": NSPasteboardTypeTIFF, @"bmp": @"com.microsoft.bmp",
    };
    return types[extension.lowercaseString];
}

static NSPasteboardItem *stagedDragItem(NSURL *file, SyncShotStagedDrag *source) {
    NSPasteboardItem *item = [NSPasteboardItem new];
    [item setString:file.absoluteString forType:NSPasteboardTypeFileURL];
    NSPasteboardType type = screenshotFileType(file.pathExtension);
    if (type && source.imageData) [item setDataProvider:source forTypes:@[type]];
    return item;
}

// Quartz counts physical and synthetic left presses in the current session.
bool syncshot_drag_press_id(uint32_t *press) {
    if (!(NSEvent.pressedMouseButtons & 1)) return false;
    *press = CGEventSourceCounterForEventType(kCGEventSourceStateCombinedSessionState, kCGEventLeftMouseDown);
    return true;
}

static bool beginScreenshotDrag(NSView *view, id<NSPasteboardWriting> writer, SyncShotStagedDrag *source,
                                const unsigned char *icon, size_t iconLength, uint32_t expectedPress, void *completion) {
    NSWindow *window = view.window;
    uint32_t press;
    if (!window || !syncshot_drag_press_id(&press) || press != expectedPress) return false;

    NSDraggingItem *item = [[NSDraggingItem alloc] initWithPasteboardWriter:writer];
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

bool syncshot_begin_staged_drag(void *rawView, const char *path, void *data,
                                const unsigned char *icon, size_t iconLength, uint32_t expectedPress, void *completion) {
    SyncShotStagedDrag *source = [SyncShotStagedDrag new];
    source.imageData = (__bridge NSData *)data;
    NSURL *file = [NSURL fileURLWithFileSystemRepresentation:path isDirectory:NO relativeToURL:nil];
    return beginScreenshotDrag((__bridge NSView *)rawView, stagedDragItem(file, source), source,
                               icon, iconLength, expectedPress, completion);
}

bool syncshot_begin_promised_drag(void *rawView, const char *url, const char *filename, uint64_t generation,
                                 const unsigned char *icon, size_t iconLength, uint32_t expectedPress, void *completion) {
    SyncShotStagedDrag *source = [SyncShotStagedDrag new];
    source.remoteURL = @(url);
    source.filename = @(filename);
    source.accountGeneration = generation;
    NSFilePromiseProvider *provider = [[NSFilePromiseProvider alloc]
        initWithFileType:screenshotFileType(source.filename.pathExtension) ?: @"public.data" delegate:source];
    // The provider's delegate is weak, and the destination can request the
    // file after the dragging session and its source tile have both ended.
    provider.userInfo = source;
    return beginScreenshotDrag((__bridge NSView *)rawView, provider, source, icon, iconLength, expectedPress, completion);
}
