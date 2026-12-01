---
name: st
description: "Start, configure, or stop the local ST-Bridge OpenAI-compatible server for native SillyTavern (/st, /st <port>, /st off)."
---

# ST-Bridge (`/st`)

Connect native local SillyTavern to Antigravity over `127.0.0.1` using the `st-bridge_st-bridge` MCP server and Reactive Wakeup (`wait-next.mjs`).

## Commands

- **`/st` (or `/st <port>`) — Start & listen**
  1. Call `call_mcp_tool` on `ServerName: "st-bridge_st-bridge"`, `ToolName: "bridge_start"` (pass `{ "port": <port> }` if the user specified a custom port).
  2. Call `st_launch` on `st-bridge_st-bridge` to launch local SillyTavern headlessly (if `sillyTavernDir` is configured; if missing, ask the user for their local SillyTavern path once and save via `bridge_config`).
  3. Run the `waitCommand` returned by `bridge_start` via `run_command` with `IsDaemon: false` and `WaitMsBeforeAsync: 500` so Antigravity wakes up automatically on the next SillyTavern message.
  4. Reply with the active SillyTavern URL, bridge endpoint (`http://127.0.0.1:<port>/v1`), and available models (`agy-clean`, `agy-fast`, `agy-debug`).

- **`/st off` — Stop all**
  1. Cancel any running `wait-next.mjs` background task via `manage_task`.
  2. Call `bridge_stop` on `st-bridge_st-bridge` with `{ "stopSillyTavern": true }`.

- **Custom ports / settings**
  - Call `bridge_config` with `bridgePort`, `sillyTavernPort`, or `sillyTavernDir`. Changing `bridgePort` while running hot-restarts the bridge on the new port.

## Handling Wakeup Requests

When `wait-next.mjs` exits with `{ event: "new_request", reqId, model, promptFile, replyFile }`:

- **`agy-clean` (default)** or **`agy-fast`**:
  - Dispatch `invoke_subagent` with `TypeName: "st-writer"`, `Role: "SillyTavern RP Writer"`, `Model: model === "agy-fast" ? "flash" : "inherit"`, passing `reqId`, `promptFile`, and `replyFile`.
  - Immediately re-arm `waitCommand` via `run_command` (`IsDaemon: false`, `WaitMsBeforeAsync: 500`) in the same turn (`wait-next.mjs` already marked `reqId` as dispatched, so it will not double-trigger).
- **`agy-debug`**:
  - Call `bridge_read_request` with `{ "reqId": "<reqId>" }` (or `read_file` on `promptFile`), report any macro/EJS diagnostics to the user, and submit the reply via `bridge_commit_reply` (or `write_file` to `replyFile`).
  - Re-arm `waitCommand` for the next message.
