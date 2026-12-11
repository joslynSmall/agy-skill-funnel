import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const sessionLocks = new Map();

export async function withSessionLock(sessionId, fn) {
  const key = sanitizeSessionId(sessionId);
  const prev = sessionLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((res) => {
    release = res;
  });
  const tail = prev.then(() => gate);
  sessionLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (sessionLocks.get(key) === tail) {
      sessionLocks.delete(key);
    }
  }
}

export function sanitizeSessionId(sessionId) {
  const safe = String(sessionId || "default").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  return safe || "default";
}

function sessionsDir(dataDir) {
  return join(dataDir, "sessions");
}

function activeDir(dataDir) {
  return join(dataDir, "active");
}

function sessionFilePath(dataDir, sessionId) {
  return join(sessionsDir(dataDir), `${sanitizeSessionId(sessionId)}.json`);
}

export function activeStatusFilePath(dataDir, sessionId) {
  return join(activeDir(dataDir), `${sanitizeSessionId(sessionId)}.txt`);
}

export function createEmptyState(sessionId) {
  return {
    sessionId: sanitizeSessionId(sessionId),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    injectedSkills: [],
    loadedSkills: [],
    loadedFiles: [],
    hintedSkills: [],
    hintedMcps: [],
    discoveredSkills: {},
    pendingL1: [],
    guardTriggered: [],
    lastStepCount: -1,
    lastTranscriptBytes: 0,
    lastTurnKey: "",
    stats: {
      l1Hits: 0,
      l1PromptHits: 0,
      l1GuardBlocks: 0,
      l2Hits: 0,
      l3RerankHits: 0,
      l3FallbackHits: 0,
      l3SuppressedByGate: 0,
      mcpHintsSent: 0,
      compactResets: 0,
      lastRerankMs: null,
      lastRerankProvider: null,
      lastExistsProb: null,
      lastTopCandidates: [],
      lastFallbackReason: null,
    },
  };
}

export async function loadSessionState(dataDir, sessionId) {
  const filePath = sessionFilePath(dataDir, sessionId);
  if (!existsSync(filePath)) return createEmptyState(sessionId);
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    const base = createEmptyState(sessionId);
    return {
      ...base,
      ...parsed,
      injectedSkills: Array.isArray(parsed.injectedSkills) ? parsed.injectedSkills : [],
      loadedSkills: Array.isArray(parsed.loadedSkills) ? parsed.loadedSkills : [],
      loadedFiles: Array.isArray(parsed.loadedFiles) ? parsed.loadedFiles : [],
      hintedSkills: Array.isArray(parsed.hintedSkills) ? parsed.hintedSkills : [],
      hintedMcps: Array.isArray(parsed.hintedMcps) ? parsed.hintedMcps : [],
      pendingL1: Array.isArray(parsed.pendingL1) ? parsed.pendingL1 : [],
      guardTriggered: Array.isArray(parsed.guardTriggered) ? parsed.guardTriggered : [],
      discoveredSkills:
        parsed.discoveredSkills && typeof parsed.discoveredSkills === "object" && !Array.isArray(parsed.discoveredSkills)
          ? parsed.discoveredSkills
          : {},
      lastStepCount: Number.isFinite(Number(parsed.lastStepCount)) ? Number(parsed.lastStepCount) : -1,
      lastTranscriptBytes: Number.isFinite(Number(parsed.lastTranscriptBytes)) ? Number(parsed.lastTranscriptBytes) : 0,
      lastTurnKey: typeof parsed.lastTurnKey === "string" ? parsed.lastTurnKey : "",
      stats: { ...base.stats, ...(parsed.stats || {}) },
    };
  } catch {
    return createEmptyState(sessionId);
  }
}

export async function findLatestSessionId(dataDir) {
  const dir = sessionsDir(dataDir);
  if (!existsSync(dir)) return "";
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    let latestId = "";
    let latestMtime = -1;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const fullPath = join(dir, entry.name);
      try {
        const info = await stat(fullPath);
        if (info.mtimeMs > latestMtime) {
          latestMtime = info.mtimeMs;
          latestId = entry.name.slice(0, -5);
        }
      } catch {
        // Ignore individual stat failures.
      }
    }
    return latestId;
  } catch {
    return "";
  }
}

