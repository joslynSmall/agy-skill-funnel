#!/usr/bin/env node
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { loadConfig } from "./lib/config.mjs";
import { buildIndex, loadSkillBody } from "./lib/indexer.mjs";
import { rankByBm25, rankMcpTools, stripNegativeScopeClauses } from "./lib/matcher.mjs";
import { rerankCandidates } from "./lib/reranker.mjs";
import { routeHookEvent } from "./lib/router.mjs";
import { sanitizePromptForExternal } from "./lib/sanitizer.mjs";
import { findLatestSessionId, loadSessionState, saveSessionState, withSessionLock } from "./lib/session-store.mjs";

const SERVER_INFO = { name: "skill-funnel", version: "1.0.0" };
const PROTOCOL_VERSION = "2024-11-05";
const MAX_BUNDLED_FILE_BYTES = 64 * 1024;

let baseRuntime = {};
let config = loadConfig(process.env, baseRuntime);
let cachedIndex = await buildIndex(config);
let lastIndexAt = Date.now();
let lastActiveSessionId = "";

async function resolveActiveSessionId(explicitSessionId = "") {
  const direct = String(explicitSessionId || "").trim();
  if (direct) return direct;
  if (lastActiveSessionId) return lastActiveSessionId;
  const fromEnv = (process.env.AGY_CONVERSATION_ID || process.env.CONVERSATION_ID || "").trim();
  if (fromEnv) return fromEnv;
  const latest = await findLatestSessionId(config.dataDir);
  return latest || "default";
}

function getEffectiveConfig(runtime = baseRuntime) {
  return loadConfig(process.env, runtime);
}

async function getIndex(effectiveConfig, forceRefresh = false) {
  const expectedKey = (effectiveConfig.workspacePaths || []).join("|");
  if (
    forceRefresh ||
    Date.now() - lastIndexAt > 15000 ||
    cachedIndex.workspaceKey !== expectedKey ||
    cachedIndex.mcpIndex?.mcpDir !== join(effectiveConfig.appDataDir, "mcp")
  ) {
    cachedIndex = await buildIndex(effectiveConfig);
    lastIndexAt = Date.now();
  }
  return cachedIndex;
}

function isOutside(rootDir, targetPath) {
  const rel = relative(rootDir, targetPath);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

async function readCompactToolSchema(schemaPath) {
  if (!schemaPath || !existsSync(schemaPath)) return null;
  try {
    const parsed = JSON.parse(await readFile(schemaPath, "utf8"));
    const props = parsed?.parameters?.properties || {};
    const compactProps = {};
    for (const [k, v] of Object.entries(props)) {
      compactProps[k] = {
        type: v?.type || (Array.isArray(v?.enum) ? "enum" : "any"),
        ...(Array.isArray(v?.enum) ? { enum: v.enum } : {}),
        ...(v?.default !== undefined ? { default: v.default } : {}),
        ...(v?.description ? { description: String(v.description).slice(0, 140) } : {}),
      };
    }
    return {
      name: parsed.name,
      description: parsed.description || "",
      required: Array.isArray(parsed?.parameters?.required) ? parsed.parameters.required : [],
      properties: compactProps,
    };
  } catch {
    return null;
  }
}

const TOOLS = [
  {
    name: "skill_search",
    description:
      "Search lazy-loaded skills across workspace and user catalogs using local BM25 and optional TypeSafe Jev / local LLM semantic reranking.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Task description or keywords to match against lazy skills." },
        limit: { type: "number", description: "Maximum results to return (1-15, default 5)." },
        useRerank: { type: "boolean", description: "Whether to run configured L3 semantic reranker (default true)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "skill_load",
    description:
      "Load the full SKILL.md instructions of a lazy-loaded skill by id, or read a bundled reference/script file inside that skill directory (optionally by line range).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Exact skill id from skill_search or lazy-skill-hints." },
        file: {
          type: "string",
          description: "Optional relative file inside the skill directory (e.g. references/guide.md).",
        },
        startLine: { type: "number", description: "Optional 1-indexed start line when reading a bundled file." },
        endLine: { type: "number", description: "Optional 1-indexed end line (inclusive) when reading a bundled file." },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "skill_status",
    description:
      "Inspect skill-funnel catalog counts, indexed roots, reranker status, schema-aware lazy MCP index, and active session routing/guard/compaction metrics.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Optional conversationId to inspect." },
        refresh: { type: "boolean", description: "Force rescan of skill directories and MCP schemas before reporting." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mcp_hint_search",
    description:
      "Find matching lazy-loaded MCP servers/tools from cached schemas, or inspect a tool's compact parameter schema before invoking call_mcp_tool.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Task description or capability keywords." },
        server: { type: "string", description: "Optional exact MCP server name to filter or inspect." },
        tool: { type: "string", description: "Optional exact tool name on that server." },
        includeSchema: {
          type: "boolean",
          description: "When true, include compact parameter schemas for matched tools (max 3).",
        },
      },
      additionalProperties: false,
    },
  },
];

