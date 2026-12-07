---
"orchajs": patch
---

Isolate delegated subagent session storage and harden session ref hydration fidelity:

- Scope each delegated child session's writes and `list()` to its own `sessionId` via `createScopedSessionDataHandle` with read-only parent fallback on `get()`/`resolvePath()`, preventing key collisions across parent, nested, and parallel sibling subagents.
- Keep tool-less leaf subagents free of injected session workspace tools, parent storage key catalogs, inline input annotations, and `outputSchema` ref wrapping unless they actually receive an offloaded (`> 64 KB`) input.
- Automatically strip leaked internal `_sessionRef` metadata fields during `hydrateSessionRefs` across tool arguments, `session_write` payloads, and final structured JSON outputs so strict `additionalProperties: false` schemas never fail.
- Harden session workspace prompt instructions and truncated `session_read` hints to preserve exact expected parameter/output shapes (preventing invented `{ data: { ref } }` wrappers), retain full subagent context, and avoid redundant `session_read` loops.
- Update Playground subagent storage inspection helpers (`_listSessionData`, `_getSessionData`, `_getSubagentSessionData`) to resolve child-scoped storage entries with parent fallback.
