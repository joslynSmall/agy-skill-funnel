import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { scanSkillsDirectory } from "./indexer.mjs";

const MAX_BRACE_EXPANSIONS = 256;

function expandBraces(pattern) {
  const queue = [pattern];
  const results = [];
  while (queue.length > 0 && results.length < MAX_BRACE_EXPANSIONS) {
    const current = queue.shift();
    const match = current.match(/\{([^{}]+)\}/);
    if (!match) {
      results.push(current);
      continue;
    }
    const options = match[1].split(",");
    if (options.length <= 1) {
      results.push(current);
      continue;
    }
    const prefix = current.slice(0, match.index);
    const suffix = current.slice(match.index + match[0].length);
    for (const option of options) {
      if (queue.length + results.length >= MAX_BRACE_EXPANSIONS) break;
      queue.push(`${prefix}${option}${suffix}`);
    }
  }
  return results.length > 0 ? results : [pattern];
}

function globToRegex(singlePattern) {
  let pat = singlePattern.replace(/\\/g, "/").trim();
  if (!pat) return null;
  let anchoredRoot = false;
  if (pat.startsWith("/")) {
    anchoredRoot = true;
    pat = pat.slice(1);
  }
  const hasSlash = pat.includes("/");
  let regexStr = "";
  for (let i = 0; i < pat.length; i += 1) {
    const ch = pat[i];
    if (ch === "\\" && i + 1 < pat.length) {
      regexStr += `\\${pat[i + 1]}`;
      i += 1;
      continue;
    }
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        if (pat[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 2;
        } else {
          regexStr += ".*";
          i += 1;
        }
      } else {
        regexStr += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      regexStr += "[^/]";
      continue;
    }
    if (ch === "[") {
      const end = pat.indexOf("]", i + 1);
      if (end > i + 1) {
        regexStr += pat.slice(i, end + 1);
        i = end;
        continue;
      }
      regexStr += "\\[";
      continue;
    }
    if (".+^$(){}|".includes(ch)) {
      regexStr += `\\${ch}`;
      continue;
    }
    regexStr += ch;
  }

  const prefix = anchoredRoot || hasSlash ? "^" : "^(?:.*/)?";
  try {
    return new RegExp(`${prefix}${regexStr}$`, process.platform === "win32" ? "i" : "");
  } catch {
    return null;
  }
}

export function matchesAnyPathPattern(relPath, patterns) {
  if (!relPath || !Array.isArray(patterns) || patterns.length === 0) return false;
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  for (const rawPattern of patterns) {
    for (const expanded of expandBraces(rawPattern)) {
      const regex = globToRegex(expanded);
      if (regex && regex.test(normalized)) return true;
    }
  }
  return false;
}

