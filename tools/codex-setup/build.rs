use std::{env, process::Command};

fn main() {
    if env::var_os("CARGO_CFG_WINDOWS").is_none() {
        return;
    }
    for file in ["app.rc", "app.manifest", "app.ico"] {
        println!("cargo:rerun-if-changed={file}");
    }
    let res = format!("{}/app.res", env::var("OUT_DIR").unwrap());
    let status = Command::new("rc")
        .args(["/fo", &res, "app.rc"])
        .status()
        .expect("Windows SDK rc.exe");
    assert!(status.success());
    println!("cargo:rustc-link-arg={res}");
}
