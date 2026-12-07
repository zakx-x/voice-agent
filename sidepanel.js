const inputText = document.getElementById("input-text");
const btnFill = document.getElementById("btn-fill");
const btnScan = document.getElementById("btn-scan");
const output = document.getElementById("output");

const DEFAULT_FILL_LABEL = "Isi Form Otomatis";
const DEFAULT_SCAN_LABEL = "Cek Kolom Form";

function setStatus(message, type = "info") {
  output.classList.remove("status-success", "status-error");
  if (type === "success") {
    output.classList.add("status-success");
  } else if (type === "error") {
    output.classList.add("status-error");
  }
  output.textContent = message;
}

function setLoadingState(activeButton) {
  const isBusy = Boolean(activeButton);
  btnFill.disabled = isBusy;
  btnScan.disabled = isBusy;

  if (activeButton === "fill") {
    btnFill.textContent = "Sedang memproses...";
    btnScan.textContent = DEFAULT_SCAN_LABEL;
  } else if (activeButton === "scan") {
    btnFill.textContent = DEFAULT_FILL_LABEL;
    btnScan.textContent = "Memeriksa...";
  } else {
    btnFill.textContent = DEFAULT_FILL_LABEL;
    btnScan.textContent = DEFAULT_SCAN_LABEL;
  }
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

btnScan.addEventListener("click", async () => {
  setLoadingState("scan");
  setStatus("Sedang memeriksa kolom formulir di halaman aktif...");

  try {
    const response = await sendRuntimeMessage({ action: "REQUEST_SCAN" });

    if (!response || !response.success) {
      setStatus(
        (response && response.error) || "Gagal memeriksa kolom formulir.",
        "error"
      );
      return;
    }

    const fields = response.fields || [];
    if (!fields.length) {
      setStatus("Tidak ada kolom formulir yang ditemukan di halaman ini.", "error");
      return;
    }

    const listLines = fields.map((field, idx) => {
      const name = field.label || `Kolom ${idx + 1}`;
      return `${idx + 1}. ${name}`;
    });

    setStatus(
      `Ditemukan ${fields.length} kolom formulir:\n${listLines.join("\n")}`,
      "success"
    );
  } catch (err) {
    setStatus(`Terjadi kesalahan: ${err.message}`, "error");
  } finally {
    setLoadingState(null);
  }
});

btnFill.addEventListener("click", async () => {
  const userText = inputText.value.trim();

  if (!userText) {
    setStatus("Ketik atau tempel data Anda terlebih dahulu.", "error");
    inputText.focus();
    return;
  }

  setLoadingState("fill");
  setStatus("AI sedang memproses teks dan mengisi formulir...");

  try {
    const response = await sendRuntimeMessage({
      action: "REQUEST_AI_FILL",
      userText
    });

    if (!response || !response.success) {
      setStatus(
        (response && response.error) || "Gagal mengisi formulir otomatis.",
        "error"
      );
      return;
    }

    const filledCount =
      response.fillResult && typeof response.fillResult.filledCount === "number"
        ? response.fillResult.filledCount
        : 0;
    const filledIds =
      response.fillResult && Array.isArray(response.fillResult.filledIds)
        ? response.fillResult.filledIds
        : [];
    const scannedCount =
      typeof response.scannedCount === "number" ? response.scannedCount : 0;
    const aiData = response.aiData || {};
    const fieldLabels = response.fieldLabels || {};

    if (filledCount === 0) {
      setStatus(
        `Tidak ada kolom yang terisi dari ${scannedCount} kolom yang ditemukan. Pastikan informasi sesuai dengan formulir.`,
        "error"
      );
      return;
    }

    const summaryLines = filledIds.map((id) => {
      const label = fieldLabels[id] || id;
      return `• ${label}: ${aiData[id]}`;
    });

    setStatus(
      `Berhasil mengisi ${filledCount} dari ${scannedCount} kolom!\n\n${summaryLines.join("\n")}`,
      "success"
    );
  } catch (err) {
    setStatus(`Terjadi kesalahan: ${err.message}`, "error");
  } finally {
    setLoadingState(null);
  }
});
