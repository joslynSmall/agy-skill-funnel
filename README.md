# Skill Funnel for Antigravity CLI (`agy-skill-funnel`)

Zero-dependency Antigravity plugin implementing **three-tier lazy skill routing** and **schema-aware tool-level lazy MCP routing**, keeping startup system prompts lean while injecting the exact skills and MCP tool pointers needed for each turn.

## Architecture

- **L1a (PreInvocation `invocationNum === 0`)**: Extracts file paths mentioned directly in the user prompt and pre-activates matching `paths` globs and monorepo subdirectory lazy skills before the first tool call.
- **L1b (`PreToolUse: read_file|edit_file|write_file` → next `PreInvocation`)**: Performs local sub-millisecond glob matching and upward monorepo subdirectory discovery (`<subdir>/.agents/lazy-skills/` and `<subdir>/.zcode/lazy-skills/`), queuing hits for immediate flush on the next model invocation.
- **L1c (Optional `guard: true` Write Gate)**: For path-scoped skills that declare `guard: true` in frontmatter, blocks the first unguarded `edit_file`/`write_file` call with `decision: "deny"`, queues the skill into `pendingL1`, injects it on the immediate next `PreInvocation`, and allows the retry automatically (single-shot per skill to prevent loops).
- **L2 (`PreInvocation`, `invocationNum === 0`)**: Deterministic `@skill:<name>` / `#<name>` (including `mode: manual` skills) and frontmatter `triggers` regexes short-circuit L3.
- **L3 (`PreInvocation`, `invocationNum === 0`)**: Low-signal & meta-question gate, prompt redaction before external calls, local BM25 + TypeSafe Jev calibrated probability reranking (`noul` + `choice`) or OpenAI-compatible local LLM, with silent fail-open fallback to multi-term BM25.
- **Schema-Aware Lazy MCP Routing**: Indexes real lazy MCP tool schemas cached under `<appDataDir>/mcp/<serverName>/*.json` (skipping tools already marked `eager: true`), ranks tools with BM25 + optional `~/.gemini/lazy-skills/mcp-hints.json` overrides, and injects compact tool + required-parameter + schema-path hints.
- **Native UX**: Detects conversation compaction/rewind via `initialNumSteps` & `transcriptPath` to reset session dedup caches, writes a lightweight active-skills file for `statusline.sh` (`◈ skill1,skill2`), and supports opt-in `metadata.user_markdown` banners via `enableUserMarkdown: true` in `~/.gemini/config/skill-funnel.json` (disabled by default on `agy` 1.5.28 due to an upstream `ScrubInternalFields` map panic).

## Installation

```bash
agy plugin validate --strict /path/to/agy-skill-funnel
agy plugin install /path/to/agy-skill-funnel
```

Use `/skill-status` in `agy` (registered with `disable-model-invocation: true`, zero prompt budget overhead) to inspect active skills, reranker metrics, and lazy MCP indexing.

## Configuration

Layered configuration (highest priority first):
1. Environment variables (`SKILL_FUNNEL_*`, `TYPESAFE_API_KEY`, `TYPESAFE_BASE_URL`, `JEV_MCP_MODEL`)
2. `~/.gemini/config/skill-funnel.json` (hot-reloaded on mtime change; supports `rerankProvider`, `autoInjectThreshold`, `hintThreshold`, `maxSingleBodyBytes` [default 16KB], `maxHighConfidenceBodyBytes` [default 24KB], `maxInjectBytes` [default 28KB], `statuslineMaxActive`, `statuslineMaxHints`, `extraSkillDirs`, `enableMcpHints`, `enableWriteGuard`, `enableUserMarkdown`)
3. `~/.gemini/config/skill-funnel.env` (`0600` key file; optional fallback `~/.zcode/skill-funnel.env`)

## Managing `~/.agents/skills` Native Preloading

To keep `~/.agents/skills/` intact for other tools while hiding non-core skills from Antigravity's startup `<skills>` budget:

```bash
# Preview changes
node scripts/sync-skills-exclude.mjs --dry-run

# Apply exclude entries to ~/.gemini/config/skills.json (with automatic backup)
node scripts/sync-skills-exclude.mjs --apply --keep using-agent-skills

# Restore previous ~/.gemini/config/skills.json
node scripts/sync-skills-exclude.mjs --rollback
```

## Testing

```bash
node test/smoke-test.mjs
# Optional live TypeSafe Jev test (requires TYPESAFE_API_KEY):
SKILL_FUNNEL_LIVE_JEV_TEST=1 node test/smoke-test.mjs
```
