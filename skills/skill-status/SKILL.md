---
name: skill-status
description: Inspect active lazy skills injected or loaded in the current session, guard/compaction metrics, reranker status, and schema-aware lazy MCP hints.
disable-model-invocation: true
---

# /skill-status

Call the `mcp_skill-funnel_router_skill_status` tool (or `skill_status` on the `skill-funnel_router` MCP server). Pass `{"refresh": true}` if the user included `--refresh` or asked to refresh/rescan.

Present a concise summary in the user's language covering:

1. **Active Skills in Current Session**:
   - Auto-injected by hooks (`session.injectedSkills`)
   - Loaded on demand via `skill_load` (`session.loadedSkills`) and bundled files read (`session.loadedFiles`)
   - Hinted for optional loading (`session.hintedSkills`)
   - Subdirectory skills discovered via L1 (`session.discoveredSubdirSkills`)
   - Pending L1 queue (`session.pendingL1Count`), write-guard triggers (`session.guardTriggered`), and compaction resets (`session.stats.compactResets`)
2. **Routing & Reranker Status**:
   - Total indexed skills & roots (`indexedSkills`, `roots`)
   - Provider (`reranker.provider`), Jev/local LLM availability, thresholds, and L1/L2/L3 hit counts, `lastExistsProb`, `lastTopCandidates` (top 3 scored skills), & last latency (`session.stats`)
3. **Schema-Aware Lazy MCP Index**:
   - Total indexed lazy MCP servers & tools (`mcpIndex.serverCount`, `mcpIndex.toolCount`), and MCP tools hinted in this session (`session.hintedMcps`)

Keep the output compact (a short table or bullet list). Do not dump raw JSON unless explicitly requested.
