---
name: st
description: "Start, configure, or stop the ST-Bridge OpenAI-compatible server for native SillyTavern (/st, /st <port>, /st lan, /st off)."
---

# ST-Bridge (`/st`)

Connect native SillyTavern (on this PC, or on your phone over LAN / Tailscale) to Antigravity using the `st-bridge_st-bridge` MCP server and Reactive Wakeup (`wait-next.mjs`).

## Commands

- **`/st` (or `/st <port>`) — Start local loopback (`127.0.0.1`)**
  1. Call `call_mcp_tool` on `ServerName: "st-bridge_st-bridge"`, `ToolName: "bridge_start"` (pass `{ "port": <port> }` if specified).
  2. Call `st_launch` on `st-bridge_st-bridge` if the user wants local PC SillyTavern launched too (skip if the user is connecting from a phone/external SillyTavern).
  3. Run the `waitCommand` returned by `bridge_start` via `run_command` with `IsDaemon: false` and `WaitMsBeforeAsync: 500`.
  4. Report the endpoint URL, API key (if auth is enabled), and model list (`agy-clean`, `agy-fast`, `agy-debug`).

- **`/st lan` (or `/st lan <port>`) — Phone / LAN / Tailscale mode**
  1. Call `bridge_start` with `{ "host": "0.0.0.0" }` (plus `port` if specified). Non-loopback binding automatically enforces Bearer API key auth and generates a random `stbr_...` key if none is set.
  2. Run `waitCommand` via `run_command` (`IsDaemon: false`, `WaitMsBeforeAsync: 500`).
  3. Show the detected `lanEndpoints` (Wi-Fi LAN IP and/or Tailscale `100.x.y.z` IP) and the `apiKey` clearly so the user can paste them into their phone's SillyTavern Custom OpenAI settings.

- **`/st off` — Stop all**
  1. Cancel any running `wait-next.mjs` background task via `manage_task`.
  2. Call `bridge_stop` on `st-bridge_st-bridge` with `{ "stopSillyTavern": true }`.

- **Custom host / port / API key**
  - Call `bridge_config` with `bridgeHost` (`"127.0.0.1"`, `"0.0.0.0"`, or a specific LAN/Tailscale IP), `bridgePort`, `apiKey` (or `"auto"` to rotate), `sillyTavernPort`, or `sillyTavernDir`.

## Handling Wakeup Requests

When `wait-next.mjs` exits with `{ event: "new_request", reqId, model, promptFile, replyFile }`:

- **`agy-clean` (default)** or **`agy-fast`**:
  - Dispatch `invoke_subagent` with `TypeName: "st-writer"`, `Role: "SillyTavern RP Writer"`, `Model: model === "agy-fast" ? "flash" : "inherit"`, instructing it to read `promptFile` and commit via `call_mcp_tool` (`ServerName: "st-bridge_st-bridge"`, `ToolName: "bridge_commit_reply"`): pass `{ "reqId": "<reqId>", "reply": "..." }` for normal replies (plain text even when output tool wrappers are active), or `{ "reqId": "<reqId>", "error": "..." }` if refused/errored so SillyTavern pops a visible error toast.
  - Immediately re-arm `waitCommand` via `run_command` (`IsDaemon: false`, `WaitMsBeforeAsync: 500`) in the same turn.
- **`agy-debug`**:
  - Call `bridge_read_request` with `{ "reqId": "<reqId>" }` (or `read_file` on `promptFile`), report any macro/EJS diagnostics, and commit via `bridge_commit_reply` (or `write_file` to `replyFile`).
  - Re-arm `waitCommand` for the next message.
