---
"orchajs": patch
---

Set up build tooling in the consuming app on first local dev and during `orchajs init`. Orcha records the tools it adds under `orchaManagedDependencies` and saves them as regular app dependencies so production-only installs can build. The tools stay out of `orchajs`'s install tree, and production builds report any missing tool without trying to install it.
