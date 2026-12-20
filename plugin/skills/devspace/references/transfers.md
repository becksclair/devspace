# Transfer original bytes

Use the public `workspaceId` from `open_workspace` and a relative `args.path` inside that workspace. Confirm the selected machine and access. Use code to encode, decode and compare bytes. Keep file data, signed URLs and transfer IDs out of chat and logs.

## Download from the selected machine

Call `download_file` with `{"workspaceId":"…","path":"out/archive.zip"}`. Read `structuredContent.dataBase64`, decode each chunk separately and append the bytes in order. Never concatenate padded base64 strings. Set `args.limit` to request fewer than 524288 bytes per call if the client truncates results. Verify the assembled length and SHA-256 against the final result before sharing the file.

## Upload to the selected machine

Choose a new path in an existing writable directory. Existing files are never replaced.

- For a ChatGPT attachment, pass the host file reference in the `args.file` parameter to `upload_file`. Repeat with the same attachment on each continuation. The gateway determines the final chunk. Use a fresh reference to the same file if its URL expires.
- For raw bytes, pass standard padded base64 in `dataBase64`, up to 524288 decoded bytes per call. Example for three bytes — `{"workspaceId":"…","path":"sample.bin","dataBase64":"AP+A"}`. An empty string creates an empty file. Set `final=false` for every nonfinal chunk and `final=true` on the last one.

For either source, supply the whole-file `args.sha256` on the first chunk when known. The executor remembers it across calls and checks it before publication. You can also supply it later. If the expected digest changes, abort and start again.

## Resume or abort

While `status=pending`, call the same tool with the same workspace and path, the returned `transferId` and `args.offset` equal to `nextOffset`. Stop at `status=complete`. Offsets count decoded bytes.

- After an interrupted call, use `action=status` with the ID, workspace and path only. For uploads, continue from the acknowledged offset. For a lost download response, retry its original offset and limit. The executor caches the last 16 final chunks of resumed downloads for up to two minutes. If the last upload reply was lost, verify the destination before retrying.
- To abandon either direction, use `action=abort` with the same ID, workspace and path. Discard local partial output too. If the source changes, abort and start again.
- Pending transfers expire after 30 minutes without progress. Closing the workspace or restarting its executor also discards them. If the ID is unavailable or expired, restart from byte zero.
