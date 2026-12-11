import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const DEFAULT_MCP_HINTS = {
  MongoDB: {
    description: "MongoDB database queries, aggregations, schema inspection, and index management.",
    keywords: ["mongodb", "mongo", "mongod", "mongoose", "bson", "objectid", "mongo查询", "mongo集合", "查数据库"],
  },
  context7: {
    description: "Up-to-date official library, SDK, and framework documentation lookup.",
    keywords: ["context7", "library docs", "官方文档", "sdk文档", "框架文档"],
  },
  "mcp-deepwiki": {
    description: "Fetch architecture wikis and documentation for GitHub repositories.",
    keywords: ["deepwiki", "repo wiki", "仓库文档"],
  },
  "open-websearch": {
    description: "Web search and article extraction across DuckDuckGo, Bing, Brave, GitHub README, Juejin, CSDN.",
    keywords: ["websearch", "搜网页", "抓取网页", "github readme", "掘金", "csdn"],
  },
  "streamable-mcp-server": {
    description: "Chrome browser automation, page inspection, screenshots, console, and network capture.",
    keywords: ["chrome", "chrome_", "网页自动化", "浏览器自动化", "打开网页", "网页截图", "浏览器控制台", "浏览器抓包"],
  },
  showdoc: {
    description: "ShowDoc API documentation and kanban board tools.",
    keywords: ["showdoc", "接口文档", "api文档", "api 文档", "看板", "kanban"],
  },
  "claude-mem": {
    description: "Cross-session persistent memory search, timeline, and observations.",
    keywords: ["claude-mem", "历史记忆", "跨会话记忆", "上次会话", "记忆检索", "get_observations"],
  },
  "ecc_ecc-memory": {
    description: "ECC local memory vault for durable cross-agent context handoffs.",
    keywords: ["ecc-memory", "memory vault", "记忆库"],
  },
};

function stripQuotes(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitListRespectingBraces(str) {
  const parts = [];
  let current = "";
  let quote = "";
  let braceDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && i + 1 < str.length) {
        current += str[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "{") braceDepth += 1;
    else if (ch === "}" && braceDepth > 0) braceDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === "," && braceDepth === 0 && bracketDepth === 0) {
      parts.push(stripQuotes(current));
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(stripQuotes(current));
  return parts.filter(Boolean);
}

function parseListValue(raw) {
  if (Array.isArray(raw)) {
    return raw.map((item) => stripQuotes(String(item))).filter(Boolean);
  }
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => stripQuotes(String(item))).filter(Boolean);
      }
    } catch {
      // Fall back to brace-aware splitter for unquoted YAML flow sequences.
    }
    return splitListRespectingBraces(trimmed.slice(1, -1));
  }
  return splitListRespectingBraces(trimmed);
}

function parseBoolField(raw, fallback = false) {
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return fallback;
  const lowered = raw.trim().toLowerCase();
  if (lowered === "true" || lowered === "yes" || lowered === "1") return true;
  if (lowered === "false" || lowered === "no" || lowered === "0") return false;
  return fallback;
}

