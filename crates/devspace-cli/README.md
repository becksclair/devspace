# Native DevSpace commands

## Set up the server

Run `devspace init` from your project directory. Enter the folders to expose,
the local port and the public origin, such as `https://devspace.example`.
Leave off `/mcp`. Press Enter to accept a default.

In a terminal, `devspace` and `devspace serve` run setup if no folders are
configured, then start the server. For unattended use, run setup first or
set `DEVSPACE_ROOTS` or `DEVSPACE_ALLOWED_ROOTS`. Setup uses folders from
the environment without copying them into the file. Keep the same variable
set when starting the server.

Setup writes `~/.devspace/config.json` with mode 0600. Set
`DEVSPACE_CONFIG_DIR` to choose another directory. Once roots are saved,
setup only removes conflicting empty root lists unless you pass `--force`.
Existing root policies and unrelated
settings survive updates. Keep the old `auth.json` if you need to roll back.
These commands leave it alone.

```sh
devspace config get
devspace config set publicBaseUrl https://devspace.example
devspace doctor
devspace serve
```

Use `devspace config set publicBaseUrl null` to clear the saved origin.
`config get` prints the saved JSON with shell environment values redacted.
`doctor` reports the effective settings, shell tools, SQLite version and
workspace counts. Check its output for configuration errors even if it exits
successfully.

## Approve a client in the browser

Run one of these commands on the same machine as your browser.

```sh
devspace auth mint --output ~/devspace-oauth.json
devspace auth mint --hermes-home ~/.hermes --server-name devspace
```

Open the link printed on stderr within five minutes. Approve access in Sky Auth
and return to the terminal. The browser redirects to a temporary loopback
listener. The command writes the result to private files and prints a
confirmation. Keep the files out of source control and logs.

The command uses the public origin from `--url`, `DEVSPACE_PUBLIC_BASE_URL` or
the saved configuration, in that order. This selects the DevSpace resource.
Sky Auth handles registration and approval even when DevSpace is stopped.
Use `--client-name` to change the client label. Remove any `oauth.client_id`
from the selected Hermes server before minting. Hermes reads the token,
client and metadata files from `mcp-tokens` under its home.

Owner passwords and unattended password approval are retired. Do not pass
`--owner-token` or set an owner password in the service environment.

## Manage a static key

For a gateway, set `DEVSPACE_PUBLIC_BASE_URL` and `DEVSPACE_STATE_DIR` to the
gateway's public origin and state directory. Each key works only for the
corresponding `/mcp` resource. You can override the state directory for one
command with `--state-dir`.

```sh
devspace auth mint-key --key-id automation --ttl 86400
devspace auth list-keys
devspace auth revoke-key --key-id automation
```

The key appears once on stdout. Use `--json` for a program that can capture
the result privately. The default lifetime is one year. Repeat `--scope` to
choose supported scopes. The default is `devspace`.

## Check the commands

The tests use a temporary home and a local issuer fixture. With Python 3
installed, run the command suite from the repository root.

```sh
cargo test --locked -p devspace --test commands
```

To check an existing build, run
`python3 scripts/rust-cli/test.py target/debug/devspace`.
