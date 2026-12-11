import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { isLowSignalPrompt, sanitizePromptForExternal } = await import(
  pathToFileURL(join(pluginRoot, "scripts", "lib", "sanitizer.mjs")).href
);
const { parseSkillMarkdown } = await import(
  pathToFileURL(join(pluginRoot, "scripts", "lib", "indexer.mjs")).href
);
const { formatStatuslineSummary } = await import(
  pathToFileURL(join(pluginRoot, "scripts", "lib", "session-store.mjs")).href
);

// 1. Sanitizer, YAML brace-list parser, statusline control-char stripping & low-signal gate
const dirty =
  'Please inspect sk-1234567890abcdef123456 mongodb://admin:SuperSecret123@10.0.0.1:27017/app Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456 ADMIN_TOKEN=supersecret999 /home/alice/secret.env ```js\nconst key="leak";\n``` help me write a commit message';
const clean = sanitizePromptForExternal(dirty);
assert.ok(!clean.includes("sk-1234567890"));
assert.ok(!clean.includes("SuperSecret123"), "URI credentials must be redacted");
assert.ok(!clean.includes("supersecret999"));
assert.ok(!clean.includes("/home/alice/"));
assert.ok(!clean.includes('const key="leak"'));
assert.ok(clean.includes("help me write a commit message"));
assert.equal(isLowSignalPrompt("所以这个插件现在是正确的吗，"), true);
assert.equal(isLowSignalPrompt("刚才整个会话过程 使用过 这个插件了吗"), true);
assert.equal(isLowSignalPrompt("/skill-status"), true);
assert.equal(isLowSignalPrompt("/compact"), true);
assert.equal(isLowSignalPrompt("/plan 帮我优化前端交互"), false, "/plan <task> must NOT be suppressed as a bare slash command");
assert.equal(isLowSignalPrompt("按计划执行"), true);
assert.equal(isLowSignalPrompt("开始对这个代码的插件进行优化吧"), false);
assert.equal(isLowSignalPrompt("帮我审查这段代码的并发问题"), false);

const parsedBraces = parseSkillMarkdown(
  '---\nname: brace-test\npaths: ["src/**/*.{ts,tsx}", "app/*.js"]\ntriggers:\n- "(?i)foo{1,3}"\n---\nbody\n',
  "fallback",
);
assert.deepEqual(parsedBraces.frontmatter.paths, ["src/**/*.{ts,tsx}", "app/*.js"]);
assert.deepEqual(parsedBraces.frontmatter.triggers, ["(?i)foo{1,3}"]);

const slSafe = formatStatuslineSummary({
  injectedSkills: ["ok-skill", "bad\x1b[31m\x1f|skill", "s3", "s4", "s5"],
  loadedSkills: [],
  hintedSkills: ["ok-skill", "hint-a", "hint-b", "hint-c"],
});
assert.equal(
  slSafe,
  "ok-skill,badskill,s3,s4 +1|hint-a,hint-b +1",
  "Statusline summary must strip ANSI/control/pipe chars, show up to 4 active + 2 hinted, and dedupe hinted against active",
);
assert.equal(
  formatStatuslineSummary({ injectedSkills: [], loadedSkills: [], hintedSkills: ["git-commit"] }),
  "|git-commit",
  "Hint-only summary should emit leading pipe so statusline renders ◇ ~git-commit",
);
console.log("1. Sanitizer (incl. URI creds), brace-list YAML, statusline tiered format & low-signal gate OK");

// Prepare isolated temp workspace, plugin data dir, and mock appDataDir with real MCP schemas
const tempRoot = mkdtempSync(join(tmpdir(), "agy-skill-funnel-test-"));
const appDataDir = join(tempRoot, "app-data");
const dataDir = join(appDataDir, "plugin_data", "skill-funnel");
const projectDir = join(tempRoot, "repo");
const mcpCacheDir = join(appDataDir, "mcp");

