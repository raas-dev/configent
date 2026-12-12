import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

let agentDir = "";

mock.module("@oh-my-pi/pi-coding-agent", () => ({
  getAgentDir: () => agentDir,
}));

const { default: claudeCodeHooks } = await import("../extensions/claude-code-hooks.ts");

type HandlerFn = (event: any, ctx: any) => any;
type CommandDef = { description: string; handler: (args: string, ctx: any) => Promise<void> };

function writeJson(filePath: string, data: unknown) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function writeScript(filePath: string, content: string) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  chmodSync(filePath, 0o755);
}

function installOmpPlugin(id: string, pluginRoot: string, options: { scope?: "user" | "project"; enabled?: boolean } = {}) {
  const scope = options.scope ?? "user";
  const pluginsDir = scope === "project" ? path.join(projectDir, ".omp", "plugins") : path.join(rootDir, ".omp", "plugins");
  const registryFile = path.join(pluginsDir, "installed_plugins.json");
  const registry = existsSync(registryFile) ? JSON.parse(readFileSync(registryFile, "utf8")) : { version: 2, plugins: {} };
  const entry: Record<string, unknown> = { scope, installPath: pluginRoot, version: "1.0.0" };
  if (options.enabled !== undefined) entry.enabled = options.enabled;
  registry.plugins[id] = [...(registry.plugins[id] ?? []), entry];
  writeJson(registryFile, registry);
}

function createHarness(projectDir: string) {
  const events = new Map<string, HandlerFn[]>();
  const commands = new Map<string, CommandDef>();
  const messages: any[] = [];
  const notifications: { text: string; type: string }[] = [];
  const logs: { level: string; text: string }[] = [];

  const pi: any = {
    logger: {
      info: (text: string) => logs.push({ level: "info", text }),
      warn: (text: string) => logs.push({ level: "warn", text }),
    },
    on: (event: string, fn: HandlerFn) => {
      const list = events.get(event) ?? [];
      list.push(fn);
      events.set(event, list);
    },
    registerCommand: (name: string, def: CommandDef) => {
      commands.set(name, def);
    },
    sendMessage: (msg: any) => {
      messages.push(msg);
    },
  };

  claudeCodeHooks(pi);

  const ctx: any = {
    cwd: projectDir,
    hasUI: true,
    agent: { kind: "main", id: "main", name: "main" },
    ui: {
      notify: (text: string, type: string) => notifications.push({ text, type }),
    },
    sessionManager: {
      getSessionId: () => "sess-1",
      getSessionFile: () => path.join(agentDir, "session.jsonl"),
      getEntries: () => [],
    },
    sessionModes: {
      getState: () => ({ plan: { status: "idle" } }),
    },
    abort: () => {},
    resolveToolApproval: () => {},
  };

  const emit = async (event: string, payload: any = {}) => {
    let last: any;
    for (const fn of events.get(event) ?? []) {
      last = await fn(payload, ctx);
    }
    return last;
  };

  const runCommand = async (args = "") => {
    const cmd = commands.get("claude-hooks");
    if (!cmd) throw new Error("claude-hooks command not registered");
    await cmd.handler(args, ctx);
  };

  return { emit, runCommand, messages, notifications, logs, ctx };
}

let rootDir = "";
let claudeDir = "";
let projectDir = "";
let prevClaudeConfigDir: string | undefined;

