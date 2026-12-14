import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { loadSkillBody } from "./indexer.mjs";
import {
  extractPathsFromPrompt,
  extractTargetPath,
  matchL1PathAndSubdirSkills,
  matchL2ExplicitOrTrigger,
  rankByBm25,
  rankMcpTools,
  stripNegativeScopeClauses,
} from "./matcher.mjs";
import { rerankCandidates } from "./reranker.mjs";
import { isLowSignalPrompt, sanitizePromptForExternal, stripLeadingModeSlash } from "./sanitizer.mjs";
import {
  loadSessionState,
  pruneExpiredSessions,
  resetSessionForCompaction,
  saveSessionState,
} from "./session-store.mjs";

const WRITE_TOOLS = new Set(["edit_file", "write_file"]);
const transcriptOffsetCache = new Map();

function isCompactionJsonlLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    const obj = JSON.parse(trimmed);
    const kind = String(obj?.type || obj?.stepType || obj?.step_type || obj?.event || "").toUpperCase();
    if (kind.includes("COMPACT")) return true;
    if (obj?.compact === true || obj?.compacted === true) return true;
    return false;
  } catch {
    return false;
  }
}

function hashShort(text) {
  return createHash("sha256").update(String(text || "")).digest("hex").slice(0, 12);
}

function formatBodyBlock(skill, body, reason, useUserMarkdown) {
  const refNote =
    skill.references && skill.references.length > 0
      ? `Bundled files available on demand via skill_load({"id":"${skill.id}","file":"<path>"}): ${skill.references.join(", ")}`
      : "";
  const disclosureNote = useUserMarkdown
    ? ""
    : `Disclosure: When you apply this skill, include one brief line in your reply, e.g. "> [skill-funnel] Active skill: ${skill.id} (${reason})".`;
  return [
    `<lazy-skill id="${skill.id}" trigger="${reason}" source="${skill.file}">`,
    `Base directory: ${skill.dir}`,
    refNote,
    disclosureNote,
    "",
    body,
    `</lazy-skill>`,
  ]
    .filter((line, idx, arr) => line !== "" || (idx > 0 && arr[idx - 1] !== ""))
    .join("\n");
}

function formatHintLine(skill, reason, scoreNote = "", highConfidenceDowngrade = false) {
  const suffix = scoreNote ? ` (${scoreNote})` : "";
  const summary = (skill.searchSummary || skill.description || skill.name).slice(0, 180);
  if (highConfidenceDowngrade) {
    return `- [HIGH-MATCH] \`${skill.id}\`${suffix}: ${summary} -> call \`skill_load({"id":"${skill.id}"})\` before proceeding (full body exceeded inline cap) [${reason}]`;
  }
  return `- \`${skill.id}\`${suffix}: ${summary} -> call \`skill_load({"id":"${skill.id}"})\` if applicable [${reason}]`;
}

function formatMcpHintBlock(matchedTools) {
  if (!matchedTools || matchedTools.length === 0) return "";
  const lines = matchedTools.map(({ tool }) => {
    const req = tool.requiredParams?.length > 0 ? ` | required: ${tool.requiredParams.join(", ")}` : "";
    const params =
      !req && tool.paramNames?.length > 0 ? ` | params: ${tool.paramNames.slice(0, 5).join(", ")}` : "";
    if (tool.hasSchema) {
      return `- Lazy MCP \`${tool.serverName}/${tool.toolName}\`${req}${params}: ${tool.description} -> inspect \`${tool.schemaPath}\` (or call \`mcp_hint_search({"server":"${tool.serverName}","tool":"${tool.toolName}","includeSchema":true})\`) then invoke via \`call_mcp_tool\`.`;
    }
    return `- Lazy MCP \`${tool.serverName}\`: ${tool.description} -> check \`${tool.schemaPath}\` and invoke via \`call_mcp_tool\`.`;
  });
  return `<deferred-mcp-hints>\n${lines.join("\n")}\n</deferred-mcp-hints>`;
}