mkdirSync(join(projectDir, ".agents", "lazy-skills", "nginx-guard", "references", "nested"), { recursive: true });
mkdirSync(join(projectDir, ".agents", "lazy-skills", "nginx-guard", "scripts"), { recursive: true });
mkdirSync(join(projectDir, ".agents", "lazy-skills", "git-commit-demo"), { recursive: true });
mkdirSync(join(projectDir, ".agents", "lazy-skills", "manual-only-skill"), { recursive: true });
mkdirSync(join(projectDir, "apps", "billing", ".agents", "lazy-skills", "billing-rules"), { recursive: true });
mkdirSync(join(projectDir, "apps", "billing", ".agents", "lazy-skills", "billing-large"), { recursive: true });
mkdirSync(join(projectDir, "deploy"), { recursive: true });
mkdirSync(join(projectDir, "apps", "billing"), { recursive: true });
mkdirSync(join(mcpCacheDir, "MongoDB"), { recursive: true });
mkdirSync(join(mcpCacheDir, "showdoc"), { recursive: true });
mkdirSync(join(projectDir, ".agents"), { recursive: true });

// Mock workspace mcp_config.json marking MongoDB.count as eager (should be skipped in lazy MCP hints)
writeFileSync(
  join(projectDir, ".agents", "mcp_config.json"),
  JSON.stringify({
    mcpServers: {
      MongoDB: {
        command: "npx",
        tools: { count: { eager: true } },
      },
      showdoc: {
        serverUrl: "http://127.0.0.1:4999/mcp.php",
      },
    },
  }),
  "utf8",
);

writeFileSync(
  join(mcpCacheDir, "MongoDB", "query.json"),
  JSON.stringify({
    name: "query",
    description: "Find documents in a MongoDB collection using filter, projection, or sort.",
    parameters: {
      type: "object",
      properties: {
        collection: { type: "string", description: "Target collection name" },
        filter: { type: "object", description: "MongoDB query filter" },
        limit: { type: "number", default: 10 },
      },
      required: ["collection"],
    },
  }),
  "utf8",
);
writeFileSync(
  join(mcpCacheDir, "MongoDB", "count.json"),
  JSON.stringify({
    name: "count",
    description: "Count documents in a MongoDB collection.",
    parameters: { type: "object", properties: { collection: { type: "string" } }, required: ["collection"] },
  }),
  "utf8",
);
writeFileSync(
  join(mcpCacheDir, "showdoc", "get_page.json"),
  JSON.stringify({
    name: "get_page",
    description: "Retrieve an API documentation page from ShowDoc by page ID or keyword.",
    parameters: {
      type: "object",
      properties: {
        page_id: { type: "string", description: "ShowDoc page ID" },
        keyword: { type: "string", description: "Search keyword" },
      },
      required: ["page_id"],
    },
  }),
  "utf8",
);

writeFileSync(
  join(projectDir, ".agents", "lazy-skills", "nginx-guard", "SKILL.md"),
  [
    "---",
    "name: nginx-guard",
    "description: Nginx reverse proxy configuration and reload verification guide.",
    "when_to_use: Editing nginx config files or checking proxy timeouts and upstream routing",
    "paths:",
    '  - "deploy/nginx*.conf"',
    "triggers:",
    '  - "(?i)nginx-reload-check"',
    "guard: true",
    "mode: auto",
    "priority: 10",
    "---",
    "Always run nginx -t before reloading proxy configs.",
  ].join("\n"),
  "utf8",
);
writeFileSync(
  join(projectDir, ".agents", "lazy-skills", "nginx-guard", "references", "nested", "timeouts.md"),
  "line1: intro\nline2: proxy_read_timeout should be >= 60s for streaming endpoints.\nline3: outro\n",
  "utf8",
);
writeFileSync(
  join(projectDir, ".agents", "lazy-skills", "nginx-guard", "scripts", "check.sh"),
  "#!/usr/bin/env bash\nnginx -t\n",
  "utf8",
);

