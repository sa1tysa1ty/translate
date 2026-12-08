// Cloudflare Worker: the only place that holds the Anthropic API key.
// It checks the access code, enforces daily limits, and streams the
// translation from the Claude API back to the web page.

import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_PROMPT } from "./prompt.js";

const LANG_NAMES = { auto: "自动识别", en: "英语", fr: "法语", de: "德语" };

export default {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/health") {
        // Self-check: shows whether the settings reached the Worker, never their values.
        const names = [...parseCodes(env).values()];
        return json({
          ok: true,
          version: "2026-12-08b",
          api_key_set: Boolean(env.ANTHROPIC_API_KEY),
          access_codes_set: Boolean(env.ACCESS_CODES),
          users_count: names.length,
          kv_bound: Boolean(env.USAGE),
          allowed_origins: env.ALLOWED_ORIGINS || "",
        }, 200, cors);
      }
      if (request.method !== "POST") return json({ error: "Not found" }, 404, cors);
      if (!cors["Access-Control-Allow-Origin"]) return json({ error: "此网址未获授权使用本服务。" }, 403, cors);

      const body = await request.json().catch(() => null);
      if (!body) return json({ error: "请求格式错误。" }, 400, cors);

      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const user = await checkCode(body.code, ip, env);
      if (user.error) return json({ error: user.error }, user.status, cors);

      if (url.pathname === "/api/login") {
        return json({ ok: true, name: user.name, remaining: await remainingFor(user.name, env) }, 200, cors);
      }
      if (url.pathname === "/api/translate") return translate(body, user.name, env, ctx, cors);
      return json({ error: "Not found" }, 404, cors);
    } catch (err) {
      console.error(err);
      return json({ error: "服务器出错，请稍后再试。" }, 500, cors);
    }
  },
};

// ---------- access codes ----------

