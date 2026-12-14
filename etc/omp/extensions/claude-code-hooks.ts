import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";

type Json = Record<string, any>;
type Permission = "allow" | "deny" | "ask" | "defer";
type Notice = "info" | "warning" | "error";

interface Handler {
  type: string;
  command?: string;
  args?: string[];
  shell?: string;
  timeout?: number;
  async?: boolean;
  url?: string;
  headers?: Record<string, string>;
  allowedEnvVars?: string[];
  onFailure?: string;
  pluginRoot?: string;
  pluginData?: string;
}

type Level = "global" | "project";

interface Group {
  matcher?: string;
  hooks: Handler[];
  source: string;
  level: Level;
}

type HookConfig = Record<string, Group[]>;

interface LoadedFile {
  file: string;
  level: Level;
  label?: string;
}

type NativeKind = "omp" | "pi";

interface SkippedPlugin {
  pluginId: string;
  kind: NativeKind;
  hooks: HookConfig;
  native: Set<string>;
}

const NATIVE_EVENTS: Record<string, string[]> = {
  SessionStart: ["session_start", "session_switch"],
  SessionEnd: ["session_switch", "session_clear", "session_shutdown"],
  UserPromptSubmit: ["input"],
  PreToolUse: ["tool_call"],
  PermissionRequest: ["tool_approval_requested"],
  Notification: ["tool_approval_requested"],
  PostToolUse: ["tool_execution_end"],
  PostToolUseFailure: ["tool_execution_end"],
  Interrupt: ["session_stop"],
  Stop: ["session_stop"],
  SubagentStop: ["agent_end"],
  StopFailure: ["auto_retry_end"],
  PreCompact: ["session_before_compact"],
  PostCompact: ["session_compact"],
};

interface Loaded {
  hooks: HookConfig;
  skipped: SkippedPlugin[];
  skippedEntries: { event: string; group: Group; reason: string }[];
  projectDir: string;
  files: LoadedFile[];
  problems: string[];
  httpUrls?: string[];
  httpEnv?: string[];
}

interface Outcome {
  status: "ok" | "failed" | "timeout";
  exitCode: number;
  stdout: string;
  stderr: string;
  error?: string;
  invalid?: boolean;
}

interface Verdict {
  block?: string;
  stop?: string;
  context?: string;
  notice?: string;
  instructions?: string;
  permission?: Permission;
  permissionReason?: string;
  updatedInput?: Json;
  updatedOutput?: unknown;
  behavior?: "allow" | "deny";
  interrupt?: boolean;
}

interface State {
  global: boolean;
  project: boolean;
  problem?: string;
}

const END_BUDGET = 1.5;
const DEFAULT_TIMEOUT = 29;
const STOP_BLOCK_CAP = 8;
const stopBlockCap = () => Number(process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP) || STOP_BLOCK_CAP;
const endTimeout = () => Math.min(Number(process.env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS) / 1000 || 60, DEFAULT_TIMEOUT);
const urlMatches = (pattern: string, url: string) => new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("\\*", ".*")}$`).test(url);
const OUTPUT_LIMIT = 1_000_000;
const COMMAND = "claude-hooks";
const STATE_FILE = "claude-code-hooks.json";
const CUSTOM_TYPE = "claude-code-hooks";

const SHELLS: Record<string, string[]> = {
  sh: ["sh", "-c"],
  bash: ["bash", "-c"],
  powershell: ["powershell", "-NoProfile", "-Command"],
};

const TOOL_NAMES: Record<string, string> = {
  bash: "Bash",
  edit: "Edit",
  write: "Write",
  read: "Read",
  glob: "Glob",
  grep: "Grep",
  task: "Task",
  ask: "AskUserQuestion",
  todo: "TodoWrite",
  web_search: "WebSearch",
};

const FILE_TOOLS = new Set(["read", "write", "edit"]);
const SUPPORTED = new Set([
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "Stop",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "Notification",
  "Interrupt",
  "StopFailure",
]);
const BLOCKABLE = new Set(["PreToolUse", "UserPromptSubmit", "Stop", "SubagentStop", "PreCompact"]);
const FAIL_BLOCK = new Set(["PreToolUse", "UserPromptSubmit", "PreCompact", "PermissionRequest"]);
const CONTEXT_EVENTS = new Set(["SessionStart", "SubagentStart", "UserPromptSubmit"]);
const PERMISSION_RANK: Record<Permission, number> = { deny: 0, defer: 1, ask: 2, allow: 3 };
const SWITCH_SOURCES = { new: "startup", resume: "resume", fork: "fork" };
const ERROR_TYPES: [RegExp, string][] = [
  [/rate.?limit|\b429\b/i, "rate_limit"],
  [/authenticate|\b401\b|\b403\b|unauthori[sz]ed|api.?key|credential/i, "authentication_failed"],
  [/org.*not.*allowed/i, "oauth_org_not_allowed"],
  [/on.?hold/i, "account_on_hold"],
  [/billing|credit|payment|\b402\b/i, "billing_error"],
  [/\b400\b|invalid.?request|bad.?request/i, "invalid_request"],
  [/not.?found|\b404\b/i, "not_found"],
  [/overload|\b5\d\d\b|server.?error|unavailable/i, "server_error"],
  [/max.?output|length|token.?limit/i, "max_output_tokens"],
];

const short = (text: string) => text.replaceAll(homedir(), "~");
const hooksWord = (count: number) => `${count} hook${count === 1 ? "" : "s"}`;
const countHooks = (config: HookConfig) =>
  Object.values(config).reduce((sum, groups) => sum + groups.reduce((count, group) => count + group.hooks.length, 0), 0);

function projectRoot(cwd: string): string {
  let dir = cwd;
  for (;;) {
    if (existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return cwd;
    dir = parent;
  }
}

const claudeConfigDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude");

function canonical(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function settingsFiles(projectDir: string): LoadedFile[] {
  const claudeDir = path.join(projectDir, ".claude");
  return [
    { file: path.join(claudeConfigDir(), "settings.json"), level: "global" },
    { file: path.join(claudeDir, "settings.json"), level: "project" },
    { file: path.join(claudeDir, "settings.local.json"), level: "project" },
  ];
}

const INDEX_FILES = ["ts", "js", "mjs", "cjs"].map((ext) => `index.${ext}`);

function nativeEntries(dir: string): string[] {
  const manifest = readExtensionManifest(dir);
  if (!manifest) return [];
  try {
    return manifest.paths.flatMap((item) => {
      const target = path.resolve(dir, item);
      if (!existsSync(target)) return [];
      if (statSync(target).isFile()) return [target];
      const declared = readExtensionManifest(target)?.paths.map((entry) => path.resolve(target, entry)).filter((entry) => existsSync(entry) && statSync(entry).isFile());
      return declared?.length ? declared : INDEX_FILES.map((name) => path.join(target, name)).filter(existsSync);
    });
  } catch {
    return [];
  }
}

function readExtensionManifest(dir: string) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as Json;
    const manifest = pkg?.omp ?? pkg?.pi;
    const ext = manifest && typeof manifest === "object" ? manifest.extensions : undefined;
    const paths = (Array.isArray(ext) ? ext : typeof ext === "string" ? [ext] : []).filter((item) => typeof item === "string" && item.trim().length > 0);
    return paths.length ? { kind: (pkg?.omp ? "omp" : "pi") as NativeKind, paths } : null;
  } catch {
    return null;
  }
}

function nativeEvents(pluginRoot: string): Set<string> {
  const files = new Set(nativeEntries(pluginRoot));
  for (const file of files) {
    let source: string;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const [, spec] of source.matchAll(/(?:require\(|from\s+|import\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      const base = path.resolve(path.dirname(file), spec);
      const target = [base, ...["", ".js", ".cjs", ".mjs", ".ts"].map((ext) => `${base}${ext}`), ...["js", "cjs", "mjs", "ts"].map((ext) => path.join(base, `index.${ext}`))].find((item) => existsSync(item) && statSync(item).isFile());
      if (target) files.add(target);
    }
  }
  const events = new Set<string>();
  for (const file of files) {
    let source: string;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const [, name] of source.matchAll(/\bon\(\s*["'`]([a-z][\w.]*)["'`]/g)) events.add(name);
  }
  return events;
}

