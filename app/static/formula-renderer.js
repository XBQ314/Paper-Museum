(() => {
  if (window.__paperFormulaRendererLoaded) return;
  window.__paperFormulaRendererLoaded = true;

  const stripDelimiters = value => {
    const source = String(value || "").trim();
    if (source.startsWith("$$") && source.endsWith("$$")) return source.slice(2, -2).trim();
    if (source.startsWith("\\[") && source.endsWith("\\]")) return source.slice(2, -2).trim();
    if (source.startsWith("\\(") && source.endsWith("\\)")) return source.slice(2, -2).trim();
    if (source.startsWith("$") && source.endsWith("$")) return source.slice(1, -1).trim();
    return source;
  };

  const renderFormula = (target, source, displayMode) => {
    const formula = stripDelimiters(source);
    if (!formula || !window.katex) return false;
    try {
      window.katex.render(formula, target, {
        displayMode,
        throwOnError: true,
        strict: "ignore",
        trust: false,
        output: "htmlAndMathml",
      });
      target.dataset.latexSource = formula;
      target.setAttribute("role", "math");
      target.setAttribute("aria-label", formula);
      return true;
    } catch (error) {
      target.classList.add("latex-render-error");
      target.textContent = formula;
      target.title = `公式渲染失败：${error.message || error}`;
      return false;
    }
  };

  // Older translated readers sometimes contain raw inline TeX inside ordinary
  // prose (for example, `PS(C)\geq T`, `5.94\times`, or `S_i^{MP}`)
  // without math delimiters. KaTeX auto-render intentionally ignores those
  // strings. Keep this recognizer conservative: a candidate must contain a
  // known TeX command or explicit TeX-style scripts, and must compile
  // successfully before it replaces any visible text.
  const looseCommands = [
    "operatorname", "textnormal", "displaystyle", "underbrace", "widetilde",
    "rightarrow", "triangleright", "varnothing", "xrightarrow", "mathcal",
    "mathbf", "mathrm", "mathbb", "mathsf", "mathtt", "textrm", "texttt",
    "textit", "text", "bigr", "bigl", "lVert", "rVert", "leftarrow", "left", "right",
    "langle", "rangle", "left", "right", "frac", "sqrt", "times", "geq",
    "leq", "neq", "approx", "simeq", "sim", "cdot", "pm", "gg", "ll",
    "mapsto", "to", "in", "cup", "mid", "lor", "neg", "bigvee", "sum",
    "prod", "min", "max", "arg", "log", "ln", "exp", "top", "hat",
    "tilde", "bar", "prime", "dots", "ldots", "cdots", "downarrow",
    "alpha", "beta", "gamma", "delta", "Delta", "lambda", "rho", "tau",
    "Phi", "pi", "mu", "infty", "Pr", "mathbb", "O",
  ].sort((a, b) => b.length - a.length);
  const looseCommandPattern = new RegExp(`\\\\(?:${looseCommands.join("|")})|\\\\%`, "g");
  const bareScriptAnchorPattern = /(?<![A-Za-z0-9_\\])(?:\d+(?:\.\d+)?)?((?:[A-Za-z][A-Za-z0-9]{0,15}|[Α-Ωα-ωϑϕϵ∂ΣΠ])\p{M}*)(?=[_^])/gu;
  const binaryCommands = new Set([
    "times", "geq", "leq", "neq", "approx", "simeq", "sim", "cdot", "pm",
    "gg", "ll", "mapsto", "to", "in", "cup", "mid", "lor", "leftarrow",
    "rightarrow",
  ]);
  const hardBoundary = char => /[\p{Script=Han},，、;；:：!?！？。…“”‘’（）【】《》]/u.test(char || "");

  const scanLooseLeft = (text, from) => {
    let depth = 0;
    let cursor = from;
    while (cursor > 0) {
      const char = text[cursor - 1];
      if (char === "}" || char === "]" || char === ")") depth += 1;
      else if (char === "{" || char === "[" || char === "(") {
        if (depth > 0) depth -= 1;
      }
      if (depth === 0 && (/\s/u.test(char) || hardBoundary(char))) break;
      cursor -= 1;
    }
    return cursor;
  };

  const scanLooseRight = (text, from) => {
    let depth = 0;
    let cursor = from;
    while (cursor < text.length) {
      const char = text[cursor];
      if (char === "{" || char === "[" || char === "(") depth += 1;
      else if (char === "}" || char === "]" || char === ")") {
        if (depth > 0) depth -= 1;
      }
      if (depth === 0 && (/\s/u.test(char) || hardBoundary(char))) break;
      cursor += 1;
    }
    return cursor;
  };

  const shortOperandLeft = (text, before) => {
    const match = text.slice(0, before).match(/(?:^|\s)([A-Za-z0-9](?:[A-Za-z0-9_{}()[\].+*/=\-]{0,24}))\s*$/u);
    return match ? before - match[1].length - (text.slice(before - match[1].length, before).match(/\s*$/u)?.[0].length || 0) : null;
  };

  const shortOperandRight = (text, after) => {
    const match = text.slice(after).match(/^\s*([A-Za-z0-9](?:[A-Za-z0-9_{}()[\].+*/=\-]{0,24}))/u);
    if (!match) return null;
    const operand = match[1];
    if (/^[A-Za-z]{2,}$/u.test(operand)) return null;
    return after + match[0].length;
  };

  const normalizeLooseCandidate = source => source
    // TeX control words greedily absorb following letters. The old readers
    // include a few intended forms such as \inftyBench, \timesH100 and \mus.
    .replace(/\\infty(?=Bench\b)/gu, "\\infty ")
    .replace(/\\times(?=H\d+\b)/gu, "\\times ")
    .replace(/\\mu(?=s(?:\b|-))/gu, "\\mu ")
    .replace(/\\to(?=retrieve|generate)/gu, "\\to ")
    // Single-symbol variables commonly use readable bare subscripts in old
    // readers (theta_global, k_step). Bracing the word restores the intended
    // TeX meaning instead of treating only its first character as a subscript.
    .replace(/^([A-Za-zΑ-Ωα-ωϑϕϵ∂ΣΠ]\p{M}*)_([A-Za-z][A-Za-z0-9]{1,31})(?=\^|$)/u, "$1_{$2}");

  const canRenderLooseFormula = source => {
    if (!window.katex) return false;
    try {
      window.katex.renderToString(normalizeLooseCandidate(source), {
        displayMode: false,
        throwOnError: true,
        strict: "ignore",
        trust: false,
        output: "htmlAndMathml",
      });
      return true;
    } catch (_error) {
      return false;
    }
  };

  const scanBalancedGroup = (text, from) => {
    if (text[from] !== "{") return null;
    let depth = 0;
    for (let cursor = from; cursor < text.length; cursor += 1) {
      if (text[cursor] === "{") depth += 1;
      else if (text[cursor] === "}") {
        depth -= 1;
        if (depth === 0) return cursor + 1;
      }
    }
    return null;
  };

  const findBareScriptRanges = text => {
    const ranges = [];
    bareScriptAnchorPattern.lastIndex = 0;
    for (const match of text.matchAll(bareScriptAnchorPattern)) {
      let cursor = match.index + match[0].length;
      const bareBaseLength = match[1].replace(/\p{M}/gu, "").length;
      let scriptCount = 0;
      let hasBracedScript = false;
      let endedWithBareScript = false;
      while (text[cursor] === "_" || text[cursor] === "^") {
        const marker = text[cursor];
        cursor += 1;
        if (text[cursor] === "{") {
          const groupEnd = scanBalancedGroup(text, cursor);
          if (groupEnd === null) break;
          hasBracedScript = true;
          endedWithBareScript = false;
          cursor = groupEnd;
        } else if (/[A-Za-z0-9Α-Ωα-ω]/u.test(text[cursor] || "")) {
          endedWithBareScript = true;
          cursor += 1;
          if (bareBaseLength === 1) {
            while (/[A-Za-z0-9]/u.test(text[cursor] || "") && cursor - match.index < 40) cursor += 1;
          }
        } else {
          cursor -= 1;
          break;
        }
        scriptCount += 1;
        if (marker === "_" && text[cursor] === "^") continue;
      }
      if (!scriptCount) continue;

      // `gpu_submit` and similar identifiers are prose/code, not TeX. A bare
      // one-character script is accepted only when the following character is
      // a real boundary or another TeX script. Braced scripts are explicit.
      if (endedWithBareScript && /[A-Za-z0-9]/u.test(text[cursor] || "") && !hasBracedScript) continue;

      // Include a tightly attached function argument, e.g. T_i(x), while
      // leaving ordinary surrounding prose untouched.
      if (text[cursor] === "(") {
        let depth = 0;
        let end = cursor;
        for (; end < text.length; end += 1) {
          if (text[end] === "(") depth += 1;
          else if (text[end] === ")") {
            depth -= 1;
            if (depth === 0) {
              end += 1;
              break;
            }
          }
          if (depth > 0 && hardBoundary(text[end])) break;
        }
        if (depth === 0) cursor = end;
      }

      const source = text.slice(match.index, cursor);
      if (canRenderLooseFormula(source)) ranges.push({start: match.index, end: cursor});
    }
    return ranges;
  };

  const findLooseLatexRanges = text => {
    const ranges = [];
    looseCommandPattern.lastIndex = 0;
    for (const match of text.matchAll(looseCommandPattern)) {
      const command = match[0] === "\\%" ? "%" : match[0].slice(1);
      let start = scanLooseLeft(text, match.index);
      let end = scanLooseRight(text, match.index + match[0].length);

      // If a symbolic command is directly followed by a name, retain the name
      // as prose/model text while rendering the symbol itself (∞Bench, 8×H100).
      if (/^[A-Za-z]/u.test(text[match.index + match[0].length] || "") &&
          !["operatorname", "textnormal", "mathcal", "mathbf", "mathrm", "mathbb", "mathsf", "mathtt", "textrm", "texttt", "textit"].includes(command)) {
        end = match.index + match[0].length;
      }

      if (binaryCommands.has(command)) {
        if (start === match.index) start = shortOperandLeft(text, start) ?? start;
        if (end === match.index + match[0].length) end = shortOperandRight(text, end) ?? end;
      }

      while (start < end && /["'“‘]/u.test(text[start])) start += 1;
      while (end > start && /[."'”’]/u.test(text[end - 1])) end -= 1;
      const source = text.slice(start, end);
      if (!source.includes("\\") || !canRenderLooseFormula(source)) continue;

      const previous = ranges[ranges.length - 1];
      if (previous && start <= previous.end) {
        const merged = text.slice(previous.start, Math.max(previous.end, end));
        if (canRenderLooseFormula(merged)) previous.end = Math.max(previous.end, end);
      } else {
        ranges.push({start, end});
      }
    }
    const candidates = [...ranges, ...findBareScriptRanges(text)].sort((a, b) => a.start - b.start || a.end - b.end);
    const mergedRanges = [];
    candidates.forEach(candidate => {
      const previous = mergedRanges[mergedRanges.length - 1];
      if (!previous || candidate.start > previous.end) {
        mergedRanges.push({...candidate});
        return;
      }
      if (candidate.end <= previous.end) return;
      const mergedSource = text.slice(previous.start, candidate.end);
      if (canRenderLooseFormula(mergedSource)) previous.end = candidate.end;
      else mergedRanges.push({...candidate});
    });
    return mergedRanges;
  };

  const renderLooseInlineLatex = root => {
    const selector = [
      ".paper-block p", ".paper-block li", ".paper-block td", ".paper-block th",
      ".paper-block figcaption", ".abstract p", ".reader p", "article p",
    ].join(",");
    const containers = [...new Set(root.querySelectorAll(selector))];
    let rendered = 0;
    containers.forEach(container => {
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (!/[\\_^]/u.test(node.nodeValue || "")) return NodeFilter.FILTER_REJECT;
          const parent = node.parentElement;
          if (!parent || parent.closest(".katex, .latex-rendered, .latex-inline-rendered, .latex-render-error, pre, code, script, style, textarea, .source-anchor, .pa-note-text")) {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      const textNodes = [];
      while (walker.nextNode()) textNodes.push(walker.currentNode);
      textNodes.forEach(node => {
        const text = node.nodeValue;
        const ranges = findLooseLatexRanges(text);
        if (!ranges.length) return;
        const fragment = document.createDocumentFragment();
        let cursor = 0;
        ranges.forEach(({start, end}) => {
          if (start > cursor) fragment.append(document.createTextNode(text.slice(cursor, start)));
          const source = text.slice(start, end);
          const span = document.createElement("span");
          span.className = "latex-inline-rendered latex-inline-inferred";
          if (renderFormula(span, normalizeLooseCandidate(source), false)) {
            rendered += 1;
            fragment.append(span);
          } else {
            fragment.append(document.createTextNode(source));
          }
          cursor = end;
        });
        if (cursor < text.length) fragment.append(document.createTextNode(text.slice(cursor)));
        node.replaceWith(fragment);
      });
    });
    return rendered;
  };

  const blockNodes = [...document.querySelectorAll("pre.latex, pre[data-latex], .equation-wrap > .latex")];
  let renderedBlocks = 0;
  let failedBlocks = 0;
  blockNodes.forEach(node => {
    const source = node.dataset.latex || node.textContent;
    const replacement = document.createElement("div");
    replacement.className = "latex-rendered";
    replacement.dataset.originalTag = node.tagName.toLowerCase();
    node.replaceWith(replacement);
    if (renderFormula(replacement, source, true)) renderedBlocks += 1;
    else failedBlocks += 1;
  });

  document.querySelectorAll("script[type^='math/tex']").forEach(node => {
    const replacement = document.createElement(node.type.includes("mode=display") ? "div" : "span");
    replacement.className = node.type.includes("mode=display") ? "latex-rendered" : "latex-inline-rendered";
    node.replaceWith(replacement);
    if (renderFormula(replacement, node.textContent, node.type.includes("mode=display"))) renderedBlocks += 1;
    else failedBlocks += 1;
  });

  if (typeof window.renderMathInElement === "function") {
    window.renderMathInElement(document.body, {
      delimiters: [
        {left: "$$", right: "$$", display: true},
        {left: "\\[", right: "\\]", display: true},
        {left: "\\(", right: "\\)", display: false},
      ],
      ignoredTags: ["script", "noscript", "style", "textarea", "pre", "code"],
      ignoredClasses: ["latex-render-error", "source-anchor", "pa-note-text"],
      throwOnError: false,
      strict: "ignore",
      trust: false,
    });
  }

  let renderedLooseInline = renderLooseInlineLatex(document);

  // Some readers finish restoring footnotes or wrapping paragraphs in their
  // own startup script after this shared renderer is injected. Re-run once at
  // DOMContentLoaded so those late-visible text nodes receive the same pass.
  const renderDeferredInline = () => {
    renderedLooseInline += renderLooseInlineLatex(document);
    window.__paperFormulaRenderStats = {renderedBlocks, failedBlocks, renderedLooseInline};
    window.dispatchEvent(new CustomEvent("paper-formulas-rendered", {
      detail: window.__paperFormulaRenderStats,
    }));
  };

  document.documentElement.classList.add("paper-formulas-ready");
  window.__paperFormulaRenderStats = {renderedBlocks, failedBlocks, renderedLooseInline};
  window.dispatchEvent(new CustomEvent("paper-formulas-rendered", {
    detail: window.__paperFormulaRenderStats,
  }));
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", renderDeferredInline, {once: true});
  } else {
    window.setTimeout(renderDeferredInline, 0);
  }
})();