writeFileSync(
  join(projectDir, "apps", "billing", ".agents", "lazy-skills", "billing-rules", "SKILL.md"),
  [
    "---",
    "name: billing-rules",
    "description: Billing service invariants and idempotency checks.",
    "---",
    "All billing mutations must carry an idempotency key.",
  ].join("\n"),
  "utf8",
);

writeFileSync(
  join(projectDir, "apps", "billing", ".agents", "lazy-skills", "billing-large", "SKILL.md"),
  [
    "---",
    "name: billing-large",
    "description: Extended billing ledger reconciliation playbook.",
    "---",
    "BILLING_LARGE_HEADER",
    "x".repeat(26000),
  ].join("\n"),
  "utf8",
);

writeFileSync(
  join(projectDir, ".agents", "lazy-skills", "git-commit-demo", "SKILL.md"),
  [
    "---",
    "name: git-commit-demo",
    "description: 仅用 Git 分析改动并自动生成 conventional commit 信息，必要时拆分提交。",
    "mode: auto",
    "---",
    "Inspect git diff before proposing a conventional commit message.",
  ].join("\n"),
  "utf8",
);

writeFileSync(
  join(projectDir, ".agents", "lazy-skills", "manual-only-skill", "SKILL.md"),
  [
    "---",
    "name: manual-only-skill",
    "description: Special release checklist that should only activate explicitly.",
    "disable-model-invocation: true",
    "---",
    "MANUAL_RELEASE_CHECKLIST_BODY",
  ].join("\n"),
  "utf8",
);

const runLiveJev = process.env.SKILL_FUNNEL_LIVE_JEV_TEST === "1" && Boolean(process.env.TYPESAFE_API_KEY);
const env = {
  ...process.env,
  PLUGIN_DATA: dataDir,
  SKILL_FUNNEL_APP_DATA_DIR: appDataDir,
  SKILL_FUNNEL_PROJECT_DIR: projectDir,
  SKILL_FUNNEL_SCAN_AGENTS_SKILLS: "false",
  SKILL_FUNNEL_RERANK_PROVIDER: runLiveJev ? "jev" : "none",
  SKILL_FUNNEL_RERANK_TIMEOUT_MS: "6500",
  SKILL_FUNNEL_AUTO_INJECT_THRESHOLD: "0.75",
  SKILL_FUNNEL_HINT_THRESHOLD: "0.55",
  SKILL_FUNNEL_ENABLE_MCP_HINTS: "true",
  SKILL_FUNNEL_ENABLE_USER_MARKDOWN: "false",
};

const mcp = spawn(process.execPath, [join(pluginRoot, "scripts", "mcp-server.mjs")], {
  env,
  stdio: ["pipe", "pipe", "pipe"],
});

const pending = new Map();
let buf = "";
mcp.stdout.setEncoding("utf8");
mcp.stdout.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const idx = buf.indexOf("\n");
    if (idx < 0) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

let nextId = 1;
function rpc(method, params = {}) {
  const id = nextId++;
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 10000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolvePromise(msg);
    });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