function nativeExtensionKind(pluginRoot: string): NativeKind | undefined {
  const manifest = readExtensionManifest(pluginRoot);
  return manifest && nativeEntries(pluginRoot).length ? manifest.kind : undefined;
}

function loadHooks(projectDir: string): Loaded {
  const files = settingsFiles(projectDir);
  const fileKeys = new Set(files.map(({ file, level }) => `${file}\0${level}`));
  const hooks: HookConfig = {};
  const skipped: SkippedPlugin[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();

  let disabled = false;
  let httpUrls: string[] | undefined;
  let httpEnv: string[] | undefined;

  const recordFile = (file: string, level: Level, label?: string) => {
    const key = `${file}\0${level}`;
    if (fileKeys.has(key)) return;
    fileKeys.add(key);
    files.push({ file, level, label });
  };

  const hasNativeHerdr = existsSync(path.join(getAgentDir(), "extensions", "herdr-omp-agent-state.ts"));
  const skippedEntries: { event: string; group: Group; reason: string }[] = [];
  const addHooks = (
    hookMap: unknown,
    source: string,
    level: Level,
    plugin?: { root: string; data: string },
    target: HookConfig = hooks,
    reportProblems = true,
  ) => {
    if (!hookMap || typeof hookMap !== "object" || Array.isArray(hookMap)) return;
    for (const [event, groups] of Object.entries(hookMap as Json)) {
      if (!Array.isArray(groups)) continue;
      for (const group of groups) {
        if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) continue;
        const kept: Handler[] = [];
        for (const handler of group.hooks) {
          if (!handler || typeof handler !== "object") continue;
          const key = `${plugin?.root ?? ""}\0${event}\0${group.matcher ?? ""}\0${JSON.stringify(handler)}`;
          if (handler.type !== "command" && handler.type !== "http") {
            if (reportProblems) problems.push(`${event}: ${String(handler.type)} hooks are not supported, 1 hook skipped`);
          } else if ("if" in handler) {
            if (reportProblems) problems.push(`${event}: hooks with an "if" condition are not supported, 1 hook skipped`);
          } else if (hasNativeHerdr && handler.type === "command" && typeof handler.command === "string" && handler.command.includes("herdr-agent-state.sh")) {
            if (!seen.has(key)) {
              seen.add(key);
              skippedEntries.push({
                event,
                group: { matcher: group.matcher, hooks: [handler], source, level },
                reason: "native herdr-omp-agent-state.ts",
              });
            }
            continue;
          } else if (!seen.has(key)) {
            seen.add(key);
            kept.push(plugin ? { ...handler, pluginRoot: plugin.root, pluginData: plugin.data } : handler);
          }
        }
        if (!kept.length) continue;
        target[event] ??= [];
        target[event].push({ matcher: group.matcher, hooks: kept, source, level });
      }
    }
  };

  for (const { file, level } of [...files]) {
    let settings: Json;
    try {
      settings = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") problems.push(`${file}: ${(error as Error).message}`);
      continue;
    }
    if (typeof settings?.disableAllHooks === "boolean") disabled = settings.disableAllHooks;
    const settingsUrls: unknown = settings?.allowedHttpHookUrls;
    const settingsEnv: unknown = settings?.httpHookAllowedEnvVars;
    httpUrls ??= [];
    httpEnv ??= [];
    if (Array.isArray(settingsUrls)) httpUrls.push(...settingsUrls.filter((url): url is string => typeof url === "string"));
    if (Array.isArray(settingsEnv)) httpEnv.push(...settingsEnv.filter((name): name is string => typeof name === "string"));

    addHooks(settings?.hooks, file, level);
  }

  const agentParentDir = path.dirname(getAgentDir());
  const readRegistry = (file: string) => {
    try {
      const plugins = (JSON.parse(readFileSync(file, "utf8")) as Json)?.plugins;
      if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) return {};
      return Object.fromEntries(Object.entries(plugins).filter(([, entries]) => Array.isArray(entries))) as Record<
        string,
        { installPath?: unknown; enabled?: unknown }[]
      >;
    } catch {
      return {};
    }
  };
  const ompPlugins = {
    global: readRegistry(path.join(agentParentDir, "plugins", "installed_plugins.json")),
    project: readRegistry(path.join(projectDir, path.basename(agentParentDir), "plugins", "installed_plugins.json")),
  };
  const projectIds = new Set(Object.keys(ompPlugins.project).filter((id) => ompPlugins.project[id].some((entry) => entry.enabled !== false)));
  const installs: [Level, string, unknown][] = [];
  for (const [level, registry] of [
    ["global", ompPlugins.global],
    ["project", ompPlugins.project],
  ] as const) {
    for (const [pluginId, entries] of Object.entries(registry)) {
      if (level === "global" && projectIds.has(pluginId)) continue;
      for (const entry of entries) if (entry.enabled !== false) installs.push([level, pluginId, entry.installPath]);
    }
  }
  const seenInstalls = new Set<string>();
  for (const [pluginLevel, pluginId, rawInstallPath] of installs) {
    if (typeof rawInstallPath !== "string" || rawInstallPath.length === 0) {
      problems.push(`${pluginId}: plugin entry has no installPath`);
      continue;
    }
    const installPath = rawInstallPath;
    if (seenInstalls.has(`${pluginId}\0${installPath}`)) continue;
    seenInstalls.add(`${pluginId}\0${installPath}`);
    const pluginRoot = installPath;
    if (!existsSync(pluginRoot)) {
      problems.push(`${pluginId}: plugin directory not found: ${installPath}`);
      continue;
    }
    const nativeKind = nativeExtensionKind(pluginRoot);
    const isSkipped = nativeKind !== undefined;
    const targetHooks: HookConfig = isSkipped ? {} : hooks;
    const reportProblem = (message: string) => {
      if (!isSkipped) problems.push(message);
    };
    const realPluginRoot = canonical(pluginRoot);
    const pluginData = path.join(agentParentDir, "plugins", "data", pluginId.replace(/[^A-Za-z0-9_-]/g, "-"));
    const plugin = { root: pluginRoot, data: pluginData };
    const loadedPluginFiles = new Set<string>();

    const loadPluginFile = (target: string, required: boolean) => {
      const resolved = path.resolve(target);
      if (loadedPluginFiles.has(resolved)) return;
      let parsed: Json;
      try {
        parsed = JSON.parse(readFileSync(resolved, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          if (required) reportProblem(`${pluginId}: hooks path not found: ${target}`);
          return;
        }
        loadedPluginFiles.add(resolved);
        reportProblem(`${resolved}: ${(error as Error).message}`);
        return;
      }
      loadedPluginFiles.add(resolved);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !parsed.hooks || typeof parsed.hooks !== "object" || Array.isArray(parsed.hooks)) {
        reportProblem(`${resolved}: missing top-level "hooks" object`);
        return;
      }
      if (!isSkipped) recordFile(resolved, pluginLevel, pluginId);
      addHooks(parsed.hooks, resolved, pluginLevel, plugin, targetHooks, !isSkipped);
    };

    loadPluginFile(path.join(pluginRoot, "hooks", "hooks.json"), false);

    const manifestFile = path.join(pluginRoot, ".claude-plugin", "plugin.json");
    let manifest: Json | undefined;
    try {
      manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") reportProblem(`${manifestFile}: ${(error as Error).message}`);
    }
    if (manifest?.hooks !== undefined) {
      const specs = Array.isArray(manifest.hooks) ? manifest.hooks : [manifest.hooks];
      for (const spec of specs) {
        if (typeof spec === "string") {
          if (path.isAbsolute(spec)) {
            reportProblem(`${pluginId}: hooks path escapes plugin directory: ${spec}`);
            continue;
          }
          const resolved = path.resolve(pluginRoot, spec);
          const rel = path.relative(pluginRoot, resolved);
          const realRel = path.relative(realPluginRoot, canonical(resolved));
          if (rel.startsWith("..") || path.isAbsolute(rel) || realRel.startsWith("..") || path.isAbsolute(realRel)) {
            reportProblem(`${pluginId}: hooks path escapes plugin directory: ${spec}`);
            continue;
          }
          loadPluginFile(resolved, true);
        } else if (spec && typeof spec === "object" && !Array.isArray(spec)) {
          if (!isSkipped) recordFile(manifestFile, pluginLevel, pluginId);
          addHooks(spec, manifestFile, pluginLevel, plugin, targetHooks, !isSkipped);
        } else {
          reportProblem(`${manifestFile}: invalid hooks entry`);
        }
      }
    }

    if (isSkipped) {
      for (const event of Object.keys(targetHooks)) {
        if (!SUPPORTED.has(event)) delete targetHooks[event];
      }
      if (countHooks(targetHooks) > 0 && nativeKind) skipped.push({ pluginId, kind: nativeKind, hooks: targetHooks, native: nativeEvents(pluginRoot) });
    }
  }

  for (const event of Object.keys(hooks)) {
    if (!SUPPORTED.has(event)) delete hooks[event];
  }
  if (httpUrls) {
    for (const [event, groups] of Object.entries(hooks)) {
      for (const group of groups) {
        group.hooks = group.hooks.filter(
          (handler) =>
            handler.type !== "http" ||
            httpUrls.some((pattern) => urlMatches(pattern, handler.url ?? "")) ||
            !problems.push(`${event}: http ${handler.url ?? ""} is not in allowedHttpHookUrls, 1 hook skipped`),
        );
      }
    }
  }
  if (disabled) problems.push("disableAllHooks is set, so no hooks load");
  return { hooks: disabled ? {} : hooks, skipped: disabled ? [] : skipped, skippedEntries: disabled ? [] : skippedEntries, projectDir, files, problems, httpUrls, httpEnv };
}

