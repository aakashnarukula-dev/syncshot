// A drop receiver can request image bytes synchronously. Prove that the
// response works from the already staged NSData even after the file is gone.
#import "../src/staged_drag.m"
#include <assert.h>

void syncshot_drag_ended(void *context, bool dropped) {
    abort(); // This fixture never initiates an actual drag.
}

int main(void) {
    @autoreleasepool {
        NSString *name = [NSString stringWithFormat:@"syncshot-drag-test-%@.png", NSUUID.UUID.UUIDString];
        NSURL *file = [NSURL fileURLWithPath:[NSTemporaryDirectory() stringByAppendingPathComponent:name]];
        NSData *fixture = [@"fixture image data" dataUsingEncoding:NSUTF8StringEncoding];
        assert([fixture writeToURL:file atomically:YES]);

        void *prepared = syncshot_load_drag_data(file.fileSystemRepresentation);
        assert(prepared);
        SyncShotStagedDrag *source = [SyncShotStagedDrag new];
        source.imageData = (__bridge NSData *)prepared;
        syncshot_release_drag_data(prepared);

        NSPasteboardItem *item = stagedDragItem(file, source);
        assert([[item stringForType:NSPasteboardTypeFileURL] isEqualToString:file.absoluteString]);
        assert([item.types containsObject:NSPasteboardTypePNG]);
        NSPasteboardItem *fileOnly = stagedDragItem(file, [SyncShotStagedDrag new]);
        assert([[fileOnly stringForType:NSPasteboardTypeFileURL] isEqualToString:file.absoluteString]);
        assert(![fileOnly.types containsObject:NSPasteboardTypePNG]);
        assert([[NSFileManager defaultManager] removeItemAtURL:file error:nil]);
        assert(syncshot_load_drag_data(file.fileSystemRepresentation) == NULL);

        // Exercise the same data-provider callback macOS calls during a drop.
        [source pasteboard:nil item:item provideDataForType:NSPasteboardTypePNG];
        assert([[item dataForType:NSPasteboardTypePNG] isEqualToData:fixture]);
        assert(!syncshot_begin_staged_drag(NULL, file.fileSystemRepresentation, NULL, NULL, 0, 0, NULL));
        puts("Staged drag supplies a file URL and preloaded image bytes without filesystem access in the drop callback.");
    }
}
