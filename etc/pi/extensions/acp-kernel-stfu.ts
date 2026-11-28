// acp-kernel-stfu.ts — drop "[acp-kernel] ..." console.warn lines only.
// Source: billion-context/dist/index.js warnScreenDrop() → console.warn, unconditional.
// Everything else (other warns, console.error) untouched.

const PREFIX = "[acp-kernel]";
type C = typeof console & { __acpKernelStfu?: boolean };
const con = console as C;
if (!con.__acpKernelStfu) {
  con.__acpKernelStfu = true;
  const orig = console.warn.bind(console);
  console.warn = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].startsWith(PREFIX)) return;
    orig(...args);
  };
}

export default function acpKernelStfu(_pi: any) {}