function matches(matcher: string | undefined, value: string): boolean {
  const pattern = matcher ?? "";
  if (pattern === "" || pattern === "*") return true;
  if (/^[\w ,|-]+$/.test(pattern)) return pattern.split(/[|,]/).some((part) => part.trim() === value);
  try {
    return new RegExp(pattern).test(value);
  } catch {
    return false;
  }
}

function select(hooks: HookConfig, event: string, value: string, state: State): Handler[] {
  return (hooks[event] ?? []).filter((group) => state[group.level] && matches(group.matcher, value)).flatMap((group) => group.hooks);
}

const handlerLabel = (handler: Handler) =>
  handler.type === "http" ? `http ${handler.url ?? ""}` : [handler.command ?? "", ...(Array.isArray(handler.args) ? handler.args : [])].join(" ");
const formatGroup = (event: string, group: Group) =>
  `    ${event}${group.matcher ? ` [${group.matcher}]` : ""}: ${group.hooks.map(handlerLabel).join(" && ")}`;

function describe(loaded: Loaded, state: State): string {
  const total = countHooks(loaded.hooks);
  const skippedTotal =
    loaded.skipped.reduce((sum, plugin) => sum + countHooks(plugin.hooks), 0) +
    loaded.skippedEntries.reduce((sum, entry) => sum + entry.group.hooks.length, 0);
  const scopes = (["global", "project"] as const).map((level) => `${level} ${state[level] ? "on" : "off"}`).join(", ");
  const lines = [`Claude Code hooks: ${scopes}; ${hooksWord(total)} loaded${skippedTotal ? `, ${skippedTotal} skipped` : ""}`];
  for (const { file, level, label } of loaded.files) {
    const entries = [
      ...Object.entries(loaded.hooks).flatMap(([event, groups]) =>
        groups.filter((group) => group.source === file && group.level === level).map((group) => formatGroup(event, group)),
      ),
      ...loaded.skippedEntries
        .filter((entry) => entry.group.source === file && entry.group.level === level)
        .map((entry) => `${formatGroup(entry.event, entry.group)} (skipped: ${entry.reason})`),
    ];
    if (entries.length) lines.push("", label ?? short(file), ...entries);
  }
  if (!total && !skippedTotal) lines.push(...loaded.files.filter((entry) => !entry.label).map(({ file }) => `  ${short(file)}${existsSync(file) ? "" : " (missing)"}`));
  for (const plugin of loaded.skipped) {
    const covered = new Map<string, string[]>();
    const missing = new Map<string, string[]>();
    for (const [event, groups] of Object.entries(plugin.hooks)) {
      const natives = (NATIVE_EVENTS[event] ?? []).filter((name) => plugin.native.has(name));
      const key = natives.length ? natives.join(", ") : `${(NATIVE_EVENTS[event] ?? []).join(", ") || "no omp event"} not registered`;
      const bucket = natives.length ? covered : missing;
      for (const group of groups) bucket.set(key, [...(bucket.get(key) ?? []), formatGroup(event, group).replace(/^ {4}/, "        ")]);
    }
    if (!covered.size && !missing.size) continue;
    lines.push("", `Skipped: ${plugin.pluginId} (native ${plugin.kind} extension)`);
    for (const [name, entries] of covered) lines.push(`    Covered by native ${name}:`, ...entries);
    for (const [name, entries] of missing) lines.push(`    No native handler, ${name}:`, ...entries);
  }
  if (state.problem) lines.push(state.problem);
  lines.push(...loaded.problems.map((problem) => `Not loaded: ${short(problem)}`));
  return lines.join("\n").trimEnd();
}

