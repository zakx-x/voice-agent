const DEFAULT_MODEL = "gemini-2.5-flash";

const apiKeyInput = document.getElementById("api-key");
const modelIdInput = document.getElementById("model-id");
const btnSaveSettings = document.getElementById("btn-save-settings");
const btnScan = document.getElementById("btn-scan");
const btnFill = document.getElementById("btn-fill");
const inputText = document.getElementById("input-text");
const output = document.getElementById("output");

function setBusyState(isBusy) {
  btnScan.disabled = isBusy;
  btnFill.disabled = isBusy;
  btnSaveSettings.disabled = isBusy;
}

function sendRuntimeMessage(payload) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

function loadSettings() {
  chrome.storage.local.get(["geminiApiKey", "geminiModel"], (result) => {
    if (chrome.runtime.lastError) {
      output.textContent = `Gagal memuat pengaturan: ${chrome.runtime.lastError.message}`;
      return;
    }

    if (typeof result.geminiApiKey === "string") {
      apiKeyInput.value = result.geminiApiKey;
    }

    if (typeof result.geminiModel === "string" && result.geminiModel.trim()) {
      modelIdInput.value = result.geminiModel.trim();
    } else {
      modelIdInput.value = DEFAULT_MODEL;
    }
  });
}

btnSaveSettings.addEventListener("click", () => {
  const apiKey = apiKeyInput.value.trim();
  const model = modelIdInput.value.trim() || DEFAULT_MODEL;
  modelIdInput.value = model;

  chrome.storage.local.set(
    {
      geminiApiKey: apiKey,
      geminiModel: model
    },
    () => {
      if (chrome.runtime.lastError) {
        output.textContent = `Gagal menyimpan pengaturan: ${chrome.runtime.lastError.message}`;
        return;
      }
      output.textContent = `Pengaturan tersimpan.\nModel: ${model}\nAPI Key: ${apiKey ? "Tersimpan" : "Kosong"}`;
    }
  );
});

btnScan.addEventListener("click", async () => {
  setBusyState(true);
  output.textContent = "Memindai kolom form di tab aktif...";

  try {
    const response = await sendRuntimeMessage({ action: "REQUEST_SCAN" });
    if (!response || !response.success) {
      output.textContent = `Gagal scan form:\n${(response && response.error) || "Terjadi kesalahan tidak diketahui."}`;
      return;
    }

    const fields = response.fields || [];
    if (!fields.length) {
      output.textContent = `Scan selesai (${response.tabTitle || "Tab Aktif"}).\nTidak ditemukan kolom form yang terlihat.`;
      return;
    }

    output.textContent =
      `Ditemukan ${fields.length} kolom form` +
      (response.tabTitle ? ` pada "${response.tabTitle}"` : "") +
      `:\n\n${JSON.stringify(fields, null, 2)}`;
  } catch (err) {
    output.textContent = `Error saat scan form:\n${err.message}`;
  } finally {
    setBusyState(false);
  }
});

btnFill.addEventListener("click", async () => {
  const apiKey = apiKeyInput.value.trim();
  const model = modelIdInput.value.trim() || DEFAULT_MODEL;
  const userText = inputText.value.trim();

  if (!apiKey) {
    output.textContent = "Harap masukkan Gemini API Key terlebih dahulu lalu klik Simpan Pengaturan.";
    apiKeyInput.focus();
    return;
  }

  if (!userText) {
    output.textContent = "Harap masukkan teks atau data yang ingin diisikan ke form.";
    inputText.focus();
    return;
  }

  setBusyState(true);
  output.textContent = "Memproses dengan AI...";

  try {
    const response = await sendRuntimeMessage({
      action: "REQUEST_AI_FILL",
      userText,
      apiKey,
      model
    });

    if (!response || !response.success) {
      output.textContent = `Gagal mengisi form:\n${(response && response.error) || "Terjadi kesalahan tidak diketahui."}`;
      return;
    }

    const filledCount =
      response.fillResult && typeof response.fillResult.filledCount === "number"
        ? response.fillResult.filledCount
        : 0;
    const scannedCount =
      typeof response.scannedCount === "number" ? response.scannedCount : 0;

    output.textContent =
      `Selesai! Berhasil mengisi ${filledCount} dari ${scannedCount} kolom form.\n\n` +
      `Hasil Ekstraksi AI:\n${JSON.stringify(response.aiData, null, 2)}`;
  } catch (err) {
    output.textContent = `Error saat memproses AI:\n${err.message}`;
  } finally {
    setBusyState(false);
  }
});

loadSettings();
