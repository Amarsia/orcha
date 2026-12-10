---
"orchajs": patch
---

Make `orcha.init()` idempotent across repeated top-level module evaluations (such as Next.js App Router multi-route chunks and `next build`) and support atomic hot-reloading in development when agent instructions, actions, or configuration change under HMR.
