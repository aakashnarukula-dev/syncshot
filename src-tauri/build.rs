fn main() {
    #[cfg(target_os = "macos")]
    {
        cc::Build::new()
            .file("src/promised_drag.m")
            .file("src/rail_mouse.m")
            .file("src/onyx_capture.m")
            .flag("-fobjc-arc")
            .compile("syncshot_promised_drag");
        println!("cargo:rerun-if-changed=src/promised_drag.m");
        println!("cargo:rerun-if-changed=src/rail_mouse.m");
        println!("cargo:rerun-if-changed=src/onyx_capture.m");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
    }
    tauri_build::build()
}
