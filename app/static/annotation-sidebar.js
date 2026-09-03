(() => {
  const script = document.currentScript;
  const paperId = script?.dataset.paperId || "";
  const reader = script?.dataset.reader || "";
  if (!paperId || !reader || document.getElementById("paper-annotation-overview")) return;

  const endpoint = `/api/annotations/${encodeURIComponent(paperId)}?reader=${encodeURIComponent(reader)}`;
  const root = document.documentElement;
  root.classList.add("paper-annotation-enabled");

  const overview = document.createElement("aside");
  overview.id = "paper-annotation-overview";
  overview.setAttribute("aria-label", "全部批注");
  overview.innerHTML = `
    <div class="pa-overview-head">
      <div><strong>全部批注</strong><small id="pa-overview-count">0 条</small></div>
      <button class="pa-overview-close" type="button" aria-label="收起全部批注">×</button>
    </div>
    <div class="pa-overview-status" id="paper-annotation-status">正在读取批注…</div>
    <div class="pa-overview-list" id="pa-overview-list"></div>`;
  const toggle = document.createElement("button");
  toggle.id = "paper-annotation-toggle";
  toggle.type = "button";
  toggle.textContent = "批注 0";
  toggle.setAttribute("aria-label", "展开全部批注");
  document.body.append(overview, toggle);

  const status = overview.querySelector("#paper-annotation-status");
  const overviewList = overview.querySelector("#pa-overview-list");
  const overviewCount = overview.querySelector("#pa-overview-count");
  const paragraphMap = new Map();
  let blocks = [];
  let saveTimer = null;
  let lastSaved = "[]";
  let saving = false;
  let saveAgain = false;

  const cleanText = value => String(value || "").replace(/\s+/g, " ").trim();
  const hashText = value => {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  };
  const makeId = () => globalThis.crypto?.randomUUID?.() || `note-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const blockPayload = () => blocks.map(({
    id, content, anchor_id = "", anchor_excerpt = "", created_at = "", updated_at = "",
  }) => ({id, content, anchor_id, anchor_excerpt, created_at, updated_at}));
  const serialized = () => JSON.stringify(blockPayload().map(({id, content, anchor_id, anchor_excerpt}) => ({id, content, anchor_id, anchor_excerpt})));
  const setStatus = (message, state = "") => {
    status.textContent = message;
    status.dataset.state = state;
  };
  const setOverviewOpen = open => root.classList.toggle("paper-annotation-overview-open", open);

  function discoverParagraphs() {
    const duplicateCounts = new Map();
    const excluded = "nav, header, footer, aside, figure, figcaption, table, .toc, #toc, [role='navigation'], .pa-inline-note";
    const originalParagraphs = document.querySelectorAll(".original p, p.original, p[lang^='en' i], [lang^='en' i] p");
    const chineseParagraphs = document.querySelectorAll(".chinese p, p.chinese, .lang-zh p, p.lang-zh, p[lang^='zh' i], [lang^='zh' i] p");
    const isBilingualReader = originalParagraphs.length >= 5 && chineseParagraphs.length >= 5;
    [...document.querySelectorAll("p")].forEach(paragraph => {
      if (paragraph.closest(excluded)) return;
      const paragraphText = cleanText(paragraph.textContent);
      if (paragraphText.length < 8 || getComputedStyle(paragraph).display === "none") return;
      if (isBilingualReader) {
        const localLanguage = paragraph.closest("[lang]");
        const localLanguageCode = localLanguage && !["HTML", "BODY"].includes(localLanguage.tagName)
          ? String(localLanguage.getAttribute("lang") || "").toLowerCase()
          : "";
        const explicitlyChinese = paragraph.closest(".chinese, .lang-zh, .zh, .cn, [data-lang='zh' i], [data-language='zh' i]")
          || localLanguageCode.startsWith("zh");
        const explicitlyOriginal = paragraph.closest(".original, .lang-en, .english, .en, [data-lang='en' i], [data-language='en' i]")
          || localLanguageCode.startsWith("en");
        const containsChinese = /[\u3400-\u9fff]/.test(paragraphText);
        if (!explicitlyChinese && (explicitlyOriginal || !containsChinese)) return;
      }
      const base = paragraph.id ? `dom:${paragraph.id}` : `text:${hashText(paragraphText)}`;
      const occurrence = (duplicateCounts.get(base) || 0) + 1;
      duplicateCounts.set(base, occurrence);
      const anchorId = `${base}:${occurrence}`;
      const content = document.createElement("span");
      content.className = "pa-paragraph-content";
      while (paragraph.firstChild) content.append(paragraph.firstChild);
      const marker = document.createElement("button");
      marker.type = "button";
      marker.className = "pa-paragraph-marker";
      marker.textContent = "+";
      marker.title = "给这一段添加批注";
      marker.setAttribute("aria-label", "给这一段添加批注");
      paragraph.append(content, marker);
      paragraph.classList.add("pa-annotatable");
      paragraph.dataset.paAnchor = anchorId;
      paragraph.dataset.paExcerpt = paragraphText.slice(0, 500);
      paragraphMap.set(anchorId, paragraph);
      marker.addEventListener("click", () => addAnnotation(paragraph));
    });
  }

  function recoverAnchors() {
    const claimed = new Set();
    blocks.forEach(block => {
      let paragraph = paragraphMap.get(block.anchor_id);
      if (!paragraph && block.anchor_excerpt) {
        const excerpt = cleanText(block.anchor_excerpt);
        paragraph = [...paragraphMap.values()].find(candidate => {
          const candidateText = cleanText(candidate.dataset.paExcerpt);
          return !claimed.has(candidate.dataset.paAnchor)
            && (candidateText === excerpt || candidateText.startsWith(excerpt) || excerpt.startsWith(candidateText));
        });
        if (paragraph) block.anchor_id = paragraph.dataset.paAnchor;
      }
      if (paragraph && !claimed.has(paragraph.dataset.paAnchor)) {
        block.anchor_excerpt = paragraph.dataset.paExcerpt;
        claimed.add(paragraph.dataset.paAnchor);
      } else if (paragraph) {
        block.anchor_id = "";
      }
    });
  }

  function layoutAnnotatedParagraph(paragraph) {
    if (!paragraph.classList.contains("pa-has-note")) return;
    const noteColumnWidth = 276;
    const noteGap = 28;
    const minimumTextWidth = 280;
    const minimumSideBySideWidth = noteColumnWidth + noteGap + minimumTextWidth;
    paragraph.classList.remove("pa-has-note");
    paragraph.classList.remove("pa-note-stacked");
    paragraph.style.removeProperty("width");
    const baseRect = paragraph.getBoundingClientRect();
    paragraph.classList.add("pa-has-note");

    const stackNote = () => {
      paragraph.classList.add("pa-note-stacked");
      paragraph.style.removeProperty("width");
    };
    if (window.innerWidth < 1050 || root.classList.contains("paper-reader-width-narrow")) {
      stackNote();
      return;
    }

    const viewportRight = window.innerWidth - 16;
    const readingSurface = paragraph.closest(".reader, .paper");
    const surfaceRight = readingSurface
      ? Math.min(viewportRight, readingSurface.getBoundingClientRect().right - 16)
      : viewportRight;
    let clippingRight = viewportRight;
    let ancestor = paragraph.parentElement;
    while (ancestor && ancestor !== document.body) {
      const style = getComputedStyle(ancestor);
      if (/hidden|clip|auto|scroll/.test(`${style.overflowX} ${style.overflowY}`)) {
        clippingRight = Math.min(clippingRight, ancestor.getBoundingClientRect().right - 16);
      }
      ancestor = ancestor.parentElement;
    }

    const insideAvailable = Math.min(surfaceRight, clippingRight) - baseRect.left;
    const outsideAvailable = Math.min(viewportRight, clippingRight) - baseRect.left;
    const available = insideAvailable >= minimumSideBySideWidth
      ? insideAvailable
      : outsideAvailable;
    if (available < minimumSideBySideWidth) {
      stackNote();
      return;
    }
    paragraph.style.width = `${Math.min(baseRect.width + noteColumnWidth + noteGap, available)}px`;
  }

  function focusAnnotation(block, smooth = true) {
    const paragraph = paragraphMap.get(block.anchor_id);
    if (!paragraph) return;
    setOverviewOpen(false);
    paragraph.scrollIntoView({behavior: smooth ? "smooth" : "auto", block: "center"});
    paragraph.classList.remove("pa-jump-highlight");
    requestAnimationFrame(() => paragraph.classList.add("pa-jump-highlight"));
    setTimeout(() => {
      paragraph.querySelector(".pa-note-text")?.focus({preventScroll: true});
      paragraph.classList.remove("pa-jump-highlight");
    }, smooth ? 500 : 20);
  }

  function deleteAnnotation(block) {
    if (block.content.trim() && !window.confirm("删除这条段落批注吗？")) return;
    const paragraph = paragraphMap.get(block.anchor_id);
    blocks = blocks.filter(item => item.id !== block.id);
    if (paragraph) renderInlineAnnotation(paragraph);
    renderOverview();
    save();
  }

  function renderInlineAnnotation(paragraph, focus = false) {
    paragraph.querySelector(".pa-inline-note")?.remove();
    const marker = paragraph.querySelector(":scope > .pa-paragraph-marker");
    const block = blocks.find(item => item.anchor_id === paragraph.dataset.paAnchor);
    paragraph.classList.toggle("pa-has-note", Boolean(block));
    if (marker) marker.hidden = Boolean(block);
    if (!block) {
      paragraph.classList.remove("pa-note-stacked");
      paragraph.style.removeProperty("width");
      return;
    }

    const card = document.createElement("aside");
    card.className = "pa-inline-note";
    card.innerHTML = `
      <div class="pa-inline-head"><strong>段落批注</strong><button type="button" aria-label="删除这条批注">删除</button></div>
      <textarea class="pa-note-text" placeholder="写下对这一段的批注……" spellcheck="true"></textarea>
      <div class="pa-inline-foot"><span>自动保存</span><span class="pa-char-count">0 字</span></div>`;
    const textarea = card.querySelector(".pa-note-text");
    const count = card.querySelector(".pa-char-count");
    textarea.value = block.content || "";
    count.textContent = `${textarea.value.length} 字`;
    paragraph.append(card);
    layoutAnnotatedParagraph(paragraph);

    textarea.addEventListener("input", () => {
      block.content = textarea.value;
      count.textContent = `${textarea.value.length} 字`;
      scheduleSave();
      renderOverview();
    });
    textarea.addEventListener("blur", save);
    textarea.addEventListener("keydown", event => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        save();
      }
    });
    card.querySelector("button").addEventListener("click", () => deleteAnnotation(block));
    if (focus) requestAnimationFrame(() => textarea.focus());
  }

  function addAnnotation(paragraph) {
    const anchorId = paragraph.dataset.paAnchor;
    let block = blocks.find(item => item.anchor_id === anchorId);
    if (!block) {
      block = {
        id: makeId(), content: "", anchor_id: anchorId,
        anchor_excerpt: paragraph.dataset.paExcerpt || "", created_at: "", updated_at: "",
      };
      blocks.push(block);
    }
    renderInlineAnnotation(paragraph, true);
    renderOverview();
    save();
  }

  function renderOverview() {
    overviewList.replaceChildren();
    overviewCount.textContent = `${blocks.length} 条`;
    toggle.textContent = `批注 ${blocks.length}`;
    if (!blocks.length) {
      const empty = document.createElement("div");
      empty.className = "pa-overview-empty";
      empty.textContent = "还没有批注。将鼠标移到正文段落旁，点击“＋”即可添加。";
      overviewList.append(empty);
      return;
    }
    blocks.forEach((block, index) => {
      const paragraph = paragraphMap.get(block.anchor_id);
      const item = document.createElement("article");
      item.className = `pa-overview-item${paragraph ? "" : " pa-unanchored"}`;
      const label = document.createElement("div");
      label.className = "pa-overview-item-label";
      label.textContent = paragraph ? `批注 ${index + 1} · 点击跳转` : `批注 ${index + 1} · 未关联段落`;
      const paragraphExcerpt = document.createElement("p");
      paragraphExcerpt.className = "pa-overview-paragraph";
      paragraphExcerpt.textContent = block.anchor_excerpt || "旧版批注没有段落位置信息";
      const noteExcerpt = document.createElement("p");
      noteExcerpt.className = "pa-overview-note";
      noteExcerpt.textContent = block.content || "（空批注）";
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "pa-overview-delete";
      remove.textContent = "删除";
      remove.addEventListener("click", event => {
        event.stopPropagation();
        deleteAnnotation(block);
      });
      item.append(label, paragraphExcerpt, noteExcerpt, remove);
      if (paragraph) {
        item.tabIndex = 0;
        item.setAttribute("role", "button");
        item.addEventListener("click", () => focusAnnotation(block));
        item.addEventListener("keydown", event => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            focusAnnotation(block);
          }
        });
      }
      overviewList.append(item);
    });
  }

  function scheduleSave() {
    setStatus("等待保存…");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 750);
  }

  async function save() {
    clearTimeout(saveTimer);
    const snapshot = serialized();
    if (snapshot === lastSaved) return;
    if (saving) {
      saveAgain = true;
      return;
    }
    saving = true;
    setStatus("保存中…");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({blocks: blockPayload()}),
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || "保存失败");
      lastSaved = snapshot;
      const returnedById = new Map((result.annotation.blocks || []).map(item => [item.id, item]));
      blocks.forEach(block => Object.assign(block, returnedById.get(block.id) || {}));
      const time = result.annotation.updated_at
        ? new Date(result.annotation.updated_at).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"})
        : "";
      setStatus(time ? `已保存 ${time}` : "已保存", "saved");
    } catch (error) {
      setStatus("保存失败，请保持论文馆运行", "error");
    } finally {
      saving = false;
      if (saveAgain || serialized() !== lastSaved) {
        saveAgain = false;
        save();
      }
    }
  }

  async function load() {
    discoverParagraphs();
    try {
      const response = await fetch(endpoint);
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || "读取失败");
      blocks = Array.isArray(result.annotation.blocks) ? result.annotation.blocks : [];
      recoverAnchors();
      paragraphMap.forEach(paragraph => renderInlineAnnotation(paragraph));
      lastSaved = serialized();
      renderOverview();
      setStatus(blocks.length ? `已读取 ${blocks.length} 条批注` : "批注已就绪", "saved");
    } catch (error) {
      renderOverview();
      setStatus("批注读取失败", "error");
    }
  }

  overview.querySelector(".pa-overview-close").addEventListener("click", () => setOverviewOpen(false));
  toggle.addEventListener("click", () => setOverviewOpen(!root.classList.contains("paper-annotation-overview-open")));
  let resizeTimer = null;
  window.addEventListener("paper-reader-width-change", () => {
    requestAnimationFrame(() => paragraphMap.forEach(layoutAnnotatedParagraph));
  });
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => paragraphMap.forEach(layoutAnnotatedParagraph), 120);
  });
  window.addEventListener("beforeunload", () => {
    if (serialized() === lastSaved) return;
    const blob = new Blob([JSON.stringify({blocks: blockPayload()})], {type: "application/json"});
    navigator.sendBeacon(endpoint, blob);
  });
  load();
})();
