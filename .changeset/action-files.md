---
"orchajs": minor
"create-orcha": patch
---

Each action is now compiled once into `.orcha/dist/actions` and loads its libraries from `node_modules`, which makes builds much smaller. Existing sessions keep working.

If your app's bundler minifies code, it can now rename functions and classes inside actions. Use `instanceof` instead of comparing names, or turn on your bundler's keep-names setting.

If your own deploy script copies only `manifest.json`, copy the whole `.orcha/dist` directory instead.

`create-orcha` now starts new projects on the current OrchaJS and playground versions.
