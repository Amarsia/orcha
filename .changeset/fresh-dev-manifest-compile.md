---
"orchajs": patch
---

Recompile `orcha/` agent definitions in development and test runtimes instead of loading a stale `.orcha/dist/manifest.json` cache. Precompiled runtimes (`ORCHA_USE_BUILD=1`, `NODE_ENV=production`, or AWS Lambda) continue loading `.orcha/dist/manifest.json` directly.
