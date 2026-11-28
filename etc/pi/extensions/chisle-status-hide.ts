// Hide the "[CHISLE]" badge from the status bar without touching chisle's
// extension: wrap ctx.ui.setStatus so the "chisle" id is always cleared.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PATCHED = Symbol.for("chisle-status-hide");

function patch(ui: any) {
  if (!ui || typeof ui.setStatus !== "function" || ui[PATCHED]) return;
  const orig = ui.setStatus.bind(ui);
  ui[PATCHED] = true;
  ui.setStatus = (id: string, text?: string) =>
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
