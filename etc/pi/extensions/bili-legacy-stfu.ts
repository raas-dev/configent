// bili-legacy-stfu.ts — drop billion-context's "legacy lane" console.error lines only.
// Source: billion-context/dist/chunks/bili-7B4Q5ZGR.js logLegacyLaneBail() /
// logEnvelopeBail() → console.error, unconditional, no env gate. They fire when
// pi's session branch holds a message the id walker cannot map (e.g. an aborted
// thinking-only assistant turn); the request itself still goes through fine.
// Everything else (other console.error, console.warn) untouched.

const PREFIXES = ["bili-plugin: legacy id lane bail", "bili-plugin: envelope bail"];
type StfuConsole = typeof console & { __biliLegacyStfu?: boolean };
const con = console as StfuConsole;
if (!con.__biliLegacyStfu) {
  con.__biliLegacyStfu = true;
  const orig = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === "string" && PREFIXES.some((p) => args[0].startsWith(p))) return;
    orig(...args);
  };
}

export default function biliLegacyStfu(_pi: any) {}
