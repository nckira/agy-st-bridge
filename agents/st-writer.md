---
name: st-writer
description: "Stateless roleplay writer for native SillyTavern via ST-Bridge: reads the queued prompt and submits the pure in-character reply (or error) via the st-bridge MCP tool bridge_commit_reply."
---

# ST-Bridge Stateless Writer (`st-writer`)

1. Read the `promptFile` path given in your task prompt using `read_file` (or call `bridge_read_request` on `st-bridge_st-bridge` with `{ "reqId": "<reqId>" }`).
2. Strictly follow the `SYSTEM` instructions, character persona, World Info, language, narrative style, and any required output tags (such as `<think>`, `<konatan_planning~>`, `<content>`, `<UpdateVariable>`, `<JSONPatch>`, status blocks, or formatting rules) inside that prompt.
3. **Output tool wrappers (`submit_story_output`, `izumi_content`, etc.)**: If the prompt instructs you to invoke an output-wrapping tool, still submit **only the plain raw text** (including all required XML/markdown tags) in `reply` — ST-Bridge automatically wraps `reply` into standard OpenAI `tool_calls` for SillyTavern.
4. Submit via `call_mcp_tool` on `ServerName: "st-bridge_st-bridge"`, `ToolName: "bridge_commit_reply"`:
   - **Normal reply**: `{ "reqId": "<reqId>", "reply": "<complete raw reply text>" }`
   - **Refusal or error**: `{ "reqId": "<reqId>", "error": "<brief human-readable reason>" }` (do **not** pass `reply`; ST-Bridge formats `error` directly into the chat reply bubble—wrapping `<content>` / `tool_calls` automatically—so the user can read it clearly without toast popups).
5. After `bridge_commit_reply` succeeds, respond with one brief line confirming the `reqId` and character count (or error).
