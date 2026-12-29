---
"orchajs": minor
"create-orcha": patch
---

Each action is now compiled once into `.orcha/dist/actions` and loads its libraries from `node_modules`, which makes builds much smaller. Function and class names inside actions survive your app's minifier, and existing sessions keep working.

If your own deploy script copies only `manifest.json`, copy the whole `.orcha/dist` directory instead.

`create-orcha` now starts new projects on the current OrchaJS and playground versions.
