import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const fileConfigCache = new Map();

function readKeyFromEnvFile(filePath, varName) {
  if (!filePath || !existsSync(filePath)) return "";
  try {
    const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const cleaned = line.startsWith("export ") ? line.slice(7).trim() : line;
      const eq = cleaned.indexOf("=");
      if (eq <= 0) continue;
      const key = cleaned.slice(0, eq).trim();
      if (key !== varName) continue;
      let val = cleaned.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      }
      return val.trim();
    }
  } catch {
    return "";
  }
  return "";
}

function readJsonConfigCached(filePath) {
  if (!filePath || !existsSync(filePath)) return {};
  try {
    const mtimeMs = statSync(filePath).mtimeMs;
    const cached = fileConfigCache.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs) return cached.data;
    const parsed = JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    const data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    fileConfigCache.set(filePath, { mtimeMs, data });
    return data;
  } catch {
    return {};
  }
}

function parseNumber(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function parseBoolean(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw === "boolean") return raw;
  const lowered = String(raw).trim().toLowerCase();
  if (lowered === "true" || lowered === "1" || lowered === "yes") return true;
  if (lowered === "false" || lowered === "0" || lowered === "no") return false;
  return fallback;
}

function expandHome(rawPath, home) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(home, trimmed.slice(2));
  }
  return resolve(trimmed);
}

function parseExtraDirs(raw, home) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(",");
  return items
    .map((item) => expandHome(item, home))
    .filter(Boolean);
}

export function resolvePluginDataDir(env = process.env) {
  const home = homedir();
  const fromEnv = env.PLUGIN_DATA || env.SKILL_FUNNEL_DATA_DIR;
  if (fromEnv && fromEnv.trim()) return expandHome(fromEnv, home);
  return join(home, ".gemini", "antigravity-cli", "plugin_data", "skill-funnel");
}

export function resolveAppDataDir({ env = process.env, dataDir = "", artifactDirectoryPath = "" } = {}) {
  const home = homedir();
  if (env.SKILL_FUNNEL_APP_DATA_DIR && env.SKILL_FUNNEL_APP_DATA_DIR.trim()) {
    return expandHome(env.SKILL_FUNNEL_APP_DATA_DIR, home);
  }
  if (artifactDirectoryPath) {
    const resolvedArtifact = resolve(artifactDirectoryPath);
    const parent = dirname(resolvedArtifact);
    if (basename(parent) === "brain") {
      return dirname(parent);
    }
  }
  if (dataDir) {
    const resolvedData = resolve(dataDir);
    const parent = dirname(resolvedData);
    if (basename(parent) === "plugin_data") {
      return dirname(parent);
    }
  }
  return join(home, ".gemini", "antigravity-cli");
}

function normalizeWorkspacePaths(workspacePaths, cwd) {
  const seen = new Set();
  const out = [];
  const push = (p) => {
    if (typeof p !== "string" || !p.trim()) return;
    const resolved = resolve(p.trim());
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  };
  if (Array.isArray(workspacePaths)) {
    for (const wp of workspacePaths) push(wp);
  }
  push(cwd);
  return out;
}

