const MAX_TEXT_LENGTH = 2500;
const MAX_FIELDS_COUNT = 60;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 30;

const rateLimitStore = new Map();

const SYSTEM_INSTRUCTION = [
  "You are a silent, precision form-filling data extractor.",
  "You will receive a JSON array of detected form fields (`fields`) and a natural Indonesian or English sentence from the user (`userText`).",
  "Return ONLY a single flat JSON object mapping matching field `id` keys (e.g. \"field_0\") to clean extracted values.",
  "Strict rules:",
  "1. Strip all conversational filler words and prefixes (e.g., \"jadi nama saya\", \"tanggal lahir saya\", \"emailnya\", \"my name is\"). Return only the clean value.",
  "2. Convert dates into strict YYYY-MM-DD format for `date` fields (including Indonesian and English month names).",
  "3. For `select` and `radio` fields, match the closest available option `value` or `text` from the provided options.",
  "4. For `checkbox` fields, return a boolean (`true` or `false`) or the exact matching option value/text.",
  "5. Omit or return `null` for any field not explicitly mentioned by the user.",
  "6. Never fabricate, guess, or invent data. Never include markdown fences or explanations."
].join("\n");

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-App-Client");
}

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) {
    return realIp.trim();
  }
  if (req.socket && req.socket.remoteAddress) {
    return req.socket.remoteAddress;
  }
  return "unknown";
}

function checkRateLimit(ip) {
  const now = Date.now();

  if (rateLimitStore.size > 1000) {
    for (const [key, entry] of rateLimitStore.entries()) {
      if (now >= entry.resetAt) {
        rateLimitStore.delete(key);
      }
    }
  }

  let entry = rateLimitStore.get(ip);
  if (!entry || now >= entry.resetAt) {
    entry = { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateLimitStore.set(ip, entry);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  entry.count += 1;
  if (entry.count > RATE_LIMIT_MAX_REQUESTS) {
    const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    return { allowed: false, retryAfterSeconds };
  }

  return { allowed: true, retryAfterSeconds: 0 };
}

function scrubSecret(message, secret) {
  if (typeof message !== "string") {
    return "Terjadi kesalahan pada server AI.";
  }
  if (!secret) {
    return message;
  }
  return message.split(secret).join("[REDACTED]");
}

function parseBody(req) {
  if (req.body && typeof req.body === "object") {
    return req.body;
  }
  if (typeof req.body === "string" && req.body.trim()) {
    try {
      return JSON.parse(req.body);
    } catch (_) {
      return null;
    }
  }
  return null;
}

function parseGeminiJson(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) {
    throw new Error("Respons AI kosong.");
  }

  let cleaned = rawText.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();
  }

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`Output AI bukan JSON yang valid: ${err.message}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Output AI harus berupa objek JSON datar.");
  }

  return parsed;
}

module.exports = async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      error: "Metode tidak diizinkan. Gunakan POST."
    });
  }

  const clientIp = getClientIp(req);
  const rateStatus = checkRateLimit(clientIp);
  if (!rateStatus.allowed) {
    res.setHeader("Retry-After", String(rateStatus.retryAfterSeconds));
    return res.status(429).json({
      success: false,
      error: "Terlalu banyak permintaan. Silakan tunggu sebentar lalu coba lagi."
    });
  }

  const body = parseBody(req);
  if (!body || typeof body !== "object") {
    return res.status(400).json({
      success: false,
      error: "Payload JSON tidak valid."
    });
  }

  const { fields, userText } = body;

  if (!Array.isArray(fields) || fields.length === 0) {
    return res.status(400).json({
      success: false,
      error: "Daftar kolom form (fields) harus berupa array dan tidak boleh kosong."
    });
  }

  if (typeof userText !== "string" || !userText.trim()) {
    return res.status(400).json({
      success: false,
      error: "Teks input (userText) wajib diisi."
    });
  }

  if (userText.length > MAX_TEXT_LENGTH) {
    return res.status(400).json({
      success: false,
      error: `Teks terlalu panjang (maksimal ${MAX_TEXT_LENGTH} karakter).`
    });
  }

  if (fields.length > MAX_FIELDS_COUNT) {
    return res.status(400).json({
      success: false,
      error: `Jumlah kolom form terlalu banyak (maksimal ${MAX_FIELDS_COUNT} kolom).`
    });
  }

  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    return res.status(500).json({
      success: false,
      error: "Konfigurasi server belum lengkap: GEMINI_API_KEY belum diatur."
    });
  }

  const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const payload = {
    system_instruction: {
      parts: [{ text: SYSTEM_INSTRUCTION }]
    },
    contents: [
      {
        role: "user",
        parts: [
          {
            text: `FIELDS:\n${JSON.stringify(fields, null, 2)}\n\nUSER_TEXT:\n${userText.trim()}`
          }
        ]
      }
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json"
    }
  };

  let upstreamRes;
  try {
    upstreamRes = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });
  } catch (networkErr) {
    return res.status(502).json({
      success: false,
      error: scrubSecret(
        `Gagal menghubungi layanan Gemini AI: ${networkErr.message}`,
        apiKey
      )
    });
  }

  let upstreamJson = null;
  try {
    upstreamJson = await upstreamRes.json();
  } catch (_) {
    upstreamJson = null;
  }

  if (!upstreamRes.ok) {
    const rawError =
      upstreamJson && upstreamJson.error && upstreamJson.error.message
        ? upstreamJson.error.message
        : `Upstream status ${upstreamRes.status}`;

    const statusCode = upstreamRes.status === 429 ? 429 : 502;

    return res.status(statusCode).json({
      success: false,
      error: scrubSecret(`Layanan AI gagal merespons: ${rawError}`, apiKey)
    });
  }

  try {
    const candidate =
      upstreamJson && Array.isArray(upstreamJson.candidates)
        ? upstreamJson.candidates[0]
        : null;
    const parts =
      candidate &&
      candidate.content &&
      Array.isArray(candidate.content.parts)
        ? candidate.content.parts
        : [];
    const rawText = parts
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("")
      .trim();

    const parsedJson = parseGeminiJson(rawText);

    return res.status(200).json({
      success: true,
      data: parsedJson
    });
  } catch (parseErr) {
    return res.status(502).json({
      success: false,
      error: scrubSecret(parseErr.message, apiKey)
    });
  }
};
