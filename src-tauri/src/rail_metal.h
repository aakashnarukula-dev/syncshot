// Runtime compilation keeps this usable with standalone Command Line Tools.
// Warm once off the UI thread. Until ready, use the same curve on the CPU.
#import <Metal/Metal.h>

@interface SyncShotGenieGPU : NSObject
@property(strong) id<MTLCommandQueue> queue;
@property(strong) id<MTLComputePipelineState> pipeline;
@end

static SyncShotGenieGPU *genieGPU; // Published and read on the main thread.
@implementation SyncShotGenieGPU
+ (void)prepare {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
            id<MTLDevice> device = MTLCreateSystemDefaultDevice();
            if (!device) return;
            NSString *source =
                @"#include <metal_stdlib>\n"
                 "using namespace metal;\n"
                 "kernel void genie(texture2d<float> image [[texture(0)]],"
                 " device uchar4 *out [[buffer(0)]], constant float4 &args [[buffer(1)]],"
                 " uint2 pos [[thread_position_in_grid]]) {"
                 " uint w=image.get_width(), h=image.get_height();"
                 " if(pos.x>=w || pos.y>=h) return;"
                 " float t=args.x, v=(pos.y+0.5f)/args.y;"
                 " float spread=smoothstep(0.0f,0.56f,t-0.44f*(1.0f-v));"
                 " float width=mix(args.z,1.0f,spread);"
                 " float center=mix(args.w,0.5f,spread);"
                 " float u=((pos.x+0.5f)/w-center)/width+0.5f;"
                 " uchar4 pixel=uchar4(0);"
                 " if(v<1.0f && u>=0.0f && u<1.0f) {"
                 "   constexpr sampler s(coord::normalized,address::clamp_to_edge,filter::linear);"
                 "   float y=v+0.11f*sinpi(t)*sinpi(v);"
                 "   pixel=uchar4(round(image.sample(s,float2(u,y))*255.0f));"
                 " }"
                 " out[pos.y*w+pos.x]=pixel;"
                 "}";
            NSError *error = nil;
            id<MTLLibrary> library = [device newLibraryWithSource:source options:nil error:&error];
            if (!library) { NSLog(@"SyncShot Metal unavailable: %@", error.localizedDescription); return; }
            id<MTLFunction> kernel = [library newFunctionWithName:@"genie"];
            if (!kernel) return;
            SyncShotGenieGPU *gpu = [SyncShotGenieGPU new];
            gpu.pipeline = [device newComputePipelineStateWithFunction:kernel error:&error];
            if (!gpu.pipeline) { NSLog(@"SyncShot pipeline unavailable: %@", error.localizedDescription); return; }
            gpu.queue = [device newCommandQueue];
            if (gpu.pipeline && gpu.queue) dispatch_async(dispatch_get_main_queue(), ^{ genieGPU = gpu; });
        });
    });
}

- (id<MTLTexture>)texture:(NSBitmapImageRep *)snapshot {
    MTLTextureDescriptor *spec = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm
        width:snapshot.pixelsWide height:snapshot.pixelsHigh mipmapped:NO];
    spec.usage = MTLTextureUsageShaderRead;
    id<MTLTexture> texture = [self.queue.device newTextureWithDescriptor:spec];
    [texture replaceRegion:MTLRegionMake2D(0, 0, spec.width, spec.height) mipmapLevel:0
                 withBytes:snapshot.bitmapData bytesPerRow:snapshot.bytesPerRow];
    return texture;
}

// Core Animation can retain a frame after the next display tick. Let the
// provider own the shared buffer until the final reader releases it.
static void releaseGenieFrame(void *info, __unused const void *bytes, __unused size_t length) {
    dispatch_block_t recycle = CFBridgingRelease(info);
    dispatch_async(dispatch_get_main_queue(), recycle);
}

- (BOOL)render:(id<MTLTexture>)texture args:(const float *)args
        buffers:(NSMutableArray<id<MTLBuffer>> *)buffers completion:(void (^)(id))completion {
    NSUInteger w = texture.width, h = texture.height;
    // Pool only for this shelf animation. Never overwrite a buffer that
    // WindowServer may still display, or retain screenshots across gestures.
    id<MTLBuffer> output = buffers.lastObject;
    if (output) [buffers removeLastObject];
    else output = [self.queue.device newBufferWithLength:w*h*4 options:MTLResourceStorageModeShared];
    if (!output) return NO;
    id<MTLCommandBuffer> command = [self.queue commandBuffer];
    id<MTLComputeCommandEncoder> encoder = [command computeCommandEncoder];
    if (!encoder) return NO;
    [encoder setComputePipelineState:self.pipeline];
    [encoder setTexture:texture atIndex:0];
    [encoder setBuffer:output offset:0 atIndex:0];
    [encoder setBytes:args length:sizeof(float)*4 atIndex:1];
    [encoder dispatchThreadgroups:MTLSizeMake((w+15)/16,(h+15)/16,1) threadsPerThreadgroup:MTLSizeMake(16,16,1)];
    [encoder endEncoding];
    __weak NSMutableArray *pool = buffers;
    [command addCompletedHandler:^(id<MTLCommandBuffer> buffer) {
        id frame = nil;
        if (buffer.status == MTLCommandBufferStatusCompleted) {
            dispatch_block_t recycle = ^{
                if (pool.count < 2) [pool addObject:output];
            };
            void *owner = (__bridge_retained void *)[recycle copy];
            CGDataProviderRef provider = CGDataProviderCreateWithData(owner, output.contents, output.length, releaseGenieFrame);
            if (provider) {
                CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
                frame = CFBridgingRelease(CGImageCreate(w, h, 8, 32, w*4, rgb,
                    (CGBitmapInfo)kCGImageAlphaPremultipliedLast, provider, NULL, false, kCGRenderingIntentDefault));
                CGColorSpaceRelease(rgb);
                CGDataProviderRelease(provider);
            } else CFRelease(owner);
        }
        dispatch_async(dispatch_get_main_queue(), ^{ completion(frame); });
    }];
    [command commit];
    return YES;
}
@end
