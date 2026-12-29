---
"orchajs": minor
"create-orcha": patch
---

Each action is now compiled once into `.orcha/dist/actions` and loads its libraries from `node_modules`, which makes builds much smaller. Existing sessions keep working after a rebuild.

When upgrading:

- Run `orchajs build` again.
- Deploy the whole `.orcha/dist` directory together with `node_modules`.
- Browser and React Native actions can no longer read files by path.
- Edge runtimes without IndexedDB now keep sessions in memory.

`create-orcha` now starts new projects on the current OrchaJS and playground versions.
