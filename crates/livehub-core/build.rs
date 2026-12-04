fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    // On Windows (both MSVC and GNU), napi-sys resolves Node-API symbols dynamically at runtime
    // from the host executable (node.exe / electron.exe / packaged app.exe) via GetModuleHandleW(NULL).
    // Skip napi-build's MSYS2 libnode.dll link check on windows-gnu when LIBNODE_PATH is not set.
    if target_os == "windows" && target_env == "gnu" && std::env::var_os("LIBNODE_PATH").is_none() {
        println!("cargo::rustc-check-cfg=cfg(napi_wasi_threads)");
        println!("cargo::rustc-check-cfg=cfg(napi_wasi_no_heap_sync)");
        return;
    }

    napi_build::setup();
}
