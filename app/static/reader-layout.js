(() => {
  const controlId = "paper-reader-width-control";
  if (document.getElementById(controlId)) return;

  const storageKey = "paper-library-reader-width";
  const absoluteMin = 680;
  const absoluteMax = 1440;
  const defaultWidth = 920;
  const step = 20;
  const oldPresetWidths = {compact: 760, standard: 920, wide: 1160};
  const root = document.documentElement;
  let preferredWidth = readSavedWidth();
  let resizeTimer = null;
  let internalResize = false;

  function normalizeWidth(value, fallback = defaultWidth) {
    if (value === null || value === "") return fallback;
    const migrated = oldPresetWidths[value] ?? Number(value);
    if (!Number.isFinite(migrated)) return fallback;
    const rounded = Math.round(migrated / step) * step;
    return Math.max(absoluteMin, Math.min(absoluteMax, rounded));
  }

  function readSavedWidth() {
    try {
      return normalizeWidth(localStorage.getItem(storageKey));
    } catch (_error) {
      return defaultWidth;
    }
  }

  function saveWidth(value) {
    try {
      localStorage.setItem(storageKey, String(value));
    } catch (_error) {
      // The width still applies for this page if browser storage is unavailable.
    }
  }

  const control = document.createElement("div");
  control.id = controlId;
  control.innerHTML = `
    <label for="paper-reader-width-slider">阅读宽度</label>
    <input id="paper-reader-width-slider" type="range" step="${step}" aria-label="阅读宽度">
    <output id="paper-reader-width-value" for="paper-reader-width-slider"></output>`;
  const slider = control.querySelector("input");
  const output = control.querySelector("output");

  function availableMaximum() {
    const reservedWidth = document.querySelector(".layout") ? 344 : 332;
    const available = Math.floor((window.innerWidth - reservedWidth) / step) * step;
    return Math.max(320, Math.min(absoluteMax, available));
  }

  function renderWidth() {
    const viewportMax = availableMaximum();
    const viewportMin = Math.min(absoluteMin, viewportMax);
    const effectiveWidth = Math.max(viewportMin, Math.min(preferredWidth, viewportMax));
    slider.min = String(viewportMin);
    slider.max = String(viewportMax);
    slider.value = String(effectiveWidth);
    slider.disabled = viewportMin === viewportMax;
    root.style.setProperty("--pl-reader-width", `${effectiveWidth}px`);
    root.classList.add("paper-reader-width-enabled");
    root.classList.toggle("paper-reader-width-narrow", effectiveWidth < 900);
    output.value = `${effectiveWidth} px`;
    const constrained = preferredWidth > viewportMax;
    control.title = constrained
      ? `当前窗口最多显示 ${effectiveWidth}px；放大窗口后恢复到 ${preferredWidth}px`
      : `可调范围 ${absoluteMin}–${absoluteMax}px`;
    window.dispatchEvent(new Event("paper-reader-width-change"));
    internalResize = true;
    window.dispatchEvent(new Event("resize"));
  }

  slider.addEventListener("input", () => {
    preferredWidth = normalizeWidth(slider.value, preferredWidth);
    saveWidth(preferredWidth);
    renderWidth();
  });

  window.addEventListener("resize", () => {
    if (internalResize) {
      internalResize = false;
      return;
    }
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(renderWidth, 80);
  });

  const topbar = document.querySelector(".topbar");
  const controlHost = topbar?.querySelector(".mode-buttons, .controls") || topbar;
  if (!controlHost) return;
  controlHost.append(control);
  renderWidth();
})();
