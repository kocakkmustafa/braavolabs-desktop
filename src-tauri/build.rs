fn main() {
    // A driver for controlling this computer is in the crate (BIL-10). Whether a build uses it is another
    // question: src/computer_platform.rs, `enabled`.
    println!("cargo:rustc-check-cfg=cfg(native_computer)");
    println!("cargo:rerun-if-env-changed=BRAAVO_BIL10_DRIVER");
    if matches!(std::env::var("CARGO_CFG_TARGET_OS").as_deref(), Ok("macos" | "windows" | "linux")) {
        println!("cargo:rustc-cfg=native_computer");
    }
    tauri_build::build();
}
