# Skill Funnel for Antigravity CLI（三层漏斗懒加载与 Schema 感知 MCP 路由）

[English](./README.md) | 简体中文

**Skill Funnel** 是一个零第三方依赖的原生 Antigravity CLI（`agy`）插件，通过**三层漏斗按需加载机制**与**两阶段 Schema 感知 Lazy MCP 路由**，替代启动时把全部 `SKILL.md` 塞进系统提示词的做法。

Antigravity 的技能、子代理、工作流与 MCP 工具共享 20,000 Token 自定义预算。当本地积累了数十个甚至上百个技能时，全量启动列表会持续消耗上下文并触发淘汰。Skill Funnel 在主提示词之外维护热索引，仅在触达匹配文件或相关任务时精准注入所需技能与延迟 MCP 工具指引。

---

## 工作原理

```text
SessionStart                         ──► 清理过期会话（>7天）并初始化会话状态
PreToolUse (read|edit|write)         ──► L1b：路径 glob + Monorepo 子目录懒发现 -> 入队 pendingL1
                                     ──► L1c：若命中 guard: true 技能且未加载，首次写操作单次拦截并入队
PreInvocation (invocationNum >= 1)   ──► 毫秒级 Flush pendingL1（通过 127.0.0.1 热桥接）
PreInvocation (invocationNum == 0)   ──► 自动检测会话压缩/回退（initialNumSteps + JSONL 事件）
                                     ──► L1a：提问路径预判（首轮工具调用前提前命中）
                                     ──► L2：@skill:<name> / #<name> / frontmatter triggers 正则直达（短路跳过 L3）
                                     ──► L3：低信号门控 -> 脱敏 -> 本地 BM25 + TypeSafe Jev / 本地模型精排
                                     ──► 两阶段 Server-Gated Lazy MCP 路由（直读缓存真实 Tool Schema）
常驻 MCP (skill-funnel_router)        ──► skill_search / skill_load / skill_status / mcp_hint_search
斜杠命令 (/skill-status)             ──► disable-model-invocation: true（0 占用启动 <skills> 预算）
```

### 三层技能漏斗

- **L1（纯本地毫秒级路径与子目录激活，0 外部调用）**
  - **L1a 提问路径预判**：在 `PreInvocation (invocationNum === 0)` 自动提取用户提问中提及的文件路径，在首次工具调用前即命中 `paths` glob 与子目录技能。
  - **L1b 读写工具捕获 + 立即下发**：`PreToolUse` 监听 `read_file | edit_file | write_file`，执行路径 glob 匹配并沿目标文件目录向上自动发现 `<subdir>/.agents/lazy-skills/`（兼容 `<subdir>/.zcode/lazy-skills/`），入队 `pendingL1` 后在下一次 `PreInvocation` 毫秒级注入。
  - **L1c 可选写前强门禁（`guard: true`）**：若某路径技能在 frontmatter 中声明 `guard: true` 且本会话尚未加载，模型首次调用 `edit_file`/`write_file` 时返回 `decision: "deny"` 并将其入队 `pendingL1`；下一步 `PreInvocation` 自动注入完整规范，重试修改即放行（单次拦截，绝不死循环）。
- **L2（显式与正则确定性直达）**：识别 `@skill:<name>`、`#<name>`（可唤醒 `mode: manual` 与 `disable-model-invocation: true` 技能）及 frontmatter `triggers` 正则（支持 `(?i)`），命中后直接注入并短路跳过 L3。
- **L3（低信号门控 + 跨语言语义精排 + BM25 兜底）**
  - 路由前自动剥离 `/plan`、`/boost`、`/goal`、`/grill-me`、`/teamwork` 等模式前缀；对纯控制斜杠命令（`/compact`、`/skill-status`）、短确认句（`ok`、`好的`、`收到`）和插件元问题直接 0ms 放行。
  - 外发前严格脱敏：剥离代码块、API Key、Bearer Token、URI 凭据（`scheme://user:pass@host`）、长十六进制/Base64 串与本机用户名路径，并截断至 500 字符。
  - 可用自动技能 `<= 80` 时全量送精排，避免中文提问匹配英文技能在词法粗筛阶段被误丢。
  - 支持 **TypeSafe Jev**（单次 `/v1/systemone` 双问 `exists` + `best` 校准概率，附带 5 分钟 LRU 缓存）、本地 **OpenAI 兼容接口**或纯本地 **BM25**（`rerankProvider: "none"`）；超时或网络异常静默降级至多词门槛 BM25，绝不阻塞对话。
