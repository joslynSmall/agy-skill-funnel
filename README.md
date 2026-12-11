# Skill Funnel for Antigravity CLI (`agy-skill-funnel`)

English | [简体中文](./README_CN.md)

**Skill Funnel** is a zero-dependency native Antigravity CLI (`agy`) plugin that replaces startup bulk-loading of `SKILL.md` catalogs with a **three-tier lazy skill router** and a **two-stage, schema-aware lazy MCP router**.

Antigravity shares a 20,000-token customization budget across skills, subagents, workflows, and MCP tools. When a personal library grows to 40–80+ skills, startup `<skills>` lists burn thousands of tokens per turn and trigger eviction. Skill Funnel keeps a warm out-of-prompt index and injects only the exact skills and lazy MCP tool pointers needed for each turn.

---

## How It Works

```text
SessionStart                         ──► Prune expired sessions (>7d) & initialize conversation state
PreToolUse (read|edit|write)         ──► L1b: Local glob + monorepo subdir discovery -> enqueue pendingL1
                                     ──► L1c: Single-shot write-guard deny when guard: true skill not yet loaded
PreInvocation (invocationNum >= 1)   ──► Immediate flush of pendingL1 (<5ms via 127.0.0.1 loopback bridge)
PreInvocation (invocationNum == 0)   ──► Auto compaction/rewind detection (initialNumSteps + JSONL check)
                                     ──► L1a: Pre-predict paths mentioned directly in prompt
                                     ──► L2:  @skill:<name> / #<name> / frontmatter triggers regex (short-circuits L3)
                                     ──► L3:  Low-signal gate -> redact -> BM25 + TypeSafe Jev / local LLM rerank
                                     ──► Two-stage Server-Gated lazy MCP tool routing (reads cached tool schemas)
Eager MCP Server (skill-funnel_router) ─► skill_search / skill_load / skill_status / mcp_hint_search
Slash Command (/skill-status)        ──► disable-model-invocation: true (0 tokens in startup <skills>)
```

### Three-Tier Skill Funnel

- **L1 (Deterministic Local Path & Monorepo Discovery — 0 external calls)**
  - **L1a Prompt-Path Pre-Prediction**: Extracts file paths mentioned directly in the user's prompt on `PreInvocation (invocationNum === 0)` and activates matching `paths` globs or subdirectory skills before the first tool call.
  - **L1b Tool-Time Discovery**: `PreToolUse` on `read_file | edit_file | write_file` matches `paths` globs and walks upward from the target file to the workspace root discovering `<subdir>/.agents/lazy-skills/` (and `<subdir>/.zcode/lazy-skills/`). Matches are queued into `pendingL1` and flushed on the immediate next `PreInvocation`.
  - **L1c Optional Write-Before-Read Guard**: If a path-scoped skill declares `guard: true` in frontmatter and has not yet been injected in the session, the first `edit_file`/`write_file` call returns `decision: "deny"` while queueing the skill into `pendingL1`. The next `PreInvocation` injects the full instructions, and the retry is automatically allowed (single-shot per skill to prevent loops).
- **L2 (Explicit & Regex Short-Circuit)**: Recognizes `@skill:<name>`, `#<name>` (including waking `mode: manual` / `disable-model-invocation: true` skills), and frontmatter `triggers` regexes (`(?i)` supported), injecting immediately and skipping L3.
- **L3 (Semantic Routing with Multi-Skill Calibration)**
  - Strips leading mode prefixes (`/plan`, `/boost`, `/goal`, `/grill-me`, `/teamwork`) before routing while blocking bare control commands (`/compact`, `/skill-status`), short confirmations (`ok`, `thanks`), and meta-questions.
  - Redacts fenced code blocks, API keys, Bearer tokens, URI credentials (`scheme://user:pass@host`), long hex/base64 strings, and OS usernames in paths before any external call, truncating to 500 characters.
  - When eligible auto skills `<= 80`, passes all candidates directly to semantic reranking so cross-lingual queries (e.g., Chinese prompts matching English skills) are never dropped by lexical pre-filtering.
  - Supports **TypeSafe Jev** (`/v1/systemone` dual-question `exists` + `best` calibrated probabilities with 5-minute in-memory LRU cache), local **OpenAI-compatible** endpoints, or pure local **BM25** (`rerankProvider: "none"`). Any timeout or network error fails open silently back to multi-term BM25.
