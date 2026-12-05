---
"orchajs": minor
---

Add universal session-scoped data storage and `session://` reference protocol:

- **Tiered Payload Offloading**: Automatically keeps payloads `< 2 KB` inline, writes `2 KB – 32 KB` payloads to session storage while keeping inline data, and offloads payloads `>= 32 KB` (action outputs, subagent outputs, large JSON inputs, and large final structured outputs) to `session://<key>` handles so the LLM context stays compact across multi-turn and multi-run (`session.resume()`) workflows.
- **Universal `{ "ref": "session://<key>#/<pointer>" }` Protocol**: Models can pass stored payloads or nested JSON Pointer slices inline into local actions, client actions, MCP tools, subagents, and final `outputSchema` JSON responses without re-emitting large payloads. The runtime validates ref syntax/schemas pre-hydration, hydrates all refs transparently before returning or executing tools, and offers a self-healing retry turn if a model emits an invalid URI or JSON Pointer.
- **Session Storage Tools & Cross-Platform Backends**: Adds built-in `session_read`, `session_write`, `session_list`, and `session_delete` workspace tools backed by `SessionDataStore` across Node JSONL, Node SQLite (`orchajs/sqlite`), Browser IndexedDB, React Native JSONL, and in-memory stores, plus `context.sessionData` inside local actions.
- **Recoverable Unknown Tool Calls**: Returns an informative `isError: true` tool result with the list of available tools when a model calls an unavailable tool name instead of aborting the run.
