fn main() {
    // The icons are embedded into the .exe by this build script; rerun it when they
    // change, or a cached target/ (Docker cache mount, CI cache) keeps the old icon.
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}
