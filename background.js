let lastTargetTabId = null;

const RESTRICTED_URL_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "opera://",
  "edge://",
  "about:",
  "devtools://"
];

const SYSTEM_INSTRUCTION = [
  "You are a silent, precision form-filling data extractor.",
  "You will receive a JSON array of detected form fields (FORM_FIELDS) and a natural sentence from the user in Indonesian or English (USER_INPUT).",
  "Return ONLY a single flat JSON object mapping matching field `id` keys (e.g. \"field_0\") to clean extracted values.",
  "Strict rules:",
  "1. Strip all filler, conversational words, and labels (e.g. remove \"jadi nama saya\", \"tanggal lahir saya\", \"emailnya adalah\", \"my name is\"). Output only the clean value.",
  "2. For fields with type \"date\", convert any natural date (Indonesian or English, e.g. \"17 Agustus 1998\" or \"May 5, 2001\") into strict YYYY-MM-DD format.",
  "3. For \"select\" fields, inspect the field's `options` array and pick the exact matching option `value` (or `text` if value is empty).",
  "4. For \"checkbox\" or \"radio\" fields, return a boolean (`true`/`false`) or the exact matching option value/label.",
  "5. Omit or set `null` for any field not explicitly mentioned by the user.",
  "6. Never invent, guess, or hallucinate data. Never wrap the output in markdown or add explanations."
].join("\n");

function isRestrictedUrl(url) {
  if (!url) return false;
  return RESTRICTED_URL_PREFIXES.some((prefix) => url.startsWith(prefix));
}

async function trackTabIfNormalWindow(tabId, windowId) {
  try {
    const win = await chrome.windows.get(windowId);
    if (win.type !== "normal") {
      return;
    }
    const tab = await chrome.tabs.get(tabId);
    if (tab && tab.url && !tab.url.startsWith("chrome-extension://")) {
      lastTargetTabId = tab.id;
    }
  } catch (_) {
    // Tab or window may have closed concurrently
  }
}

chrome.action.onClicked.addListener(async (tab) => {
  if (tab && typeof tab.id === "number" && typeof tab.windowId === "number") {
    await trackTabIfNormalWindow(tab.id, tab.windowId);
  }

  chrome.windows.create({
    url: chrome.runtime.getURL("sidepanel.html"),
    type: "popup",
    width: 400,
    height: 680
  });
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  trackTabIfNormalWindow(activeInfo.tabId, activeInfo.windowId);
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    return;
  }

  try {
    const win = await chrome.windows.get(windowId, { populate: true });
    if (win.type !== "normal" || !Array.isArray(win.tabs)) {
      return;
    }

    const activeTab = win.tabs.find((t) => t.active);
    if (
      activeTab &&
      typeof activeTab.id === "number" &&
      (!activeTab.url || !activeTab.url.startsWith("chrome-extension://"))
    ) {
      lastTargetTabId = activeTab.id;
    }
  } catch (_) {
    // Ignore transient window lookup errors
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === lastTargetTabId) {
    lastTargetTabId = null;
  }
});

async function getTargetTab() {
  if (lastTargetTabId !== null) {
    try {
      const tab = await chrome.tabs.get(lastTargetTabId);
      if (tab && typeof tab.windowId === "number") {
        const win = await chrome.windows.get(tab.windowId);
        if (
          win.type === "normal" &&
          (!tab.url || !tab.url.startsWith("chrome-extension://"))
        ) {
          return tab;
        }
      }
    } catch (_) {
      lastTargetTabId = null;
    }
  }

  const tabs = await chrome.tabs.query({ active: true, windowType: "normal" });
  const candidate =
    tabs.find((t) => !t.url || !t.url.startsWith("chrome-extension://")) ||
    tabs[0];

  if (!candidate || typeof candidate.id !== "number") {
    throw new Error(
      "Tidak ada tab browser normal yang ditemukan. Buka halaman form terlebih dahulu."
    );
  }

  lastTargetTabId = candidate.id;
  return candidate;
}