async function runHook(payload, extraEnv = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [join(pluginRoot, "scripts", "hook-cli.mjs")], {
      env: { ...env, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`Hook exit ${code}: ${err}`));
      else resolvePromise(out.trim() ? JSON.parse(out.trim()) : {});
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function getInjectedSystemMessage(hookRes) {
  return hookRes?.injectSteps?.[0]?.systemMessage?.systemMessage || "";
}
function getUserMarkdown(hookRes) {
  return hookRes?.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || "";
}

try {
  // 2. MCP handshake & loopback bridge
  const initRes = await rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0" },
  });
  assert.equal(initRes.result.serverInfo.name, "skill-funnel");
  assert.equal(initRes.result.serverInfo.version, "1.0.0");
  const listRes = await rpc("tools/list");
  assert.deepEqual(
    listRes.result.tools.map((t) => t.name),
    ["skill_search", "skill_load", "skill_status", "mcp_hint_search"],
  );
  assert.ok(existsSync(join(dataDir, "bridge.json")), "bridge.json should exist");
  console.log("2. MCP handshake & loopback bridge OK");

  // 3. L1c write-before-read guard (single-shot deny -> immediate PreInvocation injection -> retry allow)
  const sidGuard = "conv-guard-1";
  const guardDeny = await runHook({
    hookEventName: "PreToolUse",
    conversationId: sidGuard,
    cwd: projectDir,
    workspacePaths: [projectDir],
    toolCall: { id: "t1", name: "edit_file", args: { Path: join(projectDir, "deploy", "nginx-proxy.conf") } },
  });
  assert.equal(guardDeny.decision, "deny", "Guarded skill should block first unguarded edit_file");
  assert.ok(guardDeny.reason.includes("nginx-guard"), "Deny reason should name guarded skill");

  const guardFlush = await runHook({
    hookEventName: "PreInvocation",
    conversationId: sidGuard,
    invocationNum: 1,
    initialNumSteps: 5,
    cwd: projectDir,
    workspacePaths: [projectDir],
    lastUserInput: "Update proxy config",
  });
  assert.ok(getInjectedSystemMessage(guardFlush).includes("nginx -t"), "Immediate next PreInvocation should inject guarded skill");
  assert.equal(guardFlush.injectSteps[0].systemMessage.metadata, undefined, "metadata must be omitted by default for agy 1.5.28 compatibility");
  assert.ok(getInjectedSystemMessage(guardFlush).includes("[skill-funnel] Active skill: nginx-guard"), "Disclosure cue should be present when user_markdown is off");

  // Statusline active file should be synced
  const activeFile = join(dataDir, "active", `${sidGuard}.txt`);
  assert.ok(existsSync(activeFile), "Statusline active file should exist");
  assert.equal(readFileSync(activeFile, "utf8").trim(), "nginx-guard");

  const guardRetryAllow = await runHook({
    hookEventName: "PreToolUse",
    conversationId: sidGuard,
    cwd: projectDir,
    workspacePaths: [projectDir],
    toolCall: { id: "t2", name: "edit_file", args: { Path: join(projectDir, "deploy", "nginx-proxy.conf") } },
  });
  assert.equal(guardRetryAllow.decision, "allow", "Retry edit_file after injection must be allowed");
  console.log("3. L1c write-guard (deny -> inject -> allow) & statusline sync OK");

  // 4. L1b read_file subdir lazy discovery + PreInvocation flush + idempotent invocationNum=2 + large subdir skill_load
  const readSub = await runHook({
    hookEventName: "PreToolUse",
    conversationId: sidGuard,
    cwd: projectDir,
    workspacePaths: [projectDir],
    toolCall: { id: "t3", name: "read_file", args: { Path: join(projectDir, "apps", "billing", "charge.ts") } },
  });
  assert.equal(readSub.decision, "allow", "read_file should always be allowed");

  const flushSub = await runHook({
    hookEventName: "PreInvocation",
    conversationId: sidGuard,
    invocationNum: 2,
    initialNumSteps: 8,
    cwd: projectDir,
    workspacePaths: [projectDir],
    lastUserInput: "Inspect billing",
  });
  const subMsg = getInjectedSystemMessage(flushSub);
  assert.ok(subMsg.includes("idempotency key"), "Subdir billing-rules should be injected on next PreInvocation");
  assert.ok(subMsg.includes("billing-large"), "Oversized subdir skill (>24KB) should downgrade to high-match hint");
  assert.ok(subMsg.includes("[HIGH-MATCH]") && subMsg.includes("before proceeding"), "Downgraded high-confidence skill should carry strong load cue");
  assert.ok(!subMsg.includes("BILLING_LARGE_HEADER"), "Oversized subdir body should not be inlined");
  assert.equal(
    readFileSync(activeFile, "utf8").trim(),
    "nginx-guard,billing-rules|billing-large",
    "Statusline file should display active skills on left and hinted billing-large on right",
  );

  const noopInv3 = await runHook({
    hookEventName: "PreInvocation",
    conversationId: sidGuard,
    invocationNum: 3,
    initialNumSteps: 10,
    cwd: projectDir,
    workspacePaths: [projectDir],
    lastUserInput: "Inspect billing",
  });
  assert.deepEqual(noopInv3, {}, "Empty pendingL1 on invocationNum > 0 should return {}");

  const dynLoadRes = await rpc("tools/call", { name: "skill_load", arguments: { id: "billing-large" } });
  assert.ok(!dynLoadRes.result.isError, "skill_load should resolve dynamically discovered subdir skill");
  assert.ok(dynLoadRes.result.content[0].text.includes("BILLING_LARGE_HEADER"));
  assert.equal(
    readFileSync(activeFile, "utf8").trim(),
    "nginx-guard,billing-rules,billing-large",
    "After skill_load, billing-large should promote from hinted to active in statusline file",
  );
  console.log("4. L1b read_file subdir lazy + PreInvocation flush + large subdir skill_load & statusline promotion OK");

  // 5. Compaction detection (initialNumSteps drop resets dedup cache & allows re-injection)
  const postCompact = await runHook({
    hookEventName: "PreInvocation",
    conversationId: sidGuard,
    invocationNum: 0,
    initialNumSteps: 2, // dropped from 10 -> triggers compaction reset!
    cwd: projectDir,
    workspacePaths: [projectDir],
    lastUserInput: "Please edit `deploy/nginx-proxy.conf` timeout",
  });
  assert.ok(
    getInjectedSystemMessage(postCompact).includes("nginx -t"),
    "Compaction reset + L1a prompt-path pre-prediction should re-inject nginx-guard before any tool call",
  );
  console.log("5. Compaction auto-reset + L1a prompt-path pre-prediction OK");

  // 6. L2 explicit mention (including disable-model-invocation / manual skill) & regex trigger
  const l2Manual = await runHook({
    hookEventName: "PreInvocation",
    conversationId: "conv-l2-manual",
    invocationNum: 0,
    initialNumSteps: 1,
    cwd: projectDir,
    workspacePaths: [projectDir],
    lastUserInput: "Run #manual-only-skill before release",
  });
  assert.ok(getInjectedSystemMessage(l2Manual).includes("MANUAL_RELEASE_CHECKLIST_BODY"), "L2 #name should wake manual skill");

  const l2Regex = await runHook({
    hookEventName: "PreInvocation",
    conversationId: "conv-l2-regex",
    invocationNum: 0,
    initialNumSteps: 1,
    cwd: projectDir,
    workspacePaths: [projectDir],
    lastUserInput: "Run nginx-reload-check now",
  });
  assert.ok(getInjectedSystemMessage(l2Regex).includes("nginx -t"), "L2 regex trigger should inject nginx-guard");
  console.log("6. L2 explicit (incl. manual) & regex trigger OK");

  // 7. L3 routing + BM25 noise suppression + genuine match + low-signal gate
  const l3Noise = await runHook({
    hookEventName: "PreInvocation",
    conversationId: "conv-l3-noise",
    invocationNum: 0,
    initialNumSteps: 1,
    cwd: projectDir,
    workspacePaths: [projectDir],
    lastUserInput: "我想要自动修复和排查的内容是 1、运行时报错的 2、不符合业务流程的，不限于实际执行时没找到节点或节点变动",
  });
  assert.ok(!getInjectedSystemMessage(l3Noise).includes("git-commit-demo"), "Generic prompt must not trigger git-commit-demo");

  const l3Git = await runHook({
    hookEventName: "PreInvocation",
    conversationId: "conv-l3-git",
    invocationNum: 0,
    initialNumSteps: 1,
    cwd: projectDir,
    workspacePaths: [projectDir],
    lastUserInput: "帮我用 git 分析改动并生成 conventional commit 信息",
  });
  assert.ok(getInjectedSystemMessage(l3Git).includes("git-commit-demo"), "Genuine git commit prompt should surface git-commit-demo");

  const l3Low = await runHook({
    hookEventName: "PreInvocation",
    conversationId: "conv-l3-low",
    invocationNum: 0,
    initialNumSteps: 1,
    cwd: projectDir,
    workspacePaths: [projectDir],
    lastUserInput: "好的",
  });
  assert.deepEqual(l3Low, {}, "Low-signal prompt should emit {}");
  console.log(`7. L3 routing & noise suppression OK (mode=${runLiveJev ? "live-jev" : "local-bm25"})`);

  // 8. Schema-aware tool-level Lazy MCP routing (real cached schemas + eager exclusion + includeSchema)
  const mcpTurn = await runHook({
    hookEventName: "PreInvocation",
    conversationId: "conv-mcp-1",
    invocationNum: 0,
    initialNumSteps: 1,
    cwd: projectDir,
    workspacePaths: [projectDir],
    lastUserInput: "帮我查一下 MongoDB collection 的文档 filter 过滤条件和 ShowDoc 接口文档",
  });
  const mcpMsg = getInjectedSystemMessage(mcpTurn);
  assert.ok(mcpMsg.includes("MongoDB/query"), "Should recommend lazy MongoDB/query tool");
  assert.ok(!mcpMsg.includes("MongoDB/count"), "Should skip eager MongoDB/count tool");
  assert.ok(mcpMsg.includes("showdoc/get_page"), "Should recommend showdoc/get_page tool");
  assert.ok(mcpMsg.includes("required: collection"), "Should inline required parameter hint");

  // Optional user_markdown opt-in test (when upstream agy fixes ScrubInternalFields)
  const mcpTurnWithMd = await runHook(
    {
      hookEventName: "PreInvocation",
      conversationId: "conv-mcp-md",
      invocationNum: 0,
      initialNumSteps: 1,
      cwd: projectDir,
      workspacePaths: [projectDir],
      lastUserInput: "帮我查一下 MongoDB collection 文档和 ShowDoc 接口文档",
    },
    { SKILL_FUNNEL_ENABLE_USER_MARKDOWN: "true", PLUGIN_DATA: join(tempRoot, "alt-data") },
  );
  assert.ok(getUserMarkdown(mcpTurnWithMd).includes("MCP:"), "Opt-in user_markdown banner should render matched MCP tools");

  // Regression: toolCount / skill_status meta prompt and generic UI/coding prompts must NOT false-trigger unrelated MCP servers
  for (const [cid, noisePrompt] of [
    ["conv-mcp-meta", "请调用 skill_status 工具汇报 serverCount 和 toolCount 字段的值"],
    ["conv-mcp-ui-page", "skills 这个页面，我感觉这个页面的功能都不是skills ，是不是名称有歧义"],
    ["conv-mcp-mem-leak", "这个服务的 memory 占用越来越高，控制台打印很多日志，集合里还有重复数据"],
  ]) {
    const res = await runHook({
      hookEventName: "PreInvocation",
      conversationId: cid,
      invocationNum: 0,
      initialNumSteps: 1,
      cwd: projectDir,
      workspacePaths: [projectDir],
      lastUserInput: noisePrompt,
    });
    assert.ok(
      !getInjectedSystemMessage(res).includes("<deferred-mcp-hints>"),
      `Generic prompt must NOT false-trigger MCP hints: ${noisePrompt}`,
    );
  }

  const mcpSearchRes = await rpc("tools/call", {
    name: "mcp_hint_search",
    arguments: { server: "MongoDB", tool: "query", includeSchema: true },
  });
  const mcpSearchObj = JSON.parse(mcpSearchRes.result.content[0].text);
  assert.equal(mcpSearchObj.matches.length, 1);
  assert.deepEqual(mcpSearchObj.matches[0].schema.required, ["collection"]);
  console.log("8. Schema-aware tool-level Lazy MCP routing & includeSchema OK");

  // 9. Level 3 line-ranged skill_load, path traversal guard & skill_status
  const rangedRef = await rpc("tools/call", {
    name: "skill_load",
    arguments: { id: "nginx-guard", file: "references/nested/timeouts.md", startLine: 2, endLine: 2 },
  });
  assert.ok(rangedRef.result.content[0].text.includes("proxy_read_timeout"));
  assert.ok(!rangedRef.result.content[0].text.includes("line1:"));

  const escapeRef = await rpc("tools/call", {
    name: "skill_load",
    arguments: { id: "nginx-guard", file: "../../../etc/passwd" },
  });
  assert.equal(escapeRef.result.isError, true, "Path traversal must be rejected");

  const statusRes = await rpc("tools/call", { name: "skill_status", arguments: { sessionId: sidGuard } });
  const statusObj = JSON.parse(statusRes.result.content[0].text);
  assert.equal(statusObj.session.stats.compactResets, 1);
  assert.equal(statusObj.session.stats.l1GuardBlocks, 1);
  assert.ok(statusObj.mcpIndex.toolCount >= 2, "Should report schema-indexed lazy MCP tools");
  console.log("9. Level 3 line-ranged skill_load, path guard & skill_status OK");

  // 10. Concurrent PreToolUse serialization & non-false-positive transcript compaction check
  const sidConc = "conv-concurrent-1";
  const fakeTranscript = join(tempRoot, "transcript.jsonl");
  writeFileSync(
    fakeTranscript,
    `${JSON.stringify({ type: "USER_MESSAGE", text: "Reading router.mjs which mentions compaction_summary" })}\n`,
    "utf8",
  );
  const [c1, c2] = await Promise.all([
    runHook({
      hookEventName: "PreToolUse",
      conversationId: sidConc,
      cwd: projectDir,
      workspacePaths: [projectDir],
      toolCall: { id: "c1", name: "read_file", args: { Path: join(projectDir, "deploy", "nginx-proxy.conf") } },
    }),
    runHook({
      hookEventName: "PreToolUse",
      conversationId: sidConc,
      cwd: projectDir,
      workspacePaths: [projectDir],
      toolCall: { id: "c2", name: "read_file", args: { Path: join(projectDir, "apps", "billing", "charge.ts") } },
    }),
  ]);
  assert.equal(c1.decision, "allow");
  assert.equal(c2.decision, "allow");

  const concFlush = await runHook({
    hookEventName: "PreInvocation",
    conversationId: sidConc,
    invocationNum: 1,
    initialNumSteps: 4,
    transcriptPath: fakeTranscript,
    cwd: projectDir,
    workspacePaths: [projectDir],
    lastUserInput: "Read both files",
  });
  const concMsg = getInjectedSystemMessage(concFlush);
  assert.ok(concMsg.includes("nginx -t"), "Concurrent PreToolUse must preserve nginx-guard in pendingL1");
  assert.ok(concMsg.includes("idempotency key"), "Concurrent PreToolUse must preserve billing-rules in pendingL1");

  const concStatus = JSON.parse(
    (await rpc("tools/call", { name: "skill_status", arguments: { sessionId: sidConc } })).result.content[0].text,
  );
  assert.equal(
    concStatus.session.stats.compactResets,
    0,
    "Mentioning compaction_summary inside USER_MESSAGE must NOT falsely trigger compaction reset",
  );
  console.log("10. Concurrent PreToolUse lock & transcript compaction precision OK");
} finally {
  mcp.stdin.end();
  await new Promise((r) => setTimeout(r, 150));
  mcp.kill();
  rmSync(tempRoot, { recursive: true, force: true });
}
console.log("ALL AGY SKILL-FUNNEL SMOKE TESTS PASSED!");
