/**
 * Regression tests for bili-legacy-stfu: only bili's legacy-lane lines are dropped.
 *
 * Run from etc/pi/tests: node --experimental-strip-types ./bili-legacy-stfu.test.ts
 */

import assert from "node:assert/strict";

let failures = 0;
function check(label: string, actual: unknown, expected: unknown): void {
	if (actual === expected) return;
	failures++;
	console.log(`FAIL ${label}: ${String(actual)} != ${String(expected)}`);
}

const seen: unknown[][] = [];
console.error = (...args: unknown[]) => seen.push(args);
console.warn = (...args: unknown[]) => seen.push(args);

await import("../extensions/bili-legacy-stfu.ts");

console.error("bili-plugin: legacy id lane bail — sid=abc — walker bail — rides without host msgids");
console.error("bili-plugin: envelope bail — no wire messages — this request rides the legacy lane");
console.error("bili-plugin: BILI_PROVIDER_REWRITES is not valid JSON");
console.warn("bili-plugin: legacy id lane bail — warn channel stays");
console.error(new Error("x"));

check("legacy bail dropped", seen.length, 3);
check("other error kept", (seen[0] as string[])[0].startsWith("bili-plugin: BILI_PROVIDER_REWRITES"), true);
check("warn channel untouched", (seen[1] as string[])[0].startsWith("bili-plugin: legacy"), true);
check("non-string arg kept", (seen[2] as Error[])[0] instanceof Error, true);

if (failures) {
	console.log(`${failures} failing`);
	process.exit(1);
}
console.log("ok");