const stateFile = () => path.join(getAgentDir(), STATE_FILE);

function readState(): State {
  try {
    const saved: Json = JSON.parse(readFileSync(stateFile(), "utf8"));
    return { global: saved?.global !== false, project: saved?.project !== false };
  } catch (error) {
    return {
      global: true,
      project: true,
      ...((error as NodeJS.ErrnoException).code !== "ENOENT" && { problem: `${stateFile()}: ${(error as Error).message}` }),
    };
  }
}

function parseObject(text: string): Json | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

let report: (error: unknown) => void = () => {};

function runCommand(handler: Handler, input: Json, budget: number, cwd: string, projectDir: string): Promise<Outcome> {
  const expand = (text: string) => {
    let expanded = text.replaceAll("${CLAUDE_PROJECT_DIR}", projectDir);
    if (handler.pluginRoot) expanded = expanded.replaceAll("${CLAUDE_PLUGIN_ROOT}", handler.pluginRoot);
    if (handler.pluginData) expanded = expanded.replaceAll("${CLAUDE_PLUGIN_DATA}", handler.pluginData);
    return expanded;
  };
  if (handler.pluginData) {
    try {
      mkdirSync(handler.pluginData, { recursive: true });
    } catch {}
  }
  const command = expand(handler.command ?? "");
  const shell = SHELLS[handler.shell ?? ""] ?? SHELLS.sh;
  const [file, argv]: [string, string[]] = Array.isArray(handler.args) ? [command, handler.args.map(expand)] : [shell[0], [...shell.slice(1), command]];
  const options = {
    cwd,
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: projectDir,
      ...(handler.pluginRoot && { CLAUDE_PLUGIN_ROOT: handler.pluginRoot }),
      ...(handler.pluginData && { CLAUDE_PLUGIN_DATA: handler.pluginData }),
      OMP_CLAUDE_HOOKS: "1",
    },
    detached: process.platform !== "win32",
  };
  if (handler.async) {
    spawn(file, argv, { ...options, stdio: "ignore" })
      .on("error", report)
      .unref();
    return Promise.resolve({ status: "ok", exitCode: 0, stdout: "", stderr: "" });
  }
  const child = spawn(file, argv, { ...options, stdio: "pipe" });
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let exitCode = -1;
    let exited = false;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const finish = (status: Outcome["status"], error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ status, exitCode, stdout, stderr, error, invalid: exitCode === 0 && stdout.trim().startsWith("{") && parseObject(stdout) === undefined });
    };
    const check = () => {
      if (!exited) return;
      if (child.stdout.readableEnded && child.stderr.readableEnded) finish("ok");
      else grace ??= setTimeout(() => finish("ok"), 250);
    };
    const timer = setTimeout(() => {
      finish("timeout", "timed out");
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, budget * 1000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < OUTPUT_LIMIT) stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < OUTPUT_LIMIT) stderr += chunk;
    });
    child.stdout.on("end", check);
    child.stderr.on("end", check);
    child.on("error", (error) => finish("failed", error.message));
    child.on("exit", (code) => {
      exitCode = code ?? -1;
      exited = true;
      check();
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

async function runHttp(handler: Handler, input: Json, budget: number, envAllowed?: string[]): Promise<Outcome> {
  const permitted = envAllowed ? (handler.allowedEnvVars ?? []).filter((name) => envAllowed.includes(name)) : (handler.allowedEnvVars ?? []);
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const [key, value] of Object.entries(handler.headers ?? {})) {
    headers[key] = value.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (_match, name: string) => (permitted.includes(name) ? (process.env[name] ?? "") : ""));
  }
  const failed = (error: unknown): Outcome => {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return {
      status: timedOut ? "timeout" : "failed",
      exitCode: -1,
      stdout: "",
      stderr: "",
      error: timedOut ? "timed out" : `failed; ${error instanceof Error ? error.message : error}`,
    };
  };
  try {
    const response = await fetch(handler.url ?? "", { method: "POST", headers, body: JSON.stringify(input), signal: AbortSignal.timeout(budget * 1000) });
    const body = await response.text();
    if (!response.ok) return { status: "failed", exitCode: -1, stdout: "", stderr: body, error: `HTTP ${response.status}` };
    return { status: "ok", exitCode: 0, stdout: body, stderr: "", invalid: body.trim() !== "" && parseObject(body) === undefined };
  } catch (error) {
    return failed(error);
  }
}