async function sendMessageToTargetTab(message) {
  const tab = await getTargetTab();

  if (isRestrictedUrl(tab.url)) {
    throw new Error(
      `Halaman internal browser (${tab.url}) tidak dapat diakses oleh ekstensi. Pindah ke tab website atau form target.`
    );
  }

  try {
    const response = await chrome.tabs.sendMessage(tab.id, message);
    return { tab, response };
  } catch (firstErr) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content.js"]
      });
    } catch (injectErr) {
      const isFileUrl = tab.url && tab.url.startsWith("file://");
      const hint = isFileUrl
        ? " Untuk file lokal (file://), aktifkan 'Allow access to file URLs' pada pengaturan ekstensi di browser."
        : "";
      throw new Error(
        `Gagal menyuntikkan content.js ke tab aktif: ${injectErr.message}.${hint}`
      );
    }

    try {
      const retryResponse = await chrome.tabs.sendMessage(tab.id, message);
      return { tab, response: retryResponse };
    } catch (retryErr) {
      throw new Error(
        `Gagal berkomunikasi dengan halaman target setelah injeksi ulang: ${retryErr.message || firstErr.message}`
      );
    }
  }
}

function parseAiJson(rawText) {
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
    throw new Error(`Respons AI bukan JSON valid: ${err.message}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Respons AI harus berupa objek JSON datar (flat object).");
  }

  return parsed;
}

async function callGeminiExtractor({ fields, userText, apiKey, model }) {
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
            text: `FORM_FIELDS:\n${JSON.stringify(fields, null, 2)}\n\nUSER_INPUT:\n${userText}`
          }
        ]
      }
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json"
    }
  };

  let res;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });
  } catch (networkErr) {
    throw new Error(`Gagal menghubungi Gemini API: ${networkErr.message}`);
  }

  let json;
  try {
    json = await res.json();
  } catch (_) {
    json = null;
  }

  if (!res.ok) {
    const apiMessage =
      json && json.error && json.error.message
        ? json.error.message
        : `HTTP ${res.status} ${res.statusText}`;
    throw new Error(`Gemini API error (${res.status}): ${apiMessage}`);
  }

  const candidate = json && Array.isArray(json.candidates) ? json.candidates[0] : null;
  const parts = candidate && candidate.content && Array.isArray(candidate.content.parts)
    ? candidate.content.parts
    : [];
  const rawText = parts.map((p) => p.text || "").join("").trim();

  if (!rawText) {
    const finishReason = candidate && candidate.finishReason ? candidate.finishReason : "UNKNOWN";
    throw new Error(`Gemini tidak mengembalikan teks JSON (finishReason: ${finishReason}).`);
  }

  return parseAiJson(rawText);
}

async function handleRequestScan() {
  const { tab, response } = await sendMessageToTargetTab({ action: "SCAN_FORM" });
  if (!response || !response.success) {
    throw new Error(
      (response && response.error) || "Gagal memindai kolom form di halaman target."
    );
  }

  return {
    success: true,
    fields: response.fields || [],
    tabTitle: tab.title || "",
    tabUrl: tab.url || ""
  };
}

async function handleRequestAiFill(request) {
  const userText = typeof request.userText === "string" ? request.userText.trim() : "";
  const apiKey = typeof request.apiKey === "string" ? request.apiKey.trim() : "";
  const model =
    typeof request.model === "string" && request.model.trim()
      ? request.model.trim()
      : "gemini-2.5-flash";

  if (!apiKey) {
    throw new Error("Gemini API Key belum diisi.");
  }

  if (!userText) {
    throw new Error("Teks input masih kosong.");
  }

  // 1. Fresh scan so field IDs match the current live DOM
  const scanResult = await handleRequestScan();
  const fields = scanResult.fields;

  if (!fields.length) {
    throw new Error("Tidak ada kolom form yang terdeteksi di halaman target.");
  }

  // 2. Extract structured JSON via Gemini REST API
  const aiData = await callGeminiExtractor({
    fields,
    userText,
    apiKey,
    model
  });

  // 3. Fill the form on the target tab
  const { response: fillResult } = await sendMessageToTargetTab({
    action: "FILL_FORM",
    data: aiData
  });

  if (!fillResult || !fillResult.success) {
    throw new Error(
      (fillResult && fillResult.error) || "Gagal mengisi form di halaman target."
    );
  }

  return {
    success: true,
    scannedCount: fields.length,
    aiData,
    fillResult
  };
}

chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (!request || !request.action) {
    return;
  }

  if (request.action === "REQUEST_SCAN") {
    handleRequestScan()
      .then((result) => sendResponse(result))
      .catch((err) =>
        sendResponse({
          success: false,
          error: err instanceof Error ? err.message : String(err)
        })
      );
    return true;
  }

  if (request.action === "REQUEST_AI_FILL") {
    handleRequestAiFill(request)
      .then((result) => sendResponse(result))
      .catch((err) =>
        sendResponse({
          success: false,
          error: err instanceof Error ? err.message : String(err)
        })
      );
    return true;
  }
});
