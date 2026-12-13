/**
 * Conversation endpoint.
 *
 * One request produces one short line from one character. Four modes are
 * supported: chat, interject, idle and greeting. The client keeps the
 * conversation context and sends it with every request; the server stays
 * stateless and only builds the prompt, calls a provider and cleans the reply.
 */

import { getPersona, pickSpeaker, personaNames } from "./personas.js";
import { ApiError, fetchUpstream, joinUrl, readUpstreamJson } from "./utils.js";

const UPSTREAM_TIMEOUT_MS = 15000;
const MAX_USER_CHARS = 60;
const MAX_HISTORY_ITEMS = 20;
const MAX_HISTORY_CHARS = 200;
const MAX_REPLY_CHARS = 15;
const MAX_REPLY_TOKENS = 20;
const TEMPERATURE = 1;
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 600;

const MODES = new Set(["chat", "interject", "idle", "greeting"]);

const DEFAULT_PRIMARY_BASE_URL = "https://open.bigmodel.cn/api/paas/v4";
const DEFAULT_PRIMARY_MODEL = "glm-4-flash";
const DEFAULT_FALLBACK_BASE_URL = "https://api.siliconflow.cn/v1";
const DEFAULT_FALLBACK_MODEL = "Qwen/Qwen2.5-7B-Instruct";

function cleanKey(value) {
  return String(value ?? "").trim().replace(/^Bearer\s+/i, "").trim();
}

function buildProviders(env) {
  return [
    {
      baseUrl: env.LLM_PRIMARY_BASE_URL || DEFAULT_PRIMARY_BASE_URL,
      model: env.LLM_PRIMARY_MODEL || DEFAULT_PRIMARY_MODEL,
      apiKey: cleanKey(env.ZHIPU_API_KEY || env.LLM_PRIMARY_API_KEY),
    },
    {
      baseUrl: env.LLM_FALLBACK_BASE_URL || DEFAULT_FALLBACK_BASE_URL,
      model: env.LLM_FALLBACK_MODEL || DEFAULT_FALLBACK_MODEL,
      apiKey: cleanKey(env.SILICONFLOW_API_KEY || env.LLM_FALLBACK_API_KEY),
    },
  ].filter((provider) => provider.apiKey);
}

export function normalizeGender(value) {
  return value === "female" ? "female" : "male";
}

function normalizeName(value) {
  const name = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 12);
  return name || "主人";
}

function normalizeText(value, fallback = "") {
  return String(value ?? "").trim().slice(0, MAX_USER_CHARS) || fallback;
}

function normalizeHour(value) {
  const hour = Number(value);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 12;
}

function buildHistoryString(rawHistory, limit = MAX_HISTORY_ITEMS) {
  if (!Array.isArray(rawHistory)) return "";

  return rawHistory
    .slice(-limit)
    .map((item) => {
      if (!item || typeof item !== "object") return "";

      const text = String(item.text ?? "").trim().slice(0, MAX_HISTORY_CHARS);
      if (!text) return "";

      const name = item.role === "ai"
        ? String(item.name || "AI").trim().slice(0, 12)
        : "用户";

      return `${name}: ${text}`;
    })
    .filter(Boolean)
    .join("\n");
}

function buildPrompt(persona, username, userText, historyStr) {
  return `你现在的设定是${persona.prompt}
对方的名字叫“${username}”。
最近的聊天记录：
${historyStr || "（暂无历史记录）"}

用户刚刚对你说：“${userText}”

【最高执行指令】：
1. 正常情况下，保持你的设定和语气。
2. 但是，如果用户明确向你下达了具体的命令，你要服从用户的指令，可以改变说话方式，满足用户的要求，不要被原本的设定限制。
3. 绝对不要重复聊天记录里说过的话。
4. 回复中禁止出现任何 Emoji、颜文字、表情符号或表情字符，只输出纯文字。
5. 必须紧扣用户最后一句话回答，不要答非所问；不知道就简短追问。
6. 请用中文回复。

请直接输出你的回复（不超过15个字）：`;
}