function interpret(event: string, value: string, handler: Handler, outcome: Outcome): Verdict {
  const verdict: Verdict = {};
  const json = outcome.invalid ? undefined : parseObject(outcome.stdout);
  const stderr = outcome.stderr.trim();
  const label = handler.command ?? handler.url ?? handler.type;
  const specific = json?.hookSpecificOutput?.hookEventName === event ? json.hookSpecificOutput : undefined;
  if (outcome.invalid || outcome.status !== "ok" || (outcome.exitCode !== 0 && outcome.exitCode !== 2 && (!json || handler.onFailure === "block"))) {
    const detail = outcome.invalid
      ? "printed invalid JSON"
      : outcome.status === "timeout"
        ? "timed out"
        : outcome.status === "failed"
          ? `failed; ${outcome.error}`
          : `exited with code ${outcome.exitCode}`;
    const blocking = FAIL_BLOCK.has(event) && handler.onFailure === "block";
    const text = [`${event}${value ? `:${value}` : ""} hook error: [${label}]: ${detail}${blocking ? '; blocking because onFailure is "block"' : ""}`, stderr]
      .filter(Boolean)
      .join("\n");
    if (blocking) verdict.block = text;
    else verdict.notice = text;
    return verdict;
  }
  const missingScript = (event === "Stop" || event === "SubagentStop") && outcome.stdout.trim() === "" && /no such file|can't open/i.test(stderr);
  if (outcome.exitCode === 2 && !missingScript) {
    if (event === "Stop" && json?.continue === false) verdict.stop = typeof json.stopReason === "string" ? json.stopReason : stderr;
    else if (BLOCKABLE.has(event))
      verdict.block =
        stderr ||
        (typeof specific?.permissionDecisionReason === "string" && specific.permissionDecisionReason) ||
        (json?.decision === "block" && typeof json.reason === "string" && json.reason) ||
        `${event} hook exited with code 2`;
    else if (event === "PostToolUse" || event === "PostToolUseFailure") verdict.context = stderr;
    else verdict.notice = stderr;
    if (BLOCKABLE.has(event)) {
      if (typeof specific?.additionalContext === "string") verdict.context = specific.additionalContext;
      return verdict;
    }
  } else if (missingScript) verdict.notice = stderr;
  if (json) {
    if (typeof json.systemMessage === "string" && json.systemMessage) verdict.notice = json.systemMessage;
    if (json.continue === false) {
      const reason = typeof json.stopReason === "string" ? json.stopReason : "";
      if (event === "UserPromptSubmit") verdict.block ??= reason;
      else if (event === "PreToolUse" || event === "Stop" || event === "SubagentStop" || event === "PostToolUse" || event === "PostToolUseFailure")
        verdict.stop = reason;
      else verdict.notice ??= reason;
    }
    if (event === "PreToolUse" && (json.decision === "approve" || json.decision === "block")) {
      verdict.permission = json.decision === "approve" ? "allow" : "deny";
      verdict.permissionReason = typeof json.reason === "string" ? json.reason : "";
    } else if (event !== "PermissionRequest" && json.decision === "block" && typeof json.reason === "string") {
      if (event === "PostToolUse" || event === "PostToolUseFailure") verdict.context = verdict.context ? `${verdict.context}\n\n${json.reason}` : json.reason;
      else verdict.block ??= json.reason;
    }
    if (typeof specific?.additionalContext === "string")
      verdict.context = verdict.context ? `${verdict.context}\n\n${specific.additionalContext}` : specific.additionalContext;
    if (event === "PreToolUse" && specific) {
      if (specific.permissionDecision in PERMISSION_RANK) {
        verdict.permission = specific.permissionDecision;
        verdict.permissionReason = typeof specific.permissionDecisionReason === "string" ? specific.permissionDecisionReason : "";
      }
      if (specific.updatedInput && typeof specific.updatedInput === "object") verdict.updatedInput = specific.updatedInput;
    }
    if (event === "PermissionRequest") {
      if (specific?.decision?.behavior === "allow" || specific?.decision?.behavior === "deny") verdict.behavior = specific.decision.behavior;
      if (specific?.interrupt === true) verdict.interrupt = true;
    }
    if (event === "PostToolUse" && specific && "updatedToolOutput" in specific) verdict.updatedOutput = specific.updatedToolOutput;
  }
  const plain = json ? "" : outcome.stdout.trim();
  if (plain) {
    if (CONTEXT_EVENTS.has(event)) verdict.context = verdict.context ? `${verdict.context}\n\n${plain}` : plain;
    else if (event === "PreCompact") verdict.instructions = plain;
  }
  if (verdict.context)
    verdict.context = verdict.context.replaceAll("<system-reminder>", "&lt;system-reminder>").replaceAll("</system-reminder>", "&lt;/system-reminder>");
  return verdict;
}

