/**
 * Regression tests for quiet-startup: startup notifications are dropped, others kept.
 *
 * Run from etc/pi/tests: node --experimental-strip-types ./quiet-startup.test.ts
 */

import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-coding-agent") {
      return {
        url: "data:text/javascript,export class DefaultPackageManager{};export class InteractiveMode{}",
        shortCircuit: true,
      };
    }
    return next(specifier, context);
  },
});

const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
const pi = {
  on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
    handlers.set(name, handler);
  },
};
(await import("../extensions/quiet-startup.ts")).default(pi as never);

const shown: string[] = [];
const ui = {
  notify(msg: string) {
    shown.push(msg);
  },
  setHeader() {},
};
await handlers.get("session_start")!({}, { ui });
ui.notify("Initializing workspace history for this project. The first prompt may take a moment.", "info");
ui.notify("Workspace history is finishing its initial snapshot. Your prompt will continue shortly.", "info");
ui.notify("Nested Git repository \"x\" is not included.", "warning");
ui.notify("Checkpoint saved: before", "info");
await handlers.get("session_start")!({}, { ui });

assert.deepEqual(shown, ["Checkpoint saved: before"]);
console.log("ok");
