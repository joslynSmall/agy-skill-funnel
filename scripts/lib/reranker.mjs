const RERANK_CACHE_TTL_MS = 5 * 60 * 1000;
const RERANK_CACHE_MAX = 64;
const rerankCache = new Map();

function buildRerankCacheKey(provider, model, query, candidates) {
  const ids = candidates.map((c) => c.id).join(",");
  return `${provider}|${model || ""}|${query}|${ids}`;
}

function getCachedRerank(key, candidates) {
  const entry = rerankCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > RERANK_CACHE_TTL_MS) {
    rerankCache.delete(key);
    return null;
  }
  const byId = new Map(candidates.map((c) => [c.id, c]));
  const ranked = [];
  for (const item of entry.ranked) {
    const skill = byId.get(item.id);
    if (!skill) return null;
    ranked.push({ ...item, skill });
  }
  return { ...entry.meta, latencyMs: 0, cached: true, ranked };
}

function saveCachedRerank(key, result) {
  if (!result || !result.used) return;
  if (rerankCache.size >= RERANK_CACHE_MAX) {
    const oldestKey = rerankCache.keys().next().value;
    if (oldestKey !== undefined) rerankCache.delete(oldestKey);
  }
  rerankCache.set(key, {
    savedAt: Date.now(),
    meta: {
      used: true,
      provider: result.provider,
      model: result.model,
      fallbackReason: null,
      existsProb: result.existsProb,
      usage: result.usage || null,
    },
    ranked: result.ranked.map(({ id, score, relProb, bestProb }) => ({ id, score, relProb, bestProb })),
  });
}

function clamp01(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function validateNoul(answer) {
  if (!answer || typeof answer !== "object") return null;
  const val = answer.noul;
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 1) return null;
  return val;
}

function validateChoice(answer, expectedIds) {
  if (!answer || typeof answer !== "object" || typeof answer.choice !== "string") return null;
  const probs = answer.probabilities;
  if (!probs || typeof probs !== "object") return null;
  for (const id of expectedIds) {
    const val = probs[id];
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 1) return null;
  }
  return { choice: answer.choice, probabilities: probs };
}

