---
"orchajs": patch
---

Clear resolved client-action calls from session snapshots after the run is resumed or explicitly paused. This prevents stale `pendingClientActions` from causing normal `resume(sessionId, { content })` calls to be treated as conflicting client-action results.