export function parseSkillMarkdown(content, fallbackName) {
  const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return {
      frontmatter: {
        name: fallbackName,
        description: "",
        when_to_use: "",
        paths: [],
        triggers: [],
        mcp_servers: [],
        mode: "auto",
        guard: false,
        priority: 0,
      },
      body: normalized.trim(),
    };
  }
  const endMarker = normalized.indexOf("\n---", 4);
  if (endMarker < 0) {
    return {
      frontmatter: {
        name: fallbackName,
        description: "",
        when_to_use: "",
        paths: [],
        triggers: [],
        mcp_servers: [],
        mode: "auto",
        guard: false,
        priority: 0,
      },
      body: normalized.trim(),
    };
  }
  const rawBlock = normalized.slice(4, endMarker);
  let bodyStart = endMarker + 4;
  if (normalized[bodyStart] === "\n") bodyStart += 1;
  const body = normalized.slice(bodyStart).trim();

  const lines = rawBlock.split("\n");
  const fields = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) {
      i += 1;
      continue;
    }
    const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!keyMatch) {
      i += 1;
      continue;
    }
    const key = keyMatch[1];
    const rest = keyMatch[2].trim();

    if (rest === ">" || rest === "|" || rest === ">-" || rest === "|-") {
      const folded = rest.startsWith(">");
      const blockLines = [];
      i += 1;
      while (i < lines.length && (/^\s+/.test(lines[i]) || lines[i].trim() === "")) {
        blockLines.push(lines[i].replace(/^\s{1,4}/, ""));
        i += 1;
      }
      fields[key] = (folded ? blockLines.join(" ").replace(/\s+/g, " ") : blockLines.join("\n")).trim();
      continue;
    }

    if (rest === "") {
      const listItems = [];
      let j = i + 1;
      while (j < lines.length) {
        const sub = lines[j];
        if (!sub.trim()) {
          j += 1;
          continue;
        }
        const itemMatch = sub.match(/^\s*-\s+(.*)$/);
        if (itemMatch) {
          listItems.push(stripQuotes(itemMatch[1]));
          j += 1;
          continue;
        }
        if (/^\s+/.test(sub)) {
          j += 1;
          continue;
        }
        break;
      }
      fields[key] = listItems.length > 0 ? listItems : "";
      i = j;
      continue;
    }

    fields[key] = stripQuotes(rest);
    i += 1;
  }

  const disableModelInvocation = parseBoolField(fields["disable-model-invocation"], false);
  let mode = "auto";
  if (typeof fields.mode === "string" && ["auto", "path-only", "manual"].includes(fields.mode.trim())) {
    mode = fields.mode.trim();
  } else if (disableModelInvocation) {
    mode = "manual";
  }

  return {
    frontmatter: {
      name: typeof fields.name === "string" && fields.name.trim() ? fields.name.trim() : fallbackName,
      description: typeof fields.description === "string" ? fields.description.trim() : "",
      when_to_use: typeof fields.when_to_use === "string" ? fields.when_to_use.trim() : "",
      paths: parseListValue(fields.paths),
      triggers: parseListValue(fields.triggers),
      mcp_servers: parseListValue(fields.mcp_servers),
      mode,
      guard: parseBoolField(fields.guard, false),
      priority: Number.isFinite(Number(fields.priority)) ? Number(fields.priority) : 0,
    },
    body,
  };
}

const IGNORED_SUBDIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", "dist", "build"]);

