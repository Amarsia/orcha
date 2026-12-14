---
"orchajs": patch
---

Inherit the session's previous `clientCapabilities` by default when `agent.resume(sessionId, content)` omits `clientCapabilities`. Callers can still explicitly pass `clientCapabilities: []` (or a new capability list) to override them for a resumed run.
