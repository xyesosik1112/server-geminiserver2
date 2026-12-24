const crypto = require("crypto");

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const APP_PASSWORD = process.env.APP_PASSWORD || "";
const STATS_PASSWORD = process.env.STATS_PASSWORD || "";
const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
const GEMINI_TIMEOUT_MS = 90000;

const REDIS_URL = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "").replace(/\/+$/, "");
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "";
const REDIS_ENABLED = Boolean(REDIS_URL && REDIS_TOKEN);
const DAY_TTL_SEC = 90 * 24 * 60 * 60;

const quotaZeroModels = new Set(["gemini-4-neon", "gemini-2.5-flash"]);

const CURATED_SLOTS = [
  { key: "helium", re: /^gemini-4-helium/i, fallbackId: "gemini-4-helium", label: "🧠 Сложные задачи · Helium 4", description: "Для сложных задач и глубокого разбора" },
  { key: "hydrogen", re: /^gemini-4-hydrogen/i, fallbackId: "gemini-4-hydrogen", label: "⚖️ На каждый день · Hydrogen 4", description: "Баланс ума и скорости на каждый день" },
  { key: "flash38", re: /^gemini-3\.8-flash/i, fallbackId: "gemini-3.8-flash", label: "⚡ Быстрая · 3.8 Flash", description: "Шустрые ответы и разбор фото" },
  { key: "flashlite", re: /^gemini-3\.5-flash-lite/i, fallbackId: "gemini-3.5-flash-lite", label: "🪶 Простые вопросы · 3.5 Lite", description: "Максимально лёгкая и быстрая" },
];

const DIAGRAM_SYSTEM_INSTRUCTION =
  "Если пользователь просит нарисовать схему, блок-схему, чертёж, график, геометрическую фигуру, физическую схему или учебную иллюстрацию, рисуй её прямо в ответе: " +
  "для геометрии, графиков, дробей, векторов, физических, электрических схем и наглядных учебных картинок (например, пицца/доли/прямоугольник) используй блок ```svg ... ``` с явным viewBox, тёмным прозрачным или #0f131b фоном, чёткими контрастными линиями и читаемыми подписями на русском (sans-serif, без внешних ссылок и скриптов); " +
  "для блок-схем, алгоритмов, таблиц процессов, иерархий и диаграмм последовательностей используй блок ```mermaid ... ``` строго по синтаксису Mermaid v11: используй простые латинские ID узлов (A, B, C), ВСЕГДА оборачивай русский текст и подписи со скобками/двоеточиями/знаками дроби в двойные кавычки (например A[\"Текст (1/2)\"]), не используй HTML-теги и символы ; внутри подписей.";

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