async function handleToolCall(name, args = {}) {
  config = getEffectiveConfig(baseRuntime);
  const index = await getIndex(config, name === "skill_status" && args.refresh === true);

  if (name === "skill_search") {
    const query = String(args.query || "").trim();
    if (!query) return { isError: true, content: [{ type: "text", text: "query is required." }] };
    const limit = Math.min(15, Math.max(1, Number(args.limit) || 5));
    const bm25 = rankByBm25(
      query,
      index.skills,
      (skill) =>
        `${skill.id} ${skill.name} ${stripNegativeScopeClauses(skill.description)} ${stripNegativeScopeClauses(skill.whenToUse)} ${(skill.paths || []).join(" ")}`,
      Math.max(limit, config.candidateLimit),
    );
    const candidates =
      index.skills.length <= config.candidateLimit
        ? index.skills
        : bm25.length > 0
          ? bm25.map((entry) => entry.doc)
          : index.skills.slice(0, config.candidateLimit);
    let rerankInfo = null;
    let results;

    if (args.useRerank !== false && candidates.length > 0 && config.rerankProvider !== "none") {
      const sanitized = sanitizePromptForExternal(query, 500);
      const rerank = await rerankCandidates(sanitized, candidates, config);
      rerankInfo = {
        used: rerank.used,
        provider: rerank.provider,
        existsProb: rerank.existsProb,
        latencyMs: rerank.latencyMs,
        fallbackReason: rerank.fallbackReason,
      };
      if (rerank.used) {
        results = rerank.ranked.slice(0, limit).map((entry) => ({
          id: entry.id,
          score: entry.score,
          scope: entry.skill.scope,
          mode: entry.skill.mode,
          guard: entry.skill.guard,
          paths: entry.skill.paths,
          description: entry.skill.searchSummary,
          references: entry.skill.references,
        }));
      }
    }

    if (!results) {
      results = bm25.slice(0, limit).map((entry) => ({
        id: entry.doc.id,
        bm25Score: Number(entry.score.toFixed(3)),
        scope: entry.doc.scope,
        mode: entry.doc.mode,
        guard: entry.doc.guard,
        paths: entry.doc.paths,
        description: entry.doc.searchSummary,
        references: entry.doc.references,
      }));
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ query, totalIndexed: index.skills.length, rerank: rerankInfo, results }, null, 2),
        },
      ],
    };
  }

  if (name === "skill_load") {
    const id = String(args.id || "").trim();
    const activeSessionId = await resolveActiveSessionId(args.sessionId);
    return withSessionLock(activeSessionId, async () => {
      const sessionState = await loadSessionState(config.dataDir, activeSessionId);
      let record = index.skills.find((skill) => skill.id.toLowerCase() === id.toLowerCase());
      if (!record && sessionState.discoveredSkills) {
        const dynamicMatch = Object.values(sessionState.discoveredSkills).find(
          (skill) => String(skill?.id || "").toLowerCase() === id.toLowerCase(),
        );
        if (dynamicMatch && dynamicMatch.file && existsSync(dynamicMatch.file)) {
          record = dynamicMatch;
        }
      }
      if (!record) {
        return {
          isError: true,
          content: [{ type: "text", text: `Skill not found: ${id}. Call skill_search to list available ids.` }],
        };
      }

      if (args.file) {
        const relFile = String(args.file).trim();
        const rootReal = await realpath(record.dir);
        const candidatePath = resolve(rootReal, relFile);
        if (isOutside(rootReal, candidatePath) || !existsSync(candidatePath)) {
          return { isError: true, content: [{ type: "text", text: `Reference file not found inside skill: ${relFile}` }] };
        }
        const actualPath = await realpath(candidatePath);
        if (isOutside(rootReal, actualPath)) {
          return { isError: true, content: [{ type: "text", text: "Requested file escapes skill directory." }] };
        }

        const rawBuf = await readFile(actualPath);
        let text;
        let truncated = false;
        const startLine = Number.isFinite(Number(args.startLine)) ? Math.max(1, Math.floor(Number(args.startLine))) : null;
        const endLine = Number.isFinite(Number(args.endLine)) ? Math.max(1, Math.floor(Number(args.endLine))) : null;

        if (startLine !== null || endLine !== null) {
          const allLines = rawBuf.toString("utf8").split(/\r?\n/);
          const s = startLine || 1;
          const e = endLine ? Math.min(allLines.length, endLine) : Math.min(allLines.length, s + 399);
          const slice = allLines.slice(s - 1, e).join("\n");
          const sliceBuf = Buffer.from(slice, "utf8");
          truncated = sliceBuf.length > MAX_BUNDLED_FILE_BYTES;
          text = `[Lines ${s}-${e} of ${allLines.length}]\n${(truncated ? sliceBuf.subarray(0, MAX_BUNDLED_FILE_BYTES) : sliceBuf).toString("utf8")}`;
        } else {
          truncated = rawBuf.length > MAX_BUNDLED_FILE_BYTES;
          text = (truncated ? rawBuf.subarray(0, MAX_BUNDLED_FILE_BYTES) : rawBuf).toString("utf8");
        }

        const fileTag = `${record.id}:${relFile.replace(/\\/g, "/")}`;
        if (!sessionState.loadedFiles.includes(fileTag)) {
          sessionState.loadedFiles.push(fileTag);
          await saveSessionState(config.dataDir, sessionState, { enableStatusline: config.enableStatusline, statuslineMaxActive: config.statuslineMaxActive, statuslineMaxHints: config.statuslineMaxHints });
        }
        return {
          content: [
            {
              type: "text",
              text: truncated
                ? `${text}\n\n...[truncated at ${MAX_BUNDLED_FILE_BYTES} bytes; pass startLine/endLine or read ${actualPath} directly]`
                : text,
            },
          ],
        };
      }

      const body = await loadSkillBody(record);
      if (!sessionState.loadedSkills.includes(record.id)) {
        sessionState.loadedSkills.push(record.id);
      }
      if (!sessionState.injectedSkills.includes(record.id)) {
        sessionState.injectedSkills.push(record.id);
      }
      await saveSessionState(config.dataDir, sessionState, { enableStatusline: config.enableStatusline, statuslineMaxActive: config.statuslineMaxActive, statuslineMaxHints: config.statuslineMaxHints });

      const refs = Array.isArray(record.references) ? record.references : [];
      const meta = [
        `# Skill: ${record.id}`,
        `Base directory: ${record.dir}`,
        refs.length > 0 ? `Bundled files (load on demand via skill_load): ${refs.join(", ")}` : "",
        "",
        body,
      ]
        .filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""))
        .join("\n");
      return { content: [{ type: "text", text: meta }] };
    });
  }

  if (name === "skill_status") {
    const sessionId = await resolveActiveSessionId(args.sessionId);
    const sessionState = await loadSessionState(config.dataDir, sessionId);
    const summary = {
      version: SERVER_INFO.version,
      indexedSkills: index.skills.length,
      roots: index.roots,
      mcpIndex: {
        mcpDir: index.mcpIndex?.mcpDir,
        serverCount: index.mcpIndex?.servers?.length || 0,
        toolCount: index.mcpIndex?.tools?.length || 0,
        servers: index.mcpIndex?.servers || [],
      },
      reranker: {
        provider: config.rerankProvider,
        jevConfigured: Boolean(config.typesafeApiKey),
        localLlmConfigured: Boolean(config.localLlmBaseUrl && config.localLlmModel),
        timeoutMs: config.rerankTimeoutMs,
        autoInjectThreshold: config.autoInjectThreshold,
        hintThreshold: config.hintThreshold,
      },
      features: {
        enableMcpHints: config.enableMcpHints,
        enableWriteGuard: config.enableWriteGuard,
        enableUserMarkdown: config.enableUserMarkdown,
        enableStatusline: config.enableStatusline,
      },
      session: {
        sessionId: sessionState.sessionId,
        injectedSkills: sessionState.injectedSkills,
        loadedSkills: sessionState.loadedSkills,
        loadedFiles: sessionState.loadedFiles,
        hintedSkills: sessionState.hintedSkills,
        hintedMcps: sessionState.hintedMcps,
        discoveredSubdirSkills: Object.keys(sessionState.discoveredSkills || {}),
        pendingL1Count: (sessionState.pendingL1 || []).length,
        guardTriggered: sessionState.guardTriggered || [],
        stats: sessionState.stats,
      },
    };
    return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
  }

  if (name === "mcp_hint_search") {
    const query = String(args.query || "").trim();
    const serverFilter = String(args.server || "").trim().toLowerCase();
    const toolFilter = String(args.tool || "").trim().toLowerCase();
    const includeSchema = args.includeSchema === true;

    let pool = index.mcpIndex?.tools || [];
    if (serverFilter) {
      pool = pool.filter((t) => t.serverName.toLowerCase() === serverFilter);
    }
    if (toolFilter) {
      pool = pool.filter((t) => t.toolName.toLowerCase() === toolFilter);
    }

    let matched;
    if (query) {
      matched = rankMcpTools(query, pool, { minScore: 1.0, limit: 8 }).map(({ tool, score }) => ({
        ...tool,
        score: Number(score.toFixed(2)),
      }));
    } else {
      matched = pool.slice(0, 20);
    }

    if (includeSchema || (serverFilter && toolFilter)) {
      const enriched = [];
      for (let i = 0; i < matched.length; i += 1) {
        const item = matched[i];
        if (i < 3 && item.hasSchema) {
          const schema = await readCompactToolSchema(item.schemaPath);
          enriched.push({ ...item, schema });
        } else {
          enriched.push(item);
        }
      }
      matched = enriched;
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              query,
              serverCount: index.mcpIndex?.servers?.length || 0,
              totalLazyTools: index.mcpIndex?.tools?.length || 0,
              note: "Invoke matched lazy tools with call_mcp_tool({ ServerName, ToolName, Arguments }). Pass includeSchema: true to view parameters directly.",
              matches: matched,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
}

// Start loopback micro-bridge so hook-cli.mjs can reuse the warm index and rerank cache.
const bridgeToken = randomBytes(32).toString("hex");
const bridgeFile = join(config.dataDir, "bridge.json");

function isValidToken(authHeader) {
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(authHeader.slice(7), "utf8");
  const expected = Buffer.from(bridgeToken, "utf8");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

const bridgeServer = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/hook") {
    res.writeHead(404).end();
    return;
  }
  if (!isValidToken(req.headers.authorization)) {
    res.writeHead(401).end();
    return;
  }
  try {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > 512 * 1024) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const hookSessionId = String(payload.conversationId || payload.sessionId || payload.session_id || "default").trim();
    const runtime = {
      cwd: payload.cwd || "",
      workspacePaths: Array.isArray(payload.workspacePaths) ? payload.workspacePaths : undefined,
      artifactDirectoryPath: payload.artifactDirectoryPath || "",
    };
    const sameWorkspace =
      !baseRuntime.cwd ||
      !runtime.cwd ||
      resolve(baseRuntime.cwd) === resolve(runtime.cwd);
    if (sameWorkspace) {
      if (hookSessionId && hookSessionId !== "default") {
        lastActiveSessionId = hookSessionId;
      }
      if (!baseRuntime.cwd && (runtime.cwd || runtime.workspacePaths?.length || runtime.artifactDirectoryPath)) {
        baseRuntime = runtime;
      }
    }
    const effectiveConfig = getEffectiveConfig(runtime);
    const index = await getIndex(effectiveConfig, false);
    const result = await withSessionLock(hookSessionId, () => routeHookEvent(payload, effectiveConfig, index));
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result || {}));
  } catch {
    res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "bridge_error" }));
  }
});

