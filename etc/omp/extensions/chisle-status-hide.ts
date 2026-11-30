// Hide the "[CHISLE]" badge from the status bar without touching chisle's
// extension: patch the shared base ui so the "chisle" id is always cleared.
// omp >= 19.3 hands every extension its own wrapper (Object.create(baseUi,
// { setWidget })), so patching the wrapper only would leave chisle's wrapper
// untouched; the base ui is the wrapper's prototype.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const PATCHED = Symbol.for("chisle-status-hide");

function patch(ui: any) {
  if (!ui) return;
  // omp <= 19.2: ui is the base ui itself.
  const proto = Object.getPrototypeOf(ui);
  const base =
    proto && Object.prototype.hasOwnProperty.call(proto, "setStatus") ? proto : ui;
  if (typeof base.setStatus !== "function" || base[PATCHED]) return;
  const orig = base.setStatus.bind(base);
  base[PATCHED] = true;
  base.setStatus = (id: string, text?: string) =>
    id === "chisle" ? orig(id, undefined) : orig(id, text);
  orig("chisle", undefined);
}

export default function chisleStatusHide(pi: ExtensionAPI) {
  for (const ev of [
    "session_start",
    "context",
    "tool_result",
    "turn_end",
    "session_tree",
  ] as const) {
    pi.on(ev as any, (_event: any, ctx: any) => {
      if (ctx?.hasUI) patch(ctx.ui);
    });
  }
}
