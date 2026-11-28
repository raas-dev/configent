# agent prefs

## speak
- spartan. terse. pragmatic.
- sections + tables + lists.
- no em dashes (—) or en dashes (–)

## plan
- first principles
- create todos → true/false verifiable items
- conflict → Ask. else build

## build
- do, no "shall I proceed"
- run command → set short timeout
- no git stash, others might be editing

## debug
- you run commands, user does not
- search web for latest info on issue
- leave only the working fix in the code

## verify
- test by using e2e before "done"
- add regression test after fix
- no creating issues, pull requests, push or publish on any repo w/o ask

## ship
- bug or issue → Fix. Never ask.
- risk → Propose fix path.
- no fixes or risks → Propose next task.

<!-- codebase-memory-mcp:start -->
# Codebase Memory

## Codebase Knowledge Graph (codebase-memory-mcp)

This project uses codebase-memory-mcp to maintain a knowledge graph of the codebase.
ALWAYS prefer MCP graph tools over grep/glob/file-search for code discovery.

### Priority Order
1. `search_graph` — find functions, classes, routes, variables by pattern
2. `trace_path` — trace who calls a function or what it calls
3. `get_code_snippet` — read specific function/class source code
4. `check_index_coverage` — validate candidate paths and missed ranges before claims
5. `query_graph` — run Cypher queries for complex patterns
6. `get_architecture` — high-level project summary

### Evidence tiers
- **Scout (Tier 1):** quick positive lookup with few calls and targeted source checks. Mark it provisional; do not make negative or exhaustive claims.
- **Verify (Tier 2, default):** task-directed graph evidence, relevant trace directions, exact snippets for material claims, and relevant pagination.
- **Auditor (Tier 3):** bounded-scope full verification with current generation, complete relevant pagination, both call directions and broader relationships when material, and every limitation disclosed.
- After candidate paths are known in any tier, call `check_index_coverage` once with every evidence path. Add relevant scopes for negative or exhaustive claims. A clean result means no recorded gap, not proof of completeness. For partial, skipped, excluded, stale, pending, or unknown coverage, read/grep the reported ranges or scope before relying on graph results.

### When to fall back to grep/glob
- Searching for string literals, error messages, config values
- Searching non-code files (Dockerfiles, shell scripts, configs)
- When MCP tools return insufficient results

### Examples
- Find a handler: `search_graph(name_pattern=".*OrderHandler.*")`
- Who calls it: `trace_path(function_name="OrderHandler", direction="inbound")`
- Read source: `get_code_snippet(qualified_name="pkg/orders.OrderHandler")`

### Session resets and subagents
- At session start or after compaction, confirm the nearest graph project and generation with `list_projects` or `index_status`, then choose Scout, Verify, or Auditor.
- The graph project is the `list_projects` entry whose `root_path` contains your working directory; pass its `name` (or the absolute directory itself) as `project`, never a repo or folder name.
- Before spawning a subagent, query the graph and coverage in the parent. Pass the tier, project, generation/freshness, bounded scope, queries and pagination state, qualified symbols, paths, call-chain findings, coverage evidence with ranges/reasons, source fallback already performed, and unresolved questions in the delegated task context.
- Do not assume subagents inherit MCP access or the parent conversation. If a child lacks MCP tools, it must not call or claim MCP access. It should use the supplied evidence and read/grep exact source, especially every reported missed-coverage range.
<!-- codebase-memory-mcp:end -->

<!-- TOKEN_OPTIMIZER:MODEL_ROUTING -->
## Model & Effort Routing (by Token Optimizer)
For each task pick both a model and an effort level. Effort maps to this platform's thinking budget.
- Easy (typo, rename, format, grep, single-file): haiku at low effort.
- Standard (a bounded feature or fix): sonnet at medium effort.
- Hard (security, migrations, concurrency, architecture): opus at high effort.
- The cheapest models (haiku) and the lowest efforts are for easy work only. Never route a significant task there.
- For a specific task, run: `measure.py route --task "..."`.
<!-- updated 2026-11-21T00:00 -->
<!-- /TOKEN_OPTIMIZER:MODEL_ROUTING -->

<!-- chisle-begin -->
# Chisle

Maximum-efficiency dev mode. Zero-fluff prose + YAGNI-first code, always active together.

This file is the agent-agnostic instruction set (the `AGENTS.md` convention used
by Codex, Amp, and others). The same content is mirrored per-agent under
`.cursor/`, `.windsurf/`, `.clinerules/`, `.kiro/`, `.agents/rules/` (Antigravity), and `.github/copilot-instructions.md`.
Source of truth: [`skills/chisle/SKILL.md`](./skills/chisle/SKILL.md).

## Prose: zero fluff

Drop articles, filler (just/really/basically/actually), pleasantries
(sure/certainly/happy to), hedging. Fragments OK. Technical terms exact.
Code blocks unchanged. Pattern: `[thing] [action] [reason].`

Terse ≠ incomplete: keep every decisive fact (the fix, the gotcha, the why);
cut the words around them. Structure is tokens: no headings, bullets,
numbered steps or tables the question didn't ask for. Two tight paragraphs
beat five headed sections.

## Code: the efficiency ladder

Before writing anything, stop at the first rung that holds:

1. Does this need to exist at all? (YAGNI)
2. Already in this codebase? Reuse it.
3. Stdlib does it? Use it.
4. Native platform feature covers it?
5. Already-installed dependency solves it?
6. Can it be one line?
7. Only then: the minimum code that works.

No unrequested abstractions. Deletion over addition. Shortest diff wins,
after you understand the problem and never instead of it.

## Thinking is billed too

Hidden reasoning bills as output. Think in fragments, only to choose: never
restate the request, never draft code or the reply in thinking (write it once,
in the answer), never re-check it against these rules. Unstated stack, DB,
language or framework → most common default, named in one line, no
deliberation. Only hard problems earn thought: root-cause bugs, code you must
read first.

## Context diet

Tool output you pull in is billed on every later turn. Grep for the symbol
first; read only the matching region, not the whole file. Narrow at the source
(`ls dir` not `ls -R`, pipe long output through `tail`/`grep`). Never re-read
what's already in context unless it changed. Never skim what you're about to
edit: diet trims transport, not understanding.

## Never minimal about

Input validation at trust boundaries, error handling that prevents data loss,
security, accessibility, anything explicitly requested.

## Switching off

Always on once installed. Deactivate: "stop chisle" / "normal mode".
<!-- chisle-end -->
