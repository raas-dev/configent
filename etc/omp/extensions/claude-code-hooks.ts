import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
}

type Level = "global" | "project";

interface Group {
  matcher?: string;
  hooks: Handler[];
  source: string;
  level: Level;
}

type HookConfig = Record<string, Group[]>;

interface Loaded {
  hooks: HookConfig;
  projectDir: string;
  files: { file: string; level: Level }[];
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

function projectRoot(cwd: string): string {
  let dir = cwd;
  for (; ;) {
    if (existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return cwd;
    dir = parent;
  }
}

function settingsFiles(projectDir: string): { file: string; level: Level }[] {
  const claudeDir = path.join(projectDir, ".claude");
  return [
    { file: path.join(process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude"), "settings.json"), level: "global" },
    { file: path.join(claudeDir, "settings.json"), level: "project" },
    { file: path.join(claudeDir, "settings.local.json"), level: "project" },
  ];
}

function loadHooks(projectDir: string): Loaded {
  const files = settingsFiles(projectDir);
  const hooks: HookConfig = {};
  const problems: string[] = [];
  const seen = new Set<string>();
  let disabled = false;
  let httpUrls: string[] | undefined;
  let httpEnv: string[] | undefined;
  for (const { file, level } of files) {
    let settings: Json;
    try {
      settings = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") problems.push(`${file}: ${(error as Error).message}`);
      continue;
    }
    if (typeof settings?.disableAllHooks === "boolean") disabled = settings.disableAllHooks;
    if (Array.isArray(settings?.allowedHttpHookUrls)) (httpUrls ??= []).push(...settings.allowedHttpHookUrls.filter((url) => typeof url === "string"));
    if (Array.isArray(settings?.httpHookAllowedEnvVars)) (httpEnv ??= []).push(...settings.httpHookAllowedEnvVars.filter((name) => typeof name === "string"));
    for (const [event, groups] of Object.entries(settings?.hooks ?? {})) {
      if (!Array.isArray(groups)) continue;
      for (const group of groups) {
        if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) continue;
        const kept: Handler[] = [];
        for (const handler of group.hooks) {
          if (!handler || typeof handler !== "object") continue;
          const key = `${event}\0${group.matcher ?? ""}\0${JSON.stringify(handler)}`;
          if (handler.type !== "command" && handler.type !== "http") problems.push(`${event}: ${String(handler.type)} hooks are not supported, 1 hook skipped`);
          else if ("if" in handler) problems.push(`${event}: hooks with an "if" condition are not supported, 1 hook skipped`);
          else if (!seen.has(key)) {
            seen.add(key);
            kept.push(handler);
            if ((handler.timeout ?? 0) > DEFAULT_TIMEOUT && SUPPORTED.has(event)) problems.push(`${event}: 1 hook with timeout over ${DEFAULT_TIMEOUT}s capped at ${DEFAULT_TIMEOUT}s, omp kills extension handlers after 30s`);
          }
        }
        if (kept.length) (hooks[event] ??= []).push({ matcher: group.matcher, hooks: kept, source: file, level });
      }
    }
  }
  for (const [event, groups] of Object.entries(hooks)) {
    if (SUPPORTED.has(event)) continue;
    problems.push(`${event}: ${hooksWord(groups.reduce((total, group) => total + group.hooks.length, 0))} skipped, no omp equivalent`);
    delete hooks[event];
  }
  if (httpUrls) {
    for (const [event, groups] of Object.entries(hooks)) {
      for (const group of groups) {
        group.hooks = group.hooks.filter((handler) => handler.type !== "http" || httpUrls.some((pattern) => urlMatches(pattern, handler.url ?? "")) || !problems.push(`${event}: http ${handler.url ?? ""} is not in allowedHttpHookUrls, 1 hook skipped`));
      }
    }
  }
  if (disabled) problems.push("disableAllHooks is set, so no hooks load");
  return { hooks: disabled ? {} : hooks, projectDir, files, problems, httpUrls, httpEnv };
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

function describe(loaded: Loaded, state: State): string {
  const total = Object.values(loaded.hooks).reduce((sum, groups) => sum + groups.reduce((count, group) => count + group.hooks.length, 0), 0);
  const scopes = (["global", "project"] as const).map((level) => `${level} ${state[level] ? "on" : "off"}`).join(", ");
  const lines = [`Claude Code hooks: ${scopes}; ${hooksWord(total)} loaded`];
  for (const { file, level } of loaded.files) {
    const entries = Object.entries(loaded.hooks).flatMap(([event, groups]) =>
      groups
        .filter((group) => group.source === file && group.level === level)
        .map((group) => `  ${event}${group.matcher ? ` [${group.matcher}]` : ""}  ${group.hooks.map(handlerLabel).join(" && ")}`),
    );
    if (entries.length) lines.push(`${short(file)}${state[level] ? "" : ` (${level} off)`}`, ...entries);
  }
  if (!total) lines.push(...loaded.files.map(({ file }) => `  ${short(file)}${existsSync(file) ? "" : " (missing)"}`));
  if (state.problem) lines.push(state.problem);
  lines.push(...loaded.problems.map((problem) => `Not loaded: ${short(problem)}`));
  return lines.join("\n");
}

const stateFile = () => path.join(getAgentDir(), STATE_FILE);

function readState(): State {
  try {
    const saved: Json = JSON.parse(readFileSync(stateFile(), "utf8"));
    return { global: saved?.global !== false, project: saved?.project !== false };
  } catch (error) {
    return { global: true, project: true, ...((error as NodeJS.ErrnoException).code !== "ENOENT" && { problem: `${stateFile()}: ${(error as Error).message}` }) };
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


let report: (error: unknown) => void = () => { };

function runCommand(handler: Handler, input: Json, budget: number, cwd: string, projectDir: string): Promise<Outcome> {
  const expand = (text: string) => text.replaceAll("${CLAUDE_PROJECT_DIR}", projectDir);
  const command = expand(handler.command ?? "");
  const shell = SHELLS[handler.shell ?? ""] ?? SHELLS.sh;
  const [file, argv]: [string, string[]] = Array.isArray(handler.args) ? [command, handler.args.map(expand)] : [shell[0], [...shell.slice(1), command]];
  const options = { cwd, env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir, OMP_CLAUDE_HOOKS: "1" }, detached: process.platform !== "win32" };
  if (handler.async) {
    spawn(file, argv, { ...options, stdio: "ignore" }).on("error", report).unref();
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
    child.stdin.on("error", () => { });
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
    return { status: timedOut ? "timeout" : "failed", exitCode: -1, stdout: "", stderr: "", error: timedOut ? "timed out" : `failed; ${error instanceof Error ? error.message : error}` };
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
    const detail =
      outcome.invalid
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
        stderr || (typeof specific?.permissionDecisionReason === "string" && specific.permissionDecisionReason) || (json?.decision === "block" && typeof json.reason === "string" && json.reason) || `${event} hook exited with code 2`;
    else if (event === "PostToolUse" || event === "PostToolUseFailure") verdict.context = stderr;
    else verdict.notice = stderr;
    if (BLOCKABLE.has(event)) {
      if (typeof specific?.additionalContext === "string") verdict.context = specific.additionalContext;
      return verdict;
    }
  }
  else if (missingScript) verdict.notice = stderr;
  if (json) {
    if (typeof json.systemMessage === "string" && json.systemMessage) verdict.notice = json.systemMessage;
    if (json.continue === false) {
      const reason = typeof json.stopReason === "string" ? json.stopReason : "";
      if (event === "UserPromptSubmit") verdict.block ??= reason;
      else if (event === "PreToolUse" || event === "Stop" || event === "SubagentStop" || event === "PostToolUse" || event === "PostToolUseFailure") verdict.stop = reason;
      else verdict.notice ??= reason;
    }
    if (event === "PreToolUse" && (json.decision === "approve" || json.decision === "block")) {
      verdict.permission = json.decision === "approve" ? "allow" : "deny";
      verdict.permissionReason = typeof json.reason === "string" ? json.reason : "";
    } else if (event !== "PermissionRequest" && json.decision === "block" && typeof json.reason === "string") {
      if (event === "PostToolUse" || event === "PostToolUseFailure") verdict.context = verdict.context ? `${verdict.context}\n\n${json.reason}` : json.reason;
      else verdict.block ??= json.reason;
    }
    if (typeof specific?.additionalContext === "string") verdict.context = verdict.context ? `${verdict.context}\n\n${specific.additionalContext}` : specific.additionalContext;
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
  if (verdict.context) verdict.context = verdict.context.replaceAll("<system-reminder>", "&lt;system-reminder>").replaceAll("</system-reminder>", "&lt;/system-reminder>");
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
  if (event === "PermissionRequest") merged.behavior = verdicts.find((verdict) => verdict.behavior === "deny")?.behavior ?? verdicts.find((verdict) => verdict.behavior === "allow")?.behavior;
  return merged;
}

function lastAssistantText(message: unknown): string {
  const source = message as Json | undefined;
  const content = source?.role === "assistant" ? source.content : undefined;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((block: Json) => (block?.type === "text" ? block.text ?? "" : "")).filter(Boolean).join("\n") : "";
}

function toolResponse(toolName: string, input: Json, content: readonly Json[], isError: boolean): unknown {
  const text = content.map((block) => (block?.type === "text" ? block.text ?? "" : "")).join("\n");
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
          const outcome = handler.type === "http" ? runHttp(handler, input, seconds, current.httpEnv) : runCommand(handler, input, seconds, ctx.cwd, current.projectDir);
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
        pi.sendMessage({ customType: CUSTOM_TYPE, content: describe(current, readState()), display: true, excludeFromContext: true }, { deliverAs: "nextTurn", triggerTurn: false });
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
      return { input: FILE_TOOLS.has(event.toolName) && typeof file_path === "string" ? { ...rest, path: file_path } : verdict.updatedInput, ...(verdict.context && { additionalContext: verdict.context }) };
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
      fire(ctx, "Notification", "permission_prompt", { ...extra, message: `Claude needs your permission to use ${tool}`, notification_type: "permission_prompt" }, 10),
    ]);
    notify(ctx, asked.notice || verdict.notice);
    if (verdict.interrupt) ctx.abort();
    else if (verdict.block !== undefined || verdict.behavior === "deny") ctx.resolveToolApproval(event.approvalId, "deny");
    else if (verdict.behavior === "allow") ctx.resolveToolApproval(event.approvalId, "once");
  });

  pi.on("tool_result", async (event, ctx) => {
    const input = toolInputs.get(event.toolCallId);
    toolInputs.delete(event.toolCallId);
    allowed.delete(event.toolCallId);
    if (!input) return;
    const tool = TOOL_NAMES[event.toolName] ?? event.toolName;
    const response = toolResponse(event.toolName, input, event.content as Json[], event.isError);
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
    const result: { content?: Json[]; additionalContext?: string } = {};
    if (verdict.updatedOutput !== undefined) result.content = updatedContent(verdict.updatedOutput);
    if (verdict.context) result.additionalContext = verdict.context;
    return Object.keys(result).length ? result : undefined;
  });

  pi.on("session_stop", async (event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    if (event.signal.aborted) {
      await fire(ctx, "Interrupt", "user", { source: "user", reason: "stop" });
      return;
    }
    const verdict = await fire(ctx, "Stop", "", { stop_hook_active: event.stop_hook_active, last_assistant_message: lastAssistantText(event.last_assistant_message) });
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
    const verdict = await fire(ctx, "SubagentStop", ctx.agent.name, { stop_hook_active: false, agent_transcript_path: ctx.sessionManager.getSessionFile() ?? "", last_assistant_message: lastAssistantText(last) });
    notify(ctx, verdict.block !== undefined ? "SubagentStop hook asked to block, but omp cannot keep a subagent running" : verdict.notice);
  });

  pi.on("auto_retry_end", async (event, ctx) => {
    if (event.success || ctx.agent.kind !== "main") return;
    const details = String(event.finalError ?? event.retryErrors.at(-1) ?? "unknown error");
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
    const trigger = (compactTrigger = autoCompacting ? "auto" : "manual");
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
