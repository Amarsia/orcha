---
"orchajs": patch
---

Preserve prompt caching across multi-turn orchestrated sessions and eliminate redundant subagent JSON re-typing:

- **Static `systemPrompt` + ephemeral `sessionWorkspaceIndex`**: Keep orchestrator `systemPrompt` byte-identical across turns instead of mutating it as workspace entries are added, delivering the live workspace inventory after the cached prompt prefix across all providers (Bedrock, Anthropic, OpenAI, Google Gemini, DeepSeek, and Amarsia inference) and placing Bedrock's message `cachePoint` on the latest user/tool turn from Turn 2 onward.
- **Auto-reference structured subagent outputs & ref-composed `session_write`**: Automatically attach `_sessionRef` to structured subagent outputs ≥ 256 bytes (while keeping them inline with zero context loss), accept structured JSON objects with `{ "ref": "session://..." }` composition directly in `session_write`, and reinforce wrapper/metadata preservation when interleaving `text` and `json` ref blocks in `run_agent`.
