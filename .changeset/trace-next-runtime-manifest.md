---
"orchajs": patch
---

Include `.orcha/dist/manifest.json` in Next.js Node server traces when using `withOrcha()`, so traced deployments and standalone output can initialize Orcha without the source registry. Existing file-tracing rules are preserved.