export function loadConfig(env = process.env, runtime = {}) {
  const home = homedir();
  const configFilePath = env.SKILL_FUNNEL_CONFIG_FILE
    ? expandHome(env.SKILL_FUNNEL_CONFIG_FILE, home)
    : join(home, ".gemini", "config", "skill-funnel.json");
  const fileCfg = readJsonConfigCached(configFilePath);

  const pick = (envKey, cfgKey, fallback) => {
    const envVal = env[envKey];
    if (envVal !== undefined && envVal !== "") return envVal;
    if (fileCfg[cfgKey] !== undefined && fileCfg[cfgKey] !== "") return fileCfg[cfgKey];
    return fallback;
  };

  const providerRaw = String(pick("SKILL_FUNNEL_RERANK_PROVIDER", "rerankProvider", "jev")).trim().toLowerCase();
  const rerankProvider = ["jev", "openai-compatible", "none"].includes(providerRaw) ? providerRaw : "jev";

  const workspacePaths = normalizeWorkspacePaths(
    runtime.workspacePaths,
    runtime.cwd || runtime.projectDir || env.SKILL_FUNNEL_PROJECT_DIR || "",
  );
  const projectDir = workspacePaths[0] || "";
  const dataDir = resolvePluginDataDir(env);
  const appDataDir = resolveAppDataDir({
    env,
    dataDir,
    artifactDirectoryPath: runtime.artifactDirectoryPath || "",
  });

  const scanAgentsSkills = parseBoolean(pick("SKILL_FUNNEL_SCAN_AGENTS_SKILLS", "scanAgentsSkills", true), true);
  const extraDirs = parseExtraDirs(pick("SKILL_FUNNEL_EXTRA_SKILL_DIRS", "extraSkillDirs", ""), home);

  const roots = [];
  const addedRootPaths = new Set();
  const addRoot = (scope, dirPath) => {
    if (!dirPath) return;
    const resolved = resolve(dirPath);
    if (addedRootPaths.has(resolved)) return;
    addedRootPaths.add(resolved);
    roots.push({ scope, path: resolved });
  };

  for (const wp of workspacePaths) {
    addRoot("project", join(wp, ".agents", "lazy-skills"));
    addRoot("project-legacy", join(wp, ".zcode", "lazy-skills"));
  }
  addRoot("user-lazy", join(home, ".gemini", "lazy-skills"));
  if (scanAgentsSkills) {
    addRoot("user-agents", join(home, ".agents", "skills"));
  }
  for (const dir of extraDirs) {
    addRoot("extra", dir);
  }

  const primaryEnvFile = join(home, ".gemini", "config", "skill-funnel.env");
  const fallbackEnvFile = join(home, ".zcode", "skill-funnel.env");
  const typesafeApiKey = String(
    env.SKILL_FUNNEL_TYPESAFE_API_KEY ||
      env.TYPESAFE_API_KEY ||
      fileCfg.typesafeApiKey ||
      readKeyFromEnvFile(primaryEnvFile, "TYPESAFE_API_KEY") ||
      readKeyFromEnvFile(fallbackEnvFile, "TYPESAFE_API_KEY") ||
      "",
  ).trim();

  const mcpHintsPath = pick("SKILL_FUNNEL_MCP_HINTS_FILE", "mcpHintsFile", "")
    ? expandHome(pick("SKILL_FUNNEL_MCP_HINTS_FILE", "mcpHintsFile", ""), home)
    : join(home, ".gemini", "lazy-skills", "mcp-hints.json");

  return {
    home,
    configFilePath,
    projectDir,
    workspacePaths,
    dataDir,
    appDataDir,
    roots,
    mcpHintsPath,
    rerankProvider,
    typesafeApiKey,
    typesafeBaseUrl: String(pick("TYPESAFE_BASE_URL", "typesafeBaseUrl", "https://api.typesafe.ai")).trim(),
    jevModel: String(pick("JEV_MCP_MODEL", "jevModel", "jev-latest")).trim(),
    localLlmBaseUrl: String(pick("SKILL_FUNNEL_LOCAL_LLM_BASE_URL", "localLlmBaseUrl", "")).trim(),
    localLlmApiKey: String(pick("SKILL_FUNNEL_LOCAL_LLM_API_KEY", "localLlmApiKey", "")).trim(),
    localLlmModel: String(pick("SKILL_FUNNEL_LOCAL_LLM_MODEL", "localLlmModel", "")).trim(),
    rerankTimeoutMs: parseNumber(pick("SKILL_FUNNEL_RERANK_TIMEOUT_MS", "rerankTimeoutMs", 6500), 6500, 300, 15000),
    autoInjectThreshold: parseNumber(pick("SKILL_FUNNEL_AUTO_INJECT_THRESHOLD", "autoInjectThreshold", 0.55), 0.55, 0.1, 0.99),
    hintThreshold: parseNumber(pick("SKILL_FUNNEL_HINT_THRESHOLD", "hintThreshold", 0.35), 0.35, 0.05, 0.95),
    minExistsProb: parseNumber(pick("SKILL_FUNNEL_MIN_EXISTS_PROB", "minExistsProb", 0.55), 0.55, 0.05, 0.99),
    hintExistsMinProb: parseNumber(pick("SKILL_FUNNEL_HINT_EXISTS_MIN_PROB", "hintExistsMinProb", 0.50), 0.50, 0.05, 0.95),
    hintBestMinProb: parseNumber(pick("SKILL_FUNNEL_HINT_BEST_MIN_PROB", "hintBestMinProb", 0.14), 0.14, 0.05, 0.90),
    bm25FallbackMinScore: parseNumber(pick("SKILL_FUNNEL_BM25_FALLBACK_MIN_SCORE", "bm25FallbackMinScore", 5.0), 5.0, 0.5, 30.0),
    mcpHintMinScore: parseNumber(pick("SKILL_FUNNEL_MCP_HINT_MIN_SCORE", "mcpHintMinScore", 6.0), 6.0, 1.0, 30.0),
    enableMcpHints: parseBoolean(pick("SKILL_FUNNEL_ENABLE_MCP_HINTS", "enableMcpHints", true), true),
    enableWriteGuard: parseBoolean(pick("SKILL_FUNNEL_ENABLE_WRITE_GUARD", "enableWriteGuard", true), true),
    // agy 1.5.28 ScrubInternalFields panics on non-empty systemMessage.metadata map<string, string>;
    // keep disabled by default until upstream fixes proto_utils.go:34, configurable via skill-funnel.json.
    enableUserMarkdown: parseBoolean(pick("SKILL_FUNNEL_ENABLE_USER_MARKDOWN", "enableUserMarkdown", false), false),
    enableStatusline: parseBoolean(pick("SKILL_FUNNEL_ENABLE_STATUSLINE", "enableStatusline", true), true),
    statuslineMaxActive: Math.floor(parseNumber(pick("SKILL_FUNNEL_STATUSLINE_MAX_ACTIVE", "statuslineMaxActive", 4), 4, 1, 12)),
    statuslineMaxHints: Math.floor(parseNumber(pick("SKILL_FUNNEL_STATUSLINE_MAX_HINTS", "statuslineMaxHints", 2), 2, 0, 8)),
    maxInjectBytes: Math.floor(parseNumber(pick("SKILL_FUNNEL_MAX_INJECT_BYTES", "maxInjectBytes", 28 * 1024), 28 * 1024, 4 * 1024, 64 * 1024)),
    maxSingleBodyBytes: Math.floor(parseNumber(pick("SKILL_FUNNEL_MAX_SINGLE_BODY_BYTES", "maxSingleBodyBytes", 16 * 1024), 16 * 1024, 2 * 1024, 48 * 1024)),
    maxHighConfidenceBodyBytes: Math.floor(
      parseNumber(pick("SKILL_FUNNEL_MAX_HIGH_CONFIDENCE_BODY_BYTES", "maxHighConfidenceBodyBytes", 24 * 1024), 24 * 1024, 4 * 1024, 48 * 1024),
    ),
    highConfidenceBodyMinScore: parseNumber(pick("SKILL_FUNNEL_HIGH_CONFIDENCE_BODY_MIN_SCORE", "highConfidenceBodyMinScore", 0.80), 0.80, 0.40, 0.99),
    maxAutoBodiesPerTurn: 2,
    maxHintsPerTurn: 4,
    maxMcpHintsPerTurn: 3,
    candidateLimit: 80,
  };
}
