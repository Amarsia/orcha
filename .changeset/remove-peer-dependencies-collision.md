---
"orchajs": patch
---

Remove all `peerDependencies` from `orchajs` to prevent npm `ERESOLVE` install failures across React, Next.js, Vite, Node, and React Native projects (including the `@react-native-async-storage/async-storage` -> `react-native` -> `react@^19.3.0` conflict). Add host-project module resolution fallback for optional runtime packages under strict package managers such as pnpm, and extend `orchajs build` and project loading to automatically install optional sandbox and SQLite dependencies when configured.
