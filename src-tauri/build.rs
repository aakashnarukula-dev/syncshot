fn main() {
    #[cfg(target_os = "macos")]
    {
        cc::Build::new()
            .file("src/promised_drag.m")
            .file("src/rail_mouse.m")
            .file("src/fullscreen_capture.m")
            .file("src/onyx_capture.m")
            .flag("-fobjc-arc")
            .compile("syncshot_promised_drag");
        println!("cargo:rerun-if-changed=src/promised_drag.m");
        println!("cargo:rerun-if-changed=src/rail_mouse.m");
        println!("cargo:rerun-if-changed=src/rail_genie.h");
        println!("cargo:rerun-if-changed=src/rail_metal.h");
        println!("cargo:rustc-link-lib=framework=Metal");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
        println!("cargo:rerun-if-changed=src/fullscreen_capture.m");
        println!("cargo:rustc-link-arg=-Wl,-weak_framework,ScreenCaptureKit");
        println!("cargo:rerun-if-changed=src/onyx_capture.m");
    }
    tauri_build::build()
}
