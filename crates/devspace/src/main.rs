mod node;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [role, flag, path] if role == "node" && flag == "--config" => node::serve(path).await,
        [flag] if flag == "--version" => {
            println!("devspace {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        _ => anyhow::bail!("Usage: devspace node --config <path>"),
    }
}
