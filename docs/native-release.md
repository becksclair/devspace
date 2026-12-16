# Native DevSpace releases

This is an operator procedure for a reviewed commit containing the Rust roles. Merging the release helper does not switch a service. Keep the existing app, issuer resource URL, tunnel, service accounts, machine IDs, private listeners, permissions and data paths. Change one running role at a time, from an independent shell.

## Prepare off the live path

Use a clean checkout with the full merged commit available. Recheck the remote head, live versions, contract, scheduled sync status and rollback links before each switch. If a scheduled deploy is running or the inputs changed, stop and re-evaluate. Leave the schedule alone. Gate on local CI, the relevant Cargo tests and mixed-version protocol and client parity.

Use a private staging root on each build host. Set `sha` to the reviewed full commit and `node24` to an absolute Node 24 build-tool path. Run only the matching command on each platform.

```sh
umask 077
stage=$(mktemp -d)
# Linux x86_64 on the oldest supported glibc
bun run release:prepare "$sha" --native node --node "$node24" --app-root "$stage"
# macOS arm64
bun run release:prepare "$sha" --native gateway --node "$node24" --app-root "$stage"
```

Preparation uses a detached worktree, builds UI assets when the gateway crate is present and runs a locked Cargo release build with the source commit embedded. Each release directory contains one executable, `devspace`, and `artifact.json`. Node and Bun are build and verification tools. No JavaScript service or dependencies ship in the release.

Both profiles run an isolated loopback node, verify its baked commit, machine and protocol, reject anonymous hello and record its contract hash. The gateway profile also requires the pinned revision's `scripts/rust-gateway/smoke.ts` to pass against that executable. A missing role or smoke fixture blocks preparation. Compare protocol and hash with every live peer. Verify the SHA-256 of both files against the staged originals after transfer, and run the node check again on each destination before activation.

```sh
"$node24" scripts/smoke-native-node.mjs "$release/devspace" "$sha"
```

Use a new private directory on the destination filesystem, verify there and rename into an unused release path. Never overwrite an existing commit directory. Leave active and prior releases and links intact. A different runtime already installed at the same commit needs a distinct reviewed build or a separately planned path.

## Protect state

* Save service definitions, drop-ins, launchers, private settings and link targets outside the release tree. Inventory active workspaces, dirty worktrees, review refs and independent tmux sessions. Protect the actual changes and refs as well as their SQLite records. Drain in-flight operations. Do not disturb user sessions.
* Take consistent SQLite online backups of the gateway and each executor. Use SQLite's backup API (Python's `sqlite3.Connection.backup` also works), private directories, mode 0600 files and read-only `PRAGMA integrity_check` on each backup. Include WAL through SQLite. Never copy a live DB file alone. Rehearse on isolated copies or synthetic data without upstream access, event delivery or maintenance against real roots. Test the old binary reading the upgraded state.
* Immediately before handover, stop just that role, confirm the old process has exited and refresh its verified backup. Keep the gap short. If this exceeds an ordinary restart window, abort and start the old role. Never run two dispatchers on the same state.

## Private nodes

Prove each private node against the current gateway before moving on. Asgard uses a user unit and an installed directory. Vesper uses a system unit and release links. Keep both previous binaries. Use a separate native release root on Asgard and the existing release root on Vesper. Record both link targets (including absent links). Under the service stop, atomically rename a temporary symlink over `current` to select the verified release. Install a dedicated systemd drop-in overriding only `ExecStart` for the node, using absolute paths and its existing config.

```ini
[Service]
ExecStart=
ExecStart=/absolute/app-root/current/devspace node --config /absolute/existing/node.json
```

Use the matching user or system manager for daemon-reload and start. Keep its existing working directory, environment file, PATH (including packaged tmux), root policies, user-systemd settings and ACL maintenance. Verify the running executable, authenticated hello, anonymous denial, cancellation, routing through the gateway, SQLite integrity, workspace and terminal continuity and clean logs. On failure stop the node, withdraw only this override, restore the saved links, reload, start the original unit and repeat those checks.

## Gateway

Require saved-client refresh, same-owner subscription renewal, logout/revocation and rollback proof first. Verify the scoped issuer binding independently. Record aggregate refresh coverage including unchained clients, subscription and grant deadlines, public workspace mappings and upstream/inbox cursors. Compare identities within the private store without printing them. Keep owner data, the existing OAuth tables, T3 CLI and config links, proxy settings and Sky CUA socket resolution.

Install the verified gateway directory beneath the existing `releases/<sha>`. Preserve the launcher's existing environment setup and change directory to `current` as before. Add this branch before the original fallback command. Keep the grant-status credential file private and scoped to this resource. Never print it or supply it to nodes.

```sh
if [ ! -f ./dist/cli.js ]; then
  test -x ./devspace || exit 1
  unset DEVSPACE_SOURCE_COMMIT
  export DEVSPACE_GRANT_STATUS_SECRET_FILE="$HOME/.config/devspace-svartal/grant-status.secret"
  exec ./devspace gateway --config "$HOME/.config/devspace-svartal/gateway.json"
fi
```

