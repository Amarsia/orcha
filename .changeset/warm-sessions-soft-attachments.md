---
"orchajs": minor
---

Cloud storage now merges cloud and local session IDs for listings and restores missing local history on demand. Cloud writes continue in the background without delaying run results. On Vercel, `run()` and `resume()` automatically register the remaining session sync with `waitUntil()`. When a local file attachment disappears, inference continues with a text notice so the model can ask for the file again.
