fn main() {
    // A driver for controlling this computer is in the crate (BIL-10). Whether a build uses it is another
    // question: src/computer_platform.rs, `enabled`.
    println!("cargo:rustc-check-cfg=cfg(native_computer)");
    println!("cargo:rerun-if-env-changed=BRAAVO_BIL10_DRIVER");
    if matches!(std::env::var("CARGO_CFG_TARGET_OS").as_deref(), Ok("macos" | "windows" | "linux")) {
        println!("cargo:rustc-cfg=native_computer");
    }
    live_test();
    tauri_build::build();
}

/// Only for scripts/windows-live-test.sh, which sets the variable and builds nothing but the test program.
/// That test has the app in it, whose dialogs need the newer common controls: Windows gives them to a
/// program that names them in its manifest, which cargo gives to no test program.
fn live_test() {
    println!("cargo:rustc-check-cfg=cfg(live_test)");
    println!("cargo:rerun-if-env-changed=BRAAVO_LIVE_TEST");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") || std::env::var("BRAAVO_LIVE_TEST").as_deref() != Ok("1") {
        return;
    }
    println!("cargo:rustc-cfg=live_test");
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        let manifest = std::path::Path::new(&std::env::var("OUT_DIR").unwrap()).join("live-test.manifest");
        std::fs::write(&manifest, MANIFEST).unwrap();
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
    }
}

const MANIFEST: &str = r#"<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/>
    </dependentAssembly>
  </dependency>
</assembly>
"#;
