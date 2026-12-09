---
"orchajs": patch
---

Fix `.orcha/parsed` directory resolution in Node so parsed files stay inside `<storage.directory>/parsed` when `storage.directory` is configured directly to `.orcha` (or any custom directory not ending in `sessions`), instead of escaping one level up into `<projectRoot>/parsed`.
