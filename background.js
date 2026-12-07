// Tempel URL Vercel backend Anda yang sudah di-deploy di sini
// Contoh: "https://voice-form-agent-api.vercel.app/api/extract"
const BACKEND_URL = "https://voice-agent-backend-liard.vercel.app/api/extract";

let lastTargetTabId = null;

const RESTRICTED_URL_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "opera://",
  "edge://",
  "about:",
  "devtools://"
];

function isRestrictedUrl(url) {
  if (!url) return false;
  return RESTRICTED_URL_PREFIXES.some((prefix) => url.startsWith(prefix));
}

function isPlaceholderBackendUrl(url) {
  if (typeof url !== "string" || !url.trim()) return true;
  return (
    url.includes("YOUR-VERCEL-PROJECT") ||
    !/^https?:\/\/.+/i.test(url.trim())
  );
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
    width: 390,
    height: 620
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
      "Tidak ada halaman web yang aktif. Silakan buka halaman formulir terlebih dahulu."
    );
  }

  lastTargetTabId = candidate.id;
  return candidate;
}

async function sendMessageToTargetTab(message) {
  const tab = await getTargetTab();

  if (isRestrictedUrl(tab.url)) {
    throw new Error(
      "Halaman sistem browser tidak bisa diisi. Pindah ke tab website formulir terlebih dahulu."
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
        ? " Untuk file lokal (file://), aktifkan izin 'Allow access to file URLs' di pengaturan ekstensi."
        : "";
      throw new Error(
        `Ekstensi belum bisa membaca halaman ini.${hint}`
      );
    }

    try {
      const retryResponse = await chrome.tabs.sendMessage(tab.id, message);
      return { tab, response: retryResponse };
    } catch (retryErr) {
      throw new Error(
        `Gagal terhubung ke halaman formulir. Coba muat ulang (refresh) halaman tersebut lalu ulangi.`
      );
    }
  }
}

async function callBackendExtractor({ fields, userText }) {
  if (isPlaceholderBackendUrl(BACKEND_URL)) {
    throw new Error(
      "Server AI belum terhubung. Silakan isi BACKEND_URL di file background.js dengan URL Vercel Anda."
    );
  }

  let res;
  try {
    res = await fetch(BACKEND_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-App-Client": "voice-form-agent-ext"
      },
      body: JSON.stringify({ fields, userText })
    });
  } catch (_) {
    throw new Error(
      "Tidak dapat terhubung ke server AI. Pastikan koneksi internet aktif dan URL server Vercel sudah benar."
    );
  }

  let json = null;
  try {
    json = await res.json();
  } catch (_) {
    json = null;
  }

  if (!res.ok) {
    const serverError =
      json && typeof json.error === "string" && json.error.trim()
        ? json.error.trim()
        : `Server mengembalikan kode error ${res.status}.`;
    throw new Error(serverError);
  }

  if (
    !json ||
    !json.success ||
    !json.data ||
    typeof json.data !== "object" ||
    Array.isArray(json.data)
  ) {
    throw new Error(
      (json && json.error) || "Respons dari server AI tidak sesuai format."
    );
  }

  return json.data;
}

async function handleRequestScan() {
  const { tab, response } = await sendMessageToTargetTab({ action: "SCAN_FORM" });
  if (!response || !response.success) {
    throw new Error(
      (response && response.error) || "Gagal memeriksa kolom formulir di halaman ini."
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
  const userText =
    typeof request.userText === "string" ? request.userText.trim() : "";

  if (!userText) {
    throw new Error("Tulis atau tempel informasi Anda terlebih dahulu.");
  }

  // 1. Fresh scan so field IDs always match the live DOM
  const scanResult = await handleRequestScan();
  const fields = scanResult.fields;

  if (!fields.length) {
    throw new Error("Tidak ada kolom formulir yang ditemukan di halaman ini.");
  }

  // 2. Call Vercel backend proxy to extract structured JSON
  const aiData = await callBackendExtractor({ fields, userText });

  // 3. Forward extracted values to the target tab
  const { response: fillResult } = await sendMessageToTargetTab({
    action: "FILL_FORM",
    data: aiData
  });

  if (!fillResult || !fillResult.success) {
    throw new Error(
      (fillResult && fillResult.error) || "Gagal mengisi kolom formulir."
    );
  }

  const fieldLabels = {};
  fields.forEach((f) => {
    fieldLabels[f.id] = f.label || f.id;
  });

  return {
    success: true,
    scannedCount: fields.length,
    aiData,
    fillResult,
    fieldLabels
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