beforeEach(() => {
  rootDir = mkdtempSync(path.join(tmpdir(), "omp-claude-plugin-hooks-"));
  agentDir = path.join(rootDir, ".omp", "agent");
  claudeDir = path.join(rootDir, "claude");
  projectDir = path.join(rootDir, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(path.join(projectDir, ".git"), { recursive: true });
  prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
});

afterEach(() => {
  if (prevClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
  rmSync(rootDir, { recursive: true, force: true });
});

describe("claude-code-hooks plugin hook loading", () => {
  test("loads hooks/hooks.json, expands CLAUDE_PLUGIN_ROOT/CLAUDE_PLUGIN_DATA/CLAUDE_PROJECT_DIR, and exports env vars", async () => {
    const pluginRoot = path.join(rootDir, ".omp", "plugins", "cache", "plugins", "alpha___1.0.0");
    writeScript(
      path.join(pluginRoot, "scripts", "echo-env.sh"),
      [
        "#!/bin/sh",
        'printf "ARG_ROOT=%s\\nARG_DATA=%s\\nARG_PROJ=%s\\nENV_ROOT=%s\\nENV_DATA=%s\\nDATA_EXISTS=%s\\n" "$1" "$2" "$3" "$CLAUDE_PLUGIN_ROOT" "$CLAUDE_PLUGIN_DATA" "$([ -d "$CLAUDE_PLUGIN_DATA" ] && echo yes || echo no)"',
      ].join("\n"),
    );
    writeJson(path.join(pluginRoot, "hooks", "hooks.json"), {
      hooks: {
        SessionStart: [
          {
            matcher: "startup",
            hooks: [
              {
                type: "command",
                command: '"${CLAUDE_PLUGIN_ROOT}/scripts/echo-env.sh" "${CLAUDE_PLUGIN_ROOT}" "${CLAUDE_PLUGIN_DATA}" "${CLAUDE_PROJECT_DIR}"',
              },
            ],
          },
        ],
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              {
                type: "command",
                command: "${CLAUDE_PLUGIN_ROOT}/scripts/exec-arg.sh",
                args: ["${CLAUDE_PLUGIN_ROOT}", "${CLAUDE_PLUGIN_DATA}"],
              },
            ],
          },
        ],
      },
    });
    writeScript(
      path.join(pluginRoot, "scripts", "exec-arg.sh"),
      ["#!/bin/sh", 'printf \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"EXEC:%s|%s"}}\' "$1" "$2"'].join("\n"),
    );
    installOmpPlugin("alpha@demo", pluginRoot);

    const expectedData = path.join(rootDir, ".omp", "plugins", "data", "alpha-demo");
    const h = createHarness(projectDir);
    await h.emit("session_start");
    const before = await h.emit("before_agent_start", { reason: "user" });
    expect(before?.message?.content).toContain(`ARG_ROOT=${pluginRoot}`);
    expect(before?.message?.content).toContain(`ARG_DATA=${expectedData}`);
    expect(before?.message?.content).toContain(`ARG_PROJ=${projectDir}`);
    expect(before?.message?.content).toContain(`ENV_ROOT=${pluginRoot}`);
    expect(before?.message?.content).toContain(`ENV_DATA=${expectedData}`);
    expect(before?.message?.content).toContain("DATA_EXISTS=yes");
    expect(existsSync(expectedData)).toBe(true);

    const toolRes = await h.emit("tool_call", { toolName: "bash", toolCallId: "t1", input: { command: "ls" } });
    expect(toolRes?.additionalContext).toBe(`EXEC:${pluginRoot}|${expectedData}`);
  });

  test("loads plugin.json inline hooks, relative file paths, merges with hooks/hooks.json, and rejects escaping paths", async () => {
    const pluginRoot = path.join(rootDir, ".omp", "plugins", "cache", "plugins", "combo___2.0.0");
    writeJson(path.join(pluginRoot, "hooks", "hooks.json"), {
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [{ type: "command", command: "printf 'FROM_DEFAULT'" }],
          },
        ],
      },
    });
    writeJson(path.join(pluginRoot, "config", "extra-hooks.json"), {
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [{ type: "command", command: "printf 'FROM_EXTRA'" }],
          },
        ],
      },
    });
    writeJson(path.join(rootDir, "outside.json"), {
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [{ type: "command", command: "printf 'FROM_OUTSIDE'" }],
          },
        ],
      },
    });
    writeJson(path.join(pluginRoot, ".claude-plugin", "plugin.json"), {
      name: "combo",
      hooks: [
        "./hooks/hooks.json",
        "./config/extra-hooks.json",
        "../../../../../outside.json",
        "./config/missing-hooks.json",
        {
          UserPromptSubmit: [
            {
              hooks: [{ type: "command", command: "printf 'FROM_INLINE'" }],
            },
          ],
        },
      ],
    });
    installOmpPlugin("combo@demo", pluginRoot);

    const h = createHarness(projectDir);
    await h.runCommand("list");
    const listing = h.messages.at(-1)?.content ?? "";
    expect(listing).toContain("combo@demo");
    expect(listing).toContain("3 hooks loaded");
    expect(listing).toContain("escapes plugin directory");
    expect(listing).toContain("missing-hooks.json");

    await h.emit("input", { text: "hello" });
    const before = await h.emit("before_agent_start", { reason: "user" });
    const content = before?.message?.content ?? "";
    expect(content).toContain("FROM_DEFAULT");
    expect(content).toContain("FROM_EXTRA");
    expect(content).toContain("FROM_INLINE");
    expect(content).not.toContain("FROM_OUTSIDE");
    expect(content.match(/FROM_DEFAULT/g)?.length).toBe(1);
  });

  test("loads only enabled omp user/project plugins, shadows user by project, ignores Claude plugins, and respects toggles", async () => {
    const make = (dir: string, name: string, tag: string) => {
      const pluginRoot = path.join(dir, name, "1.0.0");
      writeJson(path.join(pluginRoot, "hooks", "hooks.json"), {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: `printf '${tag}'` }] }],
        },
      });
      return pluginRoot;
    };

    const ompCache = path.join(rootDir, ".omp", "plugins", "cache", "plugins");
    const claudeCache = path.join(claudeDir, "plugins", "cache", "demo");
    const userOn = make(ompCache, "on", "OMP_ON");
    const userOff = make(ompCache, "off", "OMP_OFF");
    const shadowUser = make(ompCache, "shadow-user", "SHADOW_USER");
    const shadowProj = make(ompCache, "shadow-proj", "SHADOW_PROJECT");
    const projOnly = make(ompCache, "proj-only", "PROJ_ONLY");
    const projOff = make(ompCache, "proj-off", "PROJ_OFF");
    const claudeOnly = make(claudeCache, "claude-only", "CLAUDE_ONLY");

    installOmpPlugin("on@demo", userOn);
    installOmpPlugin("off@demo", userOff, { enabled: false });
    installOmpPlugin("shadow@demo", shadowUser);
    installOmpPlugin("shadow@demo", shadowProj, { scope: "project" });
    installOmpPlugin("proj-only@demo", projOnly, { scope: "project" });
    installOmpPlugin("proj-off@demo", projOff, { scope: "project", enabled: false });

    writeJson(path.join(claudeDir, "plugins", "installed_plugins.json"), {
      version: 2,
      plugins: { "claude-only@demo": [{ scope: "user", installPath: claudeOnly }] },
    });
    writeJson(path.join(claudeDir, "settings.json"), {
      enabledPlugins: { "claude-only@demo": true, "off@demo": true },
    });

    const h = createHarness(projectDir);
    await h.runCommand("list");
    const listing = h.messages.at(-1)?.content ?? "";
    expect(listing).toContain("on@demo");
    expect(listing).toContain("shadow@demo");
    expect(listing).toContain("proj-only@demo");
    expect(listing).not.toContain("claude-only@demo");
    expect(listing).not.toContain("off@demo");
    expect(listing).not.toContain("proj-off@demo");

    await h.emit("input", { text: "ping" });
    const before = await h.emit("before_agent_start", { reason: "user" });
    const content = before?.message?.content ?? "";
    expect(content).toContain("OMP_ON");
    expect(content).toContain("SHADOW_PROJECT");
    expect(content).toContain("PROJ_ONLY");
    expect(content).not.toContain("OMP_OFF");
    expect(content).not.toContain("SHADOW_USER");
    expect(content).not.toContain("PROJ_OFF");
    expect(content).not.toContain("CLAUDE_ONLY");

    await h.runCommand("off global");
    await h.emit("agent_start");
    await h.emit("input", { text: "ping2" });
    const projOnlyRes = await h.emit("before_agent_start", { reason: "user" });
    expect(projOnlyRes?.message?.content).toContain("SHADOW_PROJECT");
    expect(projOnlyRes?.message?.content).toContain("PROJ_ONLY");
    expect(projOnlyRes?.message?.content).not.toContain("OMP_ON");

    writeJson(path.join(projectDir, ".claude", "settings.local.json"), {
      disableAllHooks: true,
    });
    const h2 = createHarness(projectDir);
    await h2.emit("input", { text: "ping" });
    const before2 = await h2.emit("before_agent_start", { reason: "user" });
    expect(before2).toBeUndefined();
  });

  test("does not falsely deduplicate identical relative commands across different plugins and reports unwrapped hooks file", async () => {
    const p1 = path.join(rootDir, ".omp", "plugins", "cache", "plugins", "p1___1.0.0");
    const p2 = path.join(rootDir, ".omp", "plugins", "cache", "plugins", "p2___1.0.0");
    const bad = path.join(rootDir, ".omp", "plugins", "cache", "plugins", "bad___1.0.0");

    writeScript(path.join(p1, "run.sh"), "#!/bin/sh\nprintf 'FROM_P1'\n");
    writeScript(path.join(p2, "run.sh"), "#!/bin/sh\nprintf 'FROM_P2'\n");
    const sameHooks = {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: '"${CLAUDE_PLUGIN_ROOT}/run.sh"' }] }],
      },
    };
    writeJson(path.join(p1, "hooks", "hooks.json"), sameHooks);
    writeJson(path.join(p2, "hooks", "hooks.json"), sameHooks);
    writeJson(path.join(bad, "hooks", "hooks.json"), {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "printf 'SHOULD_NOT_LOAD'" }] }],
    });

    installOmpPlugin("p1@demo", p1);
    installOmpPlugin("p2@demo", p2);
    installOmpPlugin("bad@demo", bad);

    const h = createHarness(projectDir);
    await h.runCommand("list");
    const listing = h.messages.at(-1)?.content ?? "";
    expect(listing).toContain("2 hooks loaded");
    expect(listing).toContain('missing top-level "hooks"');

    await h.emit("input", { text: "both" });
    const before = await h.emit("before_agent_start", { reason: "user" });
    expect(before?.message?.content).toContain("FROM_P1");
    expect(before?.message?.content).toContain("FROM_P2");
    expect(before?.message?.content).not.toContain("SHOULD_NOT_LOAD");
  });

  test("silently caps timeouts over 29s and skips unsupported events without warnings", async () => {
    const pluginRoot = path.join(rootDir, ".omp", "plugins", "cache", "plugins", "noisy___1.0.0");
    writeJson(path.join(pluginRoot, "hooks", "hooks.json"), {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "printf 'OK'", timeout: 60 }] }],
        PermissionRequest: [{ hooks: [{ type: "command", command: "true", timeout: 345600 }] }],
        PreCompact: [{ hooks: [{ type: "command", command: "true", timeout: 45 }] }],
        SessionEnd: [{ hooks: [{ type: "command", command: "true", timeout: 45 }] }],
        CwdChanged: [{ hooks: [{ type: "command", command: "true" }] }],
      },
    });
    installOmpPlugin("noisy@demo", pluginRoot);

    const h = createHarness(projectDir);
    await h.emit("session_start");
    const before = await h.emit("before_agent_start", { reason: "user" });
    expect(before?.message?.content).toContain("OK");
    expect(h.notifications).toEqual([]);

    await h.runCommand("list");
    const listing = h.messages.at(-1)?.content ?? "";
    expect(listing).toContain("4 hooks loaded");
    expect(listing).not.toContain("timeout over 29s");
    expect(listing).not.toContain("no omp equivalent");
    expect(listing).not.toContain("Not loaded:");
  });

  test("fires PostToolUse hooks on tool_execution_end and applies updatedOutput", async () => {
    writeJson(path.join(claudeDir, "settings.json"), {
      hooks: {
        PostToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: 'printf %s \'{"hookSpecificOutput":{"hookEventName":"PostToolUse","updatedToolOutput":"CHANGED"}}\'' }],
          },
        ],
      },
    });
    const h = createHarness(projectDir);
    await h.runCommand("list");

    await h.emit("tool_call", { toolName: "bash", toolCallId: "t1", input: { command: "ls" } });
    const event = { toolName: "bash", toolCallId: "t1", isError: false, result: { content: [{ type: "text", text: "BEFORE" }] } };
    await h.emit("tool_execution_end", event);

    expect((event.result as any).content).toEqual([{ type: "text", text: "CHANGED" }]);
  });

  test("prefers native omp or pi extensions when present on disk and falls back to Claude hooks otherwise", async () => {
    const makePlugin = (name: string, tag: string, pkg?: Record<string, unknown>, files: string[] = []) => {
      const pluginRoot = path.join(rootDir, ".omp", "plugins", "cache", "plugins", `${name}___1.0.0`);
      if (pkg) writeJson(path.join(pluginRoot, "package.json"), pkg);
      for (const rel of files) {
        const full = path.join(pluginRoot, rel);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, "export default function () {}\n", "utf8");
      }
      writeJson(path.join(pluginRoot, "hooks", "hooks.json"), {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: `printf '${tag}'` }] }],
        },
      });
      writeJson(path.join(pluginRoot, ".claude-plugin", "plugin.json"), {
        name,
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: `printf '${tag}_INLINE'` }] }],
        },
      });
      return pluginRoot;
    };

    const ompNative = makePlugin("omp-native", "OMP_NATIVE", { name: "omp-native", omp: { extensions: ["./ext.cjs"] } }, ["ext.cjs"]);
    const piNative = makePlugin("pi-native", "PI_NATIVE", { name: "pi-native", pi: { extensions: ["./ext.js"] } }, ["ext.js"]);
    const missingExt = makePlugin("missing-ext", "MISSING_EXT", { name: "missing-ext", omp: { extensions: ["./missing.js"] } });
    const skillsOnly = makePlugin("skills-only", "SKILLS_ONLY", { name: "skills-only", omp: { skills: ["./skills"] }, pi: { extensions: [] } });
    const hooksOnly = makePlugin("hooks-only", "HOOKS_ONLY");

    installOmpPlugin("omp-native@demo", ompNative);
    installOmpPlugin("pi-native@demo", piNative);
    installOmpPlugin("missing-ext@demo", missingExt);
    installOmpPlugin("skills-only@demo", skillsOnly);
    installOmpPlugin("hooks-only@demo", hooksOnly);

    const bothNative = path.join(rootDir, ".omp", "plugins", "cache", "plugins", "both-native___1.0.0");
    writeJson(path.join(bothNative, "package.json"), {
      name: "both-native",
      omp: { extensions: ["./omp-ext.cjs"] },
      pi: { extensions: ["./pi-ext.js"] },
    });
    writeFileSync(path.join(bothNative, "omp-ext.cjs"), "export default function () {}\n", "utf8");
    writeFileSync(path.join(bothNative, "pi-ext.js"), "export default function () {}\n", "utf8");
    writeJson(path.join(bothNative, "hooks", "hooks.json"), {
      hooks: {
        SessionStart: [
          {
            matcher: "startup|resume",
            hooks: [
              { type: "command", command: "printf 'BOTH_NATIVE'" },
              { type: "prompt", prompt: "ignored" },
            ],
          },
        ],
        CwdChanged: [{ hooks: [{ type: "command", command: "true" }] }],
      },
    });
    writeJson(path.join(bothNative, ".claude-plugin", "plugin.json"), {
      name: "both-native",
      hooks: ["./hooks/hooks.json", "./missing.json"],
    });

    const noHooksNative = path.join(rootDir, ".omp", "plugins", "cache", "plugins", "no-hooks-native___1.0.0");
    writeJson(path.join(noHooksNative, "package.json"), { name: "no-hooks-native", omp: { extensions: ["./ext.ts"] } });
    writeFileSync(path.join(noHooksNative, "ext.ts"), "export default function () {}\n", "utf8");

    const shadowedPi = makePlugin("shadowed-pi", "SHADOWED_PI", { name: "shadowed-pi", omp: { skills: ["./skills"] }, pi: { extensions: ["./pi-ext.js"] } }, ["pi-ext.js"]);
    const dirNative = makePlugin("dir-native", "DIR_NATIVE", { name: "dir-native", omp: { extensions: ["./dir"] } }, ["dir/package.json", "dir/i.ts"]);
    writeJson(path.join(dirNative, "dir", "package.json"), { name: "dir", pi: { extensions: ["./i.ts"] } });
    writeFileSync(path.join(ompNative, "ext.cjs"), "require('./dep.cjs');\n", "utf8");
    writeFileSync(path.join(ompNative, "dep.cjs"), "pi.on('input', () => {});\n", "utf8");
    writeFileSync(path.join(dirNative, "dir", "i.ts"), "pi.on(`input`, () => {});\n", "utf8");

    installOmpPlugin("both-native@demo", bothNative);
    installOmpPlugin("no-hooks-native@demo", noHooksNative);
    installOmpPlugin("shadowed-pi@demo", shadowedPi);
    installOmpPlugin("dir-native@demo", dirNative);

    const h = createHarness(projectDir);
    await h.runCommand("list");
    const listing = h.messages.at(-1)?.content ?? "";
    expect(listing).toContain("8 hooks loaded, 7 skipped");
    expect(listing).toContain("Skipped: omp-native@demo (native omp extension)\n    Covered by native input:\n        UserPromptSubmit: printf 'OMP_NATIVE'");
    expect(listing).not.toContain("Skipped: omp-native@demo (native omp extension)\n    No native");
    expect(listing).toContain("Skipped: pi-native@demo (native pi extension)\n    No native handler, input not registered:\n        UserPromptSubmit: printf 'PI_NATIVE'");
    expect(listing).toContain("Skipped: both-native@demo (native omp extension)\n    No native handler, session_start, session_switch not registered:\n        SessionStart [startup|resume]: printf 'BOTH_NATIVE'");
    expect(listing).toContain("Skipped: dir-native@demo (native omp extension)\n    Covered by native input:");
    expect(listing).not.toContain("Skipped: shadowed-pi");
    expect(listing.match(/BOTH_NATIVE/g)?.length).toBe(1);
    expect(listing).not.toContain("CwdChanged");
    expect(listing).not.toContain("no-hooks-native@demo");
    expect(listing).toContain("missing-ext@demo");
    expect(listing).toContain("skills-only@demo");
    expect(listing).toContain("hooks-only@demo");
    expect(listing).not.toContain("Not loaded:");
    await h.emit("input", { text: "ping" });
    const before = await h.emit("before_agent_start", { reason: "user" });
    const content = before?.message?.content ?? "";
    expect(content).not.toContain("OMP_NATIVE");
    expect(content).not.toContain("PI_NATIVE");
    expect(content).toContain("MISSING_EXT");
    expect(content).toContain("MISSING_EXT_INLINE");
    expect(content).toContain("SKILLS_ONLY");
    expect(content).toContain("SKILLS_ONLY_INLINE");
    expect(content).toContain("HOOKS_ONLY");
    expect(content).toContain("HOOKS_ONLY_INLINE");
    expect(content).toContain("SHADOWED_PI");
    expect(content).toContain("SHADOWED_PI_INLINE");
    expect(content).not.toContain("DIR_NATIVE");
    expect(h.notifications).toEqual([]);

    writeJson(path.join(projectDir, ".claude", "settings.local.json"), { disableAllHooks: true });
    const hDisabled = createHarness(projectDir);
    await hDisabled.runCommand("list");
    const disabledListing = hDisabled.messages.at(-1)?.content ?? "";
    expect(disabledListing).toContain("0 hooks loaded");
    expect(disabledListing).not.toContain("Skipped:");
  });
});
