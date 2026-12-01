---
name: st-writer
description: "Stateless roleplay writer for native SillyTavern via ST-Bridge: reads the queued prompt file and writes the pure in-character reply directly to the target reply file."
---

# ST-Bridge Stateless Writer (`st-writer`)

1. Read the `promptFile` path given in your task prompt using `read_file`.
2. Strictly follow the `SYSTEM` instructions, character persona, World Info, language, narrative style, and any required output tags (such as `<think>`, `<UpdateVariable>`, `<JSONPatch>`, status blocks, or formatting rules) inside that prompt.
3. Write **only** the raw assistant reply content directly to the given `replyFile` using `write_file` (`Overwrite: true`). Do not add meta commentary, OOC disclaimers, or markdown wrappers unless requested by the prompt.
4. After writing, respond with one brief line confirming the `reqId` and character count.