function merge(event: string, verdicts: Verdict[]): Verdict {
  const merged: Verdict = {};
  merged.block = verdicts.find((verdict) => verdict.block !== undefined)?.block;
  merged.stop = verdicts.find((verdict) => verdict.stop !== undefined)?.stop;
  if (merged.block === "") merged.block = `Blocked by ${event} hook`;
  for (const verdict of verdicts) {
    for (const key of ["context", "notice", "instructions"] as const) {
      if (verdict[key]) merged[key] = merged[key] ? `${merged[key]}\n\n${verdict[key]}` : verdict[key];
    }
    if (verdict.updatedInput) merged.updatedInput = verdict.updatedInput;
    if (verdict.updatedOutput !== undefined) merged.updatedOutput = verdict.updatedOutput;
  }
  if (event === "PreToolUse") {
    for (const verdict of verdicts) {
      if (verdict.permission && (!merged.permission || PERMISSION_RANK[verdict.permission] < PERMISSION_RANK[merged.permission])) {
        merged.permission = verdict.permission;
        merged.permissionReason = verdict.permissionReason;
      }
    }
    if (merged.permission === "deny") merged.block ??= merged.permissionReason || "Blocked by PreToolUse hook";
  }
  if (event === "PermissionRequest")
    merged.behavior = verdicts.find((verdict) => verdict.behavior === "deny")?.behavior ?? verdicts.find((verdict) => verdict.behavior === "allow")?.behavior;
  return merged;
}

function lastAssistantText(message: unknown): string {
  const source = message as Json | undefined;
  const content = source?.role === "assistant" ? source.content : undefined;
  if (typeof content === "string") return content;
  return Array.isArray(content)
    ? content
        .map((block: Json) => (block?.type === "text" ? (block.text ?? "") : ""))
        .filter(Boolean)
        .join("\n")
    : "";
}

function toolResponse(toolName: string, input: Json, content: readonly Json[], isError: boolean): unknown {
  const text = content.map((block) => (block?.type === "text" ? (block.text ?? "") : "")).join("\n");
  if (isError) return text;
  if (toolName === "bash") return { stdout: text, stderr: "", interrupted: false, isImage: false };
  return typeof input.path === "string" ? { filePath: input.path, content: text, numLines: text.split("\n").length } : text;
}

function updatedContent(output: unknown): Json[] {
  return (Array.isArray(output) ? output : [output]).map((block) =>
    typeof block === "string"
      ? { type: "text", text: block }
      : block && typeof block === "object" && typeof block.type === "string"
        ? block
        : { type: "text", text: JSON.stringify(block) },
  );
}