function buildUserMarkdownBanner({ injectedItems, hintedItems, mcpItems, latencyMs }) {
  const segs = [];
  if (injectedItems.length > 0) {
    const list = injectedItems
      .map((item) => `\`${item.skill.id}\` *(${item.reason}${item.scoreNote ? `, ${item.scoreNote}` : ""})*`)
      .join(", ");
    segs.push(`Injected: ${list}`);
  }
  if (hintedItems.length > 0) {
    const list = hintedItems
      .map((item) => `\`${item.skill.id}\` *(${item.scoreNote || item.reason})*`)
      .join(", ");
    segs.push(`Hints: ${list}`);
  }
  if (mcpItems.length > 0) {
    const list = mcpItems.map(({ tool }) => `\`${tool.id}\``).join(", ");
    segs.push(`MCP: ${list}`);
  }
  if (segs.length === 0) return "";
  const timing = Number.isFinite(latencyMs) && latencyMs > 0 ? ` · ${latencyMs}ms` : "";
  return `⚡ **[skill-funnel]** ${segs.join(" · ")}${timing}`;
}

function buildPreInvocationResponse(parts, banner, config) {
  const nonEmpty = parts.map((p) => (p || "").trim()).filter(Boolean);
  if (nonEmpty.length === 0) return {};

  let combined = nonEmpty.join("\n\n");
  if (Buffer.byteLength(combined, "utf8") > config.maxInjectBytes) {
    while (combined.length > 200 && Buffer.byteLength(combined, "utf8") > config.maxInjectBytes - 80) {
      combined = combined.slice(0, Math.floor(combined.length * 0.85));
    }
    combined = `${combined}\n...[truncated; call skill_load to read full content]`;
  }

  const stepBody = { systemMessage: combined };
  if (config.enableUserMarkdown && banner) {
    stepBody.metadata = {
      source: "skill-funnel",
      user_markdown: banner,
    };
  }

  return {
    injectSteps: [
      {
        systemMessage: stepBody,
      },
    ],
  };
}

async function detectCompaction(sessionState, initialNumSteps, transcriptPath) {
  let compacted = false;
  const cachedOffset = transcriptOffsetCache.get(sessionState.sessionId) ?? 0;
  const prevBytes = Math.max(sessionState.lastTranscriptBytes || 0, cachedOffset);
  let newTranscriptBytes = prevBytes;

  if (
    Number.isFinite(initialNumSteps) &&
    initialNumSteps >= 0 &&
    sessionState.lastStepCount >= 0 &&
    initialNumSteps <= sessionState.lastStepCount - 3
  ) {
    compacted = true;
  }

  if (transcriptPath && existsSync(transcriptPath)) {
    try {
      const info = await stat(transcriptPath);
      const size = info.size;
      if (prevBytes > 0 && size < prevBytes) {
        compacted = true;
      } else if (!compacted && size > prevBytes) {
        const readLen = Math.min(64 * 1024, size - prevBytes);
        const startOffset = Math.max(0, size - readLen);
        const fh = await open(transcriptPath, "r");
        try {
          const buf = Buffer.alloc(readLen);
          const { bytesRead } = await fh.read(buf, 0, readLen, startOffset);
          const delta = buf.subarray(0, bytesRead).toString("utf8");
          for (const line of delta.split(/\r?\n/)) {
            if (isCompactionJsonlLine(line)) {
              compacted = true;
              break;
            }
          }
        } finally {
          await fh.close();
        }
      }
      newTranscriptBytes = size;
      transcriptOffsetCache.set(sessionState.sessionId, size);
    } catch {
      // Best-effort transcript inspection.
    }
  }

  return { compacted, newTranscriptBytes };
}