function parseCodes(env) {
  // ACCESS_CODES secret looks like: "alice:sunflower-42, bob:quiet-river-7"
  const map = new Map();
  // Tolerant of Chinese punctuation, quotes, spaces and line breaks.
  const raw = (env.ACCESS_CODES || "").replace(/[\u201c\u201d"'`]/g, "").replace(/\uff1a/g, ":");
  for (const pair of raw.split(/[,\uff0c;\uff1b\n]+/)) {
    const i = pair.indexOf(":");
    if (i > 0) map.set(pair.slice(i + 1).trim(), pair.slice(0, i).trim());
    else if (pair.trim()) map.set(pair.trim(), pair.trim()); // a bare code also works
  }
  return map;
}

async function checkCode(code, ip, env) {
  const failKey = `fail:${ip}`;
  const fails = Number((await env.USAGE.get(failKey)) || 0);
  if (fails >= 10) return { error: "尝试次数过多，请一小时后再试。", status: 429 };

  const codes = parseCodes(env);
  if (codes.size === 0) return { error: "服务器没有读到 ACCESS_CODES 设置，请检查 Cloudflare 的 Variables and Secrets。", status: 500 };
  let name = null;
  const typed = typeof code === "string" ? code.trim().replace(/^.*[:\uff1a]/, "") : "";
  for (const [c, n] of codes) if (typed && safeEqual(typed, c)) name = n;
  if (!name) {
    await env.USAGE.put(failKey, String(fails + 1), { expirationTtl: 3600 });
    return { error: "访问码不正确。", status: 401 };
  }
  return { name };
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------- daily limits ----------

function today() {
  // Days roll over at midnight Beijing time (UTC+8).
  return new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
}

async function remainingFor(name, env) {
  const used = Number((await env.USAGE.get(`u:${today()}:${name}`)) || 0);
  return Math.max(0, Number(env.DAILY_REQUESTS_PER_USER || 30) - used);
}

async function budgetLeftUsd(env) {
  const spentMicro = Number((await env.USAGE.get(`cost:${today()}`)) || 0);
  return Number(env.DAILY_BUDGET_USD || 3) - spentMicro / 1e6;
}

async function recordUsage(name, usage, env) {
  const day = today();
  const opts = { expirationTtl: 3 * 86400 };
  const pin = Number(env.PRICE_INPUT_PER_MTOK || 2);
  const pout = Number(env.PRICE_OUTPUT_PER_MTOK || 10);
  const usd =
    ((usage.input_tokens || 0) * pin +
      (usage.cache_creation_input_tokens || 0) * pin * 1.25 +
      (usage.cache_read_input_tokens || 0) * pin * 0.1 +
      (usage.output_tokens || 0) * pout) / 1e6;
  const costKey = `cost:${day}`;
  const prev = Number((await env.USAGE.get(costKey)) || 0);
  await env.USAGE.put(costKey, String(Math.round(prev + usd * 1e6)), opts);
  console.log(JSON.stringify({ user: name, usd: usd.toFixed(4), usage }));
}

// ---------- translation ----------

async function translate(body, name, env, ctx, cors) {
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const maxChars = Number(env.MAX_INPUT_CHARS || 20000);
  if (!text) return json({ error: "请先输入要翻译的文本。" }, 400, cors);
  if (text.length > maxChars) return json({ error: `单次最多 ${maxChars} 个字符，请分段。` }, 400, cors);

  if ((await remainingFor(name, env)) <= 0)
    return json({ error: "你今天的翻译次数已用完，明天（北京时间零点后）再来。" }, 429, cors);
  if ((await budgetLeftUsd(env)) <= 0)
    return json({ error: "今天全站的翻译额度已用完，明天再来。" }, 429, cors);

  // Count the request up front, so parallel requests cannot exceed the limit by much.
  const userKey = `u:${today()}:${name}`;
  const used = Number((await env.USAGE.get(userKey)) || 0);
  await env.USAGE.put(userKey, String(used + 1), { expirationTtl: 3 * 86400 });

  const lang = LANG_NAMES[body.sourceLang] ? body.sourceLang : "auto";
  const wants = [];
  wants.push(`原文语言：${LANG_NAMES[lang]}。`);
  if (body.bilingual) wants.push("请使用对照模式。");
  if (body.notes) wants.push("请在译文后附上术语与译者说明。");
  const previous = typeof body.previous === "string" ? body.previous.slice(-1500) : "";
  let userContent = wants.join("") + "\n\n";
  if (previous) userContent += `<previous_translation>\n${previous}\n</previous_translation>\n\n`;
  userContent += `<source>\n${text}\n</source>`;

  // ANTHROPIC_BASE_URL is only for local testing; leave it unset in production.
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, baseURL: env.ANTHROPIC_BASE_URL || undefined });
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const send = (obj) => writer.write(encoder.encode(JSON.stringify(obj) + "\n"));

  const run = async () => {
    try {
      const stream = client.beta.messages.stream({
        model: env.MODEL || "claude-sonnet-5-5",
        max_tokens: 64000,
        output_config: { effort: env.EFFORT || "medium" },
        // If the model declines a passage, the API retries it on a fallback model.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: userContent }],
      });
      for await (const event of stream) {
        if (event.type === "content_block_start" && event.content_block.type === "thinking") {
          await send({ s: "thinking" });
        } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          await send({ t: event.delta.text });
        }
      }
      const final = await stream.finalMessage();
      ctx.waitUntil(recordUsage(name, final.usage, env));
      const stop = final.stop_reason;
      if (stop === "refusal") await send({ error: "模型拒绝翻译这段内容。" });
      if (stop === "max_tokens") await send({ error: "这段太长，译文被截断了，请把原文分得更短。" });
      await send({ done: true, stop, remaining: Math.max(0, Number(env.DAILY_REQUESTS_PER_USER || 30) - used - 1) });
    } catch (err) {
      console.error(err);
      let msg = "翻译服务出错，请稍后再试。";
      if (err instanceof Anthropic.AuthenticationError) msg = "服务器的 API 密钥无效，请联系管理员。";
      else if (err instanceof Anthropic.PermissionDeniedError) msg = "API 账户没有权限或余额不足，请联系管理员。";
      else if (err instanceof Anthropic.RateLimitError) msg = "请求太频繁或账户额度已到上限，请稍后再试。";
      else if (err instanceof Anthropic.BadRequestError) msg = "请求被拒绝（可能是账户余额不足或参数错误），请联系管理员。";
      else if (err instanceof Anthropic.APIError && err.status >= 500) msg = "Claude 服务暂时繁忙，请稍后再试。";
      await send({ error: msg }).catch(() => {});
    } finally {
      await writer.close().catch(() => {});
    }
  };
  ctx.waitUntil(run());

  return new Response(readable, {
    headers: { ...cors, "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// ---------- helpers ----------

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = allowed.includes("*") || allowed.includes(origin);
  return {
    ...(ok ? { "Access-Control-Allow-Origin": origin } : {}),
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
  });
}
