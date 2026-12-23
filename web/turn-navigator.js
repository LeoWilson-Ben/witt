(() => {
  "use strict";

  const STAGE_ID = "chatStage";
  const LIST_ID = "messageList";
  const ROOT_ID = "turnNavRoot";
  const HIDE_DELAY_MS = 180;
  const MUTATION_DEBOUNCE_MS = 100;
  const JUMP_OFFSET_PX = 76;

  let rootEl = null;
  let railEl = null;
  let popoverEl = null;
  let popoverUserEl = null;
  let popoverReplyEl = null;
  let popoverIndexEl = null;
  let popoverTimeEl = null;

  let turns = [];
  let activeIndex = -1;
  let previewIndex = -1;
  let hideTimer = 0;
  let refreshTimer = 0;
  let scrollRaf = 0;
  let jumpHighlightTimer = 0;
  let lastHighlightedEl = null;
  let lastStructureKey = "";
  let jumping = false;
  let lastPointerType = "mouse";

  // 后端全量历史轮次缓存（按 conversationId）
  const serverCache = new Map();
  let lastFetchedKey = "";
  let fetchSeq = 0;
  let pendingKey = "";

  function collapseWhitespace(text) {
    return String(text || "").replace(/\s+/g, " ").trim();
  }

  function truncate(text, maxLen) {
    const clean = collapseWhitespace(text);
    if (clean.length <= maxLen) return clean;
    return clean.slice(0, maxLen).trimEnd() + "…";
  }

  function formatIsoTime(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    const now = new Date();
    const sameDay =
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
    if (sameDay) return `${hh}:${mm}`;
    const mo = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");
    return `${mo}-${dd} ${hh}:${mm}`;
  }

  function extractTimeText(article) {
    const timeEl = article.querySelector(".message-meta-row time");
    const raw = collapseWhitespace(timeEl ? timeEl.textContent : "");
    if (!raw) return "";
    const hhmm = raw.match(/\b(\d{1,2}:\d{2})\b/);
    if (hhmm) return hhmm[1];
    if (raw.includes("正在发送") || raw.includes("正在引导")) return "发送中";
    return raw.length > 14 ? raw.slice(0, 14) : raw;
  }

  function extractUserText(article) {
    const rich = article.querySelector(".user-message-rich");
    const text = collapseWhitespace(rich ? rich.textContent : "");
    if (text) return text;
    const fileNames = [...article.querySelectorAll(".message-files .file-name, .message-files [title], .message-files a, .message-files span")]
      .map((el) => collapseWhitespace(el.textContent))
      .filter(Boolean);
    if (fileNames.length) return `[附件] ${fileNames[0]}`;
    const imgCount = article.querySelectorAll(".bubble img").length;
    if (imgCount > 0) return imgCount > 1 ? `[${imgCount} 张图片]` : "[图片]";
    return "[消息]";
  }

  function extractAssistantReply(assistantEls) {
    if (!assistantEls.length) return "等待回复";

    for (let i = assistantEls.length - 1; i >= 0; i -= 1) {
      const el = assistantEls[i];
      const finalNodes = el.querySelectorAll(".completed-result .stream-message.final, .stream-message.final, .assistant-text");
      for (let j = finalNodes.length - 1; j >= 0; j -= 1) {
        const txt = collapseWhitespace(finalNodes[j].textContent);
        if (txt) return txt;
      }
      const streamNodes = el.querySelectorAll(".stream-message");
      for (let j = streamNodes.length - 1; j >= 0; j -= 1) {
        const txt = collapseWhitespace(streamNodes[j].textContent);
        if (txt) return txt;
      }
    }

    const latest = assistantEls[assistantEls.length - 1];
    if (latest.classList.contains("running") || latest.classList.contains("queued")) {
      return "正在生成回复…";
    }
    if (latest.classList.contains("failed")) {
      return "执行未完成";
    }
    if (latest.classList.contains("interrupted")) {
      return "执行已暂停";
    }
    if (latest.querySelector(".message-image-gallery img, .delivery-image, .execution-image")) {
      return "[图片回复]";
    }
    if (latest.querySelector(".message-artifact, .message-artifact-card")) {
      return "[文件回复]";
    }
    return "已完成";
  }

  function collectDomTurns() {
    const list = document.getElementById(LIST_ID);
    if (!list) return [];
    const nodes = [...list.querySelectorAll(":scope > article.message")];
    const collected = [];

    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (!node.classList.contains("user")) continue;

      const assistantEls = [];
      let j = i + 1;
      while (j < nodes.length && !nodes[j].classList.contains("user")) {
        if (nodes[j].classList.contains("assistant")) {
          assistantEls.push(nodes[j]);
        }
        j += 1;
      }

      collected.push({
        id: node.dataset.message || `turn-${collected.length + 1}`,
        messageIndex: -1,
        userEl: node,
        userText: truncate(extractUserText(node), 120),
        replyText: truncate(extractAssistantReply(assistantEls), 220),
        timeText: extractTimeText(node),
      });
    }

    return collected;
  }

  function getActiveMeta() {
    const ui = window.WittUI;
    if (ui?.activeConversationMeta) return ui.activeConversationMeta();
    const id = ui?.activeConversationId?.() || "";
    return id ? { id, totalMessages: 0, messageOffset: 0, hasMore: false } : null;
  }

  async function fetchServerTurns(convId, fetchKey) {
    if (!convId || !window.WittFeatures?.request) return;
    if (pendingKey === fetchKey) return;
    pendingKey = fetchKey;
    const mySeq = ++fetchSeq;
    try {
      const endpoint = window.WittNative
        ? `chat/conversations/${convId}/artifact-content?view=turns`
        : `chat/conversations/${convId}/turns`;
      const data = await window.WittFeatures.request(endpoint);
      if (mySeq !== fetchSeq) return;
      const meta = getActiveMeta();
      if (!meta || meta.id !== convId) return;
      const list = Array.isArray(data?.turns) ? data.turns : [];
      serverCache.set(convId, {
        totalMessages: Number(data?.totalMessages || 0),
        turns: list,
      });
      lastFetchedKey = fetchKey;
      renderRail(false);
    } catch {
      // 回退仅使用 DOM 轮次，不打断聊天
    } finally {
      if (mySeq === fetchSeq) pendingKey = "";
    }
  }

  function mergeTurns(convId, domTurns) {
    const cached = convId ? serverCache.get(convId) : null;
    if (!cached || !Array.isArray(cached.turns) || !cached.turns.length) {
      return domTurns;
    }

    const domById = new Map(domTurns.map((t) => [t.id, t]));
    const merged = [];
    const seenIds = new Set();

    for (const item of cached.turns) {
      const dom = domById.get(item.id);
      seenIds.add(item.id);
      merged.push({
        id: item.id,
        messageIndex: Number.isInteger(item.messageIndex) ? item.messageIndex : -1,
        userEl: dom ? dom.userEl : null,
        userText: dom ? dom.userText : truncate(item.userText, 120),
        replyText: dom ? dom.replyText : truncate(item.replyText, 220),
        timeText: dom?.timeText || formatIsoTime(item.createdAt),
      });
    }

    // 追加 DOM 中尚未落库的新乐观消息或引导消息
    for (const dom of domTurns) {
      if (!seenIds.has(dom.id)) {
        merged.push(dom);
      }
    }

    return merged;
  }

  function ensureDom() {
    if (rootEl && rootEl.isConnected) return true;
    const shell = document.querySelector(".app-shell");
    if (!shell) return false;

    rootEl = document.getElementById(ROOT_ID);
    if (!rootEl) {
      rootEl = document.createElement("aside");
      rootEl.id = ROOT_ID;
      rootEl.className = "turn-nav";
      rootEl.setAttribute("aria-label", "对话消息导航");
      rootEl.hidden = true;
      rootEl.innerHTML = `
        <div class="turn-nav-rail" role="listbox" aria-label="已发送消息列表"></div>
        <button type="button" class="turn-nav-popover" hidden aria-live="polite">
          <div class="turn-nav-user"></div>
          <div class="turn-nav-reply"></div>
          <div class="turn-nav-meta">
            <span class="turn-nav-index"></span>
            <span class="turn-nav-time"></span>
          </div>
        </button>
      `;
      shell.appendChild(rootEl);
    }

    railEl = rootEl.querySelector(".turn-nav-rail");
    popoverEl = rootEl.querySelector(".turn-nav-popover");
    popoverUserEl = rootEl.querySelector(".turn-nav-user");
    popoverReplyEl = rootEl.querySelector(".turn-nav-reply");
    popoverIndexEl = rootEl.querySelector(".turn-nav-index");
    popoverTimeEl = rootEl.querySelector(".turn-nav-time");

    bindEvents();
    return true;
  }

  function cancelHide() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = 0;
    }
  }

  function scheduleHide() {
    cancelHide();
    hideTimer = setTimeout(() => {
      hidePopover();
    }, HIDE_DELAY_MS);
  }

  function hidePopover() {
    cancelHide();
    previewIndex = -1;
    if (popoverEl) {
      popoverEl.classList.remove("is-visible");
      popoverEl.hidden = true;
    }
    if (railEl) {
      railEl.querySelectorAll(".turn-nav-dot.is-hovered").forEach((dot) => {
        dot.classList.remove("is-hovered");
      });
    }
  }

  function positionPopover(dotEl) {
    if (!rootEl || !popoverEl || !dotEl) return;
    const rootRect = rootEl.getBoundingClientRect();
    const dotRect = dotEl.getBoundingClientRect();
    const popHeight = popoverEl.offsetHeight || 118;
    const dotCenterY = dotRect.top - rootRect.top + dotRect.height / 2;

    let desiredTop = dotCenterY - popHeight / 2;
    const minTop = 64 - rootRect.top;
    const maxTop = window.innerHeight - 108 - rootRect.top - popHeight;
    if (maxTop >= minTop) {
      desiredTop = Math.max(minTop, Math.min(maxTop, desiredTop));
    }

    popoverEl.style.top = `${Math.round(desiredTop)}px`;
  }

  function showPreview(index) {
    if (!ensureDom()) return;
    const turn = turns[index];
    if (!turn) {
      hidePopover();
      return;
    }
    cancelHide();
    previewIndex = index;

    popoverUserEl.textContent = turn.userText;
    popoverReplyEl.textContent = turn.replyText;
    popoverIndexEl.textContent = `${index + 1} / ${turns.length}`;
    popoverTimeEl.textContent = turn.timeText;
    popoverEl.dataset.turnIndex = String(index);

    const dots = railEl.querySelectorAll(".turn-nav-dot");
    dots.forEach((dot, idx) => {
      dot.classList.toggle("is-hovered", idx === index);
    });

    popoverEl.hidden = false;
    positionPopover(dots[index]);
    requestAnimationFrame(() => {
      if (previewIndex === index && popoverEl) {
        popoverEl.classList.add("is-visible");
        positionPopover(dots[index]);
      }
    });
  }

  function scrollAndHighlight(userEl, index) {
    const stage = document.getElementById(STAGE_ID);
    if (!userEl || !stage) return;

    const stageRect = stage.getBoundingClientRect();
    const elRect = userEl.getBoundingClientRect();
    const targetTop = Math.max(0, stage.scrollTop + (elRect.top - stageRect.top) - JUMP_OFFSET_PX);

    stage.scrollTo({
      top: targetTop,
      behavior: "smooth",
    });

    setActiveIndex(index);

    if (lastHighlightedEl && lastHighlightedEl !== userEl) {
      lastHighlightedEl.classList.remove("turn-nav-jump-highlight");
    }
    if (jumpHighlightTimer) {
      clearTimeout(jumpHighlightTimer);
      jumpHighlightTimer = 0;
    }

    userEl.classList.remove("turn-nav-jump-highlight");
    void userEl.offsetWidth;
    userEl.classList.add("turn-nav-jump-highlight");
    lastHighlightedEl = userEl;

    jumpHighlightTimer = setTimeout(() => {
      if (lastHighlightedEl) {
        lastHighlightedEl.classList.remove("turn-nav-jump-highlight");
        lastHighlightedEl = null;
      }
    }, 1500);
  }

  async function jumpToTurn(index) {
    const turn = turns[index];
    if (!turn || jumping) return;

    let targetEl = turn.userEl;
    if (!targetEl || !targetEl.isConnected) {
      const list = document.getElementById(LIST_ID);
      if (list && turn.id) {
        targetEl = list.querySelector(`:scope > article.message[data-message="${CSS.escape(turn.id)}"]`);
      }
    }

    if (!targetEl && window.WittUI?.ensureMessageLoaded) {
      jumping = true;
      rootEl?.classList.add("is-loading-jump");
      try {
        const ok = await window.WittUI.ensureMessageLoaded(turn.id, turn.messageIndex);
        if (ok) {
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const list = document.getElementById(LIST_ID);
          if (list && turn.id) {
            targetEl = list.querySelector(`:scope > article.message[data-message="${CSS.escape(turn.id)}"]`);
          }
          renderRail(false);
        }
      } catch (error) {
        window.WittUI?.toast?.(error?.message || "加载历史消息失败");
      } finally {
        jumping = false;
        rootEl?.classList.remove("is-loading-jump");
      }
    }

    if (targetEl && targetEl.isConnected) {
      scrollAndHighlight(targetEl, index);
    }
  }

  function setActiveIndex(nextIndex) {
    if (nextIndex === activeIndex) return;
    activeIndex = nextIndex;
    if (!railEl) return;
    const dots = railEl.querySelectorAll(".turn-nav-dot");
    dots.forEach((dot, idx) => {
      const active = idx === activeIndex;
      dot.classList.toggle("is-active", active);
      dot.setAttribute("aria-selected", active ? "true" : "false");
    });
    const activeDot = dots[activeIndex];
    if (activeDot && railEl.scrollHeight > railEl.clientHeight + 4) {
      const dotTop = activeDot.offsetTop;
      const dotBottom = dotTop + activeDot.offsetHeight;
      if (dotTop < railEl.scrollTop + 12) {
        railEl.scrollTop = Math.max(0, dotTop - 16);
      } else if (dotBottom > railEl.scrollTop + railEl.clientHeight - 12) {
        railEl.scrollTop = dotBottom - railEl.clientHeight + 16;
      }
    }
  }

  function updateActiveFromScroll() {
    scrollRaf = 0;
    const stage = document.getElementById(STAGE_ID);
    if (!stage || !turns.length) return;

    const nearBottom = stage.scrollHeight - stage.scrollTop - stage.clientHeight <= 48;
    if (nearBottom) {
      setActiveIndex(turns.length - 1);
      return;
    }

    const stageRect = stage.getBoundingClientRect();
    const anchorY = stageRect.top + Math.min(stageRect.height * 0.36, 260);
    let best = -1;
    let firstLoaded = -1;
    for (let i = 0; i < turns.length; i += 1) {
      const el = turns[i].userEl;
      if (!el || !el.isConnected) continue;
      if (firstLoaded < 0) firstLoaded = i;
      const rect = el.getBoundingClientRect();
      if (rect.top <= anchorY) {
        best = i;
      } else {
        break;
      }
    }
    if (best >= 0) setActiveIndex(best);
    else if (firstLoaded >= 0) setActiveIndex(firstLoaded);
    else setActiveIndex(turns.length - 1);
  }

  function scheduleScrollUpdate() {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(updateActiveFromScroll);
  }

  function renderRail(allowFetch = true) {
    if (!ensureDom()) return;
    const stage = document.getElementById(STAGE_ID);
    const isEmpty = !stage || stage.classList.contains("empty-conversation");
    const meta = getActiveMeta();
    const convId = meta?.id || "";

    if (isEmpty && !meta?.totalMessages) {
      turns = [];
      rootEl.hidden = true;
      hidePopover();
      lastStructureKey = "";
      activeIndex = -1;
      return;
    }

    const domTurns = collectDomTurns();

    if (allowFetch && convId && meta.hasMore) {
      const fetchKey = `${convId}:${meta?.totalMessages || 0}`;
      const cached = serverCache.get(convId);
      const needsFetch =
        !cached ||
        lastFetchedKey !== fetchKey ||
        (meta?.totalMessages && cached.totalMessages !== meta.totalMessages);
      if (needsFetch) {
        fetchServerTurns(convId, fetchKey);
      }
    }

    turns = meta?.hasMore ? mergeTurns(convId, domTurns) : domTurns;
    if (!turns.length) {
      rootEl.hidden = true;
      hidePopover();
      lastStructureKey = "";
      activeIndex = -1;
      return;
    }

    rootEl.hidden = false;
    const structureKey = `${convId}|` + turns.map((t) => t.id).join("|");
    if (structureKey !== lastStructureKey) {
      lastStructureKey = structureKey;
      const frag = document.createDocumentFragment();
      turns.forEach((turn, idx) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "turn-nav-dot";
        btn.dataset.turnIndex = String(idx);
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", "false");
        btn.setAttribute("aria-label", `第 ${idx + 1} 条消息：${turn.userText}`);
        btn.innerHTML = `<span class="turn-nav-dot-core" aria-hidden="true"></span>`;
        frag.appendChild(btn);
      });
      railEl.replaceChildren(frag);
      activeIndex = -1;
    } else {
      const dots = railEl.querySelectorAll(".turn-nav-dot");
      turns.forEach((turn, idx) => {
        if (dots[idx]) {
          dots[idx].setAttribute("aria-label", `第 ${idx + 1} 条消息：${turn.userText}`);
        }
      });
    }

    updateActiveFromScroll();

    if (previewIndex >= 0) {
      if (previewIndex < turns.length) {
        const turn = turns[previewIndex];
        popoverUserEl.textContent = turn.userText;
        popoverReplyEl.textContent = turn.replyText;
        popoverIndexEl.textContent = `${previewIndex + 1} / ${turns.length}`;
        popoverTimeEl.textContent = turn.timeText;
      } else {
        hidePopover();
      }
    }
  }

  function scheduleRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = 0;
      renderRail(true);
    }, MUTATION_DEBOUNCE_MS);
  }

  let eventsBound = false;
  function bindEvents() {
    if (eventsBound || !rootEl || !railEl || !popoverEl) return;
    eventsBound = true;

    railEl.addEventListener("pointerover", (event) => {
      if (event.pointerType === "touch") return;
      const dot = event.target.closest(".turn-nav-dot");
      if (!dot) return;
      const idx = Number(dot.dataset.turnIndex);
      if (Number.isInteger(idx)) showPreview(idx);
    });

    railEl.addEventListener("pointermove", (event) => {
      if (event.pointerType === "touch") return;
      const dot = event.target.closest(".turn-nav-dot");
      if (!dot) return;
      const idx = Number(dot.dataset.turnIndex);
      if (Number.isInteger(idx) && idx !== previewIndex) showPreview(idx);
    });

    railEl.addEventListener("focusin", (event) => {
      const dot = event.target.closest(".turn-nav-dot");
      if (!dot) return;
      const idx = Number(dot.dataset.turnIndex);
      if (Number.isInteger(idx)) showPreview(idx);
    });

    rootEl.addEventListener("pointerleave", (event) => {
      if (event.pointerType === "touch") return;
      scheduleHide();
    });

    popoverEl.addEventListener("pointerenter", () => {
      cancelHide();
    });

    railEl.addEventListener("pointerdown", (event) => {
      lastPointerType = event.pointerType || "mouse";
    });

    railEl.addEventListener("click", (event) => {
      const dot = event.target.closest(".turn-nav-dot");
      if (!dot) return;
      const idx = Number(dot.dataset.turnIndex);
      if (!Number.isInteger(idx)) return;

      const isTouch = lastPointerType === "touch";
      if (isTouch && previewIndex !== idx) {
        showPreview(idx);
        return;
      }
      jumpToTurn(idx);
      if (isTouch) hidePopover();
    });

    popoverEl.addEventListener("click", () => {
      const idx = Number(popoverEl.dataset.turnIndex);
      if (Number.isInteger(idx)) {
        jumpToTurn(idx);
        hidePopover();
      }
    });

    railEl.addEventListener("keydown", (event) => {
      if (!turns.length) return;
      const current = previewIndex >= 0 ? previewIndex : Math.max(0, activeIndex);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const next = Math.max(0, Math.min(turns.length - 1, current + delta));
        const nextDot = railEl.querySelector(`.turn-nav-dot[data-turn-index="${next}"]`);
        nextDot?.focus();
        showPreview(next);
      } else if (event.key === "Escape") {
        hidePopover();
      }
    });

    document.addEventListener("pointerdown", (event) => {
      if (previewIndex < 0) return;
      if (!rootEl.contains(event.target)) {
        hidePopover();
      }
    });

    window.addEventListener("resize", () => {
      scheduleScrollUpdate();
      if (previewIndex >= 0 && railEl) {
        const dot = railEl.querySelector(`.turn-nav-dot[data-turn-index="${previewIndex}"]`);
        if (dot) positionPopover(dot);
      }
    }, { passive: true });
  }

  function init() {
    const stage = document.getElementById(STAGE_ID);
    const list = document.getElementById(LIST_ID);
    if (!stage || !list) return;

    ensureDom();
    renderRail(true);

    stage.addEventListener("scroll", scheduleScrollUpdate, { passive: true });

    const listObserver = new MutationObserver(() => {
      scheduleRefresh();
    });
    listObserver.observe(list, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-fingerprint", "class"],
    });

    const stageObserver = new MutationObserver(() => {
      scheduleRefresh();
    });
    stageObserver.observe(stage, {
      attributes: true,
      attributeFilter: ["class"],
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