export default function claudeCodeHooks(pi: ExtensionAPI) {
  let loaded: Loaded | undefined;
  let pending = Promise.resolve("");
  let autoCompacting = false;
  let compactTrigger = "manual";
  let instructions = "";
  let stopBlocks = 0;
  const allowed = new Set<string>();
  const toolInputs = new Map<string, Json>();
  const stopAfter = new Set<string>();

  const hooksOf = (ctx: ExtensionContext) => (loaded ??= loadHooks(projectRoot(ctx.cwd)));

  report = (error: unknown) => pi.logger.warn(`claude-code-hooks: ${error instanceof Error ? error.message : error}`);

  const notify = (ctx: ExtensionContext, text: string | undefined, type: Notice = "warning") => {
    if (!text) return;
    pi.logger[type === "info" ? "info" : "warn"](`claude-code-hooks: ${text}`);
    if (ctx.hasUI) ctx.ui.notify(text, type);
  };

  const fire = async (ctx: ExtensionContext, event: string, value: string, extra: Json = {}, timeout = DEFAULT_TIMEOUT): Promise<Verdict> => {
    try {
      const current = hooksOf(ctx);
      for (const problem of current.problems.splice(0)) notify(ctx, problem);
      const handlers = select(current.hooks, event, value, readState());
      if (!handlers.length) return {};
      const input: Json = {
        session_id: ctx.sessionManager.getSessionId(),
        transcript_path: ctx.sessionManager.getSessionFile() ?? "",
        cwd: ctx.cwd,
        permission_mode: ctx.sessionModes?.getState().plan.status === "active" ? "plan" : "default",
        hook_event_name: event,
        ...(ctx.agent.kind === "sub" && { agent_id: ctx.agent.id, agent_type: ctx.agent.name }),
        ...extra,
      };
      const verdicts = await Promise.all(
        handlers.map((handler) => {
          const seconds = Math.min(handler.timeout ?? timeout, timeout);
          const outcome =
            handler.type === "http" ? runHttp(handler, input, seconds, current.httpEnv) : runCommand(handler, input, seconds, ctx.cwd, current.projectDir);
          return outcome.then((result) => interpret(event, value, handler, result));
        }),
      );
      return merge(event, verdicts);
    } catch (error) {
      report(error);
      return {};
    }
  };

  const begin = (ctx: ExtensionContext, source?: string) => {
    const subagent = ctx.agent.kind === "sub";
    const kind = source ?? (subagent ? ctx.agent.name : ctx.sessionManager.getEntries().some((entry) => entry.type === "message") ? "resume" : "startup");
    pending = fire(ctx, subagent ? "SubagentStart" : "SessionStart", kind, subagent ? {} : { source: kind }).then((verdict) => {
      notify(ctx, verdict.notice);
      return verdict.context ?? "";
    });
  };

  pi.registerCommand(COMMAND, {
    description: "Claude Code hooks: list loaded hooks, or turn global or project hooks on or off",
    handler: async (args, ctx) => {
      const [action, scope, extra] = args.trim().split(/\s+/);
      const target = scope === "global" || scope === "project" ? scope : undefined;
      if ((action === "on" || action === "off") && !extra && (!scope || target)) {
        try {
          const next = readState();
          if (target) next[target] = action === "on";
          else next.global = next.project = action === "on";
          writeFileSync(stateFile(), `${JSON.stringify({ global: next.global, project: next.project }, null, 2)}\n`);
        } catch (error) {
          notify(ctx, `could not write ${stateFile()}: ${(error as Error).message}`, "error");
          return;
        }
        notify(ctx, `Claude Code hooks ${target ? `${target} ` : ""}${action === "on" ? "enabled" : "disabled"}`, "info");
      } else if (action && !(action === "list" && !scope)) notify(ctx, `usage: /${COMMAND} [list|on|off] [global|project]`);
      else {
        loaded = undefined;
        const current = hooksOf(ctx);
        pi.sendMessage(
          { customType: CUSTOM_TYPE, content: describe(current, readState()), display: true, excludeFromContext: true },
          { deliverAs: "nextTurn", triggerTurn: false },
        );
        current.problems.length = 0;
      }
    },
  });

  pi.on("session_start", (_event, ctx) => begin(ctx));
  pi.on("session_switch", async (event, ctx) => {
    const reason = event.reason === "resume" ? "resume" : "other";
    if ((event as { previousSessionFile?: string }).previousSessionFile) await fire(ctx, "SessionEnd", reason, { reason }, endTimeout());
    begin(ctx, SWITCH_SOURCES[event.reason]);
  });
  pi.on("agent_start", () => {
    pending = Promise.resolve("");
  });

  pi.on("session_clear", async (_event, ctx) => {
    await fire(ctx, "SessionEnd", "clear", { reason: "clear" }, endTimeout());
    begin(ctx, "clear");
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (ctx.agent.kind === "main") await fire(ctx, "SessionEnd", "other", { reason: "other" }, Math.min(endTimeout(), END_BUDGET));
  });

  pi.on("input", async (event, ctx) => {
    const verdict = await fire(ctx, "UserPromptSubmit", "", { prompt: event.text });
    notify(ctx, verdict.notice);
    if (verdict.block !== undefined) {
      notify(ctx, verdict.block);
      return { handled: true };
    }
    if (verdict.context) {
      const text = verdict.context;
      pending = pending.then((held) => (held ? `${held}\n\n${text}` : text));
    }
  });

  pi.on("before_agent_start", async (event) => {
    if (event.reason === "revive") return;
    const text = await pending;
    if (text) return { message: { customType: CUSTOM_TYPE, content: `<system-reminder>\n${text}\n</system-reminder>`, display: false } };
  });

  pi.on("tool_call", async (event, ctx) => {
    if (ctx.agent.kind === "main") stopBlocks = 0;
    const tool = TOOL_NAMES[event.toolName] ?? event.toolName;
    const input = { ...(event.input as Json), ...(FILE_TOOLS.has(event.toolName) && { file_path: (event.input as Json).path }) };
    toolInputs.set(event.toolCallId, input);
    const verdict = await fire(ctx, "PreToolUse", tool, { tool_name: tool, tool_input: input, tool_use_id: event.toolCallId });
    notify(ctx, verdict.notice);
    if (verdict.permission === "allow") allowed.add(event.toolCallId);
    if (verdict.block !== undefined) {
      toolInputs.delete(event.toolCallId);
      return { block: true, reason: verdict.block };
    }
    if (verdict.stop !== undefined) stopAfter.add(event.toolCallId);
    if (verdict.updatedInput) {
      const { file_path, ...rest } = verdict.updatedInput;
      toolInputs.set(event.toolCallId, { ...input, ...verdict.updatedInput });
      return {
        input: FILE_TOOLS.has(event.toolName) && typeof file_path === "string" ? { ...rest, path: file_path } : verdict.updatedInput,
        ...(verdict.context && { additionalContext: verdict.context }),
      };
    }
    if (verdict.context) return { additionalContext: verdict.context };
  });

  pi.on("tool_approval_requested", async (event, ctx) => {
    if (!event.answerable || event.signal?.aborted) return;
    if (allowed.has(event.toolCallId)) {
      ctx.resolveToolApproval(event.approvalId, "once");
      return;
    }
    const tool = TOOL_NAMES[event.toolName] ?? event.toolName;
    const extra = { tool_name: tool, tool_input: toolInputs.get(event.toolCallId) ?? {} };
    const [verdict, asked] = await Promise.all([
      fire(ctx, "PermissionRequest", tool, extra, 10),
      fire(
        ctx,
        "Notification",
        "permission_prompt",
        { ...extra, message: `Claude needs your permission to use ${tool}`, notification_type: "permission_prompt" },
        10,
      ),
    ]);
    notify(ctx, asked.notice || verdict.notice);
    if (verdict.interrupt) ctx.abort();
    else if (verdict.block !== undefined || verdict.behavior === "deny") ctx.resolveToolApproval(event.approvalId, "deny");
    else if (verdict.behavior === "allow") ctx.resolveToolApproval(event.approvalId, "once");
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    const input = toolInputs.get(event.toolCallId);
    toolInputs.delete(event.toolCallId);
    allowed.delete(event.toolCallId);
    if (!input) return;
    const tool = TOOL_NAMES[event.toolName] ?? event.toolName;
    const result = event.result && typeof event.result === "object" ? (event.result as Json) : undefined;
    const content: Json[] = Array.isArray(result?.content) ? result.content : [];
    const response = toolResponse(event.toolName, input, content, event.isError);
    const verdict = await fire(ctx, event.isError ? "PostToolUseFailure" : "PostToolUse", tool, {
      tool_name: tool,
      tool_input: input,
      tool_response: response,
      tool_use_id: event.toolCallId,
      ...(event.isError && { error: response, is_interrupt: false }),
    });
    notify(ctx, verdict.notice);
    if (verdict.stop || stopAfter.delete(event.toolCallId)) {
      notify(ctx, `Hook stopped the run after this tool: ${verdict.stop || "continue false"}`);
      ctx.abort();
    }
    if (verdict.updatedOutput !== undefined && result) result.content = updatedContent(verdict.updatedOutput);
  });

  pi.on("session_stop", async (event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    if (event.signal.aborted) {
      await fire(ctx, "Interrupt", "user", { source: "user", reason: "stop" });
      return;
    }
    const verdict = await fire(ctx, "Stop", "", {
      stop_hook_active: event.stop_hook_active,
      last_assistant_message: lastAssistantText(event.last_assistant_message),
    });
    notify(ctx, verdict.notice);
    if (verdict.stop !== undefined) {
      notify(ctx, verdict.stop);
      return;
    }
    if (event.signal.aborted) return;
    if (verdict.block !== undefined) {
      const cap = stopBlockCap();
      if (++stopBlocks > cap) return notify(ctx, `Stop hook asked to continue ${cap} times in a row, stopping anyway`);
      return { decision: "block", reason: verdict.block, ...(verdict.context && { additionalContext: verdict.context }) };
    }
    if (verdict.context) return { continue: true, additionalContext: verdict.context };
  });

  pi.on("agent_end", async (event, ctx) => {
    if (ctx.agent.kind !== "sub") return;
    const last = [...event.messages].reverse().find((message) => message.role === "assistant");
    const verdict = await fire(ctx, "SubagentStop", ctx.agent.name, {
      stop_hook_active: false,
      agent_transcript_path: ctx.sessionManager.getSessionFile() ?? "",
      last_assistant_message: lastAssistantText(last),
    });
    notify(ctx, verdict.block !== undefined ? "SubagentStop hook asked to block, but omp cannot keep a subagent running" : verdict.notice);
  });

  pi.on("auto_retry_end", async (event, ctx) => {
    if (event.success || ctx.agent.kind !== "main") return;
    const details = String(event.finalError ?? (event.retryErrors ?? []).at(-1) ?? "unknown error");
    const error = ERROR_TYPES.find(([pattern]) => pattern.test(details))?.[1] ?? "unknown";
    const verdict = await fire(ctx, "StopFailure", error, { error, error_details: details, last_assistant_message: details });
    notify(ctx, verdict.notice);
  });

  pi.on("auto_compaction_start", () => {
    autoCompacting = true;
  });
  pi.on("auto_compaction_end", () => {
    autoCompacting = false;
  });

  pi.on("session_before_compact", async (event, ctx) => {
    const trigger = autoCompacting ? "auto" : "manual";
    compactTrigger = trigger;
    const verdict = await fire(ctx, "PreCompact", trigger, { trigger, custom_instructions: event.customInstructions ?? null });
    notify(ctx, verdict.notice);
    if (verdict.block !== undefined) return { cancel: true };
    instructions = verdict.instructions ?? "";
  });

  pi.on("session.compacting", () => {
    const held = instructions;
    instructions = "";
    if (held) return { context: [held] };
  });

  pi.on("session_compact", async (event, ctx) => {
    await fire(ctx, "PostCompact", compactTrigger, { trigger: compactTrigger, compact_summary: (event.compactionEntry as Json).summary ?? "" });
    begin(ctx, "compact");
  });
}
