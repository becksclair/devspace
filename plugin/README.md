# Private ChatGPT plugin

The five workflows in [skills](skills) extend the existing DevSpace app. The account owns the app binding, identity and listing. Keep its files and the generated archive outside Git. Updating skills does not require an MCP deployment, connector refresh or new OAuth grant.

## Check a change

Run `bun test ./plugin/package.test.mjs` for the archive and `bunx tsx --test src/server-tool-metadata.test.ts` for the gateway catalog (and `just rust-parity` to verify the Rust gateway catalog matches). Both archive and catalog checks run in `just verify` / `bun run verify`, including on a skills-only PR.

Use relative Markdown links to `references/<name>.md` inside each skill. Write tool names as bare lowercase inline code, e.g. `open_workspace`. Qualify lowercase parameters with their object or show an assignment. The gateway test checks those tool names against the HTTP catalog with offline T3 definitions and a simulated Sky CUA bridge. Optional tools still depend on the live session.

## Update the connected app

1. In Plugin Creator, verify the existing private plugin, inspect its complete file inventory and record its current release ID. Read the manifests and app binding with `get_plugin_files`. Save the returned `contents` map as JSON outside the checkout. Include both manifests when present.
2. Run `bun run package:plugin /private/path/contents.json /private/path/update.tar.gz`. Inspect the archive and compare the app binding and presentation to the original. The packer increments the patch version and maps the generated legacy manifest to Agent Plugins 1.0.
3. Use `update_plugin` with that plugin ID, archive and expected release ID. Omitted remote files survive an update. Reconcile any release conflict or obsolete files explicitly. Never create a second connector to retry an update.
4. Read back the saved files and privacy setting. In a fresh ChatGPT conversation check a read-only workflow, such as selecting a checkout mode or looking up an existing T3 project. Verify that the original connection still works without launching a run.

## Gotchas

- Rename the app in ChatGPT settings. That can change the release ID while the version stays the same. Read the manifests again before packaging.
- After the first upload ChatGPT can add `skills: "./skills"` and `keywords: []` to the compatibility manifest alone. Preserve the generated fields there. Investigate other manifest differences before updating.
- The server sends workspace defaults at connection time and describes event delivery during discovery. Keep those instructions shared across clients. Put task selection in the five short skills and detailed recovery steps in their references.
