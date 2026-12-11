const REDACT_PATTERNS = [
  // Fenced code blocks often carry private code, logs, or secrets.
  [/```[\s\S]*?```/g, " [code omitted] "],
  // Embedded credentials in URIs (e.g. mongodb://user:pass@host, https://user:pass@host).
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, "$1[redacted]:[redacted]@"],
  // Common provider and bearer tokens.
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [redacted]"],
  [/\b(?:sk|ts|pk|rk|ghp|gho|glpat|xoxb|xoxp|AIza)[-_A-Za-z0-9]{12,}\b/g, "[redacted-key]"],
  // Key-value assignments for credentials.
  [/\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH)[A-Z0-9_]*)\s*[:=]\s*["']?[^\s"'`]{6,}["']?/gi, "$1=[redacted]"],
  // Sensitive URL query params.
  [/([?&](?:api_?key|token|secret|key|auth|password|sig)=)[^&\s]+/gi, "$1[redacted]"],
  // Long opaque hex or base64-like tokens.
  [/\b[a-f0-9]{32,}\b/gi, "[redacted-hex]"],
  [/\b[A-Za-z0-9+/=_-]{48,}\b/g, "[redacted-secret]"],
  // Strip local OS username from absolute paths.
  [/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s]+/gi, "$1[user]"],
  [/(\/(?:home|Users)\/)[^/\s]+/g, "$1[user]"],
];

export function sanitizePromptForExternal(rawPrompt, maxChars = 500) {
  if (typeof rawPrompt !== "string") return "";
  let text = rawPrompt;
  for (const [pattern, replacement] of REDACT_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  text = text.replace(/\s+/g, " ").trim();
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.72)).trimEnd();
  const tail = text.slice(-Math.floor(maxChars * 0.22)).trimStart();
  return `${head} ... ${tail}`.slice(0, maxChars);
}

const LOW_SIGNAL_EXACT_RE =
  /^(?:好的|好|行|可以|嗯|收到|继续|继续吧|开始吧|好的开始吧|谢谢|感谢|明白|了解|知道了|没问题|对的|是的|不用了|算了|先这样|下一步|再试一次|重试一下|按计划执行|确认|ok|okay|yes|no|thanks|thx|continue|go|sure|yep|nope|gotit|done|retry)$/iu;

const TASK_ACTION_RE =
  /(?:修复|排查|调试|优化|重构|实现|新增|添加|编写|写一个|创建|删除|迁移|审查|复核|提交|发布|部署|同步|测试|设计|分析|定位|报错|异常|崩溃|故障|接口|数据库|脚本|配置|文档|看板|fix|debug|review|refactor|implement|create|write|build|deploy|test|commit|audit|optimize|migrate|error|bug|crash|query)/iu;

const META_STATUS_QUESTION_RE =
  /(?:(?:这个|刚才|当前|现在|刚才整个).{0,12}(?:插件|工具|路由|会话|回复|模型|技能).{0,12}(?:正常|正确|生效|工作|使用过|触发|好用|怎么样|了吗|吗)|(?:好了吗|完成没|怎么样了|是什么状态|正常吗|正确吗|对吗|行吗|生效了吗|用上了吗)$)/iu;

const MODE_PREFIX_SLASH_RE = /^\/(?:plan|boost|goal|grill-me|teamwork)\s+/i;
const PURE_CONTROL_SLASH_RE = /^\/(?:skill-status|compact|clear|help|exit|quit|plugin|plugins|mcp|hooks|skills|agents|usage|models|artifact|status|login|logout|settings|effort|mode|cost)(?:\s|$)/i;

export function stripLeadingModeSlash(rawPrompt) {
  if (typeof rawPrompt !== "string") return "";
  return rawPrompt.trim().replace(MODE_PREFIX_SLASH_RE, "").trim();
}

export function isLowSignalPrompt(rawPrompt) {
  if (typeof rawPrompt !== "string") return true;
  const trimmed = rawPrompt.trim();
  // Bare slash command without arguments (e.g. "/compact", "/help") or known control commands.
  if (/^\/[a-z0-9_-]+$/i.test(trimmed)) {
    return true;
  }
  if (PURE_CONTROL_SLASH_RE.test(trimmed) && !trimmed.includes("\n")) {
    return true;
  }
  const effective = stripLeadingModeSlash(trimmed);
  const compact = effective.replace(/[\s,.!?;:，。！？；：、'"`()（）[\]【】]+/g, "").trim();
  if (!compact) return true;
  if (LOW_SIGNAL_EXACT_RE.test(compact)) {
    return true;
  }
  if (compact.length < 4 && !/[A-Za-z0-9_-]{3,}/.test(compact)) {
    return true;
  }
  if (compact.length <= 32 && !TASK_ACTION_RE.test(compact) && META_STATUS_QUESTION_RE.test(compact)) {
    return true;
  }
  return false;
}
