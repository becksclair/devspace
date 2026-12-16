fn main() {
    // The card's files are embedded by a macro, which does not notice new ones.
    println!("cargo::rerun-if-changed=../../dist/ui");
}