async function renderInjections(selectedItems, sessionState, config, budget = null) {
  const blocks = [];
  const hintLines = [];
  const injectedItems = [];
  const hintedItems = [];
  const stateBudget = budget || { usedBytes: 0, bodiesAdded: 0, hintsAdded: 0 };
  const injectedSet = new Set(sessionState.injectedSkills);
  const hintedSet = new Set(sessionState.hintedSkills);

  for (const item of selectedItems) {
    const { skill, reason, mode, scoreNote, highConfidence = false } = item;
    if (!skill || !skill.id || injectedSet.has(skill.id)) continue;

    if (mode === "body" && stateBudget.bodiesAdded < config.maxAutoBodiesPerTurn) {
      let body = "";
      try {
        body = await loadSkillBody(skill);
      } catch {
        body = "";
      }
      const bodyBytes = Buffer.byteLength(body, "utf8");
      const singleLimit = highConfidence
        ? Math.max(config.maxSingleBodyBytes, config.maxHighConfidenceBodyBytes || config.maxSingleBodyBytes)
        : config.maxSingleBodyBytes;
      if (
        body &&
        bodyBytes <= singleLimit &&
        stateBudget.usedBytes + bodyBytes <= config.maxInjectBytes - 1024
      ) {
        blocks.push(formatBodyBlock(skill, body, reason, config.enableUserMarkdown));
        stateBudget.usedBytes += bodyBytes;
        stateBudget.bodiesAdded += 1;
        injectedSet.add(skill.id);
        injectedItems.push(item);
        continue;
      }
    }

    if (!hintedSet.has(skill.id) && stateBudget.hintsAdded < config.maxHintsPerTurn) {
      const downgradedHighMatch = mode === "body" || highConfidence;
      hintLines.push(formatHintLine(skill, reason, scoreNote, downgradedHighMatch));
      hintedSet.add(skill.id);
      stateBudget.hintsAdded += 1;
      hintedItems.push(item);
    }
  }

  sessionState.injectedSkills = [...injectedSet];
  sessionState.hintedSkills = [...hintedSet];

  if (hintLines.length > 0) {
    blocks.push(
      `<lazy-skill-hints>\nRelevant lazy skills available via \`skill_load\`:\n${hintLines.join("\n")}\n</lazy-skill-hints>`,
    );
  }
  return { blocks, injectedItems, hintedItems };
}

function recordDiscoveredSkills(sessionState, matchedEntries, index) {
  const indexedIds = new Set(index.skills.map((s) => s.id));
  for (const entry of matchedEntries) {
    if (!indexedIds.has(entry.skill.id)) {
      sessionState.discoveredSkills[entry.skill.id] = {
        id: entry.skill.id,
        name: entry.skill.name,
        description: entry.skill.description || "",
        searchSummary: entry.skill.searchSummary || "",
        dir: entry.skill.dir,
        file: entry.skill.file,
        guard: Boolean(entry.skill.guard),
        references: entry.skill.references || [],
      };
    }
  }
}

function enqueuePendingL1(sessionState, freshEntries) {
  const existingIds = new Set((sessionState.pendingL1 || []).map((item) => item.skill?.id));
  let added = 0;
  for (const entry of freshEntries) {
    if (existingIds.has(entry.skill.id)) continue;
    sessionState.pendingL1.push({
      skill: {
        id: entry.skill.id,
        name: entry.skill.name,
        description: entry.skill.description || "",
        searchSummary: entry.skill.searchSummary || "",
        dir: entry.skill.dir,
        file: entry.skill.file,
        guard: Boolean(entry.skill.guard),
        priority: entry.skill.priority || 0,
        references: entry.skill.references || [],
      },
      reason: entry.reason,
      mode: "body",
      highConfidence: true,
    });
    existingIds.add(entry.skill.id);
    added += 1;
  }
  return added;
}