let bridgeStarted = false;
try {
  await new Promise((resolveListen, rejectListen) => {
    bridgeServer.once("error", rejectListen);
    bridgeServer.listen(0, "127.0.0.1", () => {
      bridgeServer.removeListener("error", rejectListen);
      resolveListen();
    });
  });
  const bridgePort = bridgeServer.address().port;
  await mkdir(config.dataDir, { recursive: true });
  await writeFile(
    bridgeFile,
    JSON.stringify({ host: "127.0.0.1", port: bridgePort, token: bridgeToken, pid: process.pid }, null, 2),
    { encoding: "utf8", mode: 0o600 },
  );
  try {
    await chmod(bridgeFile, 0o600);
  } catch {
    // Ignore chmod failures on non-POSIX filesystems.
  }
  bridgeStarted = true;
} catch {
  // Optional optimization layer: keep stdio MCP server running even in strict network-restricted sandboxes.
  bridgeStarted = false;
}

async function cleanupAndExit(code = 0) {
  if (bridgeStarted) {
    try {
      bridgeServer.close();
    } catch {
      // Ignore close errors.
    }
  }
  try {
    if (existsSync(bridgeFile)) {
      const current = JSON.parse(await readFile(bridgeFile, "utf8"));
      if (current.pid === process.pid) {
        await rm(bridgeFile, { force: true });
      }
    }
  } catch {
    // Ignore cleanup errors.
  }
  process.exit(code);
}

process.once("SIGINT", () => void cleanupAndExit(0));
process.once("SIGTERM", () => void cleanupAndExit(0));

// Minimal stdio JSON-RPC 2.0 MCP server (newline-delimited JSON).
function sendMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handleJsonRpc(message) {
  if (!message || typeof message !== "object") return;
  const { id, method, params } = message;

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }

  if (method === "initialize") {
    sendMessage({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    });
    return;
  }

  if (method === "ping") {
    sendMessage({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    sendMessage({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    try {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      sendMessage({ jsonrpc: "2.0", id, result });
    } catch (error) {
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: `Tool execution failed: ${error?.message || "unknown error"}` }],
        },
      });
    }
    return;
  }

  if (id !== undefined) {
    sendMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

let stdinBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuffer += chunk;
  while (true) {
    const newlineIdx = stdinBuffer.indexOf("\n");
    if (newlineIdx < 0) break;
    const line = stdinBuffer.slice(0, newlineIdx).trim();
    stdinBuffer = stdinBuffer.slice(newlineIdx + 1);
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      void handleJsonRpc(parsed);
    } catch {
      // Ignore malformed lines.
    }
  }
});

process.stdin.on("end", () => {
  void cleanupAndExit(0);
});
