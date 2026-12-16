---
"orchajs": patch
---

Bundle the Vercel background scheduler in the Node builds so installing Orcha no longer pulls in `@vercel/functions`. Vercel cloud session sync remains automatic, with no changes to `run()` or `resume()`.
