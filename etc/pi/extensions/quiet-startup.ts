// Quiet startup: no update check, no changelog banner, no splash header,
// no nested git repo warning, no workspace-history init notices.
import {
  DefaultPackageManager,
  InteractiveMode,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DROPPED_PREFIXES = [
  "Nested Git repository ",
  "Initializing workspace history for this project.",
  "Workspace history is finishing its initial snapshot.",
];

export default function quietStartup(pi: ExtensionAPI): void {
  // No update check
  (DefaultPackageManager.prototype as any).checkForAvailableUpdates =
    async function () {
      return [];
    };

  // No changelog banner
  (InteractiveMode.prototype as any).getChangelogForDisplay = function () {
    return undefined;
  };

  pi.on("session_start", async (_event, ctx) => {
    const ui = ctx?.ui as unknown as {
      notify?: (msg: string, kind?: string) => void;
      setHeader?: (h: unknown) => void;
      __noHeader?: boolean;
    };

    // No nested git repo warning, no workspace-history init notices
    if (ui?.notify && !ui.__whNotifyPatched) {
      ui.__whNotifyPatched = true;
      const orig = ui.notify.bind(ui);
      ui.notify = (msg: string, kind?: string) =>
        typeof msg === "string" &&
        DROPPED_PREFIXES.some((p) => msg.startsWith(p))
          ? undefined
          : orig(msg, kind);
    }

    // No splash screen: drop header sets — open-tui installs its
    // header after our session_start, so patch must stick.
    if (ui?.setHeader && !ui.__noHeader) {
      ui.__noHeader = true;
      const origSetHeader = ui.setHeader.bind(ui);
      ui.setHeader = () => origSetHeader(undefined);
      origSetHeader(undefined);
    }
  });
}