- **Tiered Size Budgets & Progressive Disclosure**
  - Standard inline body cap: **16 KB**; high-confidence matches (L1, L2, or L3 `score >= 0.80`) expand up to **24 KB** (matching Antigravity's preloaded body cap); per-turn total budget: **28 KB**.
  - Oversized high-confidence skills automatically downgrade to an explicit `[HIGH-MATCH] ... call skill_load({"id":"..."}) before proceeding` cue; medium-confidence multi-skill matches emit compact `<lazy-skill-hints>`.
  - Bundled files under `references/`, `templates/`, `scripts/` are indexed recursively and readable on demand via `skill_load({"id": "...", "file": "...", "startLine": 1, "endLine": 120})` with `realpath` traversal protection.

### Two-Stage Schema-Aware Lazy MCP Routing

Unlike static server-name hint lists, Skill Funnel scans Antigravity's real cached lazy MCP schemas under `<appDataDir>/mcp/<serverName>/*.json` (skipping tools already marked `"eager": true` in `mcp_config.json`):

1. **Stage 1 — Server Domain Gate**: Prevents generic words (e.g. "page", "memory", "console", "update") from falsely activating unrelated MCP servers across mixed-language schemas. A server qualifies only via word-bounded `serverName`, curated domain keywords (built-in defaults + `~/.gemini/lazy-skills/mcp-hints.json`), distinctive non-generic `toolName`, or (for unknown/custom servers without curated keywords) strong multi-term (`>= 3`) raw schema BM25.
2. **Stage 2 — Intra-Server Tool Ranking**: Ranks tools strictly inside qualified servers using tool-specific BM25 plus generic verb/category intent affinity, injecting `<deferred-mcp-hints>` with exact `serverName/toolName`, required parameters, and cached schema file path for `call_mcp_tool`.

---

## Installation

### From GitHub (Recommended)

```bash
agy plugin install https://github.com/joslynSmall/agy-skill-funnel
```

### From Local Clone

```bash
git clone https://github.com/joslynSmall/agy-skill-funnel.git
agy plugin validate --strict ./agy-skill-funnel
agy plugin install ./agy-skill-funnel
agy plugin list
```

Restart `agy` (or start a new session) and run `/skill-status` to verify indexing, reranker status, and lazy MCP schema counts.

---

## Skill Catalog & Native Startup Diet

Skill Funnel scans and deduplicates by skill `id` in priority order (first match wins):

1. `<workspace>/.agents/lazy-skills/` (and `<workspace>/.zcode/lazy-skills/`)
2. `~/.gemini/lazy-skills/`
3. `~/.agents/skills/` (disable via `"scanAgentsSkills": false`)
4. `extraSkillDirs` (configured in `skill-funnel.json` or `SKILL_FUNNEL_EXTRA_SKILL_DIRS`)

### Hiding `~/.agents/skills` from Startup Preloading (Non-Destructive)

To free startup `<skills>` tokens without moving or breaking `~/.agents/skills/` for other tools, use the bundled sync utility to manage `~/.gemini/config/skills.json` top-level `exclude`:

```bash
# Preview which skills will be hidden vs. kept eager
node ~/.gemini/config/plugins/skill-funnel/scripts/sync-skills-exclude.mjs --dry-run

# Apply exclude list (automatically saves a backup for rollback)
node ~/.gemini/config/plugins/skill-funnel/scripts/sync-skills-exclude.mjs --apply --keep using-agent-skills

# Restore original ~/.gemini/config/skills.json at any time
node ~/.gemini/config/plugins/skill-funnel/scripts/sync-skills-exclude.mjs --rollback
```

### Optional Skill Frontmatter Fields

```yaml
---
name: deploy-guard
description: Nginx reverse proxy and rollout verification checklist.
when_to_use: Editing nginx configs, upstream timeouts, or deployment scripts
paths:
  - "deploy/nginx*.conf"
  - "deploy/**/*.{sh,yaml}"
triggers:
  - "(?i)canary|rollback"
guard: true # Optional: block first unguarded edit_file/write_file and inject immediately
mode: auto  # auto | path-only | manual (disable-model-invocation: true maps to manual)
priority: 10
---
```

### Custom Lazy MCP Hints (Optional)

Create `~/.gemini/lazy-skills/mcp-hints.json` to add or override domain keywords for any lazy MCP server:

```json
{
  "my-internal-mcp": {
    "description": "Internal deployment and incident runbook tools.",
    "keywords": ["incident", "pagerduty", "runbook"]
  }
}
```

---

## Configuration

Configuration is layered (highest priority first) and hot-reloaded on file `mtime` change:

1. Environment variables (`SKILL_FUNNEL_*`, `TYPESAFE_API_KEY`, `TYPESAFE_BASE_URL`, `JEV_MCP_MODEL`)
2. `~/.gemini/config/skill-funnel.json`
3. `~/.gemini/config/skill-funnel.env` (`0600` key file; optional fallback `~/.zcode/skill-funnel.env`)

| Key (`skill-funnel.json`) | Env Override | Default | Description |
| --- | --- | --- | --- |
| `rerankProvider` | `SKILL_FUNNEL_RERANK_PROVIDER` | `"jev"` | L3 backend: `"jev"`, `"openai-compatible"`, or `"none"` (local BM25 only) |
| `typesafeApiKey` | `SKILL_FUNNEL_TYPESAFE_API_KEY` / `TYPESAFE_API_KEY` | `""` | TypeSafe Jev API key |
| `localLlmBaseUrl` | `SKILL_FUNNEL_LOCAL_LLM_BASE_URL` | `""` | Base URL when using `openai-compatible` (e.g. `http://127.0.0.1:11434/v1`) |
| `localLlmModel` | `SKILL_FUNNEL_LOCAL_LLM_MODEL` | `""` | Model ID when using `openai-compatible` |
| `rerankTimeoutMs` | `SKILL_FUNNEL_RERANK_TIMEOUT_MS` | `6500` | L3 timeout in ms (`300..15000`); fails open to local BM25 |
| `autoInjectThreshold` | `SKILL_FUNNEL_AUTO_INJECT_THRESHOLD` | `0.55` | Minimum combined score (`exists × best`) for direct body injection |
| `hintThreshold` | `SKILL_FUNNEL_HINT_THRESHOLD` | `0.35` | Minimum combined score for compact hint emission |
| `minExistsProb` | `SKILL_FUNNEL_MIN_EXISTS_PROB` | `0.55` | Minimum `exists` probability for direct body injection |
| `hintExistsMinProb` | `SKILL_FUNNEL_HINT_EXISTS_MIN_PROB` | `0.50` | Minimum `exists` probability for multi-skill relative hints |
| `hintBestMinProb` | `SKILL_FUNNEL_HINT_BEST_MIN_PROB` | `0.14` | Minimum `best` probability for multi-skill relative hints |
| `maxSingleBodyBytes` | `SKILL_FUNNEL_MAX_SINGLE_BODY_BYTES` | `16384` | Standard inline body cap (16 KB) |
| `maxHighConfidenceBodyBytes` | `SKILL_FUNNEL_MAX_HIGH_CONFIDENCE_BODY_BYTES` | `24576` | Inline body cap for L1/L2 or L3 `score >= 0.80` (24 KB) |
| `maxInjectBytes` | `SKILL_FUNNEL_MAX_INJECT_BYTES` | `28672` | Total per-turn hook injection budget (28 KB) |
| `scanAgentsSkills` | `SKILL_FUNNEL_SCAN_AGENTS_SKILLS` | `true` | Include `~/.agents/skills` in the lazy catalog |
| `extraSkillDirs` | `SKILL_FUNNEL_EXTRA_SKILL_DIRS` | `""` | Comma-separated string or array of extra skill roots |
| `enableMcpHints` | `SKILL_FUNNEL_ENABLE_MCP_HINTS` | `true` | Enable two-stage schema-aware lazy MCP routing |
| `enableWriteGuard` | `SKILL_FUNNEL_ENABLE_WRITE_GUARD` | `true` | Enable single-shot `guard: true` write gate on `edit_file`/`write_file` |
| `enableStatusline` | `SKILL_FUNNEL_ENABLE_STATUSLINE` | `true` | Sync compact active/hinted summary to `active/<conversationId>.txt` |
| `statuslineMaxActive` | `SKILL_FUNNEL_STATUSLINE_MAX_ACTIVE` | `4` | Max active skill names shown in statusline before `+N` folding |
| `statuslineMaxHints` | `SKILL_FUNNEL_STATUSLINE_MAX_HINTS` | `2` | Max hinted skill names shown in statusline (`0` disables hinted display) |
| `enableUserMarkdown` | `SKILL_FUNNEL_ENABLE_USER_MARKDOWN` | `false` | Opt-in `metadata.user_markdown` inline banner (disabled by default due to an upstream `agy` 1.5.28 `ScrubInternalFields` map panic) |

---

## MCP Tools & Slash Command

The plugin registers one stdio MCP server (`skill-funnel_router`) with 4 eager tools:

- **`skill_search`**: Search the lazy skill catalog via BM25 + optional L3 reranking.
- **`skill_load`**: Load full `SKILL.md` instructions (including dynamically discovered L1 subdir skills) or read bundled files under `references/`/`scripts/`/`templates/` with optional `startLine`/`endLine`.
- **`skill_status`**: Inspect indexed skill roots, schema-aware lazy MCP counts, reranker configuration, `lastExistsProb`, `lastTopCandidates`, guard triggers, and compaction reset stats.
- **`mcp_hint_search`**: Search cached lazy MCP tool schemas or inspect compact parameter definitions directly (`includeSchema: true`) before calling `call_mcp_tool`.
- **`/skill-status`**: Bundled slash command (`disable-model-invocation: true`, zero startup prompt cost).

---

## Optional `statusline.sh` Integration

When `enableStatusline` is enabled, Skill Funnel writes a single-line pipe-delimited summary (`activeSkills|hintedSkills`) to:

```text
~/.gemini/antigravity-cli/plugin_data/skill-funnel/active/<conversationId>.txt
```

Add this zero-fork bash snippet to your `~/.gemini/antigravity-cli/statusline.sh` to display `◈ active1,active2 (~hint1)` (or `◇ ~hint1` when only hinted):

```bash
SF_SID="${SESSION_ID:-}"
if [ -z "$SF_SID" ] && [ -n "${TRANSCRIPT_PATH:-}" ]; then
  case "$TRANSCRIPT_PATH" in
    */brain/*/.system_generated/*)
      SF_SID="${TRANSCRIPT_PATH#*/brain/}"
      SF_SID="${SF_SID%%/*}"
      ;;
  esac
fi
if [ -n "$SF_SID" ]; then
  SF_SAFE_SID="${SF_SID//[^a-zA-Z0-9._-]/_}"
  SF_SAFE_SID="${SF_SAFE_SID:0:96}"
  SF_ACTIVE_FILE="${HOME}/.gemini/antigravity-cli/plugin_data/skill-funnel/active/${SF_SAFE_SID}.txt"
  if [ -f "$SF_ACTIVE_FILE" ] && [ -r "$SF_ACTIVE_FILE" ]; then
    SF_ACTIVE=""
    SF_HINTS=""
    IFS='|' read -r SF_ACTIVE SF_HINTS < "$SF_ACTIVE_FILE" || true
    SF_ACTIVE="${SF_ACTIVE//[[:cntrl:]]/}"
    SF_HINTS="${SF_HINTS//[[:cntrl:]]/}"
    if [ -n "$SF_ACTIVE" ] && [ -n "$SF_HINTS" ]; then
      add_seg "skill" "${FG_B_MAGENTA}◈${R} ${FG_WHITE}${SF_ACTIVE}${R} ${FG_GRAY}(~${SF_HINTS})${R}"
    elif [ -n "$SF_ACTIVE" ]; then
      add_seg "skill" "${FG_B_MAGENTA}◈${R} ${FG_WHITE}${SF_ACTIVE}${R}"
    elif [ -n "$SF_HINTS" ]; then
      add_seg "skill" "${FG_CYAN}◇${R} ${FG_GRAY}~${SF_HINTS}${R}"
    fi
  fi
fi
```

---

## Runtime Requirements, Security & Privacy

- **Runtime**: Node.js `>= 20.0.0`, **zero third-party npm dependencies** (Node.js built-ins only).
- **Local Loopback Bridge**: `mcp-server.mjs` hosts an optional `127.0.0.1` ephemeral-port HTTP bridge authenticated with a random 32-byte Bearer token (`bridge.json`, mode `0600`, constant-time comparison). Gracefully degrades if loopback binding is restricted by a sandbox.
- **Session Safety**: Per-session async mutex (`withSessionLock`) and randomized atomic temp writes prevent race conditions under concurrent `PreToolUse` / `skill_load` calls.
- **Filesystem Scope**: Reads skill roots, `<appDataDir>/mcp/`, `mcp_config.json`, and optional config files. Writes only inside `PLUGIN_DATA` (`bridge.json`, `index-cache.json`, `sessions/*.json`, `active/*.txt`, and `skills-exclude-backup.json` when running `sync-skills-exclude.mjs`). Never mutates user repositories.
- **Network Scope**:
  - `rerankProvider: "none"`: **100% offline**, zero outbound requests.
  - `rerankProvider: "jev"`: Sends only the **redacted** prompt summary (`<= 500` chars) and short candidate summaries to `https://api.typesafe.ai/v1/systemone`.
  - `rerankProvider: "openai-compatible"`: Sends to your configured `localLlmBaseUrl`.

---

## Testing

```bash
node test/smoke-test.mjs
# Optional live TypeSafe Jev end-to-end test (requires TYPESAFE_API_KEY):
SKILL_FUNNEL_LIVE_JEV_TEST=1 node test/smoke-test.mjs
# Official Antigravity strict plugin validation:
agy plugin validate --strict .
```

## License

[MIT](./LICENSE)
