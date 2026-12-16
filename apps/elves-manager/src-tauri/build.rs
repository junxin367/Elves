fn main() {
    for path in [
        "tauri.conf.json",
        "tauri.macos.conf.json",
        "Info.plist",
        "Entitlements.plist",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    tauri_build::build();
}