function sanitizeDisplayId(id) {
  return String(id || "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\x00-\x1f\x7f|]/g, "")
    .trim()
    .slice(0, 64);
}

function formatBoundedList(items, maxItems) {
  if (maxItems <= 0 || items.length === 0) return "";
  if (items.length <= maxItems) return items.join(",");
  return `${items.slice(0, maxItems).join(",")} +${items.length - maxItems}`;
}

export function formatStatuslineSummary(state, { maxActive = 4, maxHints = 2 } = {}) {
  const active = [];
  const activeSeen = new Set();
  for (const rawId of [...(state.injectedSkills || []), ...(state.loadedSkills || [])]) {
    const id = sanitizeDisplayId(rawId);
    if (id && !activeSeen.has(id)) {
      activeSeen.add(id);
      active.push(id);
    }
  }

  const hinted = [];
  const hintedSeen = new Set();
  if (maxHints > 0) {
    for (const rawId of state.hintedSkills || []) {
      const id = sanitizeDisplayId(rawId);
      if (id && !activeSeen.has(id) && !hintedSeen.has(id)) {
        hintedSeen.add(id);
        hinted.push(id);
      }
    }
  }

  const activeStr = formatBoundedList(active, maxActive);
  const hintedStr = formatBoundedList(hinted, maxHints);
  if (!activeStr && !hintedStr) return "";
  return hintedStr ? `${activeStr}|${hintedStr}` : activeStr;
}

export async function syncStatuslineActiveFile(
  dataDir,
  state,
  enabled = true,
  { maxActive = 4, maxHints = 2 } = {},
) {
  if (!enabled) return;
  const target = activeStatusFilePath(dataDir, state.sessionId);
  const summary = formatStatuslineSummary(state, { maxActive, maxHints });
  try {
    if (!summary) {
      if (existsSync(target)) await rm(target, { force: true });
      return;
    }
    const dir = activeDir(dataDir);
    await mkdir(dir, { recursive: true });
    const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, `${summary}\n`, "utf8");
    await rename(tmp, target);
  } catch {
    // Statusline sync is best-effort and must never fail hook execution.
  }
}

export async function saveSessionState(
  dataDir,
  state,
  { enableStatusline = true, statuslineMaxActive = 4, statuslineMaxHints = 2 } = {},
) {
  const dir = sessionsDir(dataDir);
  await mkdir(dir, { recursive: true });
  state.updatedAt = new Date().toISOString();
  const target = sessionFilePath(dataDir, state.sessionId);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
  await rename(tmp, target);
  await syncStatuslineActiveFile(dataDir, state, enableStatusline, {
    maxActive: statuslineMaxActive,
    maxHints: statuslineMaxHints,
  });
}

export function resetSessionForCompaction(state) {
  return {
    ...state,
    injectedSkills: [],
    loadedSkills: [],
    loadedFiles: [],
    hintedSkills: [],
    hintedMcps: [],
    pendingL1: [],
    guardTriggered: [],
    lastTurnKey: "",
    stats: {
      ...state.stats,
      compactResets: (state.stats?.compactResets || 0) + 1,
    },
  };
}

export async function pruneExpiredSessions(dataDir) {
  let removed = 0;
  const now = Date.now();
  for (const [dir, ext] of [
    [sessionsDir(dataDir), ".json"],
    [activeDir(dataDir), ".txt"],
  ]) {
    if (!existsSync(dir)) continue;
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(ext)) continue;
        const fullPath = join(dir, entry.name);
        try {
          const info = await stat(fullPath);
          if (now - info.mtimeMs > SESSION_TTL_MS) {
            await rm(fullPath, { force: true });
            removed += 1;
          }
        } catch {
          // Ignore individual file errors.
        }
      }
    } catch {
      // Ignore directory errors.
    }
  }
  return removed;
}
