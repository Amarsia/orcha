---
"orchajs": minor
---

Add per-agent `runLimits.maxActionRounds` and `runLimits.maxTurns` settings. Storage-only turns no longer spend the action budget, and resuming a pending client action preserves both budgets. The runtime explains when actions are unavailable and reserves the final model turn for an answer without tools.

Avoid sending unchanged session reads again while their full results are still in recent model context, and give the model clearer feedback on missing references and pagination.