async function rerankWithTypeSafeJev(query, candidates, config) {
  const apiKey = config.typesafeApiKey;
  if (!apiKey) {
    return { used: false, provider: "jev", fallbackReason: "missing_api_key", latencyMs: 0, existsProb: null, ranked: [] };
  }

  const startedAt = Date.now();
  const url = `${config.typesafeBaseUrl.replace(/\/+$/, "")}/v1/systemone`;
  const compactCandidates = candidates.map((item, idx) => ({
    wireKey: `c${idx}`,
    id: item.id,
    summary: String(item.searchSummary || item.description || item.name || "").replace(/\s+/g, " ").trim().slice(0, 140),
  }));

  const criteria = Object.fromEntries(compactCandidates.map((c) => [c.wireKey, null]));
  const questions = {
    exists: {
      type: "noul",
      instructions: `Does at least one of the listed candidate_skills clearly match and help with this user request: "${query}"?`,
      criteria: {
        true: "At least one listed candidate skill's documented scope directly applies and is materially helpful for the user's concrete engineering, product/UX review, architecture, planning, debugging, code review, documentation, or workflow request",
        false: "None of the listed candidate skills directly match the request (even if it is a valid coding/debugging task), OR it is casual chitchat, a brief confirmation, or a meta-question about the assistant/plugin/session",
      },
    },
    best: {
      type: "choice",
      instructions: `Which candidate skill is the best match for this user request: "${query}"?`,
      criteria,
    },
  };

  const state = {
    user_request: query,
    candidate_skills: compactCandidates.map((c) => ({ key: c.wireKey, id: c.id, summary: c.summary })),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.rerankTimeoutMs);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: config.jevModel || "jev-latest",
        state,
        questions,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      return {
        used: false,
        provider: "jev",
        fallbackReason: `http_${response.status}`,
        latencyMs: Date.now() - startedAt,
        existsProb: null,
        ranked: [],
      };
    }

    const payload = await response.json();
    const answers = payload?.answers;
    if (!answers || typeof answers !== "object") {
      return {
        used: false,
        provider: "jev",
        fallbackReason: "invalid_response",
        latencyMs: Date.now() - startedAt,
        existsProb: null,
        ranked: [],
      };
    }

    const existsProb = validateNoul(answers.exists);
    const bestAnswer = validateChoice(answers.best, compactCandidates.map((c) => c.wireKey));
    if (existsProb === null || bestAnswer === null) {
      return {
        used: false,
        provider: "jev",
        fallbackReason: "invalid_answer_shape",
        latencyMs: Date.now() - startedAt,
        existsProb,
        ranked: [],
      };
    }

    const ranked = compactCandidates.map((candidate, idx) => {
      const bestProb = clamp01(bestAnswer.probabilities[candidate.wireKey] ?? 0);
      const combinedScore = clamp01(existsProb * bestProb);
      return {
        skill: candidates[idx],
        id: candidate.id,
        score: Number(combinedScore.toFixed(4)),
        relProb: null,
        bestProb: Number(bestProb.toFixed(4)),
      };
    });

    ranked.sort((a, b) => b.score - a.score || (b.bestProb || 0) - (a.bestProb || 0));

    return {
      used: true,
      provider: "jev",
      model: typeof payload.model === "string" ? payload.model : config.jevModel,
      fallbackReason: null,
      latencyMs: Date.now() - startedAt,
      existsProb: Number(existsProb.toFixed(4)),
      usage: payload.usage || null,
      ranked,
    };
  } catch (error) {
    const timedOut = error && error.name === "AbortError";
    return {
      used: false,
      provider: "jev",
      fallbackReason: timedOut ? "timeout" : "network_error",
      latencyMs: Date.now() - startedAt,
      existsProb: null,
      ranked: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

async function rerankWithOpenAiCompatible(query, candidates, config) {
  if (!config.localLlmBaseUrl || !config.localLlmModel) {
    return {
      used: false,
      provider: "openai-compatible",
      fallbackReason: "missing_local_llm_config",
      latencyMs: 0,
      existsProb: null,
      ranked: [],
    };
  }

  const startedAt = Date.now();
  const base = config.localLlmBaseUrl.replace(/\/+$/, "");
  const url = base.endsWith("/v1") ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
  const listText = candidates
    .map((c) => `- ${c.id}: ${(c.searchSummary || c.description || c.name).slice(0, 260)}`)
    .join("\n");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.rerankTimeoutMs);

  try {
    const headers = { "Content-Type": "application/json" };
    if (config.localLlmApiKey) headers.Authorization = `Bearer ${config.localLlmApiKey}`;

    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: config.localLlmModel,
        temperature: 0,
        max_tokens: 256,
        messages: [
          {
            role: "system",
            content:
              "You route user requests to candidate skills. Reply ONLY with strict JSON: " +
              '{"exists": boolean, "scores": {"<skill_id>": number_between_0_and_1}}. No markdown.',
          },
          {
            role: "user",
            content: `User request: ${query}\n\nCandidate skills:\n${listText}`,
          },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      return {
        used: false,
        provider: "openai-compatible",
        fallbackReason: `http_${response.status}`,
        latencyMs: Date.now() - startedAt,
        existsProb: null,
        ranked: [],
      };
    }

    const payload = await response.json();
    const rawContent = payload?.choices?.[0]?.message?.content || "";
    const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return {
        used: false,
        provider: "openai-compatible",
        fallbackReason: "invalid_json_reply",
        latencyMs: Date.now() - startedAt,
        existsProb: null,
        ranked: [],
      };
    }

    const parsed = JSON.parse(jsonMatch[0]);
    const existsProb = parsed.exists === false ? 0.1 : 0.9;
    const scoreMap = parsed.scores && typeof parsed.scores === "object" ? parsed.scores : {};
    const ranked = candidates
      .map((skill) => ({
        skill,
        id: skill.id,
        score: Number(clamp01((Number(scoreMap[skill.id]) || 0) * (parsed.exists === false ? 0.2 : 1)).toFixed(4)),
        relProb: Number(clamp01(Number(scoreMap[skill.id]) || 0).toFixed(4)),
        bestProb: null,
      }))
      .sort((a, b) => b.score - a.score);

    return {
      used: true,
      provider: "openai-compatible",
      model: config.localLlmModel,
      fallbackReason: null,
      latencyMs: Date.now() - startedAt,
      existsProb,
      ranked,
    };
  } catch (error) {
    const timedOut = error && error.name === "AbortError";
    return {
      used: false,
      provider: "openai-compatible",
      fallbackReason: timedOut ? "timeout" : "network_error",
      latencyMs: Date.now() - startedAt,
      existsProb: null,
      ranked: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function rerankCandidates(query, candidates, config) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { used: false, provider: config.rerankProvider, fallbackReason: "no_candidates", latencyMs: 0, existsProb: 0, ranked: [] };
  }
  if (config.rerankProvider === "none") {
    return { used: false, provider: "none", fallbackReason: "disabled", latencyMs: 0, existsProb: null, ranked: [] };
  }
  const modelKey = config.rerankProvider === "openai-compatible" ? config.localLlmModel : config.jevModel;
  const cacheKey = buildRerankCacheKey(config.rerankProvider, modelKey, query, candidates);
  const cached = getCachedRerank(cacheKey, candidates);
  if (cached) return cached;

  const result =
    config.rerankProvider === "openai-compatible"
      ? await rerankWithOpenAiCompatible(query, candidates, config)
      : await rerankWithTypeSafeJev(query, candidates, config);
  if (result.used) saveCachedRerank(cacheKey, result);
  return result;
}
