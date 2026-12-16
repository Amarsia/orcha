import { waitUntil as registerWaitUntil } from "@vercel/functions";

// The Orcha release build bundles this adapter into the Node outputs.
export function waitUntil(task: Promise<void>): void {
  registerWaitUntil(task);
}