async function collectBundledFiles(skillDir, maxFiles = 24, maxDepth = 3) {
  const collected = [];
  async function walk(currentDir, relPrefix, depth) {
    if (depth > maxDepth || collected.length >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (collected.length >= maxFiles) break;
      if (entry.name.startsWith(".") || IGNORED_SUBDIRS.has(entry.name)) continue;
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (depth === 0 && entry.name.toLowerCase() === "skill.md") continue;
      if (entry.isDirectory()) {
        await walk(join(currentDir, entry.name), relPath, depth + 1);
      } else if (entry.isFile()) {
        collected.push(relPath);
      }
    }
  }
  await walk(skillDir, "", 0);
  const rank = (p) => {
    if (p.startsWith("references/")) return 0;
    if (p.startsWith("templates/")) return 1;
    if (p.startsWith("scripts/")) return 2;
    return 3;
  };
  return collected.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export async function readSkillFromDir(skillDir, scope, rootPath) {
  const skillFile = join(skillDir, "SKILL.md");
  if (!existsSync(skillFile)) return null;
  let info;
  try {
    info = await stat(skillFile);
  } catch {
    return null;
  }
  const raw = await readFile(skillFile, "utf8");
  const parsed = parseSkillMarkdown(raw, basename(skillDir));
  const fm = parsed.frontmatter;
  const searchSummary = [fm.description, fm.when_to_use].filter(Boolean).join(" — ").slice(0, 360);
  const referenceFiles = await collectBundledFiles(skillDir);

  return {
    id: fm.name,
    name: fm.name,
    description: fm.description,
    whenToUse: fm.when_to_use,
    searchSummary,
    paths: fm.paths,
    triggers: fm.triggers,
    mcpServers: fm.mcp_servers,
    mode: fm.mode,
    guard: fm.guard,
    priority: fm.priority,
    scope,
    rootPath,
    dir: resolve(skillDir),
    file: resolve(skillFile),
    mtimeMs: Math.round(info.mtimeMs),
    bodyBytes: Buffer.byteLength(parsed.body, "utf8"),
    references: referenceFiles,
  };
}

export async function scanSkillsDirectory(dirPath, scope) {
  if (!dirPath || !existsSync(dirPath)) return [];
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const childPath = join(dirPath, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = (await stat(childPath)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    const record = await readSkillFromDir(childPath, scope, resolve(dirPath));
    if (record) found.push(record);
  }
  return found;
}

async function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse((await readFile(filePath, "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

async function loadMcpServerConfigs(config) {
  const servers = new Map();
  const configPaths = [join(config.home, ".gemini", "config", "mcp_config.json")];
  for (const wp of config.workspacePaths || []) {
    configPaths.push(join(wp, ".agents", "mcp_config.json"));
  }
  for (const cfgPath of configPaths) {
    const parsed = await readJsonSafe(cfgPath);
    const map = parsed?.mcpServers;
    if (!map || typeof map !== "object") continue;
    for (const [name, entry] of Object.entries(map)) {
      if (!entry || typeof entry !== "object") continue;
      const eagerTools = new Set();
      if (entry.tools && typeof entry.tools === "object") {
        for (const [toolName, toolCfg] of Object.entries(entry.tools)) {
          if (toolCfg && toolCfg.eager === true) eagerTools.add(toolName);
        }
      }
      servers.set(name, {
        disabled: entry.disabled === true,
        eagerTools,
        enabledTools: Array.isArray(entry.enabledTools) ? new Set(entry.enabledTools) : null,
        disabledTools: Array.isArray(entry.disabledTools) ? new Set(entry.disabledTools) : new Set(),
      });
    }
  }
  return servers;
}

export async function discoverMcpToolsIndex(config) {
  const serverConfigs = await loadMcpServerConfigs(config);
  const customHints = (await readJsonSafe(config.mcpHintsPath)) || {};
  const mcpDir = join(config.appDataDir, "mcp");

  const tools = [];
  const serverSummaries = new Map();

  const isSelfServer = (name) =>
    name === "skill-funnel" || name.startsWith("skill-funnel_") || name.endsWith("_skill-funnel");

  // 1. Scan real cached tool schemas under <appDataDir>/mcp/<serverName>/*.json
  if (existsSync(mcpDir)) {
    let serverDirs = [];
    try {
      serverDirs = await readdir(mcpDir, { withFileTypes: true });
    } catch {
      serverDirs = [];
    }
    for (const dirEntry of serverDirs) {
      if (!dirEntry.isDirectory() || dirEntry.name.startsWith(".")) continue;
      const serverName = dirEntry.name;
      if (isSelfServer(serverName)) continue;
      const srvCfg = serverConfigs.get(serverName);
      if (srvCfg?.disabled) continue;

      const serverPath = join(mcpDir, serverName);
      let serverInstructions = "";
      const instructionsPath = join(serverPath, "instructions.md");
      if (existsSync(instructionsPath)) {
        try {
          serverInstructions = (await readFile(instructionsPath, "utf8")).replace(/\s+/g, " ").trim().slice(0, 260);
        } catch {
          serverInstructions = "";
        }
      }

      const customMeta = customHints[serverName] || DEFAULT_MCP_HINTS[serverName] || {};
      const customKeywords = Array.isArray(customMeta.keywords) ? customMeta.keywords : [];

      let files = [];
      try {
        files = await readdir(serverPath, { withFileTypes: true });
      } catch {
        files = [];
      }

      let lazyToolCount = 0;
      for (const fileEntry of files) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith(".json")) continue;
        const schemaPath = join(serverPath, fileEntry.name);
        const schema = await readJsonSafe(schemaPath);
        if (!schema || typeof schema !== "object") continue;
        const toolName = String(schema.name || fileEntry.name.slice(0, -5)).trim();
        if (!toolName) continue;
        if (srvCfg?.eagerTools?.has(toolName)) continue;
        if (srvCfg?.disabledTools?.has(toolName)) continue;
        if (srvCfg?.enabledTools && !srvCfg.enabledTools.has(toolName)) continue;

        const props = schema.parameters?.properties && typeof schema.parameters.properties === "object"
          ? schema.parameters.properties
          : {};
        const requiredParams = Array.isArray(schema.parameters?.required)
          ? schema.parameters.required.map(String)
          : [];
        const paramNames = Object.keys(props).slice(0, 10);
        const description = String(schema.description || "").replace(/\s+/g, " ").trim().slice(0, 240);

        tools.push({
          id: `${serverName}/${toolName}`,
          serverName,
          toolName,
          description,
          serverDescription: String(customMeta.description || serverInstructions || "").slice(0, 200),
          keywords: customKeywords,
          requiredParams,
          paramNames,
          schemaPath: resolve(schemaPath),
          hasSchema: true,
        });
        lazyToolCount += 1;
      }

      if (lazyToolCount > 0) {
        serverSummaries.set(serverName, {
          serverName,
          toolCount: lazyToolCount,
          hasCachedSchemas: true,
          description: String(customMeta.description || serverInstructions || `Lazy MCP server "${serverName}"`).slice(0, 200),
        });
      }
    }
  }

  // 2. Fallback server-level entries for enabled MCP servers whose schemas haven't cached yet (e.g. remote/disconnected).
  for (const [serverName, srvCfg] of serverConfigs.entries()) {
    if (srvCfg.disabled || isSelfServer(serverName) || serverSummaries.has(serverName)) continue;
    const customMeta = customHints[serverName] || DEFAULT_MCP_HINTS[serverName];
    if (!customMeta) continue;
    const keywords = Array.isArray(customMeta.keywords) ? customMeta.keywords : [serverName];
    tools.push({
      id: `${serverName}/*`,
      serverName,
      toolName: "*",
      description: String(customMeta.description || `Lazy MCP server "${serverName}".`),
      serverDescription: String(customMeta.description || ""),
      keywords,
      requiredParams: [],
      paramNames: [],
      schemaPath: join(mcpDir, serverName),
      hasSchema: false,
    });
    serverSummaries.set(serverName, {
      serverName,
      toolCount: 0,
      hasCachedSchemas: false,
      description: String(customMeta.description || `Lazy MCP server "${serverName}"`),
    });
  }

  return {
    mcpDir,
    servers: [...serverSummaries.values()].sort((a, b) => a.serverName.localeCompare(b.serverName)),
    tools,
  };
}

export async function buildIndex(config) {
  const byId = new Map();
  const rootStats = [];
  for (const root of config.roots) {
    const items = await scanSkillsDirectory(root.path, root.scope);
    rootStats.push({ scope: root.scope, path: root.path, count: items.length });
    for (const item of items) {
      if (!byId.has(item.id)) {
        byId.set(item.id, item);
      }
    }
  }
  const skills = [...byId.values()].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  const mcpIndex = config.enableMcpHints
    ? await discoverMcpToolsIndex(config)
    : { mcpDir: join(config.appDataDir, "mcp"), servers: [], tools: [] };
  return {
    version: 2,
    builtAt: new Date().toISOString(),
    projectDir: config.projectDir,
    workspaceKey: (config.workspacePaths || []).join("|"),
    roots: rootStats,
    skills,
    mcpIndex,
  };
}

export async function loadOrRefreshIndex(config, maxAgeMs = 15000) {
  const cachePath = join(config.dataDir, "index-cache.json");
  const expectedWorkspaceKey = (config.workspacePaths || []).join("|");
  if (existsSync(cachePath)) {
    try {
      const info = await stat(cachePath);
      if (Date.now() - info.mtimeMs <= maxAgeMs) {
        const cached = JSON.parse(await readFile(cachePath, "utf8"));
        if (
          cached &&
          cached.version === 2 &&
          cached.workspaceKey === expectedWorkspaceKey &&
          Array.isArray(cached.skills)
        ) {
          return cached;
        }
      }
    } catch {
      // Rebuild cache below.
    }
  }
  const fresh = await buildIndex(config);
  try {
    await mkdir(dirname(cachePath), { recursive: true });
    await writeFile(cachePath, JSON.stringify(fresh, null, 2), "utf8");
  } catch {
    // Cache persistence is best-effort.
  }
  return fresh;
}

export async function loadSkillBody(skillRecord) {
  const raw = await readFile(skillRecord.file, "utf8");
  return parseSkillMarkdown(raw, skillRecord.name).body;
}