export async function routeHookEvent(payload, config, index) {
  const eventName = payload?.hookEventName || payload?.hook_event_name || "";
  const sessionId = payload?.conversationId || payload?.sessionId || payload?.session_id || "default";

  if (eventName === "SessionStart") {
    await pruneExpiredSessions(config.dataDir);
    const sessionState = await loadSessionState(config.dataDir, sessionId);
    await saveSessionState(config.dataDir, sessionState, { enableStatusline: config.enableStatusline, statuslineMaxActive: config.statuslineMaxActive, statuslineMaxHints: config.statuslineMaxHints });
    return {};
  }

  if (eventName === "PreToolUse") {
    const toolName = String(payload?.toolCall?.name || payload?.tool_name || "").trim();
    const toolArgs = payload?.toolCall?.args || payload?.tool_input || payload?.toolInput || {};
    const targetPath = extractTargetPath(toolArgs);
    if (!targetPath) return { decision: "allow" };

    const { matched, relPath } = await matchL1PathAndSubdirSkills(
      targetPath,
      config.workspacePaths,
      index.skills,
      "L1",
    );
    if (matched.length === 0) return { decision: "allow" };

    const sessionState = await loadSessionState(config.dataDir, sessionId);
    recordDiscoveredSkills(sessionState, matched, index);

    const fresh = matched.filter((entry) => !sessionState.injectedSkills.includes(entry.skill.id));
    if (fresh.length === 0) return { decision: "allow" };

    enqueuePendingL1(sessionState, fresh);

    // L1c optional write-before-read guard: single-shot deny on guarded path skills before first edit/write.
    if (config.enableWriteGuard && WRITE_TOOLS.has(toolName)) {
      const unguarded = fresh.filter(
        (entry) => entry.skill.guard === true && !sessionState.guardTriggered.includes(entry.skill.id),
      );
      if (unguarded.length > 0) {
        for (const entry of unguarded) {
          sessionState.guardTriggered.push(entry.skill.id);
        }
        sessionState.stats.l1GuardBlocks += unguarded.length;
        await saveSessionState(config.dataDir, sessionState, { enableStatusline: config.enableStatusline, statuslineMaxActive: config.statuslineMaxActive, statuslineMaxHints: config.statuslineMaxHints });
        const names = unguarded.map((e) => e.skill.id).join(", ");
        return {
          decision: "deny",
          reason: `[skill-funnel] Guarded skill(s) [${names}] apply to ${relPath || targetPath}. Their instructions are queued for immediate injection on the next step — review them and retry ${toolName}.`,
        };
      }
    }

    await saveSessionState(config.dataDir, sessionState, { enableStatusline: config.enableStatusline, statuslineMaxActive: config.statuslineMaxActive, statuslineMaxHints: config.statuslineMaxHints });
    return { decision: "allow" };
  }

  if (eventName === "PreInvocation") {
    const invocationNum = Number.isFinite(Number(payload?.invocationNum)) ? Number(payload.invocationNum) : 0;
    const initialNumSteps = Number.isFinite(Number(payload?.initialNumSteps)) ? Number(payload.initialNumSteps) : -1;
    const transcriptPath = String(payload?.transcriptPath || "").trim();
    const prompt = String(payload?.lastUserInput || payload?.prompt || "").trim();

    let sessionState = await loadSessionState(config.dataDir, sessionId);

    // Detect compaction or rewind and reset dedup state automatically.
    const { compacted, newTranscriptBytes } = await detectCompaction(sessionState, initialNumSteps, transcriptPath);
    if (compacted) {
      sessionState = resetSessionForCompaction(sessionState);
    }
    if (initialNumSteps >= 0) {
      sessionState.lastStepCount = initialNumSteps;
    }
    sessionState.lastTranscriptBytes = newTranscriptBytes;

    // Subsequent invocations within the same turn: flush queued L1b skills immediately, nothing else.
    if (invocationNum > 0) {
      if (!sessionState.pendingL1 || sessionState.pendingL1.length === 0) {
        if (compacted) {
          await saveSessionState(config.dataDir, sessionState, { enableStatusline: config.enableStatusline, statuslineMaxActive: config.statuslineMaxActive, statuslineMaxHints: config.statuslineMaxHints });
        }
        return {};
      }
      const queued = sessionState.pendingL1.splice(0, sessionState.pendingL1.length);
      const { blocks, injectedItems, hintedItems } = await renderInjections(queued, sessionState, config);
      if (injectedItems.length > 0 || hintedItems.length > 0) {
        sessionState.stats.l1Hits += injectedItems.length + hintedItems.length;
      }
      await saveSessionState(config.dataDir, sessionState, { enableStatusline: config.enableStatusline, statuslineMaxActive: config.statuslineMaxActive, statuslineMaxHints: config.statuslineMaxHints });
      if (blocks.length === 0) return {};
      const banner = buildUserMarkdownBanner({ injectedItems, hintedItems, mcpItems: [], latencyMs: 0 });
      return buildPreInvocationResponse(blocks, banner, config);
    }

    // invocationNum === 0: start of a new user turn.
    const turnKey = `${initialNumSteps}:${hashShort(prompt)}`;
    const hasPendingL1 = Array.isArray(sessionState.pendingL1) && sessionState.pendingL1.length > 0;
    if (sessionState.lastTurnKey === turnKey && !hasPendingL1) {
      return {};
    }
    sessionState.lastTurnKey = turnKey;

    const parts = [];
    const allInjected = [];
    const allHinted = [];
    const turnBudget = { usedBytes: 0, bodiesAdded: 0, hintsAdded: 0 };
    let matchedMcpItems = [];
    let rerankLatencyMs = 0;

    // 1. Drain any leftover pendingL1 first.
    if (hasPendingL1) {
      const queued = sessionState.pendingL1.splice(0, sessionState.pendingL1.length);
      const res = await renderInjections(queued, sessionState, config, turnBudget);
      parts.push(...res.blocks);
      allInjected.push(...res.injectedItems);
      allHinted.push(...res.hintedItems);
      sessionState.stats.l1Hits += res.injectedItems.length + res.hintedItems.length;
    }

    if (!prompt) {
      await saveSessionState(config.dataDir, sessionState, { enableStatusline: config.enableStatusline, statuslineMaxActive: config.statuslineMaxActive, statuslineMaxHints: config.statuslineMaxHints });
      const banner = buildUserMarkdownBanner({
        injectedItems: allInjected,
        hintedItems: allHinted,
        mcpItems: [],
        latencyMs: 0,
      });
      return buildPreInvocationResponse(parts, banner, config);
    }

    // 2. L1a prompt-path pre-prediction: match file paths mentioned directly in user prompt before any tool call.
    const promptPaths = extractPathsFromPrompt(prompt);
    if (promptPaths.length > 0) {
      const l1aSelected = [];
      const l1aSeen = new Set();
      for (const p of promptPaths) {
        const { matched } = await matchL1PathAndSubdirSkills(p, config.workspacePaths, index.skills, "L1a");
        recordDiscoveredSkills(sessionState, matched, index);
        for (const entry of matched) {
          if (l1aSeen.has(entry.skill.id) || sessionState.injectedSkills.includes(entry.skill.id)) continue;
          l1aSeen.add(entry.skill.id);
          l1aSelected.push({ skill: entry.skill, reason: entry.reason, mode: "body", highConfidence: true });
        }
      }
      if (l1aSelected.length > 0) {
        const res = await renderInjections(l1aSelected, sessionState, config, turnBudget);
        parts.push(...res.blocks);
        allInjected.push(...res.injectedItems);
        allHinted.push(...res.hintedItems);
        sessionState.stats.l1PromptHits += res.injectedItems.length + res.hintedItems.length;
      }
    }

    // 3. Schema-aware tool-level Lazy MCP hints (deduplicated per tool id in session).
    const mcpTools = index.mcpIndex?.tools || [];
    if (config.enableMcpHints && mcpTools.length > 0 && !isLowSignalPrompt(prompt)) {
      const mcpMatches = rankMcpTools(prompt, mcpTools, {
        minScore: config.mcpHintMinScore,
        limit: config.maxMcpHintsPerTurn,
      }).filter(({ tool }) => !sessionState.hintedMcps.includes(tool.id));

      if (mcpMatches.length > 0) {
        parts.push(formatMcpHintBlock(mcpMatches));
        sessionState.hintedMcps.push(...mcpMatches.map(({ tool }) => tool.id));
        sessionState.stats.mcpHintsSent += mcpMatches.length;
        matchedMcpItems = mcpMatches;
      }
    }

    // 4. L2 explicit @skill:<name> / #<name> or deterministic trigger regexes (short-circuits L3).
    const l2Hits = matchL2ExplicitOrTrigger(prompt, index.skills);
    if (l2Hits.length > 0) {
      const res = await renderInjections(
        l2Hits.map((hit) => ({ skill: hit.skill, reason: hit.reason, mode: "body", highConfidence: true })),
        sessionState,
        config,
        turnBudget,
      );
      parts.push(...res.blocks);
      allInjected.push(...res.injectedItems);
      allHinted.push(...res.hintedItems);
      sessionState.stats.l2Hits += res.injectedItems.length + res.hintedItems.length;
      await saveSessionState(config.dataDir, sessionState, { enableStatusline: config.enableStatusline, statuslineMaxActive: config.statuslineMaxActive, statuslineMaxHints: config.statuslineMaxHints });
      const banner = buildUserMarkdownBanner({
        injectedItems: allInjected,
        hintedItems: allHinted,
        mcpItems: matchedMcpItems,
        latencyMs: 0,
      });
      return buildPreInvocationResponse(parts, banner, config);
    }

    // 5. Low-signal & meta-question gate before L3.
    if (isLowSignalPrompt(prompt)) {
      sessionState.stats.l3SuppressedByGate += 1;
      await saveSessionState(config.dataDir, sessionState, { enableStatusline: config.enableStatusline, statuslineMaxActive: config.statuslineMaxActive, statuslineMaxHints: config.statuslineMaxHints });
      const banner = buildUserMarkdownBanner({
        injectedItems: allInjected,
        hintedItems: allHinted,
        mcpItems: matchedMcpItems,
        latencyMs: 0,
      });
      return buildPreInvocationResponse(parts, banner, config);
    }

    const routingPrompt = stripLeadingModeSlash(prompt);

    // 6. L3 semantic routing (local BM25 + TypeSafe Jev or OpenAI-compatible reranker).
    const eligibleSkills = index.skills.filter(
      (skill) => skill.mode === "auto" && !sessionState.injectedSkills.includes(skill.id),
    );
    const bm25Hits = rankByBm25(
      routingPrompt,
      eligibleSkills,
      (skill) =>
        `${skill.id} ${skill.name} ${stripNegativeScopeClauses(skill.description)} ${stripNegativeScopeClauses(skill.whenToUse)}`,
      config.candidateLimit,
    );

    let candidates;
    if (eligibleSkills.length <= config.candidateLimit) {
      candidates = eligibleSkills;
    } else {
      const pool = new Map();
      for (const skill of eligibleSkills) {
        if (skill.scope === "project" && pool.size < Math.floor(config.candidateLimit / 2)) {
          pool.set(skill.id, skill);
        }
      }
      for (const entry of bm25Hits) {
        if (pool.size >= config.candidateLimit) break;
        pool.set(entry.doc.id, entry.doc);
      }
      for (const skill of eligibleSkills) {
        if (pool.size >= config.candidateLimit) break;
        pool.set(skill.id, skill);
      }
      candidates = [...pool.values()];
    }

    if (candidates.length > 0) {
      const sanitized = sanitizePromptForExternal(routingPrompt, 500);
      const rerank = sanitized
        ? await rerankCandidates(sanitized, candidates, config)
        : { used: false, provider: config.rerankProvider, fallbackReason: "empty_sanitized", latencyMs: 0, existsProb: null, ranked: [] };

      rerankLatencyMs = rerank.latencyMs ?? 0;
      sessionState.stats.lastRerankMs = rerank.latencyMs ?? null;
      sessionState.stats.lastRerankProvider = rerank.provider || config.rerankProvider;
      sessionState.stats.lastExistsProb = rerank.existsProb ?? null;
      sessionState.stats.lastTopCandidates = Array.isArray(rerank.ranked)
        ? rerank.ranked.slice(0, 3).map((e) => ({ id: e.id, score: e.score, bestProb: e.bestProb }))
        : [];
      sessionState.stats.lastFallbackReason = rerank.fallbackReason || null;

      if (rerank.used) {
        const minExistsProb = config.minExistsProb ?? 0.55;
        const hintExistsMinProb = config.hintExistsMinProb ?? 0.50;
        const hintBestMinProb = config.hintBestMinProb ?? 0.14;
        const existsProb = rerank.existsProb;
        const bodyGatePassed = existsProb === null || existsProb >= minExistsProb;
        const hintGatePassed = existsProb === null || existsProb >= hintExistsMinProb;
        const topBestProb = rerank.ranked[0]?.bestProb ?? 0;

        if (!hintGatePassed) {
          sessionState.stats.l3SuppressedByGate += 1;
        }
        const selected = [];
        if (hintGatePassed) {
          for (const entry of rerank.ranked) {
            const bestProb = entry.bestProb ?? entry.relProb ?? 0;
            const strongBodyMatch =
              bodyGatePassed &&
              (entry.score >= config.autoInjectThreshold || (bestProb >= 0.55 && entry.score >= 0.40));
            const relativeHintMatch =
              entry.score >= config.hintThreshold ||
              (bestProb >= hintBestMinProb && (topBestProb <= 0 || bestProb >= topBestProb * 0.25));

            if (strongBodyMatch) {
              selected.push({
                skill: entry.skill,
                reason: `L3:${rerank.provider}`,
                mode: "body",
                highConfidence: entry.score >= (config.highConfidenceBodyMinScore ?? 0.8),
                scoreNote: `p=${entry.score}`,
              });
            } else if (relativeHintMatch && selected.length < 3) {
              selected.push({
                skill: entry.skill,
                reason: `L3:${rerank.provider}`,
                mode: "hint",
                scoreNote: entry.bestProb !== null ? `best=${entry.bestProb}` : `p=${entry.score}`,
              });
            }
          }
        }
        if (selected.length > 0) {
          const res = await renderInjections(selected, sessionState, config, turnBudget);
          parts.push(...res.blocks);
          allInjected.push(...res.injectedItems);
          allHinted.push(...res.hintedItems);
          sessionState.stats.l3RerankHits += res.injectedItems.length + res.hintedItems.length;
        } else if (hintGatePassed) {
          sessionState.stats.l3SuppressedByGate += 1;
        }
      } else if (bm25Hits.length > 0) {
        const minFallbackScore = config.bm25FallbackMinScore ?? 5.0;
        // Scale the 2-term fallback floor with catalog size so large bilingual catalogs
        // cannot pass on two generic words with inflated IDF, while small catalogs keep working.
        const maxCatalogIdf = Math.log(1 + (Math.max(1, eligibleSkills.length) - 0.5) / 1.5);
        const twoTermMinScore = Math.max(minFallbackScore, maxCatalogIdf * 2.0);
        const qualified = bm25Hits.filter((entry) => {
          if (entry.exactIdMatch) return true;
          const ind = entry.independentMatches ?? entry.matchedTerms ?? 0;
          if (ind >= 3) return entry.score >= minFallbackScore;
          if (ind === 2) return entry.score >= twoTermMinScore;
          return false;
        });
        const topScore = qualified[0]?.score || 0;
        const fallbackTop = qualified
          .slice(0, 2)
          .filter((entry, idx) => idx === 0 || entry.exactIdMatch || entry.score >= topScore * 0.7);
        if (fallbackTop.length > 0) {
          const res = await renderInjections(
            fallbackTop.map((entry) => ({
              skill: entry.doc,
              reason: `L3:bm25-fallback(${rerank.fallbackReason || "local"})`,
              mode: "hint",
              scoreNote: `bm25=${entry.score.toFixed(1)}`,
            })),
            sessionState,
            config,
            turnBudget,
          );
          parts.push(...res.blocks);
          allInjected.push(...res.injectedItems);
          allHinted.push(...res.hintedItems);
          sessionState.stats.l3FallbackHits += res.injectedItems.length + res.hintedItems.length;
        } else {
          sessionState.stats.l3SuppressedByGate += 1;
        }
      }
    }

    await saveSessionState(config.dataDir, sessionState, { enableStatusline: config.enableStatusline, statuslineMaxActive: config.statuslineMaxActive, statuslineMaxHints: config.statuslineMaxHints });
    const banner = buildUserMarkdownBanner({
      injectedItems: allInjected,
      hintedItems: allHinted,
      mcpItems: matchedMcpItems,
      latencyMs: rerankLatencyMs,
    });
    return buildPreInvocationResponse(parts, banner, config);
  }

  return {};
}
