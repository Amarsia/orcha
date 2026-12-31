---
"orchajs": patch
---

Preserve a JSON agent's complete answer when the same model reply contains only successful session-storage or session-history calls. Resolve references to entries written in that reply and validate the hydrated answer before completing the run. Reject malformed final JSON instead of treating a nested fragment as the answer. Preserve explicit truncation and filtering signals even when the provider also returns tool calls.