- **分级正文体积上限与三阶渐进加载**
  - 普通直注单正文上限 **16 KB**；高置信命中（L1/L2 或 L3 `score >= 0.80`）放宽至 **24 KB**（对齐 Antigravity 原生预加载上限）；单轮总注入预算 **28 KB**。
  - 超限的高置信技能自动降级为 `[HIGH-MATCH] ... call skill_load({"id":"..."}) before proceeding` 强引导；中置信多技能并列时输出精简 `<lazy-skill-hints>`。
  - 递归索引技能目录下的 `references/`、`templates/`、`scripts/`，支持 `skill_load({"id": "...", "file": "...", "startLine": 1, "endLine": 120})` 按行分片读取（内置 `realpath` 防路径穿越）。

### 两阶段 Schema 感知 Lazy MCP 路由

区别于静态写死 Server 名列表，Skill Funnel 直接扫描 Antigravity 落盘在 `<appDataDir>/mcp/<serverName>/*.json` 的真实工具 Schema（自动跳过 `mcp_config.json` 中已设为 `"eager": true` 的工具）：

1. **Stage 1（服务域门禁）**：防止前端“页面”、控制台、“memory”、集合等通用词在中英文混排 Schema 池中触发无关服务。仅通过词边界 `serverName`、高纯度域关键词（内置默认 + `~/.gemini/lazy-skills/mcp-hints.json`）、非泛化 `toolName`，或针对无关键词配置的未知自定义服务在满足 `>= 3` 词强 BM25 时才放行。
2. **Stage 2（服内工具精排）**：只在 Stage 1 放行的服务内执行工具级 BM25 + 通用动作意图亲和度排序，输出精确的 `serverName/toolName`、必填参数与缓存 Schema 路径，直接配合 `call_mcp_tool` 调用。

---

## 安装方式

### 方式一：从 GitHub 一键安装（推荐）

```bash
agy plugin install https://github.com/joslynSmall/agy-skill-funnel
```

### 方式二：本地克隆与校验安装

```bash
git clone https://github.com/joslynSmall/agy-skill-funnel.git
agy plugin validate --strict ./agy-skill-funnel
agy plugin install ./agy-skill-funnel
agy plugin list
```

新开一个 `agy` 会话后，输入 `/skill-status` 即可查看已索引技能、延迟 MCP 工具总数、Reranker 状态及本会话路由统计。

---

## 技能目录约定与启动预算瘦身

插件按以下优先级扫描并按技能 `id` 去重（先命中者优先）：

1. `<workspace>/.agents/lazy-skills/`（兼容 `<workspace>/.zcode/lazy-skills/`）
2. `~/.gemini/lazy-skills/`
3. `~/.agents/skills/`（可通过 `"scanAgentsSkills": false` 关闭）
4. `extraSkillDirs` 中指定的额外目录

### 无损隐藏 `~/.agents/skills` 启动预加载

若希望保留 `~/.agents/skills/` 磁盘原样（不破坏其他工具共享），同时将其中的非核心技能移出 Antigravity 启动 `<skills>` 预算，可直接使用内置同步脚本维护 `~/.gemini/config/skills.json` 的顶层 `exclude`：

```bash
# 预览将要隐藏与保留常驻的技能清单
node ~/.gemini/config/plugins/skill-funnel/scripts/sync-skills-exclude.mjs --dry-run

# 应用排除列表（自动保存备份，支持随时回滚）
node ~/.gemini/config/plugins/skill-funnel/scripts/sync-skills-exclude.mjs --apply --keep using-agent-skills

# 一键恢复原有 ~/.gemini/config/skills.json
node ~/.gemini/config/plugins/skill-funnel/scripts/sync-skills-exclude.mjs --rollback
```

### 可选 Frontmatter 字段

```yaml
---
name: deploy-guard
description: Nginx 反向代理与发布检查清单
when_to_use: 修改 Nginx 配置、上游超时或发布脚本时
paths:
  - "deploy/nginx*.conf"
  - "deploy/**/*.{sh,yaml}"
triggers:
  - "(?i)canary|rollback"
guard: true # 可选：未加载本技能前阻断首次 edit_file/write_file 并立即自动注入
mode: auto  # auto | path-only | manual（disable-model-invocation: true 自动映射为 manual）
priority: 10
---
```

### 自定义延迟 MCP 域关键词（可选）

可在 `~/.gemini/lazy-skills/mcp-hints.json` 为任意延迟 MCP 添加或覆盖域关键词：

```json
{
  "my-internal-mcp": {
    "description": "内部发布与值班手册工具。",
    "keywords": ["值班手册", "发布系统", "runbook"]
  }
}
```

---

## 配置参考

支持分层热加载（优先级从高到低，修改 JSON 后按 `mtime` 自动热生效，无需重启）：

1. 环境变量（`SKILL_FUNNEL_*`、`TYPESAFE_API_KEY`、`TYPESAFE_BASE_URL`、`JEV_MCP_MODEL`）
2. `~/.gemini/config/skill-funnel.json`
3. `~/.gemini/config/skill-funnel.env`（`0600` 密钥文件；可选回退 `~/.zcode/skill-funnel.env`）

