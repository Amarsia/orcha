---
"orchajs": minor
"create-orcha": patch
---

Each action is now compiled once into `.orcha/dist/actions` and loads its libraries from `node_modules`, which makes builds much smaller. Existing sessions keep working.

In browser and React Native builds that minify, functions and classes inside actions can now be renamed. Use `instanceof` instead of comparing names.

If your own deploy script copies only `manifest.json`, copy the whole `.orcha/dist` directory instead.

`create-orcha` now starts new projects on the current OrchaJS and playground versions.