On macOS, install the permission host first and point the LaunchAgent at it. See [macOS permissions](#macos-permissions).

Validate the plist and launcher and check that the credential file exists, is nonempty, owned by the service user and mode 0600. After the approved bootout and final backup, use the preflighted current commit as `old`. Run from outside the service.

```sh
bun run release:activate "$sha" --from "$old" --bootstrap \
  --label com.rclair.devspace-gateway --health-url http://127.0.0.1:7679/healthz
```

Treat both release directories as immutable throughout activation. The helper verifies native executables on both sides before changing the link. If the running release fails verification, keep the service running, recover that exact artifact and mode from the verified staging copy, then repeat preflight. An explicit `--from` does not bypass this check.

The first handover bootstraps the unloaded LaunchAgent. A failed health probe restores the old target and restarts it. If validation fails before switching, verify the old pointer and immediately bootstrap the saved job. After native activation the unchanged daily prepare command follows the current runtime. Normal activations still use kickstart and update `previous`. Native transitions retain release directories. Crossing runtimes requires an explicit `--from` and matching contracts. A native-to-native contract change also requires `--from`, after coordinated node upgrades and rollback preflight. Never use scheduled deployment for such a change.

Verify loopback and public health, discovery, anonymous MCP denial, private route denial, startup logs, tools and widgets, every machine, CLI, CUA, streams and SQLite integrity. Compare saved bindings and all active subscriptions with the fresh baseline. Account for new workspace calls and ordinary client renewal. Existing grants must keep their owner and rolling refresh lifetime. Confirm the saved app works before any separate reauthorization. Only the original client may renew its own subscription. A new Sky grant cannot inherit it. Check for overlapping deliveries and confirm old clients and subscriptions are accounted for before retirement.

For a failed acceptance check, roll back while the native job is loaded.

```sh
bun run release:activate "$old" --from "$sha" \
  --label com.rclair.devspace-gateway --health-url http://127.0.0.1:7679/healthz
```

Use the same compatible database so rotations, revocations, unsubscribes and cursors survive. Recheck the old service and restore saved launch settings and link history as appropriate. The old service cannot use Sky grants or deliver subscriptions in the separate Sky table. After new authorizations, assess forward recovery before reverting. If the schema is incompatible, stop, preserve the failed DB and WAL/SHM together and reconcile intervening writes before any restore. Never replay a stale snapshot over live state.

## macOS permissions

macOS checks Full Disk Access and Accessibility against the process launchd started, and its children inherit the answer. If launchd starts a release directly, each release is a new program without any grants. File tools then fail in protected folders and Sky CUA loses Accessibility, while `/healthz` stays green.

A small signed app stays in place as that process. It runs only the launcher fixed when it was built, forwards stop signals and exits with the launcher's status. Releases need no signature, and the Node release keeps the same access when you roll back.

Install it once, from a clean checkout, at a path outside the release root. The identity is the SHA-1 fingerprint of a code-signing certificate. Ad-hoc signatures are refused because they change with every build.

```sh
DEVSPACE_MACOS_SIGNING_IDENTITY="$fingerprint" bun run host:install \
  --launcher "$HOME/.local/bin/devspace-gateway" --app "$HOME/Applications/DevSpace Host.app"
```

The command prints the executable to use as the LaunchAgent's only `ProgramArguments` entry. Also set `ExitTimeOut` to 15:

```xml
<key>ExitTimeOut</key><integer>15</integer>
```

Never load the app without that setting. Three stop limits have to stay in this order:

| Who waits | Limit | What happens then |
| --- | --- | --- |
| Gateway | 4 s | It stops waiting for running calls and ends their commands. It exits within 7 s |
| App | 8 s | It kills the gateway |
| launchd (`ExitTimeOut`) | 15 s | It kills the app |

If the app acts first, it cuts off the gateway's own cleanup and leaves commands running. If launchd acts first, and its default is 5 s, a busy gateway survives the app and runs beside its replacement on the same state. After loading the job, check that `launchctl print gui/$(id -u)/com.rclair.devspace-gateway` reports `exit timeout = 15`. A LaunchAgent that starts a release directly does not need the setting.

Keep the rest of the plist, the launcher and the commands above as they are. In System Settings, under Privacy & Security, the user must add the app to Full Disk Access and to Device Control and Data Access (called Accessibility before macOS 27). Do this before the handover.

Prove the grants with a disposable LaunchAgent before relying on them. Read a protected folder that never raises a dialog, and run Sky CUA's `doctor`, through the host with two different release paths and with the Node release. A process started from a terminal proves nothing, because it uses the terminal's grants. Use release paths that have no entry of their own in System Settings, and check that launchd starting one directly is denied.

The daily prepare and activate commands do not change. Reinstall the host only when its own code changes. Move the old app aside, install the new one, and delete the old one only after that succeeds. Keep the same bundle ID and certificate, then repeat the proof.