| 配置项（`skill-funnel.json`） | 环境变量覆盖 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `rerankProvider` | `SKILL_FUNNEL_RERANK_PROVIDER` | `"jev"` | L3 后端：`"jev"`、`"openai-compatible"` 或 `"none"`（纯本地 BM25） |
| `typesafeApiKey` | `SKILL_FUNNEL_TYPESAFE_API_KEY` / `TYPESAFE_API_KEY` | `""` | TypeSafe Jev API Key |
| `localLlmBaseUrl` | `SKILL_FUNNEL_LOCAL_LLM_BASE_URL` | `""` | `openai-compatible` 后端地址（如 `http://127.0.0.1:11434/v1`） |
| `localLlmModel` | `SKILL_FUNNEL_LOCAL_LLM_MODEL` | `""` | `openai-compatible` 模型 ID |
| `rerankTimeoutMs` | `SKILL_FUNNEL_RERANK_TIMEOUT_MS` | `6500` | L3 精排超时毫秒（`300..15000`），超时静默降级至本地 BM25 |
| `autoInjectThreshold` | `SKILL_FUNNEL_AUTO_INJECT_THRESHOLD` | `0.55` | 直接注入正文所需最低联合得分（`exists × best`） |
| `hintThreshold` | `SKILL_FUNNEL_HINT_THRESHOLD` | `0.35` | 输出轻量提示所需最低联合得分 |
| `minExistsProb` | `SKILL_FUNNEL_MIN_EXISTS_PROB` | `0.55` | 直接注入正文所需最低 `exists` 概率 |
| `hintExistsMinProb` | `SKILL_FUNNEL_HINT_EXISTS_MIN_PROB` | `0.50` | 多技能相对提示所需最低 `exists` 概率 |
| `hintBestMinProb` | `SKILL_FUNNEL_HINT_BEST_MIN_PROB` | `0.14` | 多技能相对提示所需最低 `best` 概率 |
| `maxSingleBodyBytes` | `SKILL_FUNNEL_MAX_SINGLE_BODY_BYTES` | `16384` | 普通直注单正文上限（16 KB） |
| `maxHighConfidenceBodyBytes` | `SKILL_FUNNEL_MAX_HIGH_CONFIDENCE_BODY_BYTES` | `24576` | 高置信命中（L1/L2 或 L3 `>= 0.80`）单正文上限（24 KB） |
| `maxInjectBytes` | `SKILL_FUNNEL_MAX_INJECT_BYTES` | `28672` | 单轮总注入预算（28 KB） |
| `scanAgentsSkills` | `SKILL_FUNNEL_SCAN_AGENTS_SKILLS` | `true` | 是否扫描 `~/.agents/skills` |
| `extraSkillDirs` | `SKILL_FUNNEL_EXTRA_SKILL_DIRS` | `""` | 额外懒加载目录（逗号分隔字符串或数组） |
| `enableMcpHints` | `SKILL_FUNNEL_ENABLE_MCP_HINTS` | `true` | 是否启用两阶段 Schema 感知 Lazy MCP 路由 |
| `enableWriteGuard` | `SKILL_FUNNEL_ENABLE_WRITE_GUARD` | `true` | 是否启用 `guard: true` 写前单次门禁 |
| `enableStatusline` | `SKILL_FUNNEL_ENABLE_STATUSLINE` | `true` | 是否同步活跃/提示技能至 `active/<conversationId>.txt` |
| `statuslineMaxActive` | `SKILL_FUNNEL_STATUSLINE_MAX_ACTIVE` | `4` | 状态栏最多直接展示的已激活技能个数，超出折叠 `+N` |
| `statuslineMaxHints` | `SKILL_FUNNEL_STATUSLINE_MAX_HINTS` | `2` | 状态栏最多展示的提示态技能个数（设为 `0` 关闭） |
| `enableUserMarkdown` | `SKILL_FUNNEL_ENABLE_USER_MARKDOWN` | `false` | 可选 `metadata.user_markdown` 内联横幅（因 `agy` 1.5.28 内核 `ScrubInternalFields` map panic 默认关闭，待上游修复后可热开启） |

---

## MCP 工具与斜杠命令

插件注册 1 个本地 stdio MCP 服务（`skill-funnel_router`），仅暴露 4 个 `eager: true` 轻量工具：

- **`skill_search`**：跨项目与用户目录搜索懒加载技能（支持 BM25 与可选 L3 精排）。
- **`skill_load`**：按 `id` 加载完整 `SKILL.md` 正文（含 L1 动态发现的子目录技能），或按 `file` + 可选 `startLine`/`endLine` 读取附属参考文件。
- **`skill_status`**：查看技能目录索引、Schema 感知 Lazy MCP 统计、Reranker 配置、`lastExistsProb`、`lastTopCandidates`、写前门禁与压缩重置次数。
- **`mcp_hint_search`**：基于真实缓存 Schema 检索延迟 MCP 工具，或传入 `includeSchema: true` 直接查看精简参数定义。
- **`/skill-status`**：内置斜杠命令（`disable-model-invocation: true`，0 启动预算占用）。

