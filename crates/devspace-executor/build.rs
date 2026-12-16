use std::{env, fs, path::PathBuf};
fn main() {
    println!("cargo:rerun-if-changed=contract.json");
    let contract: serde_json::Value = serde_json::from_str(include_str!("contract.json")).unwrap();
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::write(
        out.join("contract.rs"),
        format!(
            "pub const TOOL_CONTRACT_HASH: &str = {};\npub const TOOL_NAMES: &[&str] = &{};\n",
            contract["hash"], contract["names"]
        ),
    )
    .unwrap();
}
