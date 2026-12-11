#!/usr/bin/env node
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "./lib/config.mjs";
import { loadOrRefreshIndex } from "./lib/indexer.mjs";
import { routeHookEvent } from "./lib/router.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function defaultFailOpenResponse(eventName) {
  if (eventName === "PreToolUse") return { decision: "allow" };
  return {};
}

let currentEventName = "";

async function tryLocalBridge(dataDir, payload, timeoutMs) {
  const bridgeFile = join(dataDir, "bridge.json");
  if (!existsSync(bridgeFile)) return { ok: false, reason: "unreachable" };
  try {
    const bridge = JSON.parse(await readFile(bridgeFile, "utf8"));
    if (!bridge || bridge.host !== "127.0.0.1" || !bridge.port || !bridge.token) {
      return { ok: false, reason: "unreachable" };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`http://127.0.0.1:${bridge.port}/hook`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bridge.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) return { ok: false, reason: "http_error" };
      const result = await response.json();
      return { ok: true, result };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    if (error && error.name === "AbortError") {
      return { ok: false, reason: "timeout" };
    }
    return { ok: false, reason: "unreachable" };
  }
}

async function main() {
  const raw = await readStdin();
  if (!raw) {
    process.stdout.write("{}\n");
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write("{}\n");
    return;
  }

  currentEventName = payload?.hookEventName || payload?.hook_event_name || "";
  const runtime = {
    cwd: payload?.cwd || "",
    workspacePaths: Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : undefined,
    artifactDirectoryPath: payload?.artifactDirectoryPath || "",
  };
  const config = loadConfig(process.env, runtime);

  const timeoutMs =
    currentEventName === "PreToolUse"
      ? 2500
      : Math.min(8500, config.rerankTimeoutMs + 1000);

  const bridgeAttempt = await tryLocalBridge(config.dataDir, payload, timeoutMs);
  let result;
  if (bridgeAttempt.ok) {
    result = bridgeAttempt.result;
  } else if (bridgeAttempt.reason === "timeout") {
    // Never fall back to a duplicate local rerank or race with an in-flight bridge request on timeout.
    result = defaultFailOpenResponse(currentEventName);
  } else {
    const index = await loadOrRefreshIndex(config);
    result = await routeHookEvent(payload, config, index);
  }

  const output = result && typeof result === "object" ? result : defaultFailOpenResponse(currentEventName);
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

main().catch(() => {
  // Fail open: hook errors must never block Antigravity turns.
  process.stdout.write(`${JSON.stringify(defaultFailOpenResponse(currentEventName))}\n`);
  process.exitCode = 0;
});