---

## 可选：`statusline.sh` 状态栏实时联动

开启 `enableStatusline`（默认开启）时，插件会将当前会话摘要写入：

```text
~/.gemini/antigravity-cli/plugin_data/skill-funnel/active/<conversationId>.txt
```

文件采用单行 `|` 分隔格式（`已激活技能|仅提示技能`），可在 `~/.gemini/antigravity-cli/statusline.sh` 中加入以下零子进程 bash 片段，实现 **`◈ 已加载技能 (~仅提示技能)`** 与 **`◇ ~仅提示技能`** 分层展示（并支持在无 `SESSION_ID` 时从 `TRANSCRIPT_PATH` 自动兜底提取会话 ID）：

```bash
SF_SID="${SESSION_ID:-}"
if [ -z "$SF_SID" ] && [ -n "${TRANSCRIPT_PATH:-}" ]; then
  case "$TRANSCRIPT_PATH" in
    */brain/*/.system_generated/*)
      SF_SID="${TRANSCRIPT_PATH#*/brain/}"
      SF_SID="${SF_SID%%/*}"
      ;;
  esac
fi
if [ -n "$SF_SID" ]; then
  SF_SAFE_SID="${SF_SID//[^a-zA-Z0-9._-]/_}"
  SF_SAFE_SID="${SF_SAFE_SID:0:96}"
  SF_ACTIVE_FILE="${HOME}/.gemini/antigravity-cli/plugin_data/skill-funnel/active/${SF_SAFE_SID}.txt"
  if [ -f "$SF_ACTIVE_FILE" ] && [ -r "$SF_ACTIVE_FILE" ]; then
    SF_ACTIVE=""
    SF_HINTS=""
    IFS='|' read -r SF_ACTIVE SF_HINTS < "$SF_ACTIVE_FILE" || true
    SF_ACTIVE="${SF_ACTIVE//[[:cntrl:]]/}"
    SF_HINTS="${SF_HINTS//[[:cntrl:]]/}"
    if [ -n "$SF_ACTIVE" ] && [ -n "$SF_HINTS" ]; then
      add_seg "skill" "${FG_B_MAGENTA}◈${R} ${FG_WHITE}${SF_ACTIVE}${R} ${FG_GRAY}(~${SF_HINTS})${R}"
    elif [ -n "$SF_ACTIVE" ]; then
      add_seg "skill" "${FG_B_MAGENTA}◈${R} ${FG_WHITE}${SF_ACTIVE}${R}"
    elif [ -n "$SF_HINTS" ]; then
      add_seg "skill" "${FG_CYAN}◇${R} ${FG_GRAY}~${SF_HINTS}${R}"
    fi
  fi
fi
```

---

## 运行依赖、安全与隐私边界

- **运行环境**：Node.js `>= 20.0.0`，**零第三方 npm 依赖**。
- **本机热桥接**：`mcp-server.mjs` 在 `127.0.0.1` 随机端口启动可选 HTTP 热桥接，采用 32 字节随机 Bearer Token（`bridge.json`，`0600` 权限，常量时间校验）；沙箱禁止绑定本地端口时自动优雅降级，不影响 MCP 工具使用。
- **并发与原子写安全**：内置按 `sessionId` 串行异步锁（`withSessionLock`）与随机后缀原子写，避免并发 `PreToolUse` / `skill_load` 写入竞争。
- **文件读写范围**：只读技能目录、`<appDataDir>/mcp/`、`mcp_config.json` 与可选配置文件；仅写入 `PLUGIN_DATA` 目录下的运行时缓存与会话文件，不改动用户代码仓库。
- **网络访问**：
  - `rerankProvider: "none"`：**100% 本地离线**，零外发请求。
  - `rerankProvider: "jev"`：仅向 `https://api.typesafe.ai/v1/systemone` 发送**脱敏后**的提问摘要（≤ 500 字符）与候选技能简短摘要。
  - `rerankProvider: "openai-compatible"`：仅发送至你自行配置的 `localLlmBaseUrl`。

---

## 本地测试

```bash
node test/smoke-test.mjs
# 可选真实 TypeSafe Jev 联调测试（需配置 TYPESAFE_API_KEY）：
SKILL_FUNNEL_LIVE_JEV_TEST=1 node test/smoke-test.mjs
# Antigravity 官方插件严格校验：
agy plugin validate --strict .
```

## 许可证

[MIT](./LICENSE)