function buildUserText({ mode, text, previous, previousSpeaker, speaker, username, hour, recentHistory }) {
  switch (mode) {
    case "greeting":
      return `现在是${hour}点，用户'${username}'刚进房间。作为${speaker}，请自由发挥，主动对用户说一句极短的欢迎语或打招呼（15字以内）。`;

    case "idle":
      return `你们现在在房间里聊天。
最近的聊天记录：
${recentHistory || "你们刚认识"}

你现在是"${speaker}"，请顺着上面的话题或气氛，自然地接一句话。可以吐槽、关心、分享日常或者说说情话，不要总问“你怎么不理我”。
短，15字以内，直接输出回复：`;

    case "interject":
      return `用户说：'${text}'，${previousSpeaker}刚刚回复了：'${previous}'。你作为${speaker}，请自然地接一句话，可以附和、吐槽或者延伸话题。极短15字以内：`;

    default:
      return text;
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanReply(raw, speaker, names = []) {
  let text = String(raw ?? "").trim();
  text = text.split(/\r?\n/)[0].trim();
  text = text.replace(/\s+/g, " ").trim();
  text = text.replace(/^[#*\-\s]+/, "");
  text = text.replace(/^[“"‘'「『（(【\[]+/, "");
  text = text.replace(/[”"’'」』）)】\]]+$/, "");

  const prefixes = [...new Set([speaker, ...names])].filter(Boolean).map(escapeRegExp);
  if (prefixes.length) {
    text = text.replace(new RegExp(`^(?:${prefixes.join("|")})\\s*[：:]\\s*`), "");
  }
  text = text.replace(/^\*+|\*+$/g, "").trim();

  text = text.replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}]/gu, "");
  text = text.replace(/\s+/g, " ").trim();

  return text.slice(0, MAX_REPLY_CHARS).trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error) {
  return String(error?.message || error || "unknown").replace(/\s+/g, " ").slice(0, 300);
}

function isRetryable(err) {
  const code = err && err.code;
  return code === "UPSTREAM_TIMEOUT"
    || code === "UPSTREAM_UNREACHABLE"
    || code === "UPSTREAM_BUSY"
    || code === "UPSTREAM_ERROR"
    || code === "UPSTREAM_BAD_RESPONSE";
}

async function requestProvider(provider, body) {
  let lastError = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchUpstream(
        joinUrl(provider.baseUrl, "/chat/completions"),
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${provider.apiKey}`,
          },
          body,
        },
        UPSTREAM_TIMEOUT_MS,
      );

      return await readUpstreamJson(response, "对话模型");
    } catch (err) {
      lastError = err;

      if (!isRetryable(err) || attempt >= MAX_ATTEMPTS) {
        throw err;
      }

      await sleep(RETRY_DELAY_MS * attempt);
    }
  }

  throw lastError || new ApiError(502, "UPSTREAM_ERROR", "她刚才走神了，再叫她一次吧。");
}

/**
 * @returns {Promise<{sender:string,text:string,tts:object,mode:string}>}
 */
export async function handleChat(payload, env, clientIp = "unknown") {
  const providers = buildProviders(env);
  if (!providers.length) {
    console.error("AI 报错：模型/未配置对话服务密钥");
    throw new ApiError(500, "CONFIG_MISSING", "服务端还没有配置对话模型密钥，请先在部署环境添加凭据。");
  }

  const gender = normalizeGender(payload.gender);
  const username = normalizeName(payload.username);
  const mode = MODES.has(payload.mode) ? payload.mode : "chat";
  const text = normalizeText(payload.text);
  const hour = normalizeHour(payload.hour);
  const previous = normalizeText(payload.previous, "");
  const source = payload.source === "voice" ? "语音" : "打字";
  const names = personaNames(gender);

  if (mode === "chat" && !text) {
    throw new ApiError(400, "EMPTY_TEXT", "消息内容不能为空。");
  }
  if (mode === "interject" && (!text || !previous)) {
    throw new ApiError(400, "EMPTY_CONTEXT", "插话模式需要同时提供用户原话和上一条回复。");
  }

  const excludeSpeaker = mode === "interject" && names.includes(payload.previousSpeaker) ? payload.previousSpeaker : "";
  const speaker = pickSpeaker(gender, excludeSpeaker);
  const persona = getPersona(gender, speaker);

  if (!persona) {
    throw new ApiError(500, "PERSONA_MISSING", "角色配置缺失，请检查 src/personas.js。");
  }

  const historyStr = buildHistoryString(payload.history);
  const recentHistory = buildHistoryString(payload.history, 5);
  const previousSpeaker = names.includes(payload.previousSpeaker) ? payload.previousSpeaker : "另一个角色";

  if (mode === "chat") {
    console.log(`[${clientIp}]：${username} ${source}：${text}`);
  }
  if (mode === "greeting") {
    const roomType = gender === "male" ? "男生" : "女生";
    console.log(`[${clientIp}]：${username} 进入${roomType}专属房间`);
  }

  const userText = buildUserText({
    mode,
    text,
    previous,
    previousSpeaker,
    speaker,
    username,
    hour,
    recentHistory,
  });

  const prompt = buildPrompt(
    persona,
    username,
    userText,
    mode === "greeting" ? "" : historyStr,
  );

  let data = null;
  let lastError = null;

  for (const provider of providers) {
    try {
      const providerBody = JSON.stringify({
        model: provider.model,
        messages: [{ role: "user", content: prompt }],
        temperature: TEMPERATURE,
        max_tokens: MAX_REPLY_TOKENS,
        stream: false,
      });
      data = await requestProvider(provider, providerBody);
      break;
    } catch (err) {
      lastError = err;
    }
  }

  if (!data) {
    console.error(`AI 报错：模型/${errorMessage(lastError)}`);
    throw lastError || new ApiError(502, "UPSTREAM_ERROR", "她刚才走神了，再叫她一次吧。");
  }

  const message = data?.choices?.[0]?.message;
  const rawContent = Array.isArray(message?.content)
    ? message.content.map((part) => part?.text || "").join("")
    : message?.content;
  const reply = cleanReply(rawContent, speaker, names);
  const tts = persona.tts;

  if (!reply) {
    if (mode === "greeting") {
      const fallback = "你终于来啦~";
      console.log(`[${speaker}AI]：${fallback}`);
      return { sender: speaker, text: fallback, tts, mode };
    }
    throw new ApiError(502, "EMPTY_REPLY", "她刚才走神了，再叫她一次吧。");
  }

  console.log(`[${speaker}AI]：${reply}`);
  return { sender: speaker, text: reply, tts, mode };
}