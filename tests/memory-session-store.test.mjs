import assert from "node:assert/strict";
import test from "node:test";
import { browserRuntimePlatform } from "../dist/runtime/platform-browser.js";
import {
  MemorySessionStore,
  sharedMemorySessionStore,
} from "../dist/storage/memory-session-store.js";

const event = (sequence) => ({
  sequence,
  type: "message",
  timestamp: "2026-12-29T00:00:00.000Z",
  data: { text: String(sequence) },
});

test("keeps session history in memory and shares one store per agent", async () => {
  const store = new MemorySessionStore("helper");
  await store.append("ses_1", [event(1), event(2)]);
  await store.append("ses_1", [event(3)]);
  assert.deepEqual(
    (await store.read("ses_1")).map((item) => item.sequence),
    [1, 2, 3],
  );
  assert.deepEqual(
    (await store.readAfterSequence("ses_1", 1, 1)).map((item) => item.sequence),
    [2],
  );
  assert.deepEqual(await store.listSessionIds(), ["ses_1"]);
  await assert.rejects(() => store.append("ses_1", [event(2)]), /already has/);

  const seen = [];
  const stop = store.subscribe("ses_1", (events) => seen.push(events.length));
  await store.append("ses_1", [event(4)]);
  stop();
  await store.append("ses_1", [event(5)]);
  assert.deepEqual(seen, [1]);

  assert.equal(sharedMemorySessionStore("helper"), sharedMemorySessionStore("helper"));
  assert.notEqual(
    sharedMemorySessionStore("helper"),
    sharedMemorySessionStore("boss"),
  );
});

test("uses memory sessions when the runtime has no IndexedDB", () => {
  const previous = globalThis.indexedDB;
  delete globalThis.indexedDB;
  try {
    const store = browserRuntimePlatform.createSessionStore({
      configuration: {},
      projectRoot: "/",
      manifest: { key: "edge-helper", name: "Helper" },
    });
    assert.equal(store, sharedMemorySessionStore("edge-helper"));
  } finally {
    if (previous !== undefined) {
      globalThis.indexedDB = previous;
    }
  }
});