export function extractTargetPath(toolArgs) {
  if (!toolArgs || typeof toolArgs !== "object") return "";
  for (const key of ["Path", "path", "file_path", "filePath", "target_file", "targetFile"]) {
    const candidate = toolArgs[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return "";
}

export function extractPathsFromPrompt(prompt, limit = 6) {
  if (typeof prompt !== "string" || !prompt.trim()) return [];
  const stripped = prompt.replace(/```[\s\S]*?```/g, " ");
  const found = [];
  const seen = new Set();

  const tryAdd = (raw) => {
    if (found.length >= limit) return;
    let candidate = String(raw || "")
      .trim()
      .replace(/^['"`(\[<]+|['"`)\]>.,;:!?]+$/g, "");
    if (!candidate || candidate.length < 3 || candidate.length > 220) return;
    if (/^(?:https?|ftp|file|mailto|antigravity):\/\//i.test(candidate)) return;
    if (candidate.startsWith("@skill:") || candidate.startsWith("#") || candidate.startsWith("--")) return;
    // Require either a path separator or a dotted file extension (avoid bare words or version numbers like v1.2).
    const hasSep = candidate.includes("/") || candidate.includes("\\");
    const hasExt = /\.[a-zA-Z][a-zA-Z0-9]{0,7}$/.test(candidate);
    if (!hasSep && !hasExt) return;
    if (!hasSep && /^v?\d+\.\d+/i.test(candidate)) return;
    // Skip slash commands like /skill-status or /plan (single leading slash, no second slash, no extension).
    if (/^\/[a-z0-9_-]+$/i.test(candidate)) return;
    const normalized = candidate.replace(/\\/g, "/");
    if (!seen.has(normalized)) {
      seen.add(normalized);
      found.push(candidate);
    }
  };

  // 1. Backtick-quoted path tokens first (highest signal).
  for (const m of stripped.matchAll(/`([^`\s]{3,220})`/g)) {
    tryAdd(m[1]);
  }
  // 2. Bare relative or absolute file paths with directory separator and extension.
  for (const m of stripped.matchAll(/(?:^|[\s"'(\[，。：；])((?:\.{0,2}\/|[A-Za-z]:\\)?[A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._-]+)+\.[A-Za-z][A-Za-z0-9]{0,7})(?=$|[\s"')\].,;:!?，。：；])/g)) {
    tryAdd(m[1]);
  }
  // 3. Bare filenames with common config/code extensions (e.g. nginx.conf, Dockerfile.prod).
  for (const m of stripped.matchAll(/(?:^|[\s"'(\[，。：；])([A-Za-z0-9._-]+\.(?:conf|yaml|yml|json|toml|sql|tf|tfvars|sh|py|ts|tsx|js|jsx|mjs|cjs|go|rs|java|md))(?=$|[\s"')\].,;:!?，。：；])/gi)) {
    tryAdd(m[1]);
  }

  return found;
}

function resolveWorkspaceOwner(targetPath, workspacePaths) {
  const roots = Array.isArray(workspacePaths)
    ? workspacePaths.filter(Boolean).map((p) => resolve(p))
    : workspacePaths
      ? [resolve(workspacePaths)]
      : [];

  if (isAbsolute(targetPath)) {
    const absTarget = resolve(targetPath);
    for (const root of roots) {
      const rel = relative(root, absTarget).replace(/\\/g, "/");
      if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
        return { projectDir: root, resolvedTarget: absTarget, relPath: rel, insideWorkspace: true };
      }
    }
    return { projectDir: roots[0] || "", resolvedTarget: absTarget, relPath: absTarget.replace(/\\/g, "/"), insideWorkspace: false };
  }

  // Relative path: prefer the first workspace where the file or its parent directory exists.
  for (const root of roots) {
    const absTarget = resolve(root, targetPath);
    const rel = relative(root, absTarget).replace(/\\/g, "/");
    if (rel.startsWith("..")) continue;
    if (existsSync(absTarget) || existsSync(dirname(absTarget))) {
      return { projectDir: root, resolvedTarget: absTarget, relPath: rel, insideWorkspace: true };
    }
  }

  const primaryRoot = roots[0] || "";
  const absTarget = primaryRoot ? resolve(primaryRoot, targetPath) : resolve(targetPath);
  const rel = primaryRoot ? relative(primaryRoot, absTarget).replace(/\\/g, "/") : targetPath.replace(/\\/g, "/");
  return {
    projectDir: primaryRoot,
    resolvedTarget: absTarget,
    relPath: rel,
    insideWorkspace: Boolean(primaryRoot && !rel.startsWith("..")),
  };
}

export async function matchL1PathAndSubdirSkills(targetPath, workspacePaths, indexedSkills, reasonPrefix = "L1") {
  if (!targetPath) return { matched: [], subdirDiscovered: [], relPath: "" };

  const { projectDir, resolvedTarget, relPath, insideWorkspace } = resolveWorkspaceOwner(targetPath, workspacePaths);
  const matched = [];
  const seen = new Set();

  // 1. Match path-scoped skills from indexed catalog.
  if (!relPath.startsWith("..")) {
    for (const skill of indexedSkills) {
      if (skill.mode === "manual") continue;
      if (!skill.paths || skill.paths.length === 0) continue;
      if (matchesAnyPathPattern(relPath, skill.paths)) {
        matched.push({ skill, reason: `${reasonPrefix}:paths(${relPath})` });
        seen.add(skill.id);
      }
    }
  }

  // 2. Monorepo lazy subdirectory discovery: walk up from file dir to workspace root (excluding root itself).
  const subdirDiscovered = [];
  if (projectDir && insideWorkspace) {
    const resolvedRoot = resolve(projectDir);
    let cursor = dirname(resolvedTarget);
    let depth = 0;
    while (cursor && cursor !== resolvedRoot && depth < 12) {
      const relFromRoot = relative(resolvedRoot, cursor);
      if (!relFromRoot || relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) break;

      for (const lazyRel of [join(".agents", "lazy-skills"), join(".zcode", "lazy-skills")]) {
        const lazyDir = join(cursor, lazyRel);
        if (!existsSync(lazyDir)) continue;
        const subdirSkills = await scanSkillsDirectory(lazyDir, `subdir:${relFromRoot.replace(/\\/g, "/")}`);
        for (const skill of subdirSkills) {
          if (skill.mode === "manual" || seen.has(skill.id)) continue;
          if (skill.paths && skill.paths.length > 0) {
            const subRel = relative(cursor, resolvedTarget).replace(/\\/g, "/");
            if (!matchesAnyPathPattern(subRel, skill.paths)) continue;
          }
          subdirDiscovered.push(skill);
          matched.push({ skill, reason: `${reasonPrefix}:subdir(${relFromRoot.replace(/\\/g, "/")})` });
          seen.add(skill.id);
        }
      }

      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
      depth += 1;
    }
  }

  matched.sort((a, b) => b.skill.priority - a.skill.priority || a.skill.id.localeCompare(b.skill.id));
  return { matched, subdirDiscovered, relPath };
}

function compileTriggerRegex(rawPattern) {
  let pattern = rawPattern.trim();
  if (!pattern) return null;
  let flags = "u";
  if (pattern.startsWith("(?i)")) {
    flags = "iu";
    pattern = pattern.slice(4);
  }
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

export function matchL2ExplicitOrTrigger(prompt, indexedSkills) {
  if (typeof prompt !== "string" || !prompt.trim()) return [];
  const hits = [];
  const seen = new Set();
  const byLowerId = new Map(indexedSkills.map((skill) => [skill.id.toLowerCase(), skill]));

  // Explicit @skill:<name> or #<name> mention (allows manual-mode skills too).
  for (const match of prompt.matchAll(/(?:@skill:|#)([a-z0-9][a-z0-9._-]{1,63})/giu)) {
    const key = match[1].toLowerCase();
    const skill = byLowerId.get(key);
    if (skill && !seen.has(skill.id)) {
      hits.push({ skill, reason: `L2:explicit(${match[0]})`, explicit: true });
      seen.add(skill.id);
    }
  }
  if (hits.length > 0) return hits;

  // Deterministic trigger regexes on auto skills.
  for (const skill of indexedSkills) {
    if (skill.mode !== "auto" || !skill.triggers || skill.triggers.length === 0) continue;
    for (const rawTrigger of skill.triggers) {
      const regex = compileTriggerRegex(rawTrigger);
      if (regex && regex.test(prompt)) {
        hits.push({ skill, reason: `L2:trigger(${rawTrigger})`, explicit: false });
        seen.add(skill.id);
        break;
      }
    }
  }
  hits.sort((a, b) => b.skill.priority - a.skill.priority || a.skill.id.localeCompare(b.skill.id));
  return hits;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "when", "use", "used", "using",
  "into", "your", "you", "are", "was", "were", "have", "has", "not", "can", "will",
  "一个", "这个", "那个", "这种", "那种", "帮我", "帮忙", "一下", "什么", "怎么", "为什么",
  "可以", "需要", "使用", "进行", "开始", "执行", "现在", "刚才", "当前", "已经", "如果",
  "然后", "没有", "不是", "应该", "想要", "或者", "不限", "实际", "判断", "情况", "自动",
  "问题", "内容", "流程", "处理", "正常", "正确", "所以", "结果", "直接", "这里", "那里",
  "还有", "优化", "插件", "时候", "因为", "但是", "就是", "还是", "不要", "不能",
]);

const NEGATIVE_CLAUSE_START_RE =
  /^(?:不用于|不适用于|不含|不包含|不负责|不写|不做|不直接|不调|不生成|不涉及|不处理|不在普通对话|仅在用户显式调用|do\s+not\s+use|don't\s+use|not\s+for|never\s+use|only\s+when\s+explicitly)/i;

const NEGATIVE_SUBCLAUSE_TAIL_RE =
  /[，,、]\s*(?:也?不用于|也?不适用于|也?不含|也?不包含|也?不负责|也?不写|也?不做|也?不直接|也?不调|也?不生成|也?不在普通对话|仅在用户显式调用|do\s+not\s+use|not\s+for).*$/i;

// Strip explicit negative/exclusion scope clauses for lexical BM25 indexing only.
// Full original descriptions are preserved for L3 semantic reranking and user display.
export function stripNegativeScopeClauses(text) {
  if (typeof text !== "string" || !text.trim()) return "";
  const clauses = text.split(/([。；;！？!\n]+|(?<=\.)\s+)/);
  const kept = [];
  for (let i = 0; i < clauses.length; i += 2) {
    let clause = (clauses[i] || "").trim();
    const sep = clauses[i + 1] || "";
    if (!clause) continue;
    if (NEGATIVE_CLAUSE_START_RE.test(clause)) continue;
    clause = clause.replace(NEGATIVE_SUBCLAUSE_TAIL_RE, "").trim();
    if (clause) kept.push(`${clause}${sep}`);
  }
  return kept.join(" ").trim();
}

function tokenizeWithMeta(text) {
  if (typeof text !== "string" || !text.trim()) return [];
  const lowered = text.toLowerCase();
  const out = [];

  for (const match of lowered.matchAll(/[a-z0-9][a-z0-9._-]{1,}/g)) {
    const word = match[0];
    if (!STOP_WORDS.has(word)) {
      out.push({ tok: word, kind: "ascii", start: match.index, end: match.index + word.length });
    }
    if (word.includes("-") || word.includes("_") || word.includes("/") || word.includes(".")) {
      let offset = match.index;
      for (const part of word.split(/[-_/.]+/)) {
        if (part.length >= 2 && !STOP_WORDS.has(part)) {
          out.push({ tok: part, kind: "ascii", start: offset, end: offset + part.length });
        }
        offset += part.length + 1;
      }
    }
  }

  for (const match of lowered.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0];
    const base = match.index;
    if (run.length === 1) {
      out.push({ tok: run, kind: "cjk", start: base, end: base + 1 });
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const bg = run.slice(i, i + 2);
      if (!STOP_WORDS.has(bg)) {
        out.push({ tok: bg, kind: "cjk", start: base + i, end: base + i + 2 });
      }
    }
    if (run.length <= 4 && !STOP_WORDS.has(run)) {
      out.push({ tok: run, kind: "cjk", start: base, end: base + run.length });
    }
  }

  return out;
}

export function tokenize(text) {
  return tokenizeWithMeta(text).map((item) => item.tok);
}

export function rankByBm25(query, documents, getDocText, limit = 8) {
  const queryItems = tokenizeWithMeta(query);
  if (queryItems.length === 0 || documents.length === 0) return [];

  // Keep only the first occurrence span per unique query token so repeated words cannot inflate scores.
  const queryMetaByTok = new Map();
  for (const item of queryItems) {
    if (!queryMetaByTok.has(item.tok)) {
      queryMetaByTok.set(item.tok, { kind: item.kind, start: item.start, end: item.end });
    }
  }

  const tokenizedDocs = documents.map((doc) => tokenize(getDocText(doc)));
  const docCount = documents.length;
  const avgLen = tokenizedDocs.reduce((sum, toks) => sum + toks.length, 0) / Math.max(1, docCount);

  const df = new Map();
  for (const toks of tokenizedDocs) {
    for (const uniqueTok of new Set(toks)) {
      df.set(uniqueTok, (df.get(uniqueTok) || 0) + 1);
    }
  }

  const k1 = 1.2;
  const b = 0.75;
  const loweredQuery = query.toLowerCase();
  const scored = [];

  for (let i = 0; i < docCount; i += 1) {
    const toks = tokenizedDocs[i];
    if (toks.length === 0) continue;
    const tf = new Map();
    for (const tok of toks) tf.set(tok, (tf.get(tok) || 0) + 1);

    let score = 0;
    let matchedTerms = 0;
    let asciiMatches = 0;
    const cjkHits = [];

    for (const [qTok, meta] of queryMetaByTok.entries()) {
      const freq = tf.get(qTok) || 0;
      if (freq === 0) continue;
      matchedTerms += 1;
      const docFreq = df.get(qTok) || 1;
      const idf = Math.log(1 + (docCount - docFreq + 0.5) / (docFreq + 0.5));
      const termScore = idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * toks.length) / Math.max(1, avgLen))));
      if (meta.kind === "ascii") {
        score += termScore;
        asciiMatches += 1;
      } else {
        cjkHits.push({ start: meta.start, end: meta.end, score: termScore });
      }
    }

    // Merge overlapping CJK 2-gram spans (e.g. "本项"+"项目" inside "本项目") so a single
    // 3-char phrase does not double-count BM25 score or impersonate 2 independent hits.
    cjkHits.sort((a, b) => a.start - b.start || a.end - b.end);
    const mergedCjk = [];
    for (const hit of cjkHits) {
      const last = mergedCjk[mergedCjk.length - 1];
      if (last && hit.start < last.end) {
        last.end = Math.max(last.end, hit.end);
        last.scores.push(hit.score);
      } else {
        mergedCjk.push({ start: hit.start, end: hit.end, scores: [hit.score] });
      }
    }

    let cjkIndependentUnits = 0;
    for (const grp of mergedCjk) {
      grp.scores.sort((a, b) => b - a);
      const overlapBonus = grp.scores.slice(1).reduce((sum, val) => sum + val * 0.2, 0);
      score += grp.scores[0] + overlapBonus;
      const spanLen = grp.end - grp.start;
      cjkIndependentUnits += spanLen >= 4 ? Math.floor(spanLen / 2) : 1;
    }

    const independentMatches = asciiMatches + cjkIndependentUnits;

    const docId = String(documents[i].id || "").toLowerCase();
    const exactIdMatch = Boolean(docId && docId.length >= 3 && loweredQuery.includes(docId));
    if (exactIdMatch) {
      score += 4.0;
    }

    if (score > 0) {
      scored.push({ doc: documents[i], score, matchedTerms, independentMatches, exactIdMatch });
    }
  }

  scored.sort((a, b) => b.score - a.score || (b.doc.priority || 0) - (a.doc.priority || 0));
  return scored.slice(0, limit);
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesKeyword(loweredQuery, rawTerm) {
  const term = String(rawTerm || "").trim().toLowerCase();
  if (!term) return false;
  // ASCII identifier/phrase: enforce token boundaries so "count" does not match "toolCount".
  if (/^[a-z0-9][a-z0-9._\-\s/]*[a-z0-9]$/i.test(term)) {
    const re = new RegExp(`(?:^|[^a-z0-9_])${escapeRegex(term)}(?:$|[^a-z0-9_])`, "i");
    return re.test(loweredQuery);
  }
  return loweredQuery.includes(term);
}

const SELF_TOOL_QUERY_RE = /\b(?:skill_status|skill_load|skill_search|mcp_hint_search|skill-funnel)\b/i;

// Generic intra-server tool intent rules (Stage 2 ONLY: never evaluated unless the server passed Stage 1).
const INTRA_SERVER_INTENT_RULES = [
  { queryRe: /(?:查询|搜索|查找|检索|查看|读取|获取|find|search|query|filter|lookup|get|read|list)/i, toolRe: /(?:^|_)(?:query|search|find|get|list|read|fetch)(?:$|_)/i, boost: 2.5 },
  { queryRe: /(?:查询|搜索|查找|检索|查看|读取|获取|find|search|query|filter|lookup|get|read|list)/i, toolRe: /(?:^|_)(?:insert|delete|remove|archive|restore|template|create|update|upsert|move|upload)(?:$|_)/i, boost: -2.5 },
  { queryRe: /(?:文档|页面|page|doc)/i, toolRe: /(?:^|_)(?:page|pages|doc|docs|item|catalog)(?:$|_)/i, boost: 2.2 },
  { queryRe: /(?:文档|页面|page|doc)/i, toolRe: /(?:kanban|archive|restore|delete|template|attachment)/i, boost: -2.5 },
  { queryRe: /(?:看板|任务|kanban|board|task)/i, toolRe: /(?:kanban|board|task)/i, boost: 3.0 },
  { queryRe: /(?:看板|任务|kanban|board|task)/i, toolRe: /(?:archive|restore|delete)/i, boost: -2.5 },
  { queryRe: /(?:聚合|统计|分组|aggregate|group|count)/i, toolRe: /(?:aggregate|count)/i, boost: 2.5 },
  { queryRe: /(?:新增|创建|写入|更新|修改|insert|create|upsert|update)/i, toolRe: /(?:insert|create|upsert|update)/i, boost: 2.2 },
  { queryRe: /(?:删除|移除|delete|remove)/i, toolRe: /(?:delete|remove)/i, boost: 2.2 },
  { queryRe: /(?:截图|screenshot)/i, toolRe: /(?:screenshot)/i, boost: 3.5 },
  { queryRe: /(?:控制台|console|报错|日志)/i, toolRe: /(?:console)/i, boost: 3.5 },
  { queryRe: /(?:网络|抓包|network|request)/i, toolRe: /(?:network)/i, boost: 3.0 },
];

const GENERIC_TOOL_NAMES = new Set([
  "query", "search", "update", "insert", "delete", "count", "list", "get", "read", "write", "create", "remove", "fetch", "status", "info", "check", "run",
]);

function getToolText(t) {
  return `${t.toolName} ${t.description} ${(t.requiredParams || []).join(" ")} ${(t.paramNames || []).slice(0, 5).join(" ")}`;
}

export function rankMcpTools(query, mcpTools, { minScore = 6.0, limit = 3 } = {}) {
  if (!query || !Array.isArray(mcpTools) || mcpTools.length === 0) return [];
  if (SELF_TOOL_QUERY_RE.test(query)) return [];
  const lowered = query.toLowerCase();

  // Group tools by server for strict two-stage routing:
  // Stage 1 (Server Domain Gate): prevent generic words ("页面", "memory", "控制台", "查询") from falsely activating unrelated servers.
  // Stage 2 (Intra-Server Tool Ranking): pick the best 1-2 tools strictly within qualified servers.
  const toolsByServer = new Map();
  for (const tool of mcpTools) {
    if (!toolsByServer.has(tool.serverName)) toolsByServer.set(tool.serverName, []);
    toolsByServer.get(tool.serverName).push(tool);
  }

  // Raw schema BM25 across all tools (used only as high-bar Stage 1 fallback for custom/unknown servers without explicit hits).
  const globalBm25 = rankByBm25(query, mcpTools, getToolText, Math.max(limit * 8, 32));
  const globalBm25ById = new Map(globalBm25.map((entry) => [entry.doc.id, entry]));

  const qualifiedServers = new Map();
  const directToolHits = new Set();

  for (const [serverName, srvTools] of toolsByServer.entries()) {
    let serverScore = 0;
    let domainHit = false;
    const srvLower = serverName.toLowerCase();

    // 1a. Explicit server name match (word-bounded).
    if (srvLower.length >= 3 && matchesKeyword(lowered, srvLower)) {
      serverScore += 5.0;
      domainHit = true;
    }

    // 1b. Explicit domain-specific server keyword match (from DEFAULT_MCP_HINTS / mcp-hints.json).
    const sampleKeywords = srvTools[0]?.keywords || [];
    let bestKwBonus = 0;
    for (const kw of sampleKeywords) {
      const k = String(kw || "").trim().toLowerCase();
      if (k.length >= 2 && matchesKeyword(lowered, k)) {
        bestKwBonus = Math.max(bestKwBonus, k.length >= 4 ? 4.5 : 3.5);
        domainHit = true;
      }
    }
    serverScore += bestKwBonus;

    // 1c. Explicit distinctive tool name match (skip overly generic single-word names like "query"/"search"/"update").
    for (const tool of srvTools) {
      const toolLower = tool.toolName.toLowerCase();
      if (
        toolLower !== "*" &&
        toolLower.length >= 5 &&
        !GENERIC_TOOL_NAMES.has(toolLower) &&
        matchesKeyword(lowered, toolLower)
      ) {
        serverScore = Math.max(serverScore, 6.0);
        domainHit = true;
        directToolHits.add(tool.id);
      }
    }

    // 1d. Strict fallback ONLY for unknown/custom MCP servers without curated domain keywords:
    // require >= 3 distinct matched schema terms AND strong raw BM25 (no intent-boost inflation).
    if (!domainHit && sampleKeywords.length === 0) {
      const strongSchemaThreshold = Math.max(minScore + 4.0, 10.0);
      let bestFallback = 0;
      for (const tool of srvTools) {
        const entry = globalBm25ById.get(tool.id);
        if (entry && entry.matchedTerms >= 3 && entry.score >= strongSchemaThreshold) {
          bestFallback = Math.max(bestFallback, entry.score);
        }
      }
      if (bestFallback > 0) {
        serverScore = bestFallback;
        domainHit = true;
      }
    }

    if (domainHit) {
      qualifiedServers.set(serverName, serverScore);
    }
  }

  if (qualifiedServers.size === 0) return [];

  // Stage 2: Rank tools ONLY inside qualified servers using intra-server BM25 + generic verb/noun intent affinity.
  const candidates = [];
  for (const [serverName, serverScore] of qualifiedServers.entries()) {
    const srvTools = toolsByServer.get(serverName) || [];
    const localBm25 = rankByBm25(query, srvTools, getToolText, srvTools.length);
    const localById = new Map(localBm25.map((e) => [e.doc.id, e]));

    const rankedSrv = srvTools.map((tool) => {
      const bm = localById.get(tool.id);
      let toolScore = bm ? bm.score : 0;
      if (directToolHits.has(tool.id)) toolScore += 6.0;
      if (tool.toolName !== "*" && tool.toolName.length >= 4 && matchesKeyword(lowered, tool.toolName.toLowerCase())) {
        toolScore += 3.0;
      }
      for (const rule of INTRA_SERVER_INTENT_RULES) {
        if (rule.queryRe.test(query) && rule.toolRe.test(tool.toolName)) {
          toolScore += rule.boost;
        }
      }
      return {
        tool,
        toolScore,
        serverScore,
        score: serverScore + toolScore,
      };
    });

    rankedSrv.sort(
      (a, b) =>
        b.toolScore - a.toolScore ||
        (b.tool.hasSchema ? 1 : 0) - (a.tool.hasSchema ? 1 : 0) ||
        a.tool.toolName.localeCompare(b.tool.toolName),
    );

    // Take up to 2 best tools per qualified server.
    for (const item of rankedSrv.slice(0, 2)) {
      if (item.score > 0) candidates.push(item);
    }
  }

  candidates.sort((a, b) => b.score - a.score || b.toolScore - a.toolScore);
  return candidates.slice(0, limit);
}