function readRawBody(req, limitBytes = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function checkAuth(req) {
  if (!APP_PASSWORD) return true;
  return safeEqual(req.headers["x-app-password"] || "", APP_PASSWORD);
}

function checkStatsAuth(req, res) {
  if (!STATS_PASSWORD) {
    sendJson(res, 503, {
      error: "На сервере не задана переменная STATS_PASSWORD. Добавь её в Vercel → Settings → Environment Variables.",
      needsSetup: true,
    });
    return false;
  }
  const provided = req.headers["x-stats-password"] || "";
  if (!safeEqual(provided, STATS_PASSWORD)) {
    sendJson(res, 401, { error: "Неверный пароль статистики." });
    return false;
  }
  return true;
}

function safeDecode(val, fallback) {
  if (!val) return fallback;
  try {
    return decodeURIComponent(String(val));
  } catch {
    return String(val);
  }
}

function getMskDateKey(ts = Date.now()) {
  const d = new Date(ts + 3 * 60 * 60 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseUA(uaRaw) {
  const ua = String(uaRaw || "");
  let os = "Другая ОС";
  if (/Android/i.test(ua)) os = "Android";
  else if (/iPhone|iPad|iPod/i.test(ua)) os = "iOS";
  else if (/Windows/i.test(ua)) os = "Windows";
  else if (/Mac OS X|Macintosh/i.test(ua)) os = "macOS";
  else if (/Linux/i.test(ua)) os = "Linux";
  else if (/curl|python|bot|fetch/i.test(ua)) os = "Бот/CLI";

  let browser = "Браузер";
  if (/YaBrowser/i.test(ua)) browser = "Yandex";
  else if (/SamsungBrowser/i.test(ua)) browser = "Samsung";
  else if (/EdgA?|Edge/i.test(ua)) browser = "Edge";
  else if (/OPR|Opera/i.test(ua)) browser = "Opera";
  else if (/Firefox|FxiOS/i.test(ua)) browser = "Firefox";
  else if (/Chrome|CriOS/i.test(ua)) browser = "Chrome";
  else if (/Safari/i.test(ua)) browser = "Safari";
  else if (/Vercel MCP Fetch/i.test(ua)) browser = "Vercel Check";
  else if (!ua) browser = "Неизвестно";

  return { os, browser };
}

function getClientMeta(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "");
  const ip = (fwd.split(",")[0] || req.headers["x-real-ip"] || "").trim().slice(0, 64) || "unknown";
  const country = String(req.headers["x-vercel-ip-country"] || "").trim().slice(0, 8);
  const city = safeDecode(req.headers["x-vercel-ip-city"], "").slice(0, 64);
  const vercelId = String(req.headers["x-vercel-id"] || "");
  const region = vercelId ? vercelId.split("::")[0].split(":")[0].slice(0, 12) : "";
  const ua = String(req.headers["user-agent"] || "").slice(0, 260);
  const { os, browser } = parseUA(ua);

  const rawCid = String(req.headers["x-client-id"] || "").trim();
  let deviceId;
  if (/^[a-zA-Z0-9_-]{4,48}$/.test(rawCid)) {
    deviceId = rawCid;
  } else {
    const h = crypto.createHash("sha256").update(`${ip}|${os}|${browser}`).digest("hex").slice(0, 10);
    deviceId = `anon-${h}`;
  }

  return { deviceId, ip, country, city, region, os, browser, ua };
}

async function redisPipeline(commands) {
  if (!REDIS_ENABLED || !Array.isArray(commands) || !commands.length) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch(`${REDIS_URL}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${REDIS_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(commands),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function hashArrayToObj(arr) {
  const out = {};
  if (!Array.isArray(arr)) return out;
  for (let i = 0; i < arr.length; i += 2) {
    out[String(arr[i])] = arr[i + 1];
  }
  return out;
}

function toNumMap(obj) {
  const out = {};
  if (!obj || typeof obj !== "object") return out;
  for (const [k, v] of Object.entries(obj)) {
    out[k] = Number(v) || 0;
  }
  return out;
}

async function trackEvent(req, opts) {
  if (!REDIS_ENABLED) return;
  try {
    const ts = Date.now();
    const dayKey = getMskDateKey(ts);
    const meta = getClientMeta(req);
    const {
      type = "visit",
      model = "",
      status = 200,
      ms = 0,
      tokensIn = 0,
      tokensOut = 0,
    } = opts || {};

    const totalKey = "gc:total";
    const dayHash = `gc:day:${dayKey}`;
    const modelsDay = `gc:models:${dayKey}`;
    const devKey = `gc:dev:${meta.deviceId}`;
    const isChat = type === "chat";
    const isUpload = type === "upload";
    const isVisit = type === "visit";
    const isOk = status >= 200 && status < 300;
    const isTimeout = status === 504;
    const isErr = !isOk;

    const cmds = [];

    if (isVisit) {
      cmds.push(["HINCRBY", totalKey, "visits", 1]);
      cmds.push(["HINCRBY", dayHash, "visits", 1]);
      cmds.push(["HINCRBY", devKey, "visits", 1]);
    } else if (isUpload) {
      cmds.push(["HINCRBY", totalKey, "uploads", 1]);
      cmds.push(["HINCRBY", dayHash, "uploads", 1]);
      cmds.push(["HINCRBY", devKey, "uploads", 1]);
      if (isErr) {
        cmds.push(["HINCRBY", totalKey, "errors", 1]);
        cmds.push(["HINCRBY", dayHash, "errors", 1]);
        cmds.push(["HINCRBY", devKey, "errors", 1]);
      }
    } else if (isChat) {
      cmds.push(["HINCRBY", totalKey, "requests", 1]);
      cmds.push(["HINCRBY", dayHash, "requests", 1]);
      cmds.push(["HINCRBY", devKey, "requests", 1]);
      if (isOk) {
        cmds.push(["HINCRBY", totalKey, "ok", 1]);
        cmds.push(["HINCRBY", dayHash, "ok", 1]);
        cmds.push(["HINCRBY", devKey, "ok", 1]);
      } else {
        cmds.push(["HINCRBY", totalKey, "errors", 1]);
        cmds.push(["HINCRBY", dayHash, "errors", 1]);
        cmds.push(["HINCRBY", devKey, "errors", 1]);
        if (isTimeout) {
          cmds.push(["HINCRBY", totalKey, "timeout", 1]);
          cmds.push(["HINCRBY", dayHash, "timeout", 1]);
          cmds.push(["HINCRBY", devKey, "timeout", 1]);
        }
      }
      if (model) {
        cmds.push(["HINCRBY", "gc:models:all", model, 1]);
        cmds.push(["HINCRBY", modelsDay, model, 1]);
        cmds.push(["EXPIRE", modelsDay, DAY_TTL_SEC]);
      }
      if (tokensIn > 0) {
        cmds.push(["HINCRBY", totalKey, "tokens_in", Math.round(tokensIn)]);
        cmds.push(["HINCRBY", dayHash, "tokens_in", Math.round(tokensIn)]);
        cmds.push(["HINCRBY", devKey, "tokens_in", Math.round(tokensIn)]);
      }
      if (tokensOut > 0) {
        cmds.push(["HINCRBY", totalKey, "tokens_out", Math.round(tokensOut)]);
        cmds.push(["HINCRBY", dayHash, "tokens_out", Math.round(tokensOut)]);
        cmds.push(["HINCRBY", devKey, "tokens_out", Math.round(tokensOut)]);
      }
    }

    cmds.push(["ZADD", "gc:days", Number(dayKey.replace(/-/g, "")), dayKey]);
    cmds.push(["EXPIRE", dayHash, DAY_TTL_SEC]);
    cmds.push(["SADD", "gc:dev_ids", meta.deviceId]);
    cmds.push(["HSETNX", devKey, "firstSeen", String(ts)]);
    const devFields = [
      "id", meta.deviceId,
      "lastSeen", String(ts),
      "lastIp", meta.ip,
      "country", meta.country,
      "city", meta.city,
      "region", meta.region,
      "os", meta.os,
      "browser", meta.browser,
      "ua", meta.ua,
    ];
    if (model) devFields.push("lastModel", model);
    cmds.push(["HSET", devKey, ...devFields]);

    const eventEntry = JSON.stringify({
      ts,
      type,
      deviceId: meta.deviceId,
      model: model || null,
      status,
      ms: ms > 0 ? Math.round(ms) : null,
      tokensIn: tokensIn > 0 ? Math.round(tokensIn) : 0,
      tokensOut: tokensOut > 0 ? Math.round(tokensOut) : 0,
      ip: meta.ip,
      country: meta.country,
      city: meta.city,
      region: meta.region,
      os: meta.os,
      browser: meta.browser,
    });
    cmds.push(["LPUSH", "gc:visits", eventEntry]);
    cmds.push(["LTRIM", "gc:visits", 0, 99]);

    await redisPipeline(cmds);
  } catch {
    // Telemetry must never break chat responses
  }
}

module.exports = async (req, res) => {
  const host = req.headers.host || "localhost";
  const parsedUrl = new URL(req.url || "/", `https://${host}`);
  const pathname = parsedUrl.searchParams.get("__path") || parsedUrl.pathname;

  if (req.method === "GET" && pathname === "/health") {
    return sendJson(res, 200, {
      ok: true,
      hasKey: Boolean(GEMINI_API_KEY),
      needsPassword: Boolean(APP_PASSWORD),
      defaultModel: DEFAULT_MODEL,
      platform: "vercel",
      statsEnabled: REDIS_ENABLED && Boolean(STATS_PASSWORD),
    });
  }

  if (req.method === "GET" && pathname === "/api/stats") {
    if (!checkStatsAuth(req, res)) return;
    if (!REDIS_ENABLED) {
      return sendJson(res, 200, {
        storageConfigured: false,
        nowMsk: getMskDateKey(),
        total: {},
        days: [],
        models: {},
        devices: [],
        events: [],
      });
    }

    const metaRes = await redisPipeline([
      ["HGETALL", "gc:total"],
      ["ZREVRANGE", "gc:days", 0, 29],
      ["HGETALL", "gc:models:all"],
      ["SMEMBERS", "gc:dev_ids"],
      ["LRANGE", "gc:visits", 0, 99],
    ]);

    if (!metaRes) {
      return sendJson(res, 502, { error: "Не удалось подключиться к Upstash Redis." });
    }

    const total = toNumMap(hashArrayToObj(metaRes[0]?.result));
    const dayKeys = Array.isArray(metaRes[1]?.result) ? metaRes[1].result : [];
    const models = toNumMap(hashArrayToObj(metaRes[2]?.result));
    const devIds = Array.isArray(metaRes[3]?.result) ? metaRes[3].result : [];
    const rawEvents = Array.isArray(metaRes[4]?.result) ? metaRes[4].result : [];

    const detailCmds = [];
    for (const dk of dayKeys) detailCmds.push(["HGETALL", `gc:day:${dk}`]);
    for (const id of devIds) detailCmds.push(["HGETALL", `gc:dev:${id}`]);

    const detailRes = detailCmds.length ? (await redisPipeline(detailCmds)) || [] : [];
    const days = dayKeys.map((dk, idx) => ({
      date: dk,
      ...toNumMap(hashArrayToObj(detailRes[idx]?.result)),
    }));

    const devices = [];
    const labelMap = {};
    for (let i = 0; i < devIds.length; i++) {
      const obj = hashArrayToObj(detailRes[dayKeys.length + i]?.result);
      if (!obj || (!obj.id && !obj.lastSeen)) continue;
      const dev = {
        id: obj.id || devIds[i],
        label: obj.label || "",
        firstSeen: Number(obj.firstSeen) || 0,
        lastSeen: Number(obj.lastSeen) || 0,
        visits: Number(obj.visits) || 0,
        requests: Number(obj.requests) || 0,
        ok: Number(obj.ok) || 0,
        errors: Number(obj.errors) || 0,
        timeout: Number(obj.timeout) || 0,
        uploads: Number(obj.uploads) || 0,
        tokensIn: Number(obj.tokens_in) || 0,
        tokensOut: Number(obj.tokens_out) || 0,
        lastModel: obj.lastModel || "",
        lastIp: obj.lastIp || "",
        country: obj.country || "",
        city: obj.city || "",
        region: obj.region || "",
        os: obj.os || "",
        browser: obj.browser || "",
        ua: obj.ua || "",
      };
      if (dev.label) labelMap[dev.id] = dev.label;
      devices.push(dev);
    }
    devices.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));

    const events = [];
    for (const s of rawEvents) {
      try {
        const ev = typeof s === "string" ? JSON.parse(s) : s;
        if (ev && typeof ev === "object") {
          ev.label = labelMap[ev.deviceId] || "";
          events.push(ev);
        }
      } catch {
        // Skip malformed entry
      }
    }

    return sendJson(res, 200, {
      storageConfigured: true,
      nowMsk: getMskDateKey(),
      total,
      days,
      models,
      devices,
      events,
    });
  }

  if (req.method === "POST" && pathname === "/api/stats/label") {
    if (!checkStatsAuth(req, res)) return;
    if (!REDIS_ENABLED) {
      return sendJson(res, 503, { error: "Хранилище Redis ещё не подключено." });
    }
    let payload;
    try {
      if (req.body && typeof req.body === "object") {
        payload = req.body;
      } else {
        const raw = await readRawBody(req, 16 * 1024);
        payload = JSON.parse(raw.toString("utf8"));
      }
    } catch {
      return sendJson(res, 400, { error: "Некорректный JSON." });
    }
    const deviceId = String(payload?.deviceId || "").trim();
    const label = String(payload?.label || "").trim().slice(0, 40);
    if (!/^[a-zA-Z0-9_-]{4,48}$/.test(deviceId)) {
      return sendJson(res, 400, { error: "Некорректный ID устройства." });
    }
    const out = await redisPipeline([["HSET", `gc:dev:${deviceId}`, "label", label]]);
    if (!out) {
      return sendJson(res, 502, { error: "Не удалось сохранить имя в Redis." });
    }
    return sendJson(res, 200, { ok: true, deviceId, label });
  }

  if (req.method === "GET" && pathname === "/api/models") {
    if (!GEMINI_API_KEY) {
      return sendJson(res, 500, { error: "Не задан GEMINI_API_KEY на сервере." });
    }
    if (!checkAuth(req)) {
      return sendJson(res, 401, { error: "Неверный пароль доступа." });
    }

    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&key=${encodeURIComponent(GEMINI_API_KEY)}`;
      const apiRes = await fetch(endpoint);
      const data = await apiRes.json();
      if (!apiRes.ok) {
        return sendJson(res, apiRes.status, {
          error: data?.error?.message || `Ошибка загрузки моделей (${apiRes.status})`,
        });
      }

      const rawModels = Array.isArray(data.models) ? data.models : [];
      const availableIds = rawModels
        .filter((m) => {
          const id = String(m.name || "").replace(/^models\//, "");
          const methods = Array.isArray(m.supportedGenerationMethods)
            ? m.supportedGenerationMethods
            : [];
          return methods.includes("generateContent") && id.startsWith("gemini-");
        })
        .map((m) => String(m.name || "").replace(/^models\//, ""));

      const models = [];
      for (const slot of CURATED_SLOTS) {
        const matchedId = availableIds.find(
          (id) => slot.re.test(id) && !/(image|tts|audio|live|omni|embed)/i.test(id)
        );
        const finalId = matchedId || slot.fallbackId;
        if (quotaZeroModels.has(finalId)) continue;
        models.push({
          id: finalId,
          name: slot.label,
          description: slot.description,
        });
      }

      const ua = String(req.headers["user-agent"] || "");
      if (!/Vercel MCP Fetch/i.test(ua)) {
        await trackEvent(req, { type: "visit", status: 200 });
      }

      return sendJson(res, 200, { models, defaultModel: DEFAULT_MODEL });
    } catch (err) {
      return sendJson(res, 502, { error: `Не удалось получить список моделей: ${err.message}` });
    }
  }

  if (req.method === "POST" && pathname === "/api/upload") {
    if (!GEMINI_API_KEY) {
      return sendJson(res, 500, { error: "Не задан GEMINI_API_KEY на сервере." });
    }
    if (!checkAuth(req)) {
      return sendJson(res, 401, { error: "Неверный пароль доступа." });
    }

    const displayName = safeDecode(req.headers["x-file-name"], "upload").slice(0, 120);
    const mimeType = safeDecode(req.headers["x-mime-type"], "application/octet-stream");
    const contentLength = Number(req.headers["content-length"] || 0);

    if (!contentLength || Number.isNaN(contentLength)) {
      return sendJson(res, 400, { error: "Не удалось определить размер файла." });
    }
    if (contentLength > MAX_UPLOAD_BYTES) {
      return sendJson(res, 413, { error: "Файл слишком большой (лимит 200 МБ)." });
    }

    const t0 = Date.now();
    try {
      const fileBuf = await readRawBody(req, MAX_UPLOAD_BYTES);

      const startRes = await fetch(
        "https://generativelanguage.googleapis.com/upload/v1beta/files",
        {
          method: "POST",
          headers: {
            "x-goog-api-key": GEMINI_API_KEY,
            "X-Goog-Upload-Protocol": "resumable",
            "X-Goog-Upload-Command": "start",
            "X-Goog-Upload-Header-Content-Length": String(fileBuf.length),
            "X-Goog-Upload-Header-Content-Type": mimeType,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ file: { display_name: displayName } }),
        }
      );

      if (!startRes.ok) {
        const errText = await startRes.text();
        await trackEvent(req, { type: "upload", status: startRes.status, ms: Date.now() - t0 });
        return sendJson(res, startRes.status, {
          error: `Не удалось начать загрузку в Google: ${errText.slice(0, 300)}`,
        });
      }

      const uploadUrl = startRes.headers.get("x-goog-upload-url");
      if (!uploadUrl) {
        await trackEvent(req, { type: "upload", status: 502, ms: Date.now() - t0 });
        return sendJson(res, 502, { error: "Google не вернул upload URL." });
      }

      const uploadRes = await fetch(uploadUrl, {
        method: "POST",
        headers: {
          "Content-Length": String(fileBuf.length),
          "X-Goog-Upload-Offset": "0",
          "X-Goog-Upload-Command": "upload, finalize",
        },
        body: fileBuf,
      });

      const info = await uploadRes.json().catch(() => ({}));
      if (!uploadRes.ok) {
        await trackEvent(req, { type: "upload", status: uploadRes.status, ms: Date.now() - t0 });
        return sendJson(res, uploadRes.status, {
          error: info?.error?.message || `Ошибка загрузки файла (${uploadRes.status})`,
        });
      }

      const file = info.file || info;
      await trackEvent(req, { type: "upload", status: 200, ms: Date.now() - t0 });
      return sendJson(res, 200, {
        name: file.name,
        uri: file.uri,
        mimeType: file.mimeType || mimeType,
        state: file.state || "ACTIVE",
        displayName: file.displayName || displayName,
      });
    } catch (err) {
      await trackEvent(req, { type: "upload", status: 502, ms: Date.now() - t0 });
      return sendJson(res, 502, { error: `Ошибка при загрузке файла: ${err.message}` });
    }
  }

  if (req.method === "GET" && pathname === "/api/file-status") {
    if (!GEMINI_API_KEY) {
      return sendJson(res, 500, { error: "Не задан GEMINI_API_KEY на сервере." });
    }
    if (!checkAuth(req)) {
      return sendJson(res, 401, { error: "Неверный пароль доступа." });
    }

    const name = parsedUrl.searchParams.get("name") || "";
    if (!/^files\/[a-zA-Z0-9_-]+$/.test(name)) {
      return sendJson(res, 400, { error: "Некорректное имя файла." });
    }

    try {
      const apiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/${name}`,
        { headers: { "x-goog-api-key": GEMINI_API_KEY } }
      );
      const data = await apiRes.json();
      if (!apiRes.ok) {
        return sendJson(res, apiRes.status, {
          error: data?.error?.message || `Ошибка проверки файла (${apiRes.status})`,
        });
      }
      return sendJson(res, 200, {
        name: data.name,
        uri: data.uri,
        mimeType: data.mimeType,
        state: data.state || "ACTIVE",
        error: data.error || null,
      });
    } catch (err) {
      return sendJson(res, 502, { error: `Ошибка проверки статуса: ${err.message}` });
    }
  }

  if (req.method === "POST" && pathname === "/api/chat") {
    if (!GEMINI_API_KEY) {
      return sendJson(res, 500, { error: "Не задана переменная окружения GEMINI_API_KEY на сервере." });
    }
    if (!checkAuth(req)) {
      return sendJson(res, 401, { error: "Неверный пароль доступа." });
    }

    let payload;
    try {
      if (req.body && typeof req.body === "object") {
        payload = req.body;
      } else {
        const raw = await readRawBody(req, 20 * 1024 * 1024);
        payload = JSON.parse(raw.toString("utf8"));
      }
    } catch {
      return sendJson(res, 400, { error: "Некорректный JSON в запросе." });
    }

    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const model =
      typeof payload.model === "string" && payload.model.trim()
        ? payload.model.trim()
        : DEFAULT_MODEL;

    if (messages.length === 0) {
      return sendJson(res, 400, { error: "Пустой список сообщений." });
    }

    const contents = messages.map((m) => {
      const parts = [];
      if (m.text) {
        parts.push({ text: String(m.text) });
      }
      if (Array.isArray(m.attachments)) {
        for (const att of m.attachments) {
          if (!att) continue;
          if (att.fileUri && att.mimeType) {
            parts.push({
              fileData: {
                mimeType: String(att.mimeType),
                fileUri: String(att.fileUri),
              },
            });
          } else if (att.data && att.mimeType) {
            parts.push({
              inlineData: {
                mimeType: String(att.mimeType),
                data: String(att.data),
              },
            });
          }
        }
      }
      if (parts.length === 0) parts.push({ text: "" });
      return {
        role: m.role === "assistant" ? "model" : "user",
        parts,
      };
    });

    const t0 = Date.now();
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
      let apiRes;
      let data;

      for (let attempt = 0; attempt < 3; attempt++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), GEMINI_TIMEOUT_MS);
        try {
          apiRes = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: DIAGRAM_SYSTEM_INSTRUCTION }] },
              contents,
            }),
            signal: ctrl.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        data = await apiRes.json().catch(() => ({}));
        if (apiRes.status === 503 && attempt < 2) {
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
          continue;
        }
        break;
      }

      const elapsed = Date.now() - t0;

      if (!apiRes.ok) {
        let msg = data?.error?.message || `Ошибка Gemini API (${apiRes.status})`;
        let hideModel = false;

        if (apiRes.status === 429 && /limit:\s*0\b/i.test(msg)) {
          quotaZeroModels.add(model);
          hideModel = true;
          msg = `Модель ${model} недоступна на бесплатном тарифе — скрыл её из списка. Попробуй другую модель сверху.`;
        } else if (/no longer available to new users/i.test(msg)) {
          quotaZeroModels.add(model);
          hideModel = true;
          msg = `Модель ${model} закрыта для новых ключей — скрыл её из списка. Выбери другую модель сверху.`;
        } else if (apiRes.status === 429) {
          msg = `Превышен лимит запросов для ${model}. Подожди немного или выбери другую модель.`;
        } else if (apiRes.status === 503) {
          msg = `Серверы Google сейчас перегружены (${model}). Попробуй ещё раз через 10–20 секунд или выбери соседнюю модель.`;
        }

        await trackEvent(req, { type: "chat", model, status: apiRes.status, ms: elapsed });
        return sendJson(res, apiRes.status, { error: msg, hideModel, model });
      }

      const reply =
        data?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || "")
          .join("") || "(Пустой ответ от модели)";

      const usage = data?.usageMetadata || {};
      const tokensIn = Number(usage.promptTokenCount) || 0;
      const tokensOut = Number(usage.candidatesTokenCount) || 0;

      await trackEvent(req, {
        type: "chat",
        model,
        status: 200,
        ms: elapsed,
        tokensIn,
        tokensOut,
      });

      return sendJson(res, 200, { reply, model });
    } catch (err) {
      const elapsed = Date.now() - t0;
      if (err && err.name === "AbortError") {
        await trackEvent(req, { type: "chat", model, status: 504, ms: elapsed });
        return sendJson(res, 504, {
          error: `Модель ${model} не ответила за 90 секунд. Попробуй повторить запрос или выбери более быструю модель.`,
          model,
        });
      }
      await trackEvent(req, { type: "chat", model, status: 502, ms: elapsed });
      return sendJson(res, 502, { error: `Ошибка соединения с Gemini API: ${err.message}` });
    }
  }

  sendJson(res, 404, { error: "Not found" });
};
