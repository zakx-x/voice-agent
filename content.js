(() => {
  if (window.__vfaContentScriptLoaded) {
    return;
  }
  window.__vfaContentScriptLoaded = true;

  const EXCLUDED_INPUT_TYPES = new Set([
    "hidden",
    "submit",
    "button",
    "reset",
    "image",
    "file"
  ]);

  const highlightTimers = new WeakMap();
  const originalOutlines = new WeakMap();

  function cleanText(text) {
    return (text || "").replace(/\s+/g, " ").trim();
  }

  function extractTextWithoutControls(node) {
    if (!node) return "";
    const clone = node.cloneNode(true);
    clone
      .querySelectorAll("input, select, textarea, script, style, noscript")
      .forEach((child) => child.remove());
    return cleanText(clone.textContent);
  }

  function isElementVisible(el) {
    if (!el || el.disabled || el.readOnly) {
      return false;
    }

    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }

    if (el.offsetParent === null && style.position !== "fixed") {
      return false;
    }

    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      return false;
    }

    return true;
  }

  function getFieldLabel(el) {
    // 1. <label for="el.id">
    if (el.id) {
      try {
        const forLabel = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        const text = extractTextWithoutControls(forLabel);
        if (text) return text;
      } catch (_) {
        // Ignore invalid selector edge cases
      }
    }

    // 2. Closest parent <label>
    const parentLabel = el.closest("label");
    if (parentLabel) {
      const text = extractTextWithoutControls(parentLabel);
      if (text) return text;
    }

    // 3. aria-label or element(s) referenced by aria-labelledby
    const ariaLabel = cleanText(el.getAttribute("aria-label"));
    if (ariaLabel) return ariaLabel;

    const ariaLabelledBy = cleanText(el.getAttribute("aria-labelledby"));
    if (ariaLabelledBy) {
      const labelledText = ariaLabelledBy
        .split(/\s+/)
        .map((id) => {
          const refEl = document.getElementById(id);
          return refEl ? cleanText(refEl.textContent) : "";
        })
        .filter(Boolean)
        .join(" ");
      if (labelledText) return labelledText;
    }

    // 4. Closest Google Forms / custom form wrapper ([role="listitem"] heading or [role="heading"])
    const listItem = el.closest('[role="listitem"]');
    if (listItem) {
      const heading =
        listItem.querySelector('[role="heading"]') ||
        listItem.querySelector("h1, h2, h3, h4, legend");
      const text = extractTextWithoutControls(heading);
      if (text) return text;
    }

    const customWrapper = el.closest('[role="group"], fieldset');
    if (customWrapper) {
      const heading =
        customWrapper.querySelector('[role="heading"]') ||
        customWrapper.querySelector("legend");
      const text = extractTextWithoutControls(heading);
      if (text) return text;
    }

    const parentHeading = el.closest('[role="heading"]');
    if (parentHeading) {
      const text = extractTextWithoutControls(parentHeading);
      if (text) return text;
    }

    // 5. placeholder
    const placeholder = cleanText(el.getAttribute("placeholder") || el.placeholder);
    if (placeholder) return placeholder;

    // 6. name or id attribute
    const nameOrId = cleanText(el.getAttribute("name") || el.id);
    if (nameOrId) return nameOrId;

    return "";
  }

  function scanForm() {
    // Clear stale markers before re-scanning
    document.querySelectorAll("[data-vfa-id]").forEach((el) => {
      el.removeAttribute("data-vfa-id");
    });

    const candidates = document.querySelectorAll("input, textarea, select");
    const fields = [];
    let index = 0;

    candidates.forEach((el) => {
      const tag = el.tagName.toLowerCase();
      const type =
        tag === "input"
          ? (el.getAttribute("type") || "text").toLowerCase()
          : tag;

      if (tag === "input" && EXCLUDED_INPUT_TYPES.has(type)) {
        return;
      }

      if (!isElementVisible(el)) {
        return;
      }

      const id = `field_${index++}`;
      el.setAttribute("data-vfa-id", id);

      const label = getFieldLabel(el);
      let options = [];

      if (tag === "select") {
        options = Array.from(el.options).map((opt) => ({
          value: opt.value,
          text: cleanText(opt.textContent)
        }));
      } else if (type === "radio" || type === "checkbox") {
        options = [{ value: el.value, text: label }];
      }

      fields.push({
        id,
        label,
        type,
        tag,
        options
      });
    });

    return fields;
  }

  function setNativeValue(el, value) {
    let proto = null;
    if (el instanceof HTMLInputElement) {
      proto = HTMLInputElement.prototype;
    } else if (el instanceof HTMLTextAreaElement) {
      proto = HTMLTextAreaElement.prototype;
    } else if (el instanceof HTMLSelectElement) {
      proto = HTMLSelectElement.prototype;
    }

    const descriptor = proto
      ? Object.getOwnPropertyDescriptor(proto, "value")
      : null;

    if (descriptor && typeof descriptor.set === "function") {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  function setNativeChecked(el, checked) {
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "checked"
    );

    if (descriptor && typeof descriptor.set === "function") {
      descriptor.set.call(el, Boolean(checked));
    } else {
      el.checked = Boolean(checked);
    }
  }

  function dispatchFormEvents(el) {
    el.dispatchEvent(new Event("focus", { bubbles: true }));
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new Event("blur", { bubbles: true }));
  }

  function highlightElement(el) {
    if (!originalOutlines.has(el)) {
      originalOutlines.set(el, {
        outline: el.style.outline,
        outlineOffset: el.style.outlineOffset
      });
    }

    if (highlightTimers.has(el)) {
      clearTimeout(highlightTimers.get(el));
    }

    el.style.outline = "2px solid #00e676";
    el.style.outlineOffset = "2px";

    const timerId = setTimeout(() => {
      const saved = originalOutlines.get(el);
      if (saved) {
        el.style.outline = saved.outline;
        el.style.outlineOffset = saved.outlineOffset;
        originalOutlines.delete(el);
      }
      highlightTimers.delete(el);
    }, 1500);

    highlightTimers.set(el, timerId);
  }

  function applyFieldValue(el, rawValue) {
    const tag = el.tagName.toLowerCase();
    const type =
      tag === "input"
        ? (el.getAttribute("type") || "text").toLowerCase()
        : tag;

    if (tag === "select") {
      const target = cleanText(String(rawValue)).toLowerCase();
      const matchedOption = Array.from(el.options).find((opt) => {
        const optValue = cleanText(opt.value).toLowerCase();
        const optText = cleanText(opt.textContent).toLowerCase();
        return optValue === target || optText === target;
      });

      if (!matchedOption) {
        return false;
      }

      setNativeValue(el, matchedOption.value);
      return true;
    }

    if (type === "checkbox") {
      let shouldCheck;
      if (typeof rawValue === "boolean") {
        shouldCheck = rawValue;
      } else {
        const normalized = cleanText(String(rawValue)).toLowerCase();
        if (["true", "yes", "ya", "1", "checked", "on"].includes(normalized)) {
          shouldCheck = true;
        } else if (
          ["false", "no", "tidak", "0", "unchecked", "off"].includes(normalized)
        ) {
          shouldCheck = false;
        } else {
          const elVal = cleanText(el.value).toLowerCase();
          const elLabel = getFieldLabel(el).toLowerCase();
          shouldCheck = normalized === elVal || normalized === elLabel;
        }
      }

      setNativeChecked(el, shouldCheck);
      return true;
    }

    if (type === "radio") {
      let shouldSelect = false;
      if (typeof rawValue === "boolean") {
        shouldSelect = rawValue;
      } else {
        const normalized = cleanText(String(rawValue)).toLowerCase();
        const elVal = cleanText(el.value).toLowerCase();
        const elLabel = getFieldLabel(el).toLowerCase();
        shouldSelect =
          normalized === "true" ||
          normalized === elVal ||
          normalized === elLabel;
      }

      if (!shouldSelect) {
        return false;
      }

      setNativeChecked(el, true);
      return true;
    }

    setNativeValue(el, String(rawValue));
    return true;
  }

  function fillForm(data) {
    const filledIds = [];

    if (!data || typeof data !== "object") {
      return { success: true, filledCount: 0, filledIds };
    }

    for (const [fieldId, rawValue] of Object.entries(data)) {
      if (
        rawValue === null ||
        rawValue === undefined ||
        (typeof rawValue === "string" && rawValue.trim() === "")
      ) {
        continue;
      }

      let el = null;
      try {
        el = document.querySelector(`[data-vfa-id="${CSS.escape(fieldId)}"]`);
      } catch (_) {
        continue;
      }

      if (!el || el.disabled || el.readOnly) {
        continue;
      }

      const applied = applyFieldValue(el, rawValue);
      if (!applied) {
        continue;
      }

      dispatchFormEvents(el);
      highlightElement(el);
      filledIds.push(fieldId);
    }

    return {
      success: true,
      filledCount: filledIds.length,
      filledIds
    };
  }

  chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    if (!request || !request.action) {
      return;
    }

    if (request.action === "SCAN_FORM") {
      try {
        const fields = scanForm();
        sendResponse({ success: true, fields });
      } catch (err) {
        sendResponse({
          success: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }

    if (request.action === "FILL_FORM") {
      try {
        const result = fillForm(request.data);
        sendResponse(result);
      } catch (err) {
        sendResponse({
          success: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  });
})();
