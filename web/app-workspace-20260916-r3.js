(() => {
  const $ = (selector) => document.querySelector(selector);
  const nativeBridge = new Proxy({}, {
    get(_target, method) {
      return (...args) => window.WittNative?.postMessage(JSON.stringify({ method, args }));
    },
  });
  const bridge = () => window.WittNative ? nativeBridge : (window.DropVaultAndroid || null);
  const CODEX_PROFILE_IDS = ["default", "xuanyu", "account3", "account4", "account5", "claude", "antigravity", "antigravity2"];
  const isAntigravityProfile = (id) => id === "antigravity" || id === "antigravity2";
  const previousModel = localStorage.getItem("wit_model_preference") || localStorage.getItem("wit_model");
  const shouldUpgradeDefaultModel = !localStorage.getItem("wit_gpt6_model_migrated") &&
    (!previousModel || previousModel === "gpt-5.6-sol");
  const shouldUpgradeSolModel = !localStorage.getItem("wit_gpt61_model_migrated") &&
    previousModel === "gpt-6-sol";
  const savedModel = shouldUpgradeDefaultModel || shouldUpgradeSolModel
    ? "gpt-6.1-sol" : (previousModel || "gpt-6.1-sol");
  if (!localStorage.getItem("wit_gpt6_model_migrated")) {
    localStorage.setItem("wit_gpt6_model_migrated", "1");
    if (shouldUpgradeDefaultModel) {
      localStorage.setItem("wit_model", savedModel);
      localStorage.setItem("wit_model_preference", savedModel);
    }
  }
  if (!localStorage.getItem("wit_gpt61_model_migrated")) {
    localStorage.setItem("wit_gpt61_model_migrated", "1");
    if (shouldUpgradeSolModel) {
      localStorage.setItem("wit_model", savedModel);
      localStorage.setItem("wit_model_preference", savedModel);
    }
  }
  const savedReasoning = localStorage.getItem("wit_reasoning_preference") || localStorage.getItem("wit_reasoning") || "medium";
  const savedAccessMode = localStorage.getItem("wit_access_preference") || localStorage.getItem("wit_access") || "danger-full-access";
  const state = {
    conversations: [],
    activeId: localStorage.getItem("wit_active_conversation") || null,
    active: null,
    attachments: new Map(),
    pendingSend: null,
    sending: false,
    archiveId: null,
    lastCompletedId: null,
    model: savedModel,
    reasoning: savedReasoning,
    accessMode: savedAccessMode,
    preferredModel: savedModel,
    preferredReasoning: savedReasoning,
    preferredAccessMode: savedAccessMode,
    restorePreferredSettingsOnLaunch: true,
    codexProfile: localStorage.getItem("wit_codex_profile") || "default",
    allowedCodexProfiles: ["default"],
    workDir: "",
    workspaceProjectId: null,
    projects: [],
    projectsLoaded: false,
    projectsLoading: false,
    projectSheetTargetId: null,
    optimisticMessage: null,
    draftModel: null,
    draftReasoning: null,
    draftAccessMode: null,
    busy: false,
    transmitting: false,
    pausing: false,
    activeTool: null,
    lastSubmittedText: "",
    lastSubmittedQuoteId: "",
    quotedReply: null,
    supports21: false,
    nativeInitialized: false,
    nativeVersion: "",
    detailRequest: null,
    usage: null,
    usageLoading: false,
    authenticated: false,
    admin: false,
    bootstrapClaiming: false,
    expandedMessages: new Set(),
    cacheScope: "",
    cacheHydrated: false,
    codexAccounts: [],
    accountCategory: ["gpt","claude","gemini"].includes(localStorage.getItem("witt_account_category")) ? localStorage.getItem("witt_account_category") : "gpt",
    codexLoginUrl: "",
    codexLoginProfile: "",
    codexLoginTimer: null,
    appVisible: !document.hidden,
    supportsSse: false,
    expandedProcess: new Set(),
    inlineDetails: new Map(),
    inlineDetailQueue: [],
    capabilities: null,
    capabilitiesByProfile: null,
    artifactOpen: false,
    artifactKey: "",
    artifactVersionIndex: -1,
    artifactMode: "preview",
    artifactFollowLatest: true,
    artifactAutoOpened: "",
    artifactDismissed: "",
    artifactSource: "",
    artifactSourceVersion: "",
    artifactDownloads: new Map(),
    supportsArtifactDownloadProgress: false,
    localSsh: { connected: false, connecting: false },
    localSshProfiles: [],
    localSshAdding: false,
    localSshLost: false,
    localSftpOpen: false,
    localSftpPath: ".",
    workspaceFeatures: false,
    historyResults: null,
    historyRequest: 0,
    loadingOlder: false,
    olderRequest: null,
    attachmentDrafts: new Map(),
    quoteDrafts: new Map(),
    sendRequest: null,
  };
  let mathLoading = false;
  let terminalLoad = null;
  let terminalBuffer = "";
  let historySearchTimer;
  let summaryTimer;
  let summaryRefreshPending = false;
  let summaryRefreshAt = 0;
  let maxConcurrentTasks = 3;
  function scheduleSummaryRefresh() {
    clearTimeout(summaryTimer);
    summaryTimer = 0;
    if (!state.authenticated || !state.appVisible) return;
    const hasTasks = state.conversations.some((item) => item.busy);
    const hasBackgroundTasks = state.conversations.some((item) => item.busy && item.id !== state.activeId);
    const browsing = $("#drawer").classList.contains("open") || !$("#taskOverviewSheet")?.hidden;
    if (!hasTasks && !browsing) return;
    const intervalMs = browsing
      ? (hasTasks ? 8000 : 20000)
      : (hasBackgroundTasks ? 10000 : 25000);
    summaryTimer = setTimeout(() => {
      if (summaryRefreshPending && Date.now() - summaryRefreshAt < 15000) { scheduleSummaryRefresh(); return; }
      summaryRefreshPending = true;
      summaryRefreshAt = Date.now();
      bridge()?.requestConversations?.();
      scheduleSummaryRefresh();
    }, intervalMs);
  }

  let draftSaveTimer;
  let completionReminder = false;
  try { completionReminder = localStorage.getItem("witt_completion_reminder") === "1"; } catch {}

  function draftKey(id = state.activeId) {
    return `witt_draft:${state.cacheScope || "device"}:${id || "new"}`;
  }

  function quoteDraftKey(id = state.activeId) {
    return `witt_quote_draft:${state.cacheScope || "device"}:${id || "new"}`;
  }

  const MAX_QUOTE_CHARS = 1600;
  let pendingSelectionQuote = null;
  let selectionQuoteTimer = null;
  let selectionBarInteracting = false;
  let selectionBarInteractTimer = null;

  function normalizeQuoteText(raw) {
    const cleaned = String(raw || "")
      .replace(/\r\n?/g, "\n")
      .replace(/\u00a0/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/```/g, "``\u200b`")
      .trim();
    if (!cleaned) return "";
    if (cleaned.length <= MAX_QUOTE_CHARS) return cleaned;
    return `${cleaned.slice(0, MAX_QUOTE_CHARS - 1).trimEnd()}…`;
  }

  function composeQuotedMessageText(quoteText, replyText = "") {
    const normalizedQuote = normalizeQuoteText(quoteText);
    const trimmedReply = String(replyText || "").trim();
    if (!normalizedQuote) return trimmedReply;
    const quotedBlock = normalizedQuote
      .split("\n")
      .map((line) => (line.trim() ? `> ${line}` : ">"))
      .join("\n");
    return trimmedReply ? `${quotedBlock}\n\n${trimmedReply}` : quotedBlock;
  }

  function extractLeadingQuote(rawText) {
    const source = String(rawText || "").replace(/\r\n?/g, "\n");
    const lines = source.split("\n");
    if (!lines.length || !/^\s*>\s?/.test(lines[0])) return null;
    const quoteLines = [];
    let index = 0;
    while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
      quoteLines.push(lines[index].replace(/^\s*>\s?/, ""));
      index += 1;
    }
    if (index >= lines.length || lines[index].trim() !== "") return null;
    while (index < lines.length && lines[index].trim() === "") index += 1;
    const bodyText = lines.slice(index).join("\n").trim();
    const quoteText = normalizeQuoteText(quoteLines.join("\n"));
    if (!quoteText || !bodyText) return null;
    return { quoteText, bodyText };
  }

  function formatSelectionSnippet(text) {
    const singleLine = String(text || "").replace(/\s+/g, " ").trim();
    if (!singleLine) return "";
    const clipped = singleLine.length > 72 ? `${singleLine.slice(0, 71).trimEnd()}…` : singleLine;
    return `“${clipped}”`;
  }

  function renderComposerQuote() {
    const strip = $("#composerQuoteStrip");
    if (!strip) return;
    const quote = state.quotedReply;
    if (!quote || !quote.text) {
      strip.hidden = true;
      $("#composerQuoteBody")?.classList.remove("expanded");
      return;
    }
    const meta = $("#composerQuoteMeta");
    const textEl = $("#composerQuoteText");
    if (meta) meta.textContent = quote.role === "user" ? "引用你的消息" : "引用助手回复";
    if (textEl) textEl.textContent = quote.text;
    $("#composerQuoteBody")?.classList.remove("expanded");
    strip.hidden = false;
  }

  function setQuotedReply(quote, options = {}) {
    const normalized = quote && quote.text ? normalizeQuoteText(quote.text) : "";
    if (!normalized) {
      state.quotedReply = null;
    } else {
      state.quotedReply = {
        id: quote.id || (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `q-${Date.now()}`),
        text: normalized,
        role: quote.role === "user" ? "user" : "assistant",
        messageId: String(quote.messageId || ""),
      };
    }
    renderComposerQuote();
    if (options.save !== false) saveDraft();
  }

  function hideSelectionQuoteBar() {
    clearTimeout(selectionQuoteTimer);
    selectionQuoteTimer = null;
    pendingSelectionQuote = null;
    const bar = $("#selectionQuoteBar");
    if (bar) bar.hidden = true;
  }

  function markSelectionBarInteracting() {
    selectionBarInteracting = true;
    clearTimeout(selectionBarInteractTimer);
    selectionBarInteractTimer = setTimeout(() => {
      selectionBarInteracting = false;
    }, 700);
  }

  function elementFromSelectionNode(node) {
    if (!node) return null;
    return node.nodeType === 1 ? node : node.parentElement;
  }

  function extractMessageSelectionQuote() {
    const list = $("#messageList");
    if (!list || !state.authenticated) return null;
    const activeEl = document.activeElement;
    if (activeEl && (activeEl.tagName === "TEXTAREA" || activeEl.tagName === "INPUT")) {
      const start = Number(activeEl.selectionStart);
      const end = Number(activeEl.selectionEnd);
      if (Number.isFinite(start) && Number.isFinite(end) && start !== end) return null;
    } else if (activeEl?.isContentEditable) {
      return null;
    }
    const selection = window.getSelection?.();
    if (!selection || selection.isCollapsed || selection.rangeCount < 1) return null;
    const range = selection.getRangeAt(0);
    const startEl = elementFromSelectionNode(range.startContainer);
    const endEl = elementFromSelectionNode(range.endContainer);
    const ancestorEl = elementFromSelectionNode(range.commonAncestorContainer);
    if (!startEl || !endEl || !list.contains(startEl) || !list.contains(endEl)) return null;
    const ignoredSelector = ".message-actions, .research-plan-actions, .message-artifact-card, button";
    if (ancestorEl?.closest(ignoredSelector)) return null;
    const startMsg = startEl.closest(".message");
    const endMsg = endEl.closest(".message");
    const msgEl = ancestorEl?.closest(".message") || startMsg || endMsg;
    if (!msgEl || !list.contains(msgEl)) return null;
    const text = normalizeQuoteText(selection.toString());
    if (!text) return null;
    const role = (startMsg?.classList.contains("assistant") || endMsg?.classList.contains("assistant") || msgEl.classList.contains("assistant"))
      ? "assistant"
      : "user";
    return {
      text,
      role,
      messageId: String(msgEl.dataset.message || ""),
    };
  }

  function syncSelectionQuoteBar(immediate = false) {
    const bar = $("#selectionQuoteBar");
    if (!bar) return;
    clearTimeout(selectionQuoteTimer);
    const found = extractMessageSelectionQuote();
    if (found) {
      pendingSelectionQuote = found;
      const snippet = $("#selectionQuoteSnippet");
      if (snippet) snippet.textContent = formatSelectionSnippet(found.text);
      bar.hidden = false;
      return;
    }
    if (selectionBarInteracting) return;
    if (immediate) {
      pendingSelectionQuote = null;
      bar.hidden = true;
      return;
    }
    selectionQuoteTimer = setTimeout(() => {
      selectionQuoteTimer = null;
      if (selectionBarInteracting) return;
      const recheck = extractMessageSelectionQuote();
      if (recheck) {
        pendingSelectionQuote = recheck;
        const snippet = $("#selectionQuoteSnippet");
        if (snippet) snippet.textContent = formatSelectionSnippet(recheck.text);
        bar.hidden = false;
      } else {
        pendingSelectionQuote = null;
        bar.hidden = true;
      }
    }, 160);
  }

  function commitPendingSelectionQuote() {
    const chosen = extractMessageSelectionQuote() || pendingSelectionQuote;
    selectionBarInteracting = false;
    clearTimeout(selectionBarInteractTimer);
    if (!chosen || !chosen.text) {
      hideSelectionQuoteBar();
      return;
    }
    setQuotedReply(chosen);
    hideSelectionQuoteBar();
    try { window.getSelection?.()?.removeAllRanges?.(); } catch {}
    const input = $("#messageInput");
    if (input) {
      input.focus();
      const len = input.value.length;
      try { input.setSelectionRange(len, len); } catch {}
    }
  }

  function saveDraft() {
    clearTimeout(draftSaveTimer);
    try {
      const text = $("#messageInput").value;
      if (text) localStorage.setItem(draftKey(), text);
      else localStorage.removeItem(draftKey());
      state.attachmentDrafts.set(draftKey(), new Map(state.attachments));
      const qKey = quoteDraftKey();
      if (state.quotedReply?.text) {
        const snapshot = { ...state.quotedReply };
        state.quoteDrafts.set(qKey, snapshot);
        localStorage.setItem(qKey, JSON.stringify(snapshot));
      } else {
        state.quoteDrafts.delete(qKey);
        localStorage.removeItem(qKey);
      }
    } catch { /* Storage may be disabled or full; keep the visible draft. */ }
  }

  function restoreDraft() {
    try { $("#messageInput").value = localStorage.getItem(draftKey()) || ""; } catch { $("#messageInput").value = ""; }
    state.attachments = new Map(state.attachmentDrafts.get(draftKey()) || []);
    const qKey = quoteDraftKey();
    let restoredQuote = state.quoteDrafts.get(qKey) || null;
    if (!restoredQuote) {
      try {
        const raw = localStorage.getItem(qKey);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed.text === "string" && parsed.text.trim()) restoredQuote = parsed;
        }
      } catch { restoredQuote = null; }
    }
    state.quotedReply = restoredQuote ? { ...restoredQuote } : null;
    $("#messageInput").style.height = "";
    renderComposerQuote();
    hideSelectionQuoteBar();
    renderAttachments();
  }

  function pinnedIds() {
    if (state.workspaceFeatures) return new Set(state.conversations.filter((item) => item.pinned).map((item) => item.id));
    try { return new Set(JSON.parse(localStorage.getItem(`wit_pinned_conversations:${state.cacheScope}`) || "[]")); } catch { return new Set(); }
  }

  function historyProjectName(item) {
    const linked = item?.workspaceProjectId ? state.projects.find((p) => p.id === item.workspaceProjectId) : null;
    return linked?.name || item?.project || "未归属项目";
  }

  function refreshHistorySearch() {
    clearTimeout(historySearchTimer);
    const q = $("#historySearch").value.trim();
    const project = $("#historyProject").value;
    const attachments = $("#historyAttachments").checked;
    state.historyRequest += 1;
    state.historyResults = null;
    if (state.workspaceFeatures && (q || project || attachments)) {
      $("#historySearchHint").textContent = "正在搜索完整历史…";
      bridge()?.searchConversations?.(q, project, attachments, String(state.historyRequest));
    } else {
      $("#historySearchHint").textContent = state.workspaceFeatures ? "按项目筛选，仅显示你自己的项目与对话" : "搜索标题与摘要 · 置顶仅保存在此设备";
    }
    renderConversations();
  }

  function renderTaskStatus() {
    const strip = $("#taskStatusStrip");
    strip.hidden = true;
    strip.replaceChildren();
    const older = $("#loadOlderMessages");
    older.hidden = true; // History remains available through the explicit pull gesture.
    older.disabled = state.loadingOlder;
    older.textContent = state.loadingOlder ? "正在读取此前 24 小时…" : "下拉查看此前 24 小时 · 也可点此加载";
  }

  let workspaceOverviewTimer = null;
  let serverClusterPollTimer = null;
  let workspaceOverviewLoading = false;
  let workspaceServices = [];
  let workspaceServiceFilter = "all";
  function renderServerClusterWidgets(clusterRows) {
    const rows = Array.isArray(clusterRows) ? clusterRows : [];
    const headerBtn = $("#headerServerStatus");
    const headerText = $("#headerServerStatusText");
    const sidebarBox = $("#sidebarServerCluster");
    const sidebarRows = $("#sidebarServerRows");
    const sidebarSummary = $("#sidebarServerSummary");
    const sidebarDot = $("#sidebarServerDot");
    const visible = Boolean(state.workspaceFeatures && state.admin);
    if (headerBtn) headerBtn.hidden = !visible;
    if (sidebarBox) sidebarBox.hidden = !visible;
    if (!visible || !rows.length) return;
    const online = rows.filter(s => s.status === "online").length;
    const overall = online === rows.length ? "online"
      : rows.some(s => s.status === "online" || s.status === "degraded") ? "degraded" : "offline";
    if (headerBtn) {
      headerBtn.dataset.status = overall;
      headerBtn.title = rows.map(s => `${s.region || s.name}: ${s.isLocal ? "本机" : (Number.isFinite(s.latencyMs) ? s.latencyMs + "ms" : "超时")}`).join(" · ");
    }
    if (headerText) headerText.textContent = `${online}/${rows.length}`;
    if (sidebarDot) sidebarDot.dataset.status = overall;
    if (sidebarSummary) sidebarSummary.textContent = `${online}/${rows.length} 在线`;
    if (sidebarRows) {
      const shortNames = { "tokyo-witt": "东京", "tw-vpn": "台湾", "shanghai-aliyun": "上海" };
      sidebarRows.innerHTML = rows.map(s => {
        const label = shortNames[s.id] || s.region || s.name;
        const latency = s.isLocal ? "本机" : (Number.isFinite(s.latencyMs) ? `${s.latencyMs}ms` : "离线");
        return `<button type="button" class="sidebar-server-row" data-status="${escapeHtml(s.status || "unknown")}" title="${escapeHtml((s.name || label) + " · " + (s.ip || ""))}"><span class="sidebar-server-name"><i aria-hidden="true"></i>${escapeHtml(s.flag || "")} ${escapeHtml(label)}</span><small>${escapeHtml(latency)}</small></button>`;
      }).join("");
    }
    syncHeaderQuickDock();
  }
  function syncServerClusterVisibility() {
    const visible = Boolean(state.workspaceFeatures && state.admin);
    const headerBtn = $("#headerServerStatus");
    const sidebarBox = $("#sidebarServerCluster");
    if (headerBtn) headerBtn.hidden = !visible;
    if (sidebarBox) sidebarBox.hidden = !visible;
    syncHeaderQuickDock();
    if (!visible) {
      clearInterval(serverClusterPollTimer);
      serverClusterPollTimer = null;
      return;
    }
    if (!serverClusterPollTimer) {
      requestWorkspaceOverview();
      serverClusterPollTimer = setInterval(() => {
        if (state.appVisible && !document.hidden && !$("#workspaceOverview")?.classList.contains("open")) {
          requestWorkspaceOverview();
        }
      }, 60000);
    }
  }
  function requestWorkspaceOverview() {
    if (!state.workspaceFeatures) {
      $("#workspaceOverviewContent").textContent = "请更新客户端后查看服务器状态";
      return;
    }
    if (workspaceOverviewLoading) return;
    workspaceOverviewLoading = true;
    $("#refreshWorkspace").disabled = true;
    if (!$("#workspaceOverviewContent").querySelector(".server-cluster-section")) {
      $("#workspaceOverviewContent").textContent = "正在检测服务器状态…";
    }
    if (state.workspaceOperations && typeof window.WittFeatures?.request === "function") {
      const endpoint = window.WittNative ? "chat/projects?view=service-status" : "chat/workspace-overview?scope=cluster";
      window.WittFeatures.request(endpoint)
        .then(payload => window.DropVault.onWorkspaceOverview(JSON.stringify(payload)))
        .catch(error => window.DropVault.onWorkspaceOverviewError(error.message || "检查失败，请重试"));
      return;
    }
    const currentBridge = bridge();
    if (typeof currentBridge?.requestWorkspaceOverview === "function") currentBridge.requestWorkspaceOverview();
    else window.DropVault.onWorkspaceOverviewError("当前客户端不支持状态检查，请更新客户端");
  }

  function renderWorkspaceServices() {
    const list = $("#workspaceServiceList");
    if (!list) return;
    const query = ($("#workspaceServiceSearch")?.value || "").trim().toLocaleLowerCase();
    const labels = {active:"运行中",inactive:"未运行",failed:"失败",activating:"启动中",deactivating:"停止中",reloading:"重载中",maintenance:"维护中",unknown:"未知"};
    const enabled = {enabled:"开机启动",disabled:"未设自启",static:"按需启动",indirect:"间接启动",masked:"已屏蔽",generated:"自动生成",transient:"临时服务",alias:"别名"};
    const matches = workspaceServices.filter(row => (workspaceServiceFilter === "all" || row.status === workspaceServiceFilter) &&
      (!query || [row.name,row.unit,row.description].join(" ").toLocaleLowerCase().includes(query)));
    list.innerHTML = matches.length ? matches.map(row => `<article class="service-status-card" data-state="${escapeHtml(row.status || "unknown")}"><div class="service-status-identity"><strong>${escapeHtml(row.name || row.id)}</strong><span class="service-status-badge">${escapeHtml(row.status === "active" && row.subState === "exited" ? "已就绪" : labels[row.status] || row.status || "未知")}</span></div><code>${escapeHtml(row.unit || row.id)}</code><p>${escapeHtml(row.description || "")}</p><small>${escapeHtml(row.template ? "服务模板" : enabled[row.enabled] || "")}${row.subState ? ` · ${escapeHtml(row.subState)}` : ""}</small></article>`).join("") : '<p class="services-empty">没有符合条件的服务，试试其他关键词或筛选条件。</p>';
    $("#workspaceServiceResult").textContent = `显示 ${matches.length} / ${workspaceServices.length} 项`;
    document.querySelectorAll('[data-service-filter]').forEach(button => button.setAttribute("aria-pressed", String(button.dataset.serviceFilter === workspaceServiceFilter)));
  }

  function openWorkspaceOverview() {
    if (!$("#drawerAccountMenu")?.hidden) $("#closeDrawerAccount")?.click();
    closeDrawer();
    $("#workspaceOverview").classList.add("open");
    $("#workspaceOverview").setAttribute("aria-hidden", "false");
    $("#closeWorkspace").focus();
    requestWorkspaceOverview();
    clearInterval(workspaceOverviewTimer);
    workspaceOverviewTimer = setInterval(() => {
      if (state.appVisible && !document.hidden && $("#workspaceOverview").classList.contains("open")) requestWorkspaceOverview();
    }, 30000);
  }

  function closeWorkspaceOverview() {
    clearInterval(workspaceOverviewTimer);
    workspaceOverviewTimer = null;
    $("#workspaceOverview").classList.remove("open");
    $("#workspaceOverview").setAttribute("aria-hidden", "true");
  }
  let pollTimer;
  let toastTimer;
  let collapseResizeTimer;
  let composerResizeObserver;
  let localTerminal;
  let localTerminalFit;
  let localTerminalResizeObserver;
  let localTerminalControlArmed = false;
  let localTerminalResizeTimer;
  let localTerminalLongPressTimer;
  let localTerminalTouchState;
  let localTerminalSuppressLinkUntil = 0;
  let localSshViewportBaseline = 0;
  let localSshManualDisconnect = false;
  const systemThemeQuery = matchMedia("(prefers-color-scheme: dark)");

  function syncComposerInset() {
    const shell = $(".app-shell");
    const composer = $(".composer-wrap");
    if (!shell || !composer) return;
    const height = Math.ceil(composer.getBoundingClientRect().height);
    if (height > 0) shell.style.setProperty("--composer-inset", `${height}px`);
    const stage = $("#chatStage");
    const navigation = $(".compact-nav");
    if (stage && navigation) {
      const rect = stage.getBoundingClientRect();
      // Reserve the whole header, including its padding, plus bubble clearance.
      const top = Math.max(0, Math.ceil(navigation.getBoundingClientRect().bottom - rect.top)) + 12;
      shell.style.setProperty("--history-top", `${top}px`);
    }
  }

  let composerViewportFrame = 0;
  let keyboardBaseline = window.innerHeight;
  let composerViewportWidth = window.innerWidth;
  function syncConversationViewport() {
    cancelAnimationFrame(composerViewportFrame);
    composerViewportFrame = requestAnimationFrame(() => {
      const viewport = window.visualViewport;
      // Pinch zoom changes the visual viewport without opening the keyboard.
      if (viewport && Math.abs(viewport.scale - 1) > 0.05) return;
      const focused = document.activeElement?.matches("textarea,input,[contenteditable='true']");
      const height = Math.round(viewport?.height || window.innerHeight);
      const width = Math.round(viewport?.width || window.innerWidth);
      const top = Math.round(viewport?.offsetTop || 0);
      if (!focused || Math.abs(width - composerViewportWidth) > 40) keyboardBaseline = Math.max(height, window.innerHeight);
      composerViewportWidth = width;
      const inset = Math.max(window.innerHeight - height, keyboardBaseline - height);
      const keyboard = Boolean(focused && inset > 100);
      const shell = $(".app-shell");
      shell.style.setProperty("--conversation-visible-height", `${height}px`);
      shell.style.setProperty("--conversation-visible-top", `${top}px`);
      shell.style.setProperty("--conversation-visible-width", `${width}px`);
      shell.classList.toggle("conversation-keyboard", keyboard);
      // A short viewport also needs compact composition in resize-only WebViews.
      shell.classList.toggle("conversation-compact", keyboard || height < 590);
      syncComposerInset();
    });
  }
  window.visualViewport?.addEventListener("resize", syncConversationViewport);
  window.visualViewport?.addEventListener("scroll", syncConversationViewport);
  window.addEventListener("resize", syncConversationViewport);
  window.addEventListener("orientationchange", () => { keyboardBaseline = 0; syncConversationViewport(); });
  document.addEventListener("focusin", syncConversationViewport);
  document.addEventListener("focusout", () => setTimeout(syncConversationViewport, 100));
  syncConversationViewport();

  function watchComposerInset() {
    syncComposerInset();
    if (typeof ResizeObserver !== "function") return;
    composerResizeObserver?.disconnect();
    composerResizeObserver = new ResizeObserver(syncComposerInset);
    composerResizeObserver.observe($(".composer-wrap"));
    composerResizeObserver.observe($(".compact-nav"));
    composerResizeObserver.observe($(".compact-nav-actions"));
  }
  function applyTheme(mode, persist = false) {
    const preference = mode === "dark" ? "dark"
      : mode === "light" || mode === "colorful" ? "light"
      : systemThemeQuery.matches ? "dark" : "light";
    const selected = preference;
    const commit = () => {
      document.documentElement.dataset.themeMode = selected;
      document.documentElement.dataset.theme = selected;
      document.documentElement.dataset.themePreference = preference;
      if (persist || localStorage.getItem("wit_theme") !== preference) localStorage.setItem("wit_theme", preference);
      $("#themeColor")?.setAttribute("content",
        selected === "dark" ? "#1f1f1c" : "#ffffff");
      document.querySelectorAll("[data-theme-choice]").forEach((button) => {
        const active = button.dataset.themeChoice === preference;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
      });
      const nightButton = $("#nightModeButton");
      if (nightButton) {
        const dark = selected === "dark";
        nightButton.setAttribute("aria-pressed", String(dark));
        nightButton.setAttribute("aria-label", dark ? "关闭夜间模式" : "开启夜间模式");
      }
      syncHeaderQuickDock();
      if (state.nativeInitialized) bridge()?.contentReady?.(selected);
    };
    const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (persist && document.startViewTransition && !reducedMotion) {
      document.startViewTransition(commit);
    } else {
      commit();
    }
  }

  applyTheme(localStorage.getItem("wit_theme") ||
    document.documentElement.dataset.themePreference || "system");
  requestAnimationFrame(watchComposerInset);
  function escapeHtml(value) {
    const node = document.createElement("span");
    node.textContent = String(value ?? "");
    return node.innerHTML;
  }

  function formatBytes(bytes) {
    if (!Number(bytes)) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / Math.pow(1024, index)).toFixed(index ? 1 : 0)} ${units[index]}`;
  }

  function formatDate(iso) {
    const date = new Date(iso);
    const now = new Date();
    if (date.toDateString() === now.toDateString()) {
      return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    }
    return date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
  }

  function taskDurationMs(message) {
    const start = Date.parse(message.startedAt || message.createdAt || "");
    let end = Date.parse(message.completedAt || "");
    if (!Number.isFinite(end)) {
      end = Math.max(...(message.stream || [])
        .map((entry) => Date.parse(entry.createdAt || ""))
        .filter(Number.isFinite), start);
    }
    return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
  }

  function formatTaskDuration(durationMs) {
    if (!Number.isFinite(durationMs)) return "用时未知";
    const seconds = Math.max(1, Math.round(durationMs / 1000));
    if (seconds < 60) return `用时 ${seconds} 秒`;
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    if (minutes < 60) return `用时 ${minutes} 分${remainder ? ` ${remainder} 秒` : ""}`;
    const hours = Math.floor(minutes / 60);
    const minuteRemainder = minutes % 60;
    return `用时 ${hours} 小时${minuteRemainder ? ` ${minuteRemainder} 分` : ""}`;
  }

  const cacheDatabase = (() => {
    if (!("indexedDB" in window)) return Promise.resolve(null);
    return new Promise((resolve) => {
      const request = indexedDB.open("witt-local-conversations", 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains("records")) {
          request.result.createObjectStore("records", { keyPath: "key" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    });
  })();

  async function cacheRecord(key, value) {
    if (!state.cacheScope || !key) return;
    const database = await cacheDatabase;
    if (!database) return;
    await new Promise((resolve) => {
      const transaction = database.transaction("records", "readwrite");
      transaction.objectStore("records").put({
        key: `${state.cacheScope}:${key}`,
        value,
        savedAt: Date.now(),
      });
      transaction.oncomplete = resolve;
      transaction.onerror = resolve;
      transaction.onabort = resolve;
    });
  }

  async function readCachedRecord(key) {
    if (!state.cacheScope || !key) return null;
    const database = await cacheDatabase;
    if (!database) return null;
    return new Promise((resolve) => {
      const request = database.transaction("records", "readonly")
        .objectStore("records").get(`${state.cacheScope}:${key}`);
      request.onsuccess = () => resolve(request.result?.value || null);
      request.onerror = () => resolve(null);
    });
  }

  async function deleteCachedRecord(key) {
    if (!state.cacheScope || !key) return;
    const database = await cacheDatabase;
    if (!database) return;
    await new Promise((resolve) => {
      const transaction = database.transaction("records", "readwrite");
      transaction.objectStore("records").delete(`${state.cacheScope}:${key}`);
      transaction.oncomplete = resolve;
      transaction.onerror = resolve;
      transaction.onabort = resolve;
    });
  }

  let persistListTimer = 0;
  let persistConvTimer = 0;
  let persistConvPending = null;

  function persistConversationList() {
    if (persistListTimer) { clearTimeout(persistListTimer); persistListTimer = 0; }
    cacheRecord("list", state.conversations);
  }

  function schedulePersistConversationList() {
    if (persistListTimer) return;
    persistListTimer = setTimeout(() => {
      persistListTimer = 0;
      cacheRecord("list", state.conversations);
    }, 1500);
  }

  // Only keep the latest turn of a few recently visited threads in this tab.
  const recentTurns = new Map();
  let verifiedConversationIds = new Set();
  let openingThread = null;
  function latestVisibleTurn(conversation) {
    const messages = conversation.messages || [];
    const start = Math.max(0, messages.findLastIndex(m => m.role === "user" && !m.steeredInto));
    const messageOffset = (conversation.messageOffset || 0) + start;
    return { ...conversation, messages: messages.slice(start), messageOffset,
      hasMore: messageOffset > 0, historyBefore: messages[start]?.createdAt || conversation.historyBefore };
  }

  function rememberTurn(conversation) {
    if (!state.browser || !conversation?.id || !verifiedConversationIds.has(conversation.id)) return;
    recentTurns.delete(conversation.id);
    recentTurns.set(conversation.id, latestVisibleTurn(conversation));
    if (recentTurns.size > 6) recentTurns.delete(recentTurns.keys().next().value);
  }

  function resetSwitchCache() {
    openingThread = null;
    verifiedConversationIds.clear();
    recentTurns.clear();
    state.active = null;
  }

  function persistConversation(conversation = state.active) {
    if (persistConvTimer) { clearTimeout(persistConvTimer); persistConvTimer = 0; }
    persistConvPending = null;
    if (conversation?.id) {
      cacheRecord(`conversation-tail:${conversation.id}`, latestVisibleTurn(conversation));
    }
  }

  function schedulePersistConversation(conversation = state.active) {
    if (!conversation?.id) return;
    persistConvPending = conversation;
    if (persistConvTimer) return;
    persistConvTimer = setTimeout(() => {
      persistConvTimer = 0;
      const target = persistConvPending;
      persistConvPending = null;
      if (target) persistConversation(target);
    }, 1500);
  }

  function loadConversationList() {
    // A stalled IndexedDB open must never hold up the network or replace newer data.
    hydrateConversationCache().catch(() => {});
    bridge()?.requestConversations?.();
  }

  async function hydrateConversationCache() {
    if (state.cacheHydrated) return;
    const scope = state.cacheScope || "";
    if (!/^[a-f0-9]{24,64}$/.test(scope)) return;
    state.cacheScope = scope;
    const cachedList = await readCachedRecord("list");
    if (state.cacheHydrated || scope !== state.cacheScope || !state.authenticated) return;
    if (Array.isArray(cachedList)) {
      state.conversations = cachedList;
      renderConversations();
    }
    const preferredId = state.activeId &&
      state.conversations.some((item) => item.id === state.activeId)
      ? state.activeId
      : state.conversations[0]?.id;
    if (preferredId) state.activeId = preferredId;
    state.cacheHydrated = true;
  }

  function versionLessThan(current, target) {
    const left = String(current || "").split(".").map((part) => Number.parseInt(part, 10) || 0);
    const right = String(target || "").split(".").map((part) => Number.parseInt(part, 10) || 0);
    for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
      if ((left[index] || 0) !== (right[index] || 0)) {
        return (left[index] || 0) < (right[index] || 0);
      }
    }
    return false;
  }

  function extension(name) {
    const ext = String(name || "").split(".").pop();
    return ext && ext !== name ? ext.slice(0, 5).toUpperCase() : "FILE";
  }

  function toast(message) {
    const node = $("#toast");
    node.textContent = message;
    node.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove("show"), 2600);
  }

  function formulaHtml(source, displayMode = false) {
    const formula = String(source || "").trim();
    if (!formula) return "";
    if (!window.katex?.renderToString) {
      if (!mathLoading && window.WittModules) {
        mathLoading = true;
        window.WittModules.math().then(() => window.WittUI?.refreshMath()).catch(() => {}).finally(() => { mathLoading = false; });
      }
      return `<code class="math-fallback">${escapeHtml(formula)}</code>`;
    }
    try {
      return `<span class="math-render${displayMode ? " display" : ""}">${window.katex.renderToString(formula, {
        displayMode,
        throwOnError: false,
        strict: "ignore",
        trust: false,
        output: "htmlAndMathml",
      })}</span>`;
    } catch {
      return `<code class="math-fallback">${escapeHtml(formula)}</code>`;
    }
  }

  function safeWebUrl(value) {
    try {
      const url = new URL(String(value || "").trim());
      return ["http:", "https:"].includes(url.protocol) ? url.href : "";
    } catch {
      return "";
    }
  }

  function chatLinkHtml(label, target) {
    const url = safeWebUrl(target);
    if (!url) return escapeHtml(label || target);
    return `<a class="chat-link" href="${escapeHtml(url)}" rel="noopener noreferrer" aria-label="${escapeHtml(label || url)}，打开链接">${escapeHtml(label || url)}<span aria-hidden="true">↗</span></a>`;
  }

  function inlineRichHtml(value) {
    const fragments = [];
    const hold = (html) => {
      const token = `WITTRICH${fragments.length}TOKEN`;
      fragments.push({ token, html });
      return token;
    };
    let source = String(value || "");
    source = source.replace(/`([^`\n]+)`/g, (_, code) =>
      hold(`<code class="inline-code">${escapeHtml(code)}</code>`));
    source = source.replace(/\$\$([\s\S]+?)\$\$/g, (_, formula) =>
      hold(formulaHtml(formula, true)));
    source = source.replace(/\\\[([\s\S]+?)\\\]/g, (_, formula) =>
      hold(formulaHtml(formula, true)));
    source = source.replace(/\\\(([\s\S]+?)\\\)/g, (_, formula) =>
      hold(formulaHtml(formula, false)));
    source = source.replace(/(^|[^\\$])\$([^$\n]+?)\$/g, (_, prefix, formula) =>
      `${prefix}${hold(formulaHtml(formula, false))}`);
    source = source.replace(/\[([^\]\n]+)\]\((?:file|conversation):\/\/[^\s)]+\)/gi, (_, label) =>
      hold(`<code class="inline-code chat-file-ref">${escapeHtml(label)}</code>`));
    source = source.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi, (_, label, url) =>
      hold(chatLinkHtml(label, url)));
    source = source.replace(/(^|[\s（(])((?:https?:\/\/)[^\s<>"'）)]+)/gi,
      (_, prefix, rawUrl) => {
        let url = rawUrl;
        let suffix = "";
        while (/[.,!?;:，。！？；：]$/.test(url)) {
          suffix = url.slice(-1) + suffix;
          url = url.slice(0, -1);
        }
        return `${prefix}${hold(chatLinkHtml(url, url))}${suffix}`;
      });
    let html = escapeHtml(source)
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\n/g, "<br>");
    for (const fragment of fragments) html = html.split(fragment.token).join(fragment.html);
    return html;
  }

  const CODE_COPY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  const CODE_CHECK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

  async function copyCodeBlock(button) {
    const node = button.closest(".chat-code-block")?.querySelector("code");
    const code = node?.textContent || "";
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      button.innerHTML = `${CODE_CHECK_ICON}<span>已复制</span>`;
      button.classList.add("copied");
      setTimeout(() => {
        button.innerHTML = `${CODE_COPY_ICON}<span>复制代码</span>`;
        button.classList.remove("copied");
      }, 1600);
    } catch {
      const selection = window.getSelection();
      if (selection && node.isConnected) {
        const range = document.createRange();
        range.selectNodeContents(node);
        selection.removeAllRanges();
        selection.addRange(range);
        toast("无法访问剪贴板，已选中代码，请手动复制");
      } else {
        toast("暂时无法复制代码，请长按代码手动复制");
      }
    }
  }

  function highlightCodeHtml(code, lang) {
    const text = String(code || "");
    if (!text || lang === "text" || lang === "txt" || lang === "plain") {
      return escapeHtml(text);
    }
    const isShell = ["bash", "sh", "shell", "zsh"].includes(lang);
    const isPy = ["python", "py"].includes(lang);
    const isYaml = ["yaml", "yml"].includes(lang);
    const isJson = lang === "json";
    const isSql = lang === "sql";
    const isMarkup = ["html", "xml", "svg"].includes(lang);
    const isCss = ["css", "scss", "less"].includes(lang);

    const kwSet = new Set(
      isPy
        ? ["import","from","as","def","class","return","async","await","if","elif","else","for","while","in","not","and","or","is","try","except","finally","with","pass","break","continue","yield","lambda","raise","global","nonlocal","del","assert"]
        : isShell
        ? ["if","then","else","elif","fi","for","do","done","while","case","esac","in","function","return","export","local","readonly","set","unset","exit","echo","cd","sudo","curl","grep","awk","sed"]
        : isSql
        ? ["select","from","where","insert","into","values","update","set","delete","create","table","index","drop","alter","join","left","right","inner","outer","on","group","by","order","limit","offset","as","and","or","not","in","is","distinct","union","having","case","when","then","else","end"]
        : ["import","export","from","default","as","async","await","function","return","const","let","var","if","else","for","while","do","switch","case","break","continue","try","catch","finally","throw","new","class","extends","implements","interface","type","enum","public","private","protected","static","readonly","typeof","instanceof","in","of","void","yield","package","struct","func","go","defer","chan","select","fn","pub","mod","use","impl","trait","match","mut","ref","where"]
    );
    const litSet = new Set(["true","false","null","undefined","NaN","Infinity","None","True","False","nil","self","this","super"]);

    let pattern;
    if (isJson) {
      pattern = /("(?:\\.|[^"\\])*")(\s*:)|("(?:\\.|[^"\\])*")|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
    } else if (isYaml) {
      pattern = /(#[^\n]*)|^([ \t-]*[A-Za-z0-9_.-]+)(\s*:)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(true|false|null|yes|no)\b|(\b\d+(?:\.\d+)?\b)/gm;
    } else if (isMarkup) {
      pattern = /(<!--[\s\S]*?-->)|(<\/?[A-Za-z][A-Za-z0-9:-]*)|(\s[A-Za-z_:][A-Za-z0-9_.:-]*)(?==)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
    } else if (isCss) {
      pattern = /(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(@[a-z-]+)|([a-z-]+)(\s*:)|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|ms|s|deg)?\b)/g;
    } else {
      const commentPart = (isPy || isShell) ? "#[^\\n]*" : "\\/\\*[\\s\\S]*?\\*\\/|\\/\\/[^\\n]*";
      pattern = new RegExp(
        `(${commentPart})|(\`(?:\\\\.|[^\`\\\\])*\`|"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*')|\\b(0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b|\\b([A-Za-z_$][A-Za-z0-9_$]*)\\b(?=\\s*\\()|\\b([A-Z][A-Za-z0-9_$]*)\\b|\\b([A-Za-z_$][A-Za-z0-9_$]*)\\b`,
        "g"
      );
    }

    let out = "";
    let last = 0;
    let m;
    while ((m = pattern.exec(text)) !== null) {
      if (m.index > last) out += escapeHtml(text.slice(last, m.index));
      const full = m[0];
      if (isJson) {
        if (m[1]) out += `<span class="tok-prop">${escapeHtml(m[1])}</span>${escapeHtml(m[2])}`;
        else if (m[3]) out += `<span class="tok-str">${escapeHtml(m[3])}</span>`;
        else if (m[4]) out += `<span class="tok-lit">${escapeHtml(m[4])}</span>`;
        else if (m[5]) out += `<span class="tok-num">${escapeHtml(m[5])}</span>`;
        else out += escapeHtml(full);
      } else if (isYaml) {
        if (m[1]) out += `<span class="tok-com">${escapeHtml(m[1])}</span>`;
        else if (m[2]) out += `<span class="tok-prop">${escapeHtml(m[2])}</span>${escapeHtml(m[3])}`;
        else if (m[4]) out += `<span class="tok-str">${escapeHtml(m[4])}</span>`;
        else if (m[5]) out += `<span class="tok-lit">${escapeHtml(m[5])}</span>`;
        else if (m[6]) out += `<span class="tok-num">${escapeHtml(m[6])}</span>`;
        else out += escapeHtml(full);
      } else if (isMarkup) {
        if (m[1]) out += `<span class="tok-com">${escapeHtml(m[1])}</span>`;
        else if (m[2]) out += `<span class="tok-kw">${escapeHtml(m[2])}</span>`;
        else if (m[3]) out += `<span class="tok-prop">${escapeHtml(m[3])}</span>`;
        else if (m[4]) out += `<span class="tok-str">${escapeHtml(m[4])}</span>`;
        else out += escapeHtml(full);
      } else if (isCss) {
        if (m[1]) out += `<span class="tok-com">${escapeHtml(m[1])}</span>`;
        else if (m[2]) out += `<span class="tok-str">${escapeHtml(m[2])}</span>`;
        else if (m[3]) out += `<span class="tok-kw">${escapeHtml(m[3])}</span>`;
        else if (m[4]) out += `<span class="tok-prop">${escapeHtml(m[4])}</span>${escapeHtml(m[5])}`;
        else if (m[6]) out += `<span class="tok-num">${escapeHtml(m[6])}</span>`;
        else out += escapeHtml(full);
      } else {
        if (m[1]) out += `<span class="tok-com">${escapeHtml(m[1])}</span>`;
        else if (m[2]) out += `<span class="tok-str">${escapeHtml(m[2])}</span>`;
        else if (m[3]) out += `<span class="tok-num">${escapeHtml(m[3])}</span>`;
        else if (m[4]) {
          const w = m[4];
          const cls = kwSet.has(isSql ? w.toLowerCase() : w) ? "tok-kw" : "tok-fn";
          out += `<span class="${cls}">${escapeHtml(w)}</span>`;
        } else if (m[5]) {
          const w = m[5];
          const cls = litSet.has(w) ? "tok-lit" : kwSet.has(isSql ? w.toLowerCase() : w) ? "tok-kw" : "tok-type";
          out += `<span class="${cls}">${escapeHtml(w)}</span>`;
        } else if (m[6]) {
          const w = m[6];
          if (kwSet.has(isSql ? w.toLowerCase() : w)) out += `<span class="tok-kw">${escapeHtml(w)}</span>`;
          else if (litSet.has(w)) out += `<span class="tok-lit">${escapeHtml(w)}</span>`;
          else out += escapeHtml(w);
        } else {
          out += escapeHtml(full);
        }
      }
      last = pattern.lastIndex;
    }
    if (last < text.length) out += escapeHtml(text.slice(last));
    return out;
  }

  function codeBlockHtml(source, language = "") {
    const labels = {
      js: "JavaScript", javascript: "JavaScript", ts: "TypeScript", typescript: "TypeScript",
      jsx: "JSX", tsx: "TSX", html: "HTML", css: "CSS", scss: "SCSS", json: "JSON",
      bash: "Bash", sh: "Shell", shell: "Shell", zsh: "Zsh", python: "Python", py: "Python",
      go: "Go", rust: "Rust", rs: "Rust", c: "C", cpp: "C++", java: "Java",
      kotlin: "Kotlin", dart: "Dart", sql: "SQL", yaml: "YAML", yml: "YAML",
      markdown: "Markdown", md: "Markdown", text: "Text",
    };
    const rawLanguage = String(language || "").trim().split(/\s+/)[0].toLowerCase();
    const label = labels[rawLanguage] || (rawLanguage ? rawLanguage.toUpperCase() : "Code");
    const code = String(source || "").replace(/^\n|\n$/g, "");
    return `<section class="chat-code-block" data-lang="${escapeHtml(rawLanguage || "plain")}">
      <header><span>${escapeHtml(label)}</span><button type="button" data-copy-code aria-label="复制代码">${CODE_COPY_ICON}<span>复制代码</span></button></header>
      <pre><code>${highlightCodeHtml(code, rawLanguage)}</code></pre>
    </section>`;
  }

  function markdownTableCells(line) {
    let source = String(line || "").trim();
    if (source.startsWith("|")) source = source.slice(1);
    if (source.endsWith("|") && !source.endsWith("\\|")) source = source.slice(0, -1);
    const cells = [];
    let cell = "";
    let inCode = false;
    for (let index = 0; index < source.length; index += 1) {
      const character = source[index];
      if (character === "\\" && source[index + 1] === "|") {
        cell += "|";
        index += 1;
      } else if (character === "`") {
        inCode = !inCode;
        cell += character;
      } else if (character === "|" && !inCode) {
        cells.push(cell.trim());
        cell = "";
      } else {
        cell += character;
      }
    }
    cells.push(cell.trim());
    return cells;
  }

  function markdownTableAlignment(delimiter) {
    const value = String(delimiter || "").replace(/\s/g, "");
    if (/^:-{3,}:$/.test(value)) return "center";
    if (/^-{3,}:$/.test(value)) return "right";
    return "left";
  }

  function isMarkdownTableDelimiter(line) {
    const cells = markdownTableCells(line);
    return cells.length > 1 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s/g, "")));
  }

  function markdownTableHtml(headerLine, delimiterLine, bodyLines) {
    const headers = markdownTableCells(headerLine);
    const delimiters = markdownTableCells(delimiterLine);
    const alignments = headers.map((_, index) =>
      markdownTableAlignment(delimiters[index] || delimiters.at(-1)));
    const cellHtml = (tag, value, index) =>
      `<${tag} class="align-${alignments[index]}">${inlineRichHtml(value)}</${tag}>`;
    const head = headers.map((value, index) => cellHtml("th", value, index)).join("");
    const body = bodyLines.map((line) => {
      const cells = markdownTableCells(line);
      return `<tr>${headers.map((_, index) => cellHtml("td", cells[index] || "", index)).join("")}</tr>`;
    }).join("");
    return `<div class="chat-table-scroll" role="region" aria-label="表格，可横向滚动" tabindex="0">
      <table class="chat-table"><thead><tr>${head}</tr></thead>${body ? `<tbody>${body}</tbody>` : ""}</table>
    </div>`;
  }

  function markdownBlocksHtml(rawText) {
    const mathBlocks = [];
    const holdMath = (html) => {
      const token = `WITTMATHBLOCK${mathBlocks.length}END`;
      mathBlocks.push({ token, html });
      return token;
    };
    let prepared = String(rawText || "")
      .replace(/\$\$([\s\S]+?)\$\$/g, (_, f) => holdMath(formulaHtml(f, true)))
      .replace(/\\\[([\s\S]+?)\\\]/g, (_, f) => holdMath(formulaHtml(f, true)));

    const lines = prepared.split("\n");
    const blocks = [];
    let para = [];
    let quote = [];
    let list = null;

    const flushPara = () => {
      if (!para.length) return;
      blocks.push(`<p class="md-p">${inlineRichHtml(para.join("\n"))}</p>`);
      para = [];
    };
    const flushQuote = () => {
      if (!quote.length) return;
      blocks.push(`<blockquote class="md-quote">${inlineRichHtml(quote.join("\n"))}</blockquote>`);
      quote = [];
    };
    const flushList = () => {
      if (!list || !list.items.length) {
        list = null;
        return;
      }
      const tag = list.ordered ? "ol" : "ul";
      const itemsHtml = list.items
        .map((item) => {
          const sub = item.subs.length
            ? `<ul class="md-list md-ul md-sublist">${item.subs.map((s) => `<li class="md-li">${inlineRichHtml(s)}</li>`).join("")}</ul>`
            : "";
          return `<li class="md-li">${inlineRichHtml(item.text)}${sub}</li>`;
        })
        .join("");
      blocks.push(`<${tag} class="md-list md-${tag}">${itemsHtml}</${tag}>`);
      list = null;
    };
    const flushAll = () => {
      flushPara();
      flushQuote();
      flushList();
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        flushPara();
        flushQuote();
        continue;
      }
      if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
        flushAll();
        blocks.push('<hr class="md-hr">');
        continue;
      }
      const headingMatch = line.match(/^\s*(#{1,4})\s+(.+)$/);
      if (headingMatch) {
        flushAll();
        const level = headingMatch[1].length;
        blocks.push(`<h3 class="md-heading md-h${level}">${inlineRichHtml(headingMatch[2].trim())}</h3>`);
        continue;
      }
      const quoteMatch = line.match(/^\s*>\s?(.*)$/);
      if (quoteMatch) {
        flushPara();
        flushList();
        quote.push(quoteMatch[1]);
        continue;
      }
      const listMatch = line.match(/^(\s*)(?:([-*•])|(\d+)[.)])\s+(.+)$/);
      if (listMatch) {
        flushPara();
        flushQuote();
        const indent = listMatch[1].replace(/\t/g, "  ").length;
        const isOrdered = Boolean(listMatch[3]);
        const content = listMatch[4].trim();
        if (indent >= 2 && list && list.items.length) {
          list.items[list.items.length - 1].subs.push(content);
        } else {
          if (!list || list.ordered !== isOrdered) {
            flushList();
            list = { ordered: isOrdered, items: [] };
          }
          list.items.push({ text: content, subs: [] });
        }
        continue;
      }
      if (list && /^\s{2,}\S/.test(line) && list.items.length) {
        const lastItem = list.items[list.items.length - 1];
        if (lastItem.subs.length) {
          lastItem.subs[lastItem.subs.length - 1] += "\n" + trimmed;
        } else {
          lastItem.text += "\n" + trimmed;
        }
        continue;
      }
      flushQuote();
      flushList();
      para.push(line);
    }
    flushAll();

    let out = blocks.join("");
    for (const m of mathBlocks) out = out.split(m.token).join(m.html);
    return out;
  }

  function richBlockHtml(value) {
    const lines = String(value || "").replace(/\r\n?/g, "\n").split("\n");
    const rendered = [];
    let plain = [];
    const flushPlain = () => {
      if (!plain.length) return;
      rendered.push(markdownBlocksHtml(plain.join("\n")));
      plain = [];
    };
    for (let index = 0; index < lines.length; index += 1) {
      const hasTableHeader = lines[index].includes("|") &&
        index + 1 < lines.length && isMarkdownTableDelimiter(lines[index + 1]);
      if (!hasTableHeader) {
        plain.push(lines[index]);
        continue;
      }
      flushPlain();
      const bodyLines = [];
      index += 2;
      while (index < lines.length && lines[index].trim() && lines[index].includes("|")) {
        bodyLines.push(lines[index]);
        index += 1;
      }
      rendered.push(markdownTableHtml(lines[index - bodyLines.length - 2],
        lines[index - bodyLines.length - 1], bodyLines));
      index -= 1;
    }
    flushPlain();
    return rendered.join("");
  }

  function textHtml(text) {
    const source = String(text || "");
    const pattern = /```([^`\n]*)\n?([\s\S]*?)```/g;
    const rendered = [];
    let cursor = 0;
    let match;
    while ((match = pattern.exec(source))) {
      if (match.index > cursor) rendered.push(richBlockHtml(source.slice(cursor, match.index)));
      rendered.push(codeBlockHtml(match[2], match[1]));
      cursor = pattern.lastIndex;
    }
    if (cursor < source.length) rendered.push(richBlockHtml(source.slice(cursor)));
    return rendered.join("");
  }

  function setConnected(connected, label) {
    const connectionLabel = $("#connectionLabel");
    if (connectionLabel) connectionLabel.textContent = label || (connected ? "服务器在线" : "等待网络");
  }

  const modelNames = {
    "gpt-6.1-sol": "GPT-6.1 Sol",
    "gpt-6-astra": "Astra",
    "gpt-6-sol": "Sol",
    "gpt-6-luna": "Luna",
    "gpt-5.6-sol": "Sol",
    "gpt-5.6-terra": "Terra",
    "gpt-5.6-luna": "Luna",
  };

  const modelDescriptions = {
    "gpt-6.1-sol": "近 Astra 智能 · 更低成本",
    "gpt-6-astra": "旗舰智能 · 复杂任务",
    "gpt-6-sol": "专业编码 · 均衡推理",
    "gpt-6-luna": "快速高效 · 日常任务",
    "gpt-5.6-sol": "复杂任务 · 深度推理",
    "gpt-5.6-terra": "日常工作 · 均衡全能",
    "gpt-5.6-luna": "快速响应 · 轻量任务",
  };

  const reasoningMeta = {
    low: { label: "快速", code: "LOW", description: "轻量响应，适合明确、直接和低复杂度的任务。", intensity: 0 },
    medium: { label: "均衡", code: "MEDIUM", description: "适合大多数任务，在速度与分析深度之间取得平衡。", intensity: 1 },
    high: { label: "深入", code: "HIGH", description: "增加推理深度，适合多步骤分析、调试和复杂改动。", intensity: 2 },
    xhigh: { label: "极致", code: "EXTRA HIGH", description: "投入更多推理时间，处理高难度架构、审查与综合任务。", intensity: 3 },
    max: { label: "巅峰", code: "MAX", description: "接近模型的最大推理预算，适合非常复杂且高价值的任务。", intensity: 4 },
    ultra: { label: "超维", code: "ULTRA", description: "最高强度推理，优先追求完整性、深度与多路径验证。", intensity: 5 },
  };
  const quickReasoningNames = {
    low: "轻度", medium: "中", high: "高", xhigh: "极高", max: "最高", ultra: "超维",
  };

  function selectedModelCapability() {
    const models = Array.isArray(state.capabilities?.models) ? state.capabilities.models : [];
    return models.find((model) => model.id === (state.draftModel || state.model)) || null;
  }

  function loadCachedModelNames() {
    try {
      const saved = JSON.parse(localStorage.getItem("witt_model_names_v1") || "{}");
      if (saved && typeof saved === "object") {
        for (const [id, label] of Object.entries(saved)) {
          if (typeof label === "string" && label.trim() && !modelNames[id]) modelNames[id] = label.trim();
        }
      }
    } catch {}
  }
  loadCachedModelNames();

  function saveCachedModelNames() {
    try { localStorage.setItem("witt_model_names_v1", JSON.stringify(modelNames)); } catch {}
  }

  function modelDisplayName(modelId) {
    const capability = (state.capabilities?.models || []).find((model) => model.id === modelId);
    return String(capability?.displayName || modelNames[modelId] || modelId)
      .replace(/^(?:stellarbit:|gemini:|cn:)+/gi, "")
      .replace(/\s*·\s*Stellarbit$/i, "")
      .replace(/\s*\(Thinking\)\s*$/i, "")
      .replace(/-(?:20\d{6})$/, "");
  }

  function composerModelDisplayName(modelId) {
    let label = modelDisplayName(modelId)
      .replace(/^claude:/i, "")
      .replace(/\s*\((?:Low|Medium|High|XHigh|Minimal|Thinking|Preview|Experimental|Exp|Fast|Standard)\)\s*/gi, " ")
      .replace(/\s+(?:preview|experimental|latest)$/i, "")
      .trim();
    if (!label) return "";
    if (!/[A-Z\u4e00-\u9fff]/.test(label)) {
      label = label
        .replace(/^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/i, (_, ver, rest) =>
          rest ? `${ver} ${rest.split("-").map((w) => w ? w[0].toUpperCase() + w.slice(1) : "").join(" ")}` : `GPT-${ver}`)
        .replace(/^(?:gemini|claude|deepseek)-(.+)$/i, (_, rest) =>
          rest.split("-").map((w) => w ? w[0].toUpperCase() + w.slice(1) : "").join(" "));
    } else {
      label = label
        .replace(/^Gemini\s+/i, "")
        .replace(/^Claude\s+/i, "")
        .replace(/^GPT-(\d+(?:\.\d+)?)\s+(.+)$/i, "$1 $2");
    }
    return label.replace(/\s+/g, " ").trim();
  }

  function modelSource(model) {
    if (model.id.startsWith("stellarbit:")) return {id:"stellarbit",label:"Stellarbit"};
    if (model.id.startsWith("gemini:")) return {id:"gemini",label:"反重力"};
    if (model.id.startsWith("claude:")) return {id:"claude",label:"Claude"};
    return {id:"openai",label:"官方 GPT"};
  }

  function renderReasoningControl() {
    const selectedModel = selectedModelCapability();
    const offered = (selectedModel?.reasoningEfforts || [])
      .map((effort) => effort.id)
      .filter((effort) => reasoningMeta[effort]);
    const efforts = offered.length ? offered : ["low", "medium", "high", "xhigh"];
    let current = state.draftReasoning || state.reasoning;
    if (!efforts.includes(current)) {
      const preferred = selectedModel?.defaultReasoningEffort;
      current = efforts.includes(preferred) ? preferred : efforts.includes("medium") ? "medium" : efforts[0];
      state.draftReasoning = current;
    }
    const index = Math.max(0, efforts.indexOf(current));
    const meta = reasoningMeta[current] || reasoningMeta.medium;
    const control = $("#reasoningControl");
    if (!control) return;
    control.dataset.level = current;
    control.dataset.intensity = String(meta.intensity);
    control.style.setProperty("--reasoning-progress", `${((index + 0.5) / efforts.length) * 100}%`);
    control.style.setProperty("--reasoning-count", String(efforts.length));
    control.style.setProperty("--reasoning-intensity", String(meta.intensity));
    const segments = $("#reasoningSegments");
    if (segments) {
      segments.style.setProperty("--reasoning-count", String(efforts.length));
      segments.innerHTML = `
        <span class="reasoning-liquid-fill" aria-hidden="true"></span>
        <span class="reasoning-liquid-sheen" aria-hidden="true"></span>
        <i class="reasoning-liquid-orb" aria-hidden="true"></i>
        <div class="reasoning-liquid-hitbox" role="radiogroup" aria-label="在轨道上选择智能程度">
          ${efforts.map((effort) => {
            const option = reasoningMeta[effort];
            const selected = effort === current;
            return `<button type="button" data-reasoning="${escapeHtml(effort)}" role="radio" aria-checked="${selected}" aria-label="${escapeHtml(option.label)}，${escapeHtml(option.code)}"></button>`;
          }).join("")}
        </div>`;
    }
    $("#reasoningCurrentLabel").textContent = meta.label;
    $("#reasoningCurrentCode").textContent = meta.code;
    $("#reasoningDescription").textContent = meta.description;
    $("#reasoningSupportLabel").textContent = `${efforts.length} 档可用`;
    $("#reasoningStops").innerHTML = efforts.map((effort) => {
      const option = reasoningMeta[effort];
      const selected = effort === current;
      return `<button type="button" class="${selected ? "selected" : ""}" data-reasoning="${effort}" role="radio" aria-checked="${selected}" aria-label="${escapeHtml(option.label)}，${escapeHtml(option.code)}"><strong>${escapeHtml(option.label)}</strong><small>${escapeHtml(option.code)}</small></button>`;
    }).join("");
    renderQuickModelPicker();
  }

  function availableReasoningEfforts() {
    const selectedModel = selectedModelCapability();
    const offered = (selectedModel?.reasoningEfforts || [])
      .map((effort) => effort.id)
      .filter((effort) => reasoningMeta[effort]);
    return offered.length ? offered : ["low", "medium", "high", "xhigh"];
  }

  function modelBrandKey(modelId) {
    const id = String(modelId || "").toLowerCase();
    if (id.includes("claude")) return "claude";
    if (id.startsWith("gemini:") && !id.includes("gpt")) return "gemini";
    if (id.includes("gemini")) return "gemini";
    return "openai";
  }

  function modelBrandIcon(modelId) {
    return providerIcons[modelBrandKey(modelId)] || providerIcons.openai;
  }

  function fastModeKey() {
    return `witt_fast_mode:${state.cacheScope || "device"}:${state.codexProfile || "default"}`;
  }

  function supportsFastMode(modelId) {
    return state.fastModeTransport && profileProvider(state.codexProfile) === "gpt" &&
      state.capabilities?.models?.some(model => model.id === modelId && model.supportsFast);
  }

  function renderQuickModelPicker() {
    const menu = $("#quickModelMenu");
    if (!menu) return;
    const models = Array.isArray(state.capabilities?.models)
      ? state.capabilities.models
      : Object.keys(modelNames).map((id) => ({ id, displayName: modelNames[id] }));
    const selectedModel = state.draftModel || state.model;
    const fastButton = $("#codexFastMode");
    fastButton.hidden = !supportsFastMode(selectedModel);
    fastButton.setAttribute("aria-checked", String(!fastButton.hidden && localStorage.getItem(fastModeKey()) === "1"));
    const selectedReasoning = state.draftReasoning || state.reasoning;
    
    // 1. 顶栏中间部分：大字档位 + 模型名（100% 对齐图一：大字【中】 + 【GPT-6.2 Sol >】）
    const efforts = availableReasoningEfforts();
    const currentReasoning = efforts.includes(selectedReasoning)
      ? selectedReasoning
      : (efforts.includes("medium") ? "medium" : efforts[0]);
    state.draftReasoning = currentReasoning;
    
    const levelLabel = $("#codexLevelLabel");
    if (levelLabel) {
      levelLabel.textContent = quickReasoningNames[currentReasoning] || "中";
      levelLabel.dataset.level = currentReasoning;
    }
    const sliderView = $("#codexSliderView");
    const meta = reasoningMeta[currentReasoning] || reasoningMeta.medium;
    menu.dataset.reasoningLevel = currentReasoning;
    if (sliderView) {
      sliderView.dataset.level = currentReasoning;
      sliderView.dataset.intensity = String(meta.intensity);
    }
    const modelBtn = $("#modelButton");
    if (modelBtn) {
      modelBtn.dataset.reasoning = currentReasoning;
    }
    const modelNameEl = $("#codexModelName");
    if (modelNameEl) {
      modelNameEl.textContent = modelDisplayName(selectedModel);
    }

    // 2. 核心分段滑块计算 (严格对标 Codex 桌面端：纯白实心圆球 + 分级光谱/星云填充 + 刻度点 + 支持拖拽)
    const index = Math.max(0, efforts.indexOf(currentReasoning));
    const total = Math.max(1, efforts.length - 1);
    const ratio = index / total; // 0.0 ~ 1.0

    // 计算白色圆球与填充位置 (两端内边距各留出 13px，即圆球半径)
    const trackEl = $("#codexSliderTrack");
    const thumbEl = $("#codexSliderThumb");
    const fillEl = $("#codexSliderFill");
    const thumbLeftExpr = `calc(13px + (100% - 26px) * ${ratio})`;
    const fillWidthExpr = ratio === 0 ? "26px" : `calc(26px + (100% - 26px) * ${ratio})`;
    if (trackEl) {
      trackEl.dataset.level = currentReasoning;
      trackEl.dataset.intensity = String(meta.intensity);
      trackEl.style.setProperty("--codex-ratio", String(ratio));
      if (!trackEl.dataset.dragBound) {
        trackEl.dataset.dragBound = "1";
        let dragging = false;
        const pickFromClientX = (clientX, commit = false) => {
          const rect = trackEl.getBoundingClientRect();
          if (!rect.width) return;
          const list = availableReasoningEfforts();
          if (!list.length) return;
          const clamped = Math.max(0, Math.min(1, (clientX - rect.left - 13) / Math.max(1, rect.width - 26)));
          const nextIdx = Math.round(clamped * Math.max(0, list.length - 1));
          const nextEffort = list[nextIdx];
          if (nextEffort && nextEffort !== state.draftReasoning) {
            state.draftReasoning = nextEffort;
            renderReasoningControl();
            renderQuickModelPicker();
          }
          if (commit && state.draftReasoning !== state.reasoning) {
            applySettings({ closeSheet: false, announce: false });
            renderQuickModelPicker();
          }
        };
        trackEl.addEventListener("pointerdown", (ev) => {
          if (ev.button !== 0) return;
          dragging = true;
          trackEl.classList.add("is-dragging");
          try { trackEl.setPointerCapture(ev.pointerId); } catch {}
          pickFromClientX(ev.clientX, false);
        });
        trackEl.addEventListener("pointermove", (ev) => {
          if (!dragging) return;
          pickFromClientX(ev.clientX, false);
        });
        const endDrag = (ev) => {
          if (!dragging) return;
          dragging = false;
          trackEl.classList.remove("is-dragging");
          try { trackEl.releasePointerCapture(ev.pointerId); } catch {}
          pickFromClientX(ev.clientX, true);
        };
        trackEl.addEventListener("pointerup", endDrag);
        trackEl.addEventListener("pointercancel", endDrag);
      }
    }
    if (thumbEl) thumbEl.style.setProperty("left", thumbLeftExpr, "important");
    if (fillEl) fillEl.style.setProperty("width", fillWidthExpr, "important");

    // 渲染刻度点 Tick Dots (图一中 4~6 个小圆点，蓝色覆盖部分变淡白透明)
    const ticksEl = $("#codexSliderTicks");
    if (ticksEl) {
      ticksEl.innerHTML = efforts.map((effort, i) => {
        const isActive = i <= index;
        return `<span class="codex-tick ${isActive ? "active" : ""}"></span>`;
      }).join("");
    }

    // 渲染点击热区 Hitbox (均匀平分全轨道)
    const hitboxEl = $("#codexSliderHitbox");
    if (hitboxEl) {
      hitboxEl.innerHTML = efforts.map((effort) => {
        return `<button type="button" data-quick-reasoning="${escapeHtml(effort)}" aria-label="${escapeHtml(quickReasoningNames[effort] || effort)}"></button>`;
      }).join("");
    }

    // 3. 渲染二级模型选择抽屉
    const modelOptionsEl = $("#quickModelOptions");
    if (modelOptionsEl) {
      modelOptionsEl.innerHTML = models.map((model) => {
        const isSelected = model.id === selectedModel;
        const brand = modelBrandKey(model.id);
        const brandClass = brand === "openai" ? "gpt" : brand;
        return `<button type="button" class="codex-model-item ${isSelected ? "selected" : ""}" data-quick-model="${escapeHtml(model.id)}">
          <span class="quick-model-brand-icon ${brandClass}" aria-hidden="true">${modelBrandIcon(model.id)}</span>
          <span>${escapeHtml(modelDisplayName(model.id))}</span>
          <i class="codex-check">✓</i>
        </button>`;
      }).join("");
    }
    window.WittV3Bridge?.syncModelState?.({
      model: selectedModel,
      modelDisplayName: modelDisplayName(selectedModel),
      reasoning: currentReasoning,
      efforts,
      models: models.map((m) => ({
        id: m.id,
        displayName: modelDisplayName(m.id),
        brand: modelBrandKey(m.id),
      })),
      quotaTone: $("#quickModelQuotaBar")?.dataset?.tone || "unknown",
      quotaText: $("#quickModelQuotaText")?.textContent || "当前账号额度",
    });
  }

  function renderCapabilities() {
    const capabilities = state.capabilities;
    const serverLive = $("#appServerLive");
    if (serverLive) {
      serverLive.classList.remove("offline");
      serverLive.innerHTML = "<i></i>ONLINE";
    }
    const actions = ["#forkConversationButton", "#compactConversationButton", "#reviewConversationButton"];
    actions.forEach((selector) => {
      const button = $(selector);
      if (button) button.disabled = !state.activeId || state.busy || !state.active?.hasCodexContext || capabilities?.support?.[selector.includes("fork") ? "fork" : selector.includes("compact") ? "compact" : "review"] === false;
    });
    if (!capabilities) {
      renderReasoningControl();
      return;
    }
    const models = Array.isArray(capabilities.models) ? capabilities.models : [];
    if (Array.isArray(capabilities.models)) {
      let namesChanged = false;
      models.forEach((model) => {
        if (model.displayName && modelNames[model.id] !== model.displayName) {
          modelNames[model.id] = model.displayName;
          namesChanged = true;
        } else if (!modelNames[model.id]) {
          modelNames[model.id] = model.displayName || model.id;
        }
      });
      if (namesChanged) saveCachedModelNames();
      $(".model-options").innerHTML = models.map((model) => {
        const shortName = modelDisplayName(model.id);
        const brand = modelBrandKey(model.id);
        const brandClass = brand === "openai" ? "gpt" : brand;
        const efforts = (model.reasoningEfforts || []).length;
        const description = model.description || modelDescriptions[model.id] || "由当前账号提供";
        const selectedClass = model.id === (state.draftModel || state.model) ? "selected" : "";
        const selected = Boolean(selectedClass);
        return `<button type="button" class="${selectedClass}" data-model-source="${modelSource(model).id}" data-model="${escapeHtml(model.id)}" role="radio" aria-checked="${selected}"><span class="model-glyph brand-${brandClass}" aria-hidden="true">${modelBrandIcon(model.id)}</span><span><strong>${escapeHtml(shortName)}</strong><small>${modelSource(model).label} · ${escapeHtml(description)}</small><em>${efforts || 4} 档智能程度</em></span><i></i></button>`;
      }).join("");
    }
    renderReasoningControl();
    renderQuickModelPicker();
    const enabledSkills = (capabilities.skills || []).filter((skill) => skill.enabled).length;
    const connectedMcp = (capabilities.mcpServers || []).filter((server) =>
      !["failed", "error", "disabled"].includes(server.status)).length;
    const enabledFeatures = (capabilities.features || []).filter((feature) => feature.enabled).length;
    const featureNames = (capabilities.features || [])
      .filter((feature) => feature.enabled)
      .map((feature) => feature.displayName || feature.name)
      .filter(Boolean)
      .slice(0, 3)
      .map((name) => String(name).replaceAll("_", " "));
    $("#appServerStatus").innerHTML = `
      <div class="app-server-metrics">
        <div><strong>${models.length}</strong><small>动态模型</small></div>
        <div><strong>${enabledSkills}</strong><small>Skills</small></div>
        <div><strong>${connectedMcp}</strong><small>MCP 在线</small></div>
        <div><strong>${enabledFeatures}</strong><small>运行特性</small></div>
      </div>
      <div class="app-server-sync">
        <span><i></i>能力已实时同步</span>
        <small>${escapeHtml(featureNames.join(" · ") || "Codex runtime ready")}</small>
      </div>`;
  }
  const reasoningNames = Object.fromEntries(Object.entries(reasoningMeta).map(([id, meta]) => [id, meta.label]));
  const accessNames = {
    "danger-full-access": "完全访问",
    "workspace-write": "项目读写",
    "read-only": "只读",
  };
  function projectById(id) {
    if (!id) return null;
    return state.projects.find((item) => item.id === id) || null;
  }

  function activeProjectObject() {
    const projectId = state.active?.workspaceProjectId || state.workspaceProjectId || null;
    return projectById(projectId);
  }

  function projectNameForConversation(conversation = state.active) {
    if (!conversation) {
      const fallback = projectById(state.workspaceProjectId);
      return fallback ? fallback.name : "";
    }
    const linked = projectById(conversation.workspaceProjectId);
    if (linked) return linked.name;
    return String(conversation.project || "").trim();
  }

  function projectCode(name) {
    const clean = String(name || "").trim();
    if (!clean) return "—";
    return /^[a-zA-Z0-9]/.test(clean) ? clean.slice(0, 2).toUpperCase() : clean.slice(0, 1);
  }

  function summarizeProjectHint(project) {
    const count = `${Number(project.conversationCount || 0)} 个对话`;
    const intro = String(project.instructions || "").trim().replace(/\s+/g, " ");
    if (!intro) return `${count} · 仅自己可见`;
    return `${count} · ${intro.length > 28 ? `${intro.slice(0, 28)}…` : intro}`;
  }

  async function loadProjects(force = false) {
    if (state.projectsLoading) return state.projects;
    if (state.projectsLoaded && !force) return state.projects;
    if (typeof window.WittFeatures?.request !== "function") return state.projects;
    if (window.WittNative && !state.workspaceOperations) return state.projects;
    state.projectsLoading = true;
    try {
      const data = await window.WittFeatures.request("chat/projects");
      state.projects = Array.isArray(data?.projects) ? data.projects : [];
      state.projectsLoaded = true;
      hydrateCachedUsage(state.codexProfile);
  updateModelControls();
      renderConversations();
      if ($("#projectSheet")?.classList.contains("open")) renderProjectSheet();
    } catch {
      // Keep cached project list on transient errors.
    } finally {
      state.projectsLoading = false;
    }
    return state.projects;
  }

  function renderComposerProjectStrip() {
    const strip = $("#composerProjectStrip");
    const shortcutsStrip = $("#projectShortcutsStrip");
    if (!strip || !shortcutsStrip) return;
    const remoteActive = state.active?.remoteWorkspace?.state === "active";
    const linked = activeProjectObject();
    const displayName = linked?.name || projectNameForConversation(state.active);
    if (remoteActive) {
      strip.hidden = false;
      strip.innerHTML = `<span class="composer-project-pill locked" title="远程协助会话已绑定独立临时空间"><svg viewBox="0 0 24 24"><path d="M3.5 7.5h6l2-2h9v13h-17v-11Z"/></svg><span>远程协作空间（已锁定）</span></span>`;
      shortcutsStrip.hidden = true;
      shortcutsStrip.replaceChildren();
      return;
    }
    if (displayName) {
      strip.hidden = false;
      strip.innerHTML = `
        <button type="button" class="composer-project-pill" data-open-project-picker title="切换所属项目">
          <svg viewBox="0 0 24 24"><path d="M3.5 7.5h6l2-2h9v13h-17v-11Z"/></svg>
          <span>${escapeHtml(displayName)}</span>
        </button>
        <button type="button" class="composer-project-clear" data-clear-project aria-label="移出项目" title="移出项目">×</button>`;
    } else {
      strip.hidden = true;
      strip.replaceChildren();
    }
    const shortcuts = Array.isArray(linked?.shortcuts) ? linked.shortcuts : [];
    const hasMessages = (state.active?.messages?.length || 0) > 0 || (state.active?.totalMessages || 0) > 0;
    if (shortcuts.length && !hasMessages) {
      shortcutsStrip.hidden = false;
      shortcutsStrip.innerHTML = shortcuts.map((item, index) =>
        `<button type="button" class="project-shortcut-chip" data-project-shortcut="${index}" title="${escapeHtml(item.prompt)}">${escapeHtml(item.name)}</button>`
      ).join("");
    } else {
      shortcutsStrip.hidden = true;
      shortcutsStrip.replaceChildren();
    }
  }

  function renderProjectSheet() {
    const list = $("#projectOptionsList");
    if (!list) return;
    const targetId = state.projectSheetTargetId || state.activeId;
    const targetConv = targetId === state.activeId
      ? state.active
      : state.conversations.find((item) => item.id === targetId) || null;
    const currentProjectId = targetConv?.workspaceProjectId || (targetId === state.activeId ? state.workspaceProjectId : null) || "";
    const query = ($("#projectSearchInput")?.value || "").trim().toLocaleLowerCase();
    const filtered = state.projects.filter((item) => {
      if (!query) return true;
      return `${item.name} ${item.instructions || ""}`.toLocaleLowerCase().includes(query);
    });
    const rows = [];
    if (!query) {
      rows.push(`<button type="button" data-project-id="" class="${currentProjectId === "" ? "selected" : ""}">
        <span class="project-code">—</span>
        <span><strong>不归属项目</strong><small>独立对话，不加入任何项目</small></span>
        <i></i>
      </button>`);
    }
    for (const item of filtered) {
      const selected = currentProjectId === item.id;
      rows.push(`<div class="project-option-row">
        <button type="button" class="project-option-main ${selected ? "selected" : ""}" data-project-id="${escapeHtml(item.id)}">
          <span class="project-code">${escapeHtml(projectCode(item.name))}</span>
          <span><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(summarizeProjectHint(item))}</small></span>
          <i></i>
        </button>
        <button type="button" class="project-option-manage" data-project-manage="${escapeHtml(item.id)}" aria-label="管理项目 ${escapeHtml(item.name)}" title="查看或编辑项目">
          <svg viewBox="0 0 24 24"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
        </button>
      </div>`);
    }
    if (!filtered.length) {
      rows.push(`<p class="project-empty-note">${query ? "没有找到匹配的项目，可以点上方“+ 新建项目”。" : "还没有项目，点上方“+ 新建项目”快速创建一个。"}</p>`);
    }
    list.innerHTML = rows.join("");
  }

  function bindConversationProject(conversationId, projectId) {
    if (!conversationId) return;
    if (typeof bridge()?.updateConversationProject !== "function") {
      toast("项目切换需要更新到最新版 App");
      bridge()?.checkForUpdates?.();
      return;
    }
    const encoded = projectId ? (window.WittNative ? `project:${projectId}` : projectId) : "";
    bridge().updateConversationProject(conversationId, encoded);
  }

  function formatTokens(value) {
    const tokens = Math.max(0, Number(value || 0));
    if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1)}M`;
    if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}K`;
    return Math.round(tokens).toLocaleString("zh-CN");
  }

  function isProPlan(rate = {}) {
    const plan = String(rate.planType || "").trim().toLowerCase().replace(/[_-]+/g, " ");
    return plan === "prolite" || plan.split(/\s+/).includes("pro");
  }

  function rateLimitWindows(rate = {}) {
    const windows = [rate.primary, rate.secondary, ...(Array.isArray(rate.additional) ? rate.additional : [])]
      .filter(Boolean);
    const duration = (item) => Math.max(0, Number(item?.windowDurationMins || 0));
    const pro = isProPlan(rate);
    const fiveHour = windows.find((item) => duration(item) >= 240 && duration(item) <= 360)
      || (!pro && rate.primary && !duration(rate.primary) ? rate.primary : null);
    const weekly = windows.find((item) => duration(item) >= 6 * 24 * 60 && duration(item) <= 8 * 24 * 60)
      || (rate.secondary && !duration(rate.secondary) && rate.secondary !== fiveHour ? rate.secondary : null);
    return { fiveHour, weekly, pro };
  }

  function validCapacityPercent(value) {
    if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number))) : null;
  }

  function headerContextUsage() {
    const context = state.active?.contextUsage;
    const used = context?.usedTokens, windowSize = Number(context?.contextWindow);
    if (used === null || used === undefined || used === "" || !Number.isFinite(Number(used)) ||
        Number(used) < 0 || !Number.isFinite(windowSize) || windowSize <= 0) return null;
    return { used: Number(used), windowSize, percent: validCapacityPercent(Number(used) / windowSize * 100), updatedAt: context.updatedAt };
  }

  let headerAccountsCheckedAt = 0, pendingHeaderProvider = null, headerAccountsTimer = null;
  function chooseHeaderProvider(provider, accounts) {
    const kind = account => account.provider === "claude" ? "claude" : isAntigravityProfile(account.provider) ? "gemini" : "gpt";
    const usable = accounts.filter(account => kind(account) === provider && account.authenticated &&
      (state.admin || state.allowedCodexProfiles.includes(account.id)));
    if (usable.length === 1) { closeCodexAccounts(); switchHarnessProfile(usable[0].id); return; }
    state.accountCategory = provider;
    renderCodexAccounts(accounts);
    openCodexAccounts();
  }
  function useHeaderProvider(provider) {
    if (state.transmitting) { toast("消息正在送达，请稍候再切换"); return; }
    if (headerAccountsCheckedAt && Date.now() - headerAccountsCheckedAt < 30000) {
      chooseHeaderProvider(provider, state.codexAccounts); return;
    }
    if (pendingHeaderProvider === provider) return;
    pendingHeaderProvider = provider;clearTimeout(headerAccountsTimer);
    renderHeaderAccountSwitch();
    headerAccountsTimer = setTimeout(() => {
      if (pendingHeaderProvider) { pendingHeaderProvider = null;renderHeaderAccountSwitch();toast("账号读取超时，请重试"); }
    }, 30000);
    bridge()?.requestCodexAccounts?.();
  }

  function renderHeaderAccountSwitch() {
    const current = profileProvider(state.codexProfile || "default");
    const names = { gpt: "GPT", claude: "Claude", gemini: "Gemini" };
    document.querySelectorAll("[data-header-provider]").forEach(button => {
      const provider = button.dataset.headerProvider;
      const permitted = state.admin || (provider === "gpt"
        ? state.allowedCodexProfiles.some(id => !["claude", "antigravity", "antigravity2"].includes(id))
        : provider === "gemini"
          ? state.allowedCodexProfiles.some(id => isAntigravityProfile(id))
          : state.allowedCodexProfiles.includes("claude"));
      button.querySelector(".header-account-logo").innerHTML = providerIcons[provider === "gpt" ? "openai" : provider] || "✦";
      button.dataset.active = String(current === provider);
      button.setAttribute("aria-busy", String(pendingHeaderProvider === provider));
      button.setAttribute("aria-pressed", String(current === provider));
      button.setAttribute("aria-label", `${names[provider]} 账号${current === provider ? "，当前使用" : ""}${permitted ? "" : "，暂无权限"}`);
      button.title = permitted ? `切换 ${names[provider]} 账号` : `${names[provider]} 暂无权限`;
      button.disabled = !state.authenticated || !permitted;
    });
    syncHeaderQuickDock();
  }

  let dismissedQuotaAlertKey = "";

  function currentQuotaSummary() {
    const provider = profileProvider(state.codexProfile || "default");
    const providerLabel = provider === "gemini" ? "Gemini" : provider === "claude" ? "Claude" : "GPT";
    const windows = [];
    let pro = false;
    if (isAntigravityProfile(state.codexProfile)) {
      const groups = state.usage?.quota?.groups || [];
      const thirdParty = /^gemini:(claude|gpt)-/.test(state.model || "");
      const group = (state.model || "").includes("argon")
        ? groups.find(g => /argon/i.test(g.name) || g.buckets?.some(b => /argon/i.test(b.id)))
        : groups.find(g => g.family === (thirdParty ? "third-party" : "gemini")) || groups[0];
      const rawBuckets = group?.buckets || [];
      const activeBuckets = rawBuckets.some((b) => !b.disabled)
        ? rawBuckets.filter((b) => !b.disabled)
        : rawBuckets;
      for (const bucket of activeBuckets) {
        const remaining = validCapacityPercent(bucket.remainingPercent);
        if (remaining !== null) {
          windows.push({
            remaining,
            window: bucket.window || "",
            label: bucket.window === "5h" ? "5小时" : bucket.window === "weekly" ? "本周" : String(group?.name || "当前模型"),
          });
        }
      }
    } else if (state.codexProfile !== "claude" && state.usage?.provider !== "claude") {
      const rate = rateLimitWindows(state.usage?.rateLimits || {});
      pro = Boolean(rate.pro);
      for (const [windowId, label, item] of [["5h", "5小时", rate.fiveHour], ["weekly", pro ? "Pro · 本周" : "本周", rate.weekly]]) {
        if (pro && windowId === "5h") continue;
        const used = validCapacityPercent(item?.usedPercent);
        if (used !== null) windows.push({ remaining: 100 - used, window: windowId, label });
      }
    }
    const limiting = windows.reduce((best, item) => {
      if (!best) return item;
      if (item.remaining < best.remaining) return item;
      if (item.remaining === best.remaining && item.window === "5h" && best.window !== "5h") return item;
      return best;
    }, null);
    const remaining = limiting?.remaining ?? null;
    const tone = remaining === null ? "unknown" : remaining <= 5 ? "danger" : remaining <= 20 ? "warning" : "normal";
    return { provider, providerLabel, windows, limiting, remaining, tone, pro };
  }

  function renderQuotaSurfaces(summary) {
    // 1. Subtle 2px outer ring on the active header account orb (zero extra layout width).
    document.querySelectorAll("[data-header-provider]").forEach((button) => {
      const isCurrent = button.dataset.headerProvider === summary.provider && button.dataset.active === "true";
      if (isCurrent && summary.remaining !== null) {
        button.dataset.quotaKnown = "true";
        button.dataset.quotaTone = summary.tone;
        button.style.setProperty("--orb-quota-pct", String(summary.remaining));
        button.title = `${summary.providerLabel} 账号 · 剩余额度 ${summary.remaining}%（${summary.limiting.label}）`;
      } else {
        delete button.dataset.quotaKnown;
        delete button.dataset.quotaTone;
        button.style.removeProperty("--orb-quota-pct");
      }
    });
    syncHeaderQuickDock();

    // 1.5 Explicit composer toolbar quota pill (always unmistakable right beside Send).
    const pill = $("#composerQuotaPill");
    const pillValue = $("#composerQuotaValue");
    if (pill && pillValue) {
      pill.dataset.tone = summary.tone;
      pill.style.setProperty("--quota-fill-pct", `${summary.remaining ?? 0}%`);
      if (summary.remaining !== null) {
        pillValue.textContent = `${summary.remaining}%`;
        const winSummary = summary.windows.map((w) => `${w.label}剩余 ${w.remaining}%`).join("，");
        pill.title = `${summary.providerLabel} 额度：${winSummary}（点击查看详情）`;
        pill.setAttribute("aria-label", `${summary.providerLabel} 剩余额度 ${summary.remaining}%，点击查看详情`);
      } else if (state.usageLoading) {
        pillValue.textContent = "…";
        pill.title = `正在读取 ${summary.providerLabel} 额度`;
        pill.setAttribute("aria-label", "正在读取额度");
      } else {
        pillValue.textContent = summary.provider === "claude" ? "用量" : "—";
        pill.title = `点击查看 ${summary.providerLabel} 额度与用量`;
        pill.setAttribute("aria-label", `查看 ${summary.providerLabel} 额度与用量`);
      }
    }

    // 2. Single-line remaining quota strip at the bottom of the model & reasoning popover.
    const bar = $("#quickModelQuotaBar");
    const text = $("#quickModelQuotaText");
    if (bar && text) {
      bar.dataset.tone = summary.tone;
      if (summary.remaining !== null) {
        const parts = summary.windows.slice(0, 2).map((w) => `${w.label}余 ${w.remaining}%`).join(" · ");
        text.textContent = `${summary.providerLabel} ${parts}`;
      } else if (state.usageLoading) {
        text.textContent = `正在读取 ${summary.providerLabel} 额度…`;
      } else if (summary.provider === "claude") {
        text.textContent = "查看 Claude 账号用量";
      } else {
        text.textContent = `查看 ${summary.providerLabel} 账号额度`;
      }
      window.WittV3Bridge?.syncModelState?.({
        quotaTone: bar.dataset.tone || "unknown",
        quotaText: text.textContent || "当前账号额度",
      });
    }

    // 3. Low-quota automatic alert above composer (hidden whenever remaining > 20%).
    const alertWrap = $("#composerQuotaAlert");
    if (alertWrap) {
      const low = summary.remaining !== null && summary.remaining <= 20;
      const alertKey = `${summary.provider}:${summary.tone}`;
      if (!low || dismissedQuotaAlertKey === alertKey) {
        alertWrap.hidden = true;
        alertWrap.replaceChildren();
      } else {
        alertWrap.hidden = false;
        const label = summary.remaining <= 0
          ? `${summary.providerLabel} 当前窗口额度已用尽`
          : `${summary.providerLabel} 额度仅剩 ${summary.remaining}%（${summary.limiting.label}）`;
        const sameProviderCandidates = (state.codexAccounts || []).filter((a) =>
          a.id !== state.codexProfile &&
          profileProvider(a.id) === summary.provider &&
          a.authenticated &&
          a.quotaSummary?.errorCode !== "region_ineligible"
        );
        const backupSeats = sameProviderCandidates.slice().sort((a, b) => {
          const aExhausted = (a.quotaSummary?.fiveHour === 0 || a.quotaSummary?.weekly === 0) ? 1 : 0;
          const bExhausted = (b.quotaSummary?.fiveHour === 0 || b.quotaSummary?.weekly === 0) ? 1 : 0;
          return aExhausted - bExhausted;
        });
        let backupSeat = backupSeats[0] || null;
        if (!backupSeat && summary.provider === "gemini") {
          const fallbackId = (state.allowedCodexProfiles || []).find((id) =>
            id !== state.codexProfile && isAntigravityProfile(id)
          );
          if (fallbackId) {
            backupSeat = { id: fallbackId, label: fallbackId === "antigravity2" ? "Gemini 2" : "Gemini 1" };
          }
        }
        const switchBtn = backupSeat
          ? `<button type="button" class="composer-quota-switch" data-quota-switch="${escapeHtml(backupSeat.id)}">切到 ${escapeHtml(backupSeat.label || backupSeat.id)}</button>${backupSeats.length > 1 ? `<button type="button" class="composer-quota-action" data-quota-accounts>全部账号</button>` : ""}`
          : (summary.provider === "gpt" && state.admin
            ? `<button type="button" class="composer-quota-switch" data-quota-add-gpt>登录新账号</button>`
            : "");
        alertWrap.innerHTML = `<div class="composer-quota-banner" data-tone="${summary.tone}" role="status">
          <span class="codex-quota-dot" aria-hidden="true"></span>
          <span class="composer-quota-banner-text">${escapeHtml(label)}</span>
          ${switchBtn}
          <button type="button" class="composer-quota-action" data-quota-open>查看额度</button>
          <button type="button" class="composer-quota-dismiss" data-quota-dismiss="${escapeHtml(alertKey)}" aria-label="暂时收起提示">×</button>
        </div>`;
      }
    }
  }

  function updateHeaderCapsule() {
    renderHeaderAccountSwitch();
    const summary = currentQuotaSummary();
    renderQuotaSurfaces(summary);
    const quota = $("#headerQuotaButton"), context = $("#headerContextButton");
    if (!quota || !context) return;
    function paint(button, valueNode, percent, tone, description) {
      button.dataset.known = String(percent !== null);
      button.dataset.tone = percent === null ? "unknown" : tone;
      button.style.setProperty("--capacity-fill", `${percent ?? 0}%`);
      valueNode.textContent = percent === null ? "—" : `${percent}%`;
      button.setAttribute("aria-label", description); button.title = description;
    }
    paint(quota, $("#headerQuotaValue"), summary.remaining, summary.tone,
      summary.remaining === null ? "额度尚未读取或此账号暂不提供额度，点击查看用量" :
        `额度剩余 ${summary.remaining}%，优先显示 5 小时额度，无 5 小时窗口时显示周额度。${summary.windows.map(w => `${w.label}剩余 ${w.remaining}%`).join("，")}。点击查看详情`);
    const usage = headerContextUsage();
    paint(context, $("#headerContextValue"), usage?.percent ?? null, usage?.percent >= 95 ? "danger" : usage?.percent >= 80 ? "warning" : "normal",
      usage ? `上下文已用 ${usage.percent}%，${formatTokens(usage.used)} / ${formatTokens(usage.windowSize)} tokens，点击查看详情` : "尚未收到当前对话的上下文统计，点击查看详情");
    if (!$("#contextUsageSheet")?.hidden) renderContextDetails();
  }

  let contextUsageReturnFocus = null;
  function renderContextDetails() {
    const usage = headerContextUsage();
    $("#contextDetailPercent").textContent = usage ? `${usage.percent}%` : "—";
    $("#contextDetailTokens").textContent = usage ? `${formatTokens(usage.used)} / ${formatTokens(usage.windowSize)} tokens` : "尚未收到当前对话的上下文统计";
    $("#contextDetailNote").textContent = usage
      ? "按最近一轮输入量估算。压缩上下文或继续对话后，比例会更新；它不是整段对话的累计用量。"
      : state.activeId ? "等待模型返回上下文数据。读取不到时保留空值，不会显示成 0%。" : "开始对话并收到模型返回的统计后，这里会显示上下文占用。";
  }
  function openContextDetails() {
    setChatMoreMenu(false); contextUsageReturnFocus = document.activeElement;
    renderContextDetails(); $("#contextUsageSheet").hidden = false; $("#closeContextUsage").focus({ preventScroll: true });
  }
  function closeContextDetails() {
    $("#contextUsageSheet").hidden = true;
    if (contextUsageReturnFocus?.isConnected) contextUsageReturnFocus.focus({ preventScroll: true });
  }

  function updateQuotaStatus() {
    updateHeaderCapsule();
    const button = $("#quotaButton");
    const summary = currentQuotaSummary();
    const fiveHourLabel = $("#fiveHourQuotaLabel");
    const weeklyLabel = $("#weeklyQuotaLabel");
    if (summary.windows.length) {
      button.hidden = false;
      button.classList.toggle("pro-quota", summary.pro);
      const first = summary.windows[0];
      const second = summary.windows[1] || null;
      fiveHourLabel.hidden = false;
      fiveHourLabel.textContent = `${first.label}余 ${first.remaining}%`;
      weeklyLabel.hidden = !second;
      if (second) weeklyLabel.textContent = `${second.label}余 ${second.remaining}%`;
      button.setAttribute("aria-label", `查看 ${summary.providerLabel} 额度：${summary.windows.map((w) => `${w.label}剩余 ${w.remaining}%`).join("，")}`);
      return;
    }
    if (["antigravity", "antigravity2", "claude"].includes(state.codexProfile)) {
      button.hidden = false;
      button.classList.remove("pro-quota");
      fiveHourLabel.hidden = false;
      weeklyLabel.hidden = true;
      fiveHourLabel.textContent = isAntigravityProfile(state.codexProfile) ? "查看 Gemini 额度" : "查看 Claude 用量";
      button.setAttribute("aria-label", "查看当前账号额度");
      return;
    }
    button.hidden = true;
  }

  function usageCacheKey(profileId = state.codexProfile || "default") {
    return `witt_usage_cache_v1:${state.cacheScope || "device"}:${profileId}`;
  }

  function loadCachedUsage(profileId = state.codexProfile || "default") {
    try {
      const saved = JSON.parse(localStorage.getItem(usageCacheKey(profileId)) || "null");
      if (!saved || typeof saved !== "object") return null;
      const expectedProvider = profileProvider(profileId);
      const savedProvider = isAntigravityProfile(saved.provider) ? "gemini" : saved.provider === "claude" ? "claude" : "gpt";
      if (savedProvider !== expectedProvider) return null;
      return saved;
    } catch {
      return null;
    }
  }

  function saveCachedUsage(profileId, payload) {
    if (!payload || typeof payload !== "object") return;
    try { localStorage.setItem(usageCacheKey(profileId), JSON.stringify(payload)); } catch {}
  }

  function hydrateCachedUsage(profileId = state.codexProfile || "default") {
    if (state.usage) return false;
    const cached = loadCachedUsage(profileId);
    if (!cached) return false;
    state.usage = cached;
    state.usageStale = true;
    return true;
  }

  function refreshUsage() {
    if (state.usageLoading || typeof bridge()?.requestUsage !== "function") return;
    state.usageLoading = true;
    updateHeaderCapsule();
    bridge().requestUsage(state.activeId || "");
  }

  let initialConversationReady = false;

  function dismissBoot(immediate = false) {
    const boot = $("#bootScreen");
    if (!boot || boot.classList.contains("leaving") || boot.dataset.dismissPending) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const finalize = () => {
      if (!boot.isConnected || boot.classList.contains("leaving")) return;
      bridge()?.contentReady?.(document.documentElement.dataset.themeMode || "light");
      boot.classList.add("leaving");
      setTimeout(() => boot.remove(), 580);
    };
    if (!immediate && !reduced && !window.wittNativeLaunch && typeof window.__wittBootController?.requestDismiss === "function") {
      boot.dataset.dismissPending = "true";
      bridge()?.contentReady?.(document.documentElement.dataset.themeMode || "light");
      window.__wittBootController.requestDismiss(() => {
        delete boot.dataset.dismissPending;
        finalize();
      });
      return;
    }
    window.__wittBootController?.skip?.();
    finalize();
  }

  const VALID_PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
  function syncAllowedCodexProfiles(extraIds = []) {
    const merged = new Set(Array.isArray(state.allowedCodexProfiles) ? state.allowedCodexProfiles : []);
    for (const raw of extraIds || []) {
      const id = String(raw || "");
      if (VALID_PROFILE_ID.test(id)) merged.add(id);
    }
    state.allowedCodexProfiles = merged.size ? [...merged] : ["default"];
  }

  function applyPrincipalPolicy(principal = {}) {
    state.canInvite = Boolean(principal.admin) && principal.canInvite !== false;
    const inviteForm = $("#deviceAdmin .device-invite");
    if (inviteForm) inviteForm.style.setProperty("display", state.canInvite ? "" : "none", state.canInvite ? "" : "important");
    $("#createInviteButton").disabled = !state.canInvite;
    $("#latestInvite").hidden = !state.canInvite;
    const deviceHeading = $("#deviceAdmin header h3");
    if (deviceHeading) deviceHeading.textContent = state.canInvite ? "邀请新成员（创建独立账号）" : "已授权设备";
    const principalProfiles = Array.isArray(principal.codexProfiles)
      ? principal.codexProfiles.map(String).filter((id) => VALID_PROFILE_ID.test(id))
      : [];
    const knownDynamic = [
      ...(state.codexAccounts || []).map((a) => a.id),
      ...(state.capabilitiesByProfile ? Object.keys(state.capabilitiesByProfile) : []),
    ].filter((id) => VALID_PROFILE_ID.test(String(id || "")));
    const profiles = principal.admin
      ? [...new Set([...CODEX_PROFILE_IDS, ...principalProfiles, ...knownDynamic])]
      : principalProfiles.length
        ? [...new Set(principalProfiles)]
        : ["default"];
    state.allowedCodexProfiles = profiles.length ? profiles : ["default"];
    if (!state.allowedCodexProfiles.includes(state.codexProfile)) {
      if (principal.admin && VALID_PROFILE_ID.test(String(state.codexProfile || ""))) {
        state.allowedCodexProfiles.push(state.codexProfile);
      } else {
        state.codexProfile = state.allowedCodexProfiles[0];
        localStorage.setItem("wit_codex_profile", state.codexProfile);
      }
    }
    renderHeaderAccountSwitch();
    const xuanyuOnly = state.allowedCodexProfiles.length === 1 &&
      state.allowedCodexProfiles[0] === "xuanyu";
    const title = $("#drawerNewChat strong");
    const subtitle = $("#drawerNewChat small");
    if (title) title.textContent = xuanyuOnly ? "新建玄遇对话" : "新建对话";
    if (subtitle) subtitle.textContent =
      xuanyuOnly ? "使用玄遇专用 Codex 账号" : "开启一个独立上下文";
  }

  function selectAccountCapabilities() {
    if (!state.capabilitiesByProfile) return;
    const direct = state.capabilitiesByProfile[state.codexProfile];
    if (direct && (direct.models?.length || profileProvider(state.codexProfile) !== "gpt")) {
      state.capabilities = direct;
      return;
    }
    if (profileProvider(state.codexProfile) === "gpt" && state.capabilitiesByProfile.default?.models?.length) {
      state.capabilities = {
        ...state.capabilitiesByProfile.default,
        codexProfile: state.codexProfile,
      };
      return;
    }
    state.capabilities = direct || {
      codexProfile: state.codexProfile, models: [], skills: [], mcpServers: [], features: [],
      error: "这个账号的模型列表暂时不可用",
    };
  }

  function updateModelControls() {
    selectAccountCapabilities();
    $("#modelLabel").textContent = composerModelDisplayName(state.model);
    $("#modelButton")?.setAttribute("title", modelDisplayName(state.model));
    $("#modelButton").dataset.modelSource = modelSource({id:state.model || ""}).id;
    $(".model-spark").innerHTML = modelBrandIcon(state.model || (profileProvider(state.codexProfile) === "gemini" ? "gemini:" : profileProvider(state.codexProfile) === "claude" ? "claude:" : "gpt-6.1-sol"));
    $("#reasoningLabel").textContent = reasoningNames[state.reasoning] || "均衡";
    $("#modelButton").dataset.reasoning = state.reasoning || "medium";
    $("#accessLabel").textContent = accessNames[state.accessMode] || "完全访问";
    const currentProjectName = projectNameForConversation(state.active);
    const remoteActive = state.active?.remoteWorkspace?.state === "active";
    $("#projectLabel").textContent = remoteActive ? "远程协作空间" : (currentProjectName || "选择项目");
    const projectHint = $("#projectButtonHint");
    if (projectHint) {
      projectHint.textContent = remoteActive
        ? "远程协助中，已绑定独立临时空间"
        : (currentProjectName ? "切换或管理当前对话所属项目" : "归入或新建你的私人项目");
    }
    $("#moreProjectLabel").textContent = remoteActive ? "远程协作" : (currentProjectName || "无项目");
    renderComposerProjectStrip();
    document.querySelectorAll("[data-model]").forEach((button) =>
      button.classList.toggle("selected", button.dataset.model === state.draftModel));
    document.querySelectorAll("[data-access]").forEach((button) =>
      button.classList.toggle("selected", button.dataset.access === state.draftAccessMode));
    renderCapabilities();
    updateHeaderCapsule();
  }

  function accountPreference(id = state.codexProfile) {
    try { const v=JSON.parse(localStorage.getItem(`witt_account_settings:${state.cacheScope||"device"}:${id}`)||"null");return typeof v?.model==="string" && typeof v?.reasoning==="string" ? v : null; } catch { return null; }
  }
  function saveAccountPreference(id = state.codexProfile) {
    localStorage.setItem(`witt_account_settings:${state.cacheScope||"device"}:${id}`,JSON.stringify({model:state.model,reasoning:state.reasoning,accessMode:state.accessMode}));
  }
  function persistModelPreference() {
    saveAccountPreference();
    state.preferredModel = state.model;
    state.preferredReasoning = state.reasoning;
    state.preferredAccessMode = state.accessMode;
    localStorage.setItem("wit_model", state.model);
    localStorage.setItem("wit_reasoning", state.reasoning);
    localStorage.setItem("wit_access", state.accessMode);
    localStorage.setItem("wit_model_preference", state.model);
    localStorage.setItem("wit_reasoning_preference", state.reasoning);
    localStorage.setItem("wit_access_preference", state.accessMode);
  }

  function restorePreferredSettings(conversation) {
    if (!state.restorePreferredSettingsOnLaunch) return false;
    state.restorePreferredSettingsOnLaunch = false;
    if (!conversation || conversation.busy) return false;
    const preference=accountPreference(conversation.codexProfile);
    if(preference){state.preferredModel=preference.model;state.preferredReasoning=preference.reasoning;state.preferredAccessMode=preference.accessMode||state.preferredAccessMode;}
    const expected=profileProvider(conversation.codexProfile);
    const saved=state.preferredModel.startsWith("claude:") ? "claude" : state.preferredModel.startsWith("gemini:") ? "gemini" : "gpt";
    if(saved!==expected)return false;
    const changed = conversation.model !== state.preferredModel ||
      conversation.reasoning !== state.preferredReasoning ||
      conversation.accessMode !== state.preferredAccessMode;
    state.model = state.preferredModel;
    state.reasoning = state.preferredReasoning;
    state.accessMode = state.preferredAccessMode;
    state.draftModel = state.model;
    state.draftReasoning = state.reasoning;
    state.draftAccessMode = state.accessMode;
    if (changed && state.nativeInitialized && state.activeId) {
      if (state.supports21) {
        bridge()?.updateConversationSettings?.(state.activeId, state.model, state.reasoning, state.accessMode, state.codexProfile);
      } else {
        bridge()?.updateConversationSettings?.(state.activeId, state.model, state.reasoning);
      }
    }
    return changed;
  }

  function setInlineProjectFormOpen(open) {
    const form = $("#inlineProjectCreateForm");
    if (!form) return;
    form.hidden = !open;
    const toggle = $("#toggleCreateProjectBtn");
    if (toggle) toggle.textContent = open ? "收起新建" : "+ 新建项目";
    if (open) {
      $("#inlineProjectName")?.focus();
    } else {
      form.reset();
    }
  }

  function openProject(targetConversationId = null) {
    const targetId = targetConversationId || state.activeId;
    if (!targetId) {
      toast("请稍候，正在创建新对话");
      return;
    }
    const targetConv = targetId === state.activeId
      ? state.active
      : state.conversations.find((item) => item.id === targetId) || null;
    if (targetConv?.remoteWorkspace?.state === "active") {
      toast("远程协助会话暂不支持切换项目");
      return;
    }
    if ((targetId === state.activeId && state.busy) || targetConv?.busy) {
      toast("当前任务完成后再切换项目");
      return;
    }
    state.projectSheetTargetId = targetId;
    const titleEl = $("#projectSheetTitle");
    if (titleEl) {
      titleEl.textContent = targetId !== state.activeId && targetConv?.title
        ? `归入项目 · ${targetConv.title.slice(0, 14)}`
        : "选择项目";
    }
    if ($("#projectSearchInput")) $("#projectSearchInput").value = "";
    setInlineProjectFormOpen(false);
    renderProjectSheet();
    $("#projectSheet").classList.add("open");
    $("#projectSheet").setAttribute("aria-hidden", "false");
    loadProjects(true);
  }

  function closeProject() {
    state.projectSheetTargetId = null;
    setInlineProjectFormOpen(false);
    $("#projectSheet").classList.remove("open");
    $("#projectSheet").setAttribute("aria-hidden", "true");
  }

  function quotaWindowRow(label, percent, resetsAt, amount = null) {
    const hasPercent = Number.isFinite(percent);
    const date = resetsAt ? new Date(resetsAt) : null;
    const resetTime = date && Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", {
      month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
    }) : "";
    const value = hasPercent ? `${percent}%` : Number.isFinite(amount) ? amount : "—";
    return `<section class="quota-window">
      <div class="quota-line"><span>${label}</span><strong>${value}</strong></div>
      ${hasPercent ? `<progress aria-label="${label}剩余" max="100" value="${percent}"></progress>` : ""}
      ${resetTime ? `<div class="quota-caption">${escapeHtml(resetTime)} 重置</div>` : ""}
    </section>`;
  }

  function renderUsage() {
    const content = $("#usageContent");
    const payload = state.usage;
    if (!payload) {
      content.innerHTML = '<p class="quota-empty" role="status">正在读取额度…</p>';
      return;
    }
    const empty = '<p class="quota-empty">暂无周额度或五小时额度数据</p>';
    if (payload.provider) {
      const quota = payload.quota || {};
      const groups = (quota.available ? quota.groups || [] : []).map(group => ({
        ...group, buckets: (group.buckets || []).filter(b => !b.disabled && ["weekly", "5h"].includes(b.window)),
      })).filter(group => group.buckets.length);
      const family = /argon/i.test(state.model || "") ? "argon" : /^gemini:(claude|gpt)-/.test(state.model || "") ? "third-party" : "gemini";
      const selected = Math.max(0, groups.findIndex(group => group.family === family));
      content.innerHTML = groups.map((group, index) => {
        const rows = ["weekly", "5h"].flatMap(window => group.buckets.filter(b => b.window === window)
          .map(b => quotaWindowRow(window === "weekly" ? "周额度" : "五小时额度", b.remainingPercent, b.resetsAt, b.remainingAmount))).join("");
        return groups.length === 1 ? rows : `<details class="quota-pool" ${index === selected ? "open" : ""}><summary>${escapeHtml(group.name)}</summary>${rows}</details>`;
      }).join("") || (quota.message ? `<p class="quota-empty">${escapeHtml(quota.message)}</p>` : empty);
      return;
    }
    const rate = payload.rateLimits || {};
    const { weekly, fiveHour } = rateLimitWindows(rate);
    const rows = [];
    let low = false;
    for (const [label, item] of [["周额度", weekly], ["五小时额度", fiveHour]]) {
      if (!item) continue;
      const used = validCapacityPercent(item.usedPercent);
      const remaining = used === null ? null : 100 - used;
      if (remaining !== null && remaining <= 20) low = true;
      rows.push(quotaWindowRow(label, remaining, item.resetsAt * 1000));
    }
    const credits = rate.resetCredits;
    const reset = Number.isInteger(credits) && credits >= 0 ? `<div class="quota-credit">
      <span>重置机会</span><strong>${credits} 次</strong>
      ${credits > 0 ? '<button type="button" data-reset-rate-limit>重置额度</button>' : ""}
    </div>` : "";
    const switches = low ? (state.codexAccounts || [])
      .filter(a => a.authenticated && a.id !== state.codexProfile && profileProvider(a.id) === "gpt")
      .map(a => `<button type="button" data-quota-switch="${escapeHtml(a.id)}">切到 ${escapeHtml(a.label || a.id)}</button>`) : [];
    if (low && state.admin && !switches.length) switches.push('<button type="button" data-quota-add-gpt>登录新账号</button>');
    content.innerHTML = (rows.join("") || empty) + reset + (switches.length
      ? `<div class="quota-alternates"><span>当前额度不足</span>${switches.join("")}</div>` : "");
  }

  function openProfile() {
    closeDrawer();
    $("#profileSheet").classList.remove("aq-console-sheet");
    $("#profileSheet .sheet-head h2").textContent = `${profileProvider(state.codexProfile) === "gemini" ? "Gemini" : profileProvider(state.codexProfile) === "claude" ? "Claude" : "GPT"} 额度`;
    $("#profileSheet").classList.add("open");
    $("#profileSheet").setAttribute("aria-hidden", "false");
    renderUsage();
    refreshUsage();
  }

  function openAllAccountsQuota() {
    closeDrawer();
    if (window.WittQuotaConsole) {
      window.WittQuotaConsole.open({
        activeProfileFn: () => state.codexProfile,
        switchAccountFn: (id) => switchHarnessProfile(id),
      });
      return;
    }
    openProfile();
  }

  let adminDevices = [];
  let myDevices = [];
  let currentSyncCode = "";
  let pairJoinPending = false;
  let pairJoinTimeout = null;

  function syncApiEndpoint(kind, deviceId = "") {
    if (window.WittNative) {
      if (kind === "pair-code") return "chat/projects?view=pair-code";
      if (kind === "my-devices") return "chat/projects?view=my-devices";
      if (kind === "my-device-disable") return `chat/projects?view=my-device-disable&deviceId=${encodeURIComponent(deviceId)}`;
      if (kind === "my-device-note") return `chat/projects?view=my-device-note&deviceId=${encodeURIComponent(deviceId)}`;
    }
    if (kind === "pair-code") return "auth/pair-code";
    if (kind === "my-devices") return "auth/my-devices";
    if (kind === "my-device-disable") return `auth/my-devices/${encodeURIComponent(deviceId)}/disable`;
    if (kind === "my-device-note") return `auth/my-devices/${encodeURIComponent(deviceId)}/note`;
    return kind;
  }

  function updateSyncedDevicesSummary(count) {
    const el = $("#syncedDevicesSummary");
    if (!el) return;
    const n = Number(count || 0);
    el.textContent = n > 1 ? `已同步 ${n} 台设备 · 多端互通` : "Web 与手机互通 · 设备管理";
  }

  function renderMyDevices(devices = []) {
    myDevices = Array.isArray(devices) ? devices : [];
    updateSyncedDevicesSummary(myDevices.length);
    const list = $("#myDeviceList");
    if (!list) return;
    list.innerHTML = myDevices.length ? myDevices.map((device) => `
      <article class="device-row" data-my-device-id="${escapeHtml(device.id)}">
        <span>${/web/i.test(device.label || "") ? "⌘" : "⌁"}</span>
        <div class="device-info">
          <strong>${escapeHtml(device.label || "未命名设备")}${device.isCurrent ? '<span class="device-badge">本机</span>' : ""}</strong>
          <small>最近活跃：${formatDate(device.lastSeenAt || device.createdAt)}</small>
          <small class="device-note" ${device.note ? "" : "hidden"}>${escapeHtml(device.note || "")}</small>
        </div>
        <div class="device-actions">
          <button type="button" class="device-note-toggle" data-edit-my-device-note="${escapeHtml(device.id)}">${device.note ? "编辑备注" : "备注"}</button>
          ${device.isCurrent ? "" : `<button type="button" data-disable-my-device="${escapeHtml(device.id)}">下线</button>`}
        </div>
        <form class="device-note-editor" data-my-device-note-form="${escapeHtml(device.id)}" hidden>
          <label>设备备注（最多 200 字符）<textarea maxlength="200" rows="2" placeholder="例如：主力手机、办公室电脑" aria-label="设备备注">${escapeHtml(device.note || "")}</textarea></label>
          <div class="device-note-form-actions"><small class="device-note-hint" role="status"></small><button type="button" data-cancel-my-device-note="${escapeHtml(device.id)}">取消</button><button type="submit">保存备注</button></div>
        </form>
      </article>`).join("") : `<small>暂无已同步设备。</small>`;
  }

  function renderPermanentSyncCode(pair) {
    const box = $("#latestPairCode");
    if (!box) return;
    currentSyncCode = pair?.code || "";
    if (!currentSyncCode) {
      box.innerHTML = `<small>暂时无法读取固定同步码，请点击重试。</small>`;
      return;
    }
    const used = Number(pair?.useCount || 0);
    box.hidden = false;
    box.innerHTML = `<small>长期有效 · 可重复用于多台设备登录${used > 0 ? `（已同步绑定 ${used} 次）` : ""}</small><div class="pair-code-value-row"><code class="pair-code-value">${escapeHtml(currentSyncCode)}</code><button type="button" class="pair-copy-btn" data-copy-pair-code="${escapeHtml(currentSyncCode)}">复制</button></div><small>妥善保管即可；如需作废旧码，可点击下方「重置同步码」。</small>`;
  }

  async function refreshPermanentSyncCode(rotate = false) {
    if (!window.WittFeatures?.request) return null;
    const box = $("#latestPairCode");
    if (box && !currentSyncCode) box.innerHTML = `<small>正在读取固定同步码…</small>`;
    try {
      const data = rotate
        ? await window.WittFeatures.request(syncApiEndpoint("pair-code"), "POST", { rotate: true })
        : await window.WittFeatures.request(syncApiEndpoint("pair-code"), "GET");
      renderPermanentSyncCode(data.pair || {});
      return data.pair || null;
    } catch (error) {
      if (box) box.innerHTML = `<small>${escapeHtml(error.message || "暂时无法读取固定同步码")}</small>`;
      return null;
    }
  }

  async function refreshMyDevices() {
    if (!window.WittFeatures?.request) return;
    try {
      const payload = await window.WittFeatures.request(syncApiEndpoint("my-devices"), "GET");
      renderMyDevices(payload.devices || []);
    } catch {
      const list = $("#myDeviceList");
      if (list) list.innerHTML = `<small>暂时无法读取同步设备列表。</small>`;
    }
  }

  async function saveMyDeviceNote(form) {
    const id = form.dataset.myDeviceNoteForm;
    const input = form.querySelector("textarea");
    const buttons = [...form.querySelectorAll("button")];
    const hint = form.querySelector(".device-note-hint");
    if (form.dataset.saving === "true") return;
    form.dataset.saving = "true";
    buttons.forEach((button) => { button.disabled = true; });
    input.disabled = true;
    hint.textContent = "正在保存…";
    try {
      const payload = await window.WittFeatures.request(syncApiEndpoint("my-device-note", id), "PATCH", { note: input.value });
      const device = payload.device;
      myDevices = myDevices.map((item) => item.id === id ? { ...item, ...device } : item);
      renderMyDevices(myDevices);
      toast(device.note ? "备注已保存" : "备注已清空");
    } catch (error) {
      hint.textContent = error.message || "保存失败，请重试";
    } finally {
      form.dataset.saving = "false";
      buttons.forEach((button) => { button.disabled = false; });
      input.disabled = false;
    }
  }

  function renderAdminDevices(devices = []) {
    adminDevices = devices.filter((device) => !device.hiddenFromList);
    $("#deviceList").innerHTML = adminDevices.length ? adminDevices.map((device) => `
      <article class="device-row" data-device-id="${escapeHtml(device.id)}"><span>⌁</span><div class="device-info"><strong>${escapeHtml(device.label || "未命名设备")}</strong><small>${device.disabled ? "已停止访问" : `最近活跃：${formatDate(device.lastSeenAt || device.createdAt)}`}</small><small class="device-note" ${device.note ? "" : "hidden"}>${escapeHtml(device.note || "")}</small></div><div class="device-actions"><button type="button" class="device-note-toggle" data-edit-device-note="${escapeHtml(device.id)}">${device.note ? "编辑备注" : "备注"}</button>${device.disabled ? `<button type="button" data-restore-device="${escapeHtml(device.id)}">恢复访问</button>` : `<button type="button" data-disable-device="${escapeHtml(device.id)}">停止</button>`}</div><form class="device-note-editor" data-device-note-form="${escapeHtml(device.id)}" hidden><label>设备备注（最多 200 字符）<textarea maxlength="200" rows="3" placeholder="例如：我的手机、家里的平板" aria-label="设备备注">${escapeHtml(device.note || "")}</textarea></label><div class="device-note-form-actions"><small class="device-note-hint" role="status"></small><button type="button" data-cancel-device-note="${escapeHtml(device.id)}">取消</button><button type="submit">保存备注</button></div></form></article>`).join("")
      : `<small>还没有已激活的设备。</small>`;
  }

  async function saveDeviceNote(form) {
    const id = form.dataset.deviceNoteForm;
    const input = form.querySelector("textarea");
    const buttons = [...form.querySelectorAll("button")];
    const hint = form.querySelector(".device-note-hint");
    if (form.dataset.saving === "true") return;
    form.dataset.saving = "true";
    buttons.forEach(button => { button.disabled = true; });
    input.disabled = true;
    hint.textContent = "正在保存…";
    try {
      if (!window.WittFeatures?.request) throw new Error("页面尚未就绪，请刷新后重试");
      const endpoint = window.WittNative
        ? `chat/projects?view=device-note&deviceId=${encodeURIComponent(id)}`
        : `admin/devices/${encodeURIComponent(id)}/note`;
      const payload = await window.WittFeatures.request(endpoint, "PATCH", { note: input.value });
      const device = payload.device;
      const row = form.closest(".device-row");
      const note = row.querySelector(".device-note");
      note.textContent = device.note || "";
      note.hidden = !device.note;
      row.querySelector("[data-edit-device-note]").textContent = device.note ? "编辑备注" : "备注";
      adminDevices = adminDevices.map(item => item.id === id ? { ...item, ...device } : item);
      input.value = device.note || "";
      form.hidden = true;
      hint.textContent = "";
      toast(device.note ? "备注已保存" : "备注已清空");
    } catch (error) {
      hint.textContent = error.message || "保存失败，请重试";
    } finally {
      form.dataset.saving = "false";
      buttons.forEach(button => { button.disabled = false; });
      input.disabled = false;
    }
  }

  function closeProfile() {
    $("#profileSheet").classList.remove("open");
    $("#profileSheet").setAttribute("aria-hidden", "true");
  }

  function syncLocalSshPanels() {
    const connected = Boolean(state.localSsh.connected);
    const hasProfiles = state.localSshProfiles.length > 0;
    const sftpOpen = connected && state.localSftpOpen;
    $("#localSshLibrary").hidden = connected || state.localSshAdding || state.localSshLost;
    $("#localSshConnectForm").hidden = connected || !state.localSshAdding || state.localSshLost;
    $("#localTerminal").hidden = sftpOpen || (!connected && !state.localSshLost);
    $("#localSftp").hidden = !sftpOpen;
    $("#cancelLocalSshProfile").hidden = !hasProfiles;
    $("#disconnectLocalSsh").hidden = !connected;
  }

  function setLocalSshAdding(adding) {
    state.localSshAdding = Boolean(adding) || state.localSshProfiles.length === 0;
    syncLocalSshPanels();
  }

  function renderLocalSshProfiles(payload = {}) {
    state.localSshProfiles = Array.isArray(payload.profiles) ? payload.profiles : [];
    if (!state.localSshProfiles.length && !state.localSsh.connected) state.localSshAdding = true;
    const activeId = state.localSsh.profileId || "";
    $("#localSshProfiles").innerHTML = state.localSshProfiles.length
      ? state.localSshProfiles.map((profile) => {
          const connecting = Boolean(state.localSsh.connecting) && profile.id === activeId;
          const label = profile.label || profile.host || "服务器";
          const mark = label.trim().slice(0, 2).toUpperCase();
          return `<article class="local-ssh-profile${connecting ? " connecting" : ""}">
            <button class="local-ssh-profile-connect" type="button" data-connect-ssh-profile="${escapeHtml(profile.id)}">
              <i class="local-ssh-profile-mark">${escapeHtml(mark)}</i>
              <span class="local-ssh-profile-copy"><strong>${escapeHtml(label)}</strong><small>${escapeHtml(profile.username || "root")}@${escapeHtml(profile.host)}:${Number(profile.port || 22)}</small></span>
              <em class="local-ssh-profile-state">${connecting ? "连接中" : "连接"}</em>
            </button>
            <button class="local-ssh-profile-delete" type="button" data-delete-ssh-profile="${escapeHtml(profile.id)}" aria-label="删除 ${escapeHtml(label)}">×</button>
          </article>`;
        }).join("")
      : `<p class="local-ssh-empty">添加第一台服务器，连接成功后即可一触登录。</p>`;
    syncLocalSshPanels();
  }

  function localSftpChild(directory, name) {
    const base = directory === "/" ? "" : String(directory || ".").replace(/\/$/, "");
    return `${base}/${name}`;
  }

  function localSftpParent(path) {
    const normalized = String(path || "/").replace(/\/+$/, "") || "/";
    if (normalized === "/") return "/";
    const slash = normalized.lastIndexOf("/");
    return slash <= 0 ? "/" : normalized.slice(0, slash);
  }

  function renderLocalSftp(payload = {}) {
    const path = payload.path || state.localSftpPath || ".";
    const entries = Array.isArray(payload.entries) ? payload.entries : [];
    state.localSftpPath = path;
    $("#localSftpPath").textContent = path;
    $("#localSftpParent").disabled = path === "/";
    $("#localSftpList").innerHTML = entries.length ? entries.map((entry) => {
      const child = localSftpChild(path, entry.name);
      const details = entry.directory ? "文件夹" : `${formatBytes(entry.size)} · ${formatDate(entry.modifiedAt)}`;
      return `<article class="local-sftp-entry">
        <button class="local-sftp-open" type="button" data-sftp-${entry.directory ? "directory" : "file"}="${escapeHtml(child)}">
          <i>${entry.directory ? "▰" : "▤"}</i><span><strong>${escapeHtml(entry.name)}</strong><small>${escapeHtml(details)}</small></span>
        </button>
        ${entry.directory ? "" : `<button class="local-sftp-download" type="button" data-sftp-download="${escapeHtml(child)}" data-sftp-name="${escapeHtml(entry.name)}">下载</button>`}
      </article>`;
    }).join("") : `<p>这个目录是空的。</p>`;
  }

  function openLocalSftp(path = state.localSftpPath || ".") {
    if (!state.localSsh.connected) return;
    hideLocalTerminalContext(true);
    state.localSftpOpen = true;
    syncLocalSshPanels();
    $("#localSftpList").innerHTML = "<p>正在读取远程文件…</p>";
    bridge()?.requestLocalSftp?.(path);
  }

  function closeLocalSftp() {
    state.localSftpOpen = false;
    syncLocalSshPanels();
    requestAnimationFrame(() => {
      fitLocalTerminal();
      localTerminal?.focus();
    });
  }

  function syncLocalSshViewport() {
    const sheet = $("#localSshSheet");
    if (!sheet.classList.contains("open")) return;
    const viewport = window.visualViewport;
    const visibleHeight = Math.round(viewport?.height || window.innerHeight);
    const offsetTop = Math.round(viewport?.offsetTop || 0);
    if (!localSshViewportBaseline) localSshViewportBaseline = window.innerHeight;
    const overlayInset = Math.max(0, Math.round(window.innerHeight - visibleHeight - offsetTop));
    const resizedInset = Math.max(0, localSshViewportBaseline - window.innerHeight);
    const keyboardOpen = Math.max(overlayInset, resizedInset) > 72;
    sheet.style.setProperty("--local-visible-height", `${visibleHeight}px`);
    sheet.style.setProperty("--local-viewport-top", `${offsetTop}px`);
    sheet.classList.toggle("keyboard-open", keyboardOpen);
    fitLocalTerminal();
  }

  function renderLocalSsh(payload = state.localSsh) {
    state.localSsh = { ...state.localSsh, ...payload };
    const connected = Boolean(state.localSsh.connected);
    const connecting = Boolean(state.localSsh.connecting);
    if (connected) state.localSshLost = false;
    if (!connected) state.localSftpOpen = false;
    $("#localSshConnectButton").disabled = connecting;
    $("#localSshConnectButton span").textContent = connecting ? "正在连接" : "保存并连接";
    $("#localSshDrawerStatus").textContent = connected
      ? `${state.localSsh.username || "root"}@${state.localSsh.host}` : "本地终端";
    $("#localTerminalTarget").textContent = connected
      ? `${state.localSsh.username || "root"}@${state.localSsh.host}` : "服务器";
    syncLocalSshPanels();
    if (connected) {
      requestAnimationFrame(() => {
        ensureLocalTerminal();
        fitLocalTerminal();
        localTerminal?.focus();
      });
    }
    requestAnimationFrame(syncLocalSshViewport);
  }

  function setLocalTerminalControl(armed) {
    localTerminalControlArmed = Boolean(armed);
    $("#localTerminalControl")?.classList.toggle("active", localTerminalControlArmed);
    $("#localTerminalControl")?.setAttribute("aria-pressed", String(localTerminalControlArmed));
  }

  function sendLocalTerminalInput(data) {
    if (!data) return;
    if (state.localSshLost) return;
    let input = data;
    if (localTerminalControlArmed && data.length === 1) {
      const code = data.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) input = String.fromCharCode(code - 64);
      setLocalTerminalControl(false);
    }
    bridge()?.sendLocalSshInput?.(input);
  }

  function fitLocalTerminal() {
    if (!localTerminal || !localTerminalFit || $("#localTerminal").hidden) return;
    clearTimeout(localTerminalResizeTimer);
    localTerminalResizeTimer = setTimeout(() => {
      try {
        localTerminalFit.fit();
        bridge()?.resizeLocalSsh?.(localTerminal.cols, localTerminal.rows);
      } catch (_error) {}
    }, 40);
  }

  function hideLocalTerminalContext(clearSelection = false) {
    const menu = $("#localTerminalContext");
    if (menu) menu.hidden = true;
    if (clearSelection) localTerminal?.clearSelection();
  }

  function localTerminalCellAt(clientX, clientY) {
    if (!localTerminal) return null;
    const screen = $("#localTerminalOutput .xterm-screen");
    const rect = screen?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return null;
    const pointX = Number.isFinite(Number(clientX)) ? Number(clientX) : rect.left + rect.width / 2;
    const pointY = Number.isFinite(Number(clientY)) ? Number(clientY) : rect.top + rect.height / 2;
    const column = Math.max(0, Math.min(localTerminal.cols - 1,
      Math.floor(((pointX - rect.left) / rect.width) * localTerminal.cols)));
    const viewportRow = Math.max(0, Math.min(localTerminal.rows - 1,
      Math.floor(((pointY - rect.top) / rect.height) * localTerminal.rows)));
    const viewportY = Number(localTerminal.buffer.active.viewportY) || 0;
    return { column: Math.trunc(column), row: Math.trunc(viewportY + viewportRow) };
  }

  function localTerminalAdjacentCell(position, direction) {
    if (!localTerminal) return null;
    const buffer = localTerminal.buffer.active;
    if (direction < 0) {
      if (position.column > 0) return { row: position.row, column: position.column - 1 };
      if (position.row > 0 && buffer.getLine(position.row)?.isWrapped) {
        return { row: position.row - 1, column: localTerminal.cols - 1 };
      }
      return null;
    }
    if (position.column < localTerminal.cols - 1) {
      return { row: position.row, column: position.column + 1 };
    }
    if (position.row + 1 < buffer.length && buffer.getLine(position.row + 1)?.isWrapped) {
      return { row: position.row + 1, column: 0 };
    }
    return null;
  }

  function localTerminalCellText(position) {
    return localTerminal?.buffer.active.getLine(position.row)
      ?.getCell(position.column)?.getChars() || " ";
  }

  function selectLocalTerminalWordAt(clientX, clientY) {
    const touched = localTerminalCellAt(clientX, clientY);
    if (!touched || !localTerminal) return false;
    if (/\s/.test(localTerminalCellText(touched))) {
      localTerminal.select(touched.column, touched.row, 1);
      return true;
    }
    let start = touched;
    let end = touched;
    for (let previous = localTerminalAdjacentCell(start, -1);
      previous && !/\s/.test(localTerminalCellText(previous));
      previous = localTerminalAdjacentCell(start, -1)) start = previous;
    for (let next = localTerminalAdjacentCell(end, 1);
      next && !/\s/.test(localTerminalCellText(next));
      next = localTerminalAdjacentCell(end, 1)) end = next;
    const length = ((end.row - start.row) * localTerminal.cols) + end.column - start.column + 1;
    localTerminal.select(Math.trunc(start.column), Math.trunc(start.row),
      Math.max(1, Math.trunc(length)));
    return true;
  }

  function showLocalTerminalContext(clientX, clientY) {
    const menu = $("#localTerminalContext");
    if (!menu) return;
    if (menu.parentElement !== document.body) document.body.appendChild(menu);
    menu.hidden = false;
    const viewport = window.visualViewport;
    const bounds = {
      left: viewport?.offsetLeft || 0,
      top: viewport?.offsetTop || 0,
      width: viewport?.width || window.innerWidth,
      height: viewport?.height || window.innerHeight,
    };
    const anchorX = Number.isFinite(Number(clientX)) ? Number(clientX) : bounds.left + bounds.width / 2;
    const anchorY = Number.isFinite(Number(clientY)) ? Number(clientY) : bounds.top + bounds.height / 2;
    const terminalTop = $("#localTerminalOutput")?.getBoundingClientRect().top;
    const safeTop = Math.max(bounds.top + 8,
      Number.isFinite(terminalTop) ? terminalTop + 8 : bounds.top + 8);
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const left = Math.max(bounds.left + 8,
      Math.min(anchorX - width / 2, bounds.left + bounds.width - width - 8));
    let top = anchorY - height - 14;
    if (top < safeTop) top = anchorY + 14;
    top = Math.max(safeTop,
      Math.min(top, bounds.top + bounds.height - height - 8));
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  async function copyLocalTerminalSelection() {
    const text = localTerminal?.getSelection() || "";
    if (!text) {
      toast("请先长按选择终端内容");
      return false;
    }
    try {
      await navigator.clipboard.writeText(text);
      toast("已复制选中内容");
      return true;
    } catch (_error) {
      toast("复制失败，请重试");
      return false;
    }
  }

  async function pasteLocalTerminalClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        toast("剪贴板里没有文字");
        return false;
      }
      localTerminal?.paste(text);
      return true;
    } catch (_error) {
      toast("无法读取剪贴板，请检查系统权限");
      return false;
    }
  }

  function installLocalTerminalContextMenu() {
    const output = $("#localTerminalOutput");
    if (!output || output.dataset.contextMenuReady === "true") return;
    output.dataset.contextMenuReady = "true";
    const cancelLongPress = () => {
      clearTimeout(localTerminalLongPressTimer);
      localTerminalLongPressTimer = null;
    };
    output.addEventListener("touchstart", (event) => {
      if (event.touches.length !== 1) {
        cancelLongPress();
        return;
      }
      const touch = event.touches[0];
      hideLocalTerminalContext();
      localTerminalTouchState = {
        x: touch.clientX,
        y: touch.clientY,
        longPressed: false,
      };
      cancelLongPress();
      localTerminalLongPressTimer = setTimeout(() => {
        if (!localTerminalTouchState) return;
        localTerminalTouchState.longPressed = selectLocalTerminalWordAt(
          localTerminalTouchState.x, localTerminalTouchState.y);
        if (!localTerminalTouchState.longPressed) return;
        localTerminalSuppressLinkUntil = Date.now() + 900;
        navigator.vibrate?.(12);
        showLocalTerminalContext(localTerminalTouchState.x, localTerminalTouchState.y);
      }, 520);
    }, { capture: true, passive: true });
    output.addEventListener("touchmove", (event) => {
      if (!localTerminalTouchState || event.touches.length !== 1) return;
      const touch = event.touches[0];
      const distance = Math.hypot(
        touch.clientX - localTerminalTouchState.x,
        touch.clientY - localTerminalTouchState.y,
      );
      if (distance > 9 && !localTerminalTouchState.longPressed) cancelLongPress();
      if (localTerminalTouchState.longPressed) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, { capture: true, passive: false });
    const finishTouch = (event) => {
      cancelLongPress();
      if (localTerminalTouchState?.longPressed) {
        event.preventDefault();
        event.stopPropagation();
        localTerminalSuppressLinkUntil = Date.now() + 900;
      }
      localTerminalTouchState = null;
    };
    output.addEventListener("touchend", finishTouch, { capture: true, passive: false });
    output.addEventListener("touchcancel", finishTouch, { capture: true, passive: false });
    output.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!localTerminal?.hasSelection()) selectLocalTerminalWordAt(event.clientX, event.clientY);
      showLocalTerminalContext(event.clientX, event.clientY);
    }, true);
    output.addEventListener("click", (event) => {
      if (Date.now() < localTerminalSuppressLinkUntil) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
  }

  function openLocalTerminalLink(_event, uri) {
    if (Date.now() < localTerminalSuppressLinkUntil || !/^https?:\/\//i.test(uri)) return;
    hideLocalTerminalContext(true);
    window.location.href = uri;
  }

  async function handleLocalTerminalContextAction(action) {
    if (action === "select-all") {
      localTerminal?.selectAll();
      return;
    }
    if (action === "copy") await copyLocalTerminalSelection();
    if (action === "paste") await pasteLocalTerminalClipboard();
    hideLocalTerminalContext();
    if (action === "paste") localTerminal?.focus();
  }

  function ensureLocalTerminal() {
    if (localTerminal) return localTerminal;
    if (typeof window.Terminal !== "function" || !window.FitAddon?.FitAddon ||
        !window.WebLinksAddon?.WebLinksAddon) {
      toast("终端组件加载失败，请重新打开");
      return null;
    }
    localTerminal = new window.Terminal({
      cursorBlink: true,
      cursorStyle: "bar",
      cursorWidth: 2,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 7,
      lineHeight: 1.22,
      letterSpacing: 0,
      scrollback: 6000,
      allowTransparency: true,
      theme: {
        background: "#e5eaed",
        foreground: "#292d3d",
        cursor: "#303444",
        cursorAccent: "#e5eaed",
        selectionBackground: "#9eb6c099",
        black: "#252936",
        red: "#a84f59",
        green: "#36735d",
        yellow: "#8a6e2f",
        blue: "#365e8a",
        magenta: "#76518c",
        cyan: "#2f7077",
        white: "#d5dbdf",
        brightBlack: "#68737c",
        brightRed: "#b76069",
        brightGreen: "#43866e",
        brightYellow: "#9b7e3a",
        brightBlue: "#46709d",
        brightMagenta: "#89649d",
        brightCyan: "#3f8289",
        brightWhite: "#f5f7f8",
      },
    });
    localTerminalFit = new window.FitAddon.FitAddon();
    localTerminal.loadAddon(localTerminalFit);
    localTerminal.loadAddon(new window.WebLinksAddon.WebLinksAddon(openLocalTerminalLink));
    localTerminal.open($("#localTerminalOutput"));
    installLocalTerminalContextMenu();
    localTerminal.onData(sendLocalTerminalInput);
    if (typeof ResizeObserver === "function") {
      localTerminalResizeObserver = new ResizeObserver(fitLocalTerminal);
      localTerminalResizeObserver.observe($("#localTerminalOutput"));
    }
    return localTerminal;
  }

  async function openLocalSsh() {
    closeDrawer();
    if (versionLessThan(state.nativeVersion, "2.2.16")) {
      toast("请先更新 Witt 后使用本地终端");
      bridge()?.checkForUpdates?.();
      return;
    }
    try { await window.WittModules?.terminal(); } catch { toast("终端组件加载失败，请重试"); return; }
    $("#localSshSheet").classList.add("open");
    $("#localSshSheet").setAttribute("aria-hidden", "false");
    localSshViewportBaseline = window.innerHeight;
    bridge()?.requestLocalSshStatus?.();
    bridge()?.requestLocalSshProfiles?.();
    requestAnimationFrame(syncLocalSshViewport);
  }

  function closeLocalSsh() {
    hideLocalTerminalContext(true);
    $("#localSshSheet").classList.remove("open");
    $("#localSshSheet").classList.remove("keyboard-open");
    $("#localSshSheet").style.removeProperty("--local-visible-height");
    $("#localSshSheet").style.removeProperty("--local-viewport-top");
    $("#localSshSheet").setAttribute("aria-hidden", "true");
    localSshViewportBaseline = 0;
  }

  function appendLocalTerminal(text) {
    if (window.Terminal) { ensureLocalTerminal()?.write(String(text || "")); return; }
    terminalBuffer = (terminalBuffer + String(text || "")).slice(-1024 * 1024);
    if (!terminalLoad && window.WittModules) {
      terminalLoad = window.WittModules.terminal().then(() => {
        ensureLocalTerminal()?.write(terminalBuffer); terminalBuffer = "";
      }).catch(() => toast("终端组件加载失败，请重新打开服务器")).finally(() => { terminalLoad = null; });
    }
  }

  function openAdminSettings() {
    if (!state.authenticated) return;
    closeDrawer();
    $("#adminSettingsSheet").classList.add("open");
    $("#adminSettingsSheet").setAttribute("aria-hidden", "false");
    const adminSection = $("#deviceAdmin");
    if (adminSection) adminSection.hidden = !state.admin;
    refreshPermanentSyncCode(false);
    refreshMyDevices();
    if (state.admin) bridge()?.requestAdminDevices?.();
  }

  function closeAdminSettings() {
    $("#adminSettingsSheet").classList.remove("open");
    $("#adminSettingsSheet").setAttribute("aria-hidden", "true");
  }

  function codexAccountLabel(profileId) {
    return state.codexAccounts.find((account) => account.id === profileId)?.label || profileId || "子账号";
  }

  function codexAccountAvatar(profileId) {
    if (profileId === "default") return "W";
    if (profileId === "xuanyu") return "玄";
    const number = String(profileId || "").match(/\d+$/)?.[0];
    return number || "·";
  }

  const providerIcons = {
    "openai": "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path fill=\"currentColor\" d=\"M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z\"/></svg>",
    "claude": "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path fill=\"currentColor\" d=\"m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z\"/></svg>",
    "gemini": "<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path fill=\"url(#witt-gemini-official)\" d=\"M12 0C12 6.627 17.373 12 24 12C17.373 12 12 17.373 12 24C12 17.373 6.627 12 0 12C6.627 12 12 6.627 12 0Z\"/></svg>",
  };
  const profileProvider = (id) => id === "claude" ? "claude" : isAntigravityProfile(id) ? "gemini" : "gpt";
  function renderCodexAccounts(accounts = []) {
    state.codexAccounts = accounts;
    if (state.admin) {
      syncAllowedCodexProfiles(accounts.map((a) => a.id));
    }
    renderHeaderAccountSwitch();
    renderQuotaSurfaces(currentQuotaSummary());
    const category = account => account.provider === "claude" ? "claude" : isAntigravityProfile(account.provider) ? "gemini" : "gpt";
    const groups = state.admin ? ["gpt","claude","gemini"] : ["gpt", ...(state.allowedCodexProfiles.some(id => isAntigravityProfile(id)) ? ["gemini"] : [])];
    if(!groups.includes(state.accountCategory)) state.accountCategory="gpt";
    const names={gpt:"GPT",claude:"Claude",gemini:"Gemini"};
    const icon = name => providerIcons[name === "gpt" ? "openai" : name];
    const gptAccounts = accounts.filter(account => category(account) === "gpt");
    const gptLogin = state.admin
      ? `<button type="button" class="login" data-login-codex-new>+ 新登录</button>`
      : "";
    const gptWarning = state.accountCategory === "gpt" && gptAccounts.some(account => account.readError)
      ? '<p class="account-provider-empty" role="status">部分账号授权已失效或暂时不可用，可通过“重新登录”重新连接，或删除后登录新账号；其他账号可正常使用。</p>' : "";
    const cards = accounts.filter(account => category(account) === state.accountCategory &&
      (state.accountCategory !== "gpt" || account.authenticated || account.id === "default" || account.readError)).map(account => {
      const kind=category(account),signedIn=Boolean(account.authenticated);
      const isActiveSeat = state.codexProfile === account.id;
      const detail=account.readError || (signedIn ? `${account.account?.email||"已登录"}${account.account?.planType ? ` · ${account.account.planType}` : ""}`
        : kind === "gemini" ? "通过官方 Antigravity CLI 登录" : kind === "claude" ? "通过官方 Claude Code 登录" : "尚未登录");
      const canLogin = kind === "gpt"
        ? state.admin
        : (account.id !== "default" && (state.admin || (isAntigravityProfile(account.provider) && state.allowedCodexProfiles.includes(account.id))));
      const canDelete = kind === "gpt" && account.id !== "default" && (account.deletable !== false) && state.admin;
      const loginAttr=kind === "gpt" ? `data-login-codex="${escapeHtml(account.id)}"` : `data-login-provider="${escapeHtml(account.provider)}"`;
      const qs = account.quotaSummary;
      let quotaStrip = "";
      if (kind === "gemini" && signedIn && qs) {
        if (qs.errorCode === "region_ineligible") {
          quotaStrip = `<div class="account-quota-strip"><span class="account-quota-pill danger">地区暂不支持 · 请更换账号</span></div>`;
        } else if (qs.available) {
          const pills = [];
          const toneOf = (v) => v <= 10 ? "danger" : v <= 25 ? "warn" : "ok";
          if (typeof qs.fiveHour === "number") pills.push(`<span class="account-quota-pill ${toneOf(qs.fiveHour)}">5h 余 ${qs.fiveHour}%</span>`);
          if (typeof qs.weekly === "number") pills.push(`<span class="account-quota-pill ${toneOf(qs.weekly)}">周 余 ${qs.weekly}%</span>`);
          if (pills.length) quotaStrip = `<div class="account-quota-strip">${pills.join("")}</div>`;
        }
      }
      const actions=`${signedIn ? `<button class="new-chat${isActiveSeat ? " active-seat" : ""}" data-new-codex-chat="${escapeHtml(account.id)}">${isActiveSeat ? "当前使用中" : "使用此账号"}</button>` : ""}
        ${canLogin ? `<button class="${signedIn ? "relogin":"login"}" ${loginAttr}>${signedIn ? (kind === "gpt" ? "重新登录" : kind === "gemini" ? "更换账号" : "管理登录") : "登录账号"}</button>` : ""}
        ${canDelete ? `<button type="button" class="danger" data-delete-codex="${escapeHtml(account.id)}">删除账号</button>` : ""}`;
      return `<article class="codex-account-card provider-account-card ${account.id === "default" ? "primary":"additional"}" data-account-provider="${kind}">
        <span class="codex-account-avatar provider-icon ${kind}">${icon(kind)}</span>
        <div class="codex-account-identity"><strong>${escapeHtml(account.label||account.id)}</strong><small>${escapeHtml(detail)}</small>${quotaStrip}</div>
        <div class="codex-account-actions">${actions}</div></article>`;
    }).join("");
    $("#codexAccountList").innerHTML=`<div class="account-provider-tabs" role="tablist" aria-label="账号类型">${groups.map(kind=>`<button type="button" role="tab" aria-selected="${state.accountCategory===kind}" aria-controls="accountProviderPanel" data-account-category="${kind}" class="${state.accountCategory===kind ? "selected":""}"><span class="provider-icon ${kind}">${icon(kind)}</span><b>${names[kind]}</b><small>${accounts.filter(a=>category(a)===kind && (kind!=="gpt" || a.authenticated || a.id==="default")).length}</small></button>`).join("")}</div>
      <section class="account-provider-panel" id="accountProviderPanel" role="tabpanel" aria-label="${names[state.accountCategory]} 账号"><div class="account-provider-heading"><strong>${names[state.accountCategory]} 账号</strong><span>${state.accountCategory === "gpt" ? "Codex CLI" : state.accountCategory === "claude" ? "Claude Code" : "Antigravity CLI"}</span>${state.accountCategory === "gpt" ? gptLogin : ""}</div>${gptWarning}${cards||'<p class="account-provider-empty">暂时无法读取账号信息，请稍后重新打开。</p>'}</section>`;
  }

  function setCodexLoginFlow(open) {
    const active = Boolean(open);
    $("#codexAccountList").hidden = active;
    $("#codexAccountSheet .codex-account-intro").hidden = active;
    $("#codexLoginFlow").hidden = !active;
    if (active) requestAnimationFrame(() => $("#codexLoginFlow").scrollIntoView({ block: "start" }));
  }

  function openCodexAccounts() {
    if (!state.admin && !state.allowedCodexProfiles.length) return;
    closeDrawer();
    $("#codexAccountSheet").classList.add("open");
    $("#codexAccountSheet").setAttribute("aria-hidden", "false");
    setCodexLoginFlow(Boolean(state.codexLoginTimer));
    bridge()?.requestCodexAccounts?.();
  }

  function stopCodexLoginPolling() {
    if (state.codexLoginTimer) clearInterval(state.codexLoginTimer);
    state.codexLoginTimer = null;
  }

  function closeCodexAccounts() {
    $("#codexAccountSheet").classList.remove("open");
    $("#codexAccountSheet").setAttribute("aria-hidden", "true");
  }

  function codexLoginAction(action, profileId = state.codexLoginProfile) {
    const validId = typeof profileId === "string" && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(profileId);
    const profile = validId ? profileId : "xuanyu";
    const modernMethods = {
      start: "startCodexLogin",
      status: "requestCodexLoginStatus",
      cancel: "cancelCodexLogin",
    };
    const legacyMethods = {
      start: "startXuanyuCodexLogin",
      status: "requestXuanyuCodexLoginStatus",
      cancel: "cancelXuanyuCodexLogin",
    };
    const currentBridge = bridge();
    if (versionLessThan(state.nativeVersion, "2.2.19")) {
      if (profile !== "xuanyu") {
        toast("请先更新 Witt 后登录更多账号");
        currentBridge?.checkForUpdates?.();
        return false;
      }
      currentBridge?.[legacyMethods[action]]?.();
      return true;
    }
    currentBridge?.[modernMethods[action]]?.(profile);
    return true;
  }

  function startNewGptAccountLogin() {
    if (!state.admin) {
      toast("仅管理员可新增 GPT 账号");
      return;
    }
    state.accountCategory = "gpt";
    openCodexAccounts();
    state.codexLoginProfile = "";
    $("#codexLoginKicker").textContent = "新增 GPT 账号登录";
    $("#codexDeviceCode").textContent = "";
    $("#codexLoginHint").textContent = "正在创建新账号安全登录流程…";
    setCodexLoginFlow(true);
    if (typeof bridge()?.startNewCodexLogin === "function") {
      bridge().startNewCodexLogin();
    } else {
      setCodexLoginFlow(false);
      toast("当前客户端暂不支持新增账号，请刷新页面后重试");
    }
  }

  function pollCodexLogin() {
    codexLoginAction("status");
  }

  function startCodexLoginPolling() {
    stopCodexLoginPolling();
    state.codexLoginTimer = setInterval(pollCodexLogin, 2200);
  }

  function openQuotaResetConfirm() {
    $("#quotaConfirm").classList.add("open");
    $("#quotaConfirm").setAttribute("aria-hidden", "false");
  }

  function closeQuotaResetConfirm() {
    $("#quotaConfirm").classList.remove("open");
    $("#quotaConfirm").setAttribute("aria-hidden", "true");
  }

  function consumeQuotaReset() {
    closeQuotaResetConfirm();
    if (typeof bridge()?.consumeRateLimitReset !== "function") {
      toast("请先更新 Witt 后再使用重置额度");
      bridge()?.checkForUpdates?.();
      return;
    }
    bridge().consumeRateLimitReset(state.activeId || "");
  }

  let providerCapabilitiesRequestedAt = 0;
  function refreshProviderCapabilities() {
    if (!["claude", "antigravity", "antigravity2"].includes(state.codexProfile) || Date.now() - providerCapabilitiesRequestedAt < 30000) return;
    providerCapabilitiesRequestedAt = Date.now();
    bridge()?.requestCapabilities?.();
  }

  function openSettings() {
    refreshProviderCapabilities();
    if (state.busy) {
      toast("当前任务完成后再切换设置");
      return;
    }
    state.draftModel = state.model;
    state.draftReasoning = state.reasoning;
    state.draftAccessMode = state.accessMode;
    hydrateCachedUsage(state.codexProfile);
  updateModelControls();
    $("#settingsSheet").classList.add("open");
    $("#settingsSheet").setAttribute("aria-hidden", "false");
  }

  function setQuickModelMenu(open) {
    const menu = $("#quickModelMenu");
    if (!menu) return;
    const expanded = Boolean(open);
    menu.classList.toggle("open", expanded);
    menu.classList.toggle("models-open", true);
    if (expanded) {
      const sliderView = $("#codexSliderView");
      const listView = $("#codexModelListView");
      if (sliderView) sliderView.hidden = false;
      if (listView) listView.hidden = true;
      refreshProviderCapabilities();
      renderQuickModelPicker();
    }
    menu.setAttribute("aria-hidden", String(!expanded));
    $("#modelButton")?.setAttribute("aria-expanded", String(expanded));
    $("#quickModelExpand")?.setAttribute("aria-expanded", "true");
    window.WittV3Bridge?.setModelMenuOpen?.(expanded);
  }

  function applySettings({ closeSheet = true, announce = true } = {}) {
    state.model = state.draftModel || state.model;
    state.reasoning = state.draftReasoning || state.reasoning;
    const capability = selectedModelCapability();
    const offered = (capability?.reasoningEfforts || []).map(e => e.id);
    if (offered.length && !offered.includes(state.reasoning)) {
      state.reasoning = offered.includes(capability.defaultReasoningEffort)
        ? capability.defaultReasoningEffort : offered[0];
    }
    state.draftReasoning = state.reasoning;
    state.accessMode = state.draftAccessMode || state.accessMode;
    persistModelPreference();
    hydrateCachedUsage(state.codexProfile);
  updateModelControls();
    if (state.activeId) {
      pendingModelSettings.set(state.activeId, { model: state.model, reasoning: state.reasoning,
        accessMode: state.accessMode, codexProfile: state.codexProfile, startedAt: Date.now() });
      const activeSummary = state.conversations.find((item) => item.id === state.activeId);
      if (activeSummary) {
        activeSummary.model = state.model;
        activeSummary.codexProfile = state.codexProfile;
        renderConversations();
        persistConversationList();
      }
      if (state.supports21) {
        bridge()?.updateConversationSettings?.(
          state.activeId, state.model, state.reasoning, state.accessMode, state.codexProfile);
      } else {
        bridge()?.updateConversationSettings?.(state.activeId, state.model, state.reasoning);
      }
    }
    if (closeSheet) closeSettings();
    if (announce) toast(`已切换 · ${modelDisplayName(state.model)} · ${reasoningNames[state.reasoning]}`);
  }

  function closeSettings() {
    $("#settingsSheet").classList.remove("open");
    $("#settingsSheet").setAttribute("aria-hidden", "true");
  }

  function syncHeaderQuickDock() {
    document.querySelectorAll("[data-dock-provider]").forEach((tile) => {
      const provider = tile.dataset.dockProvider;
      const source = document.querySelector(`[data-header-provider="${provider}"]`);
      if (!source) return;
      const iconEl = tile.querySelector(".header-dock-provider-icon");
      const sourceLogo = source.querySelector(".header-account-logo")?.innerHTML || "";
      if (iconEl && sourceLogo && iconEl.innerHTML !== sourceLogo) {
        iconEl.innerHTML = sourceLogo;
      }
      const active = source.dataset.active === "true";
      tile.dataset.active = String(active);
      tile.setAttribute("aria-pressed", String(active));
      tile.disabled = Boolean(source.disabled);
      const meta = tile.querySelector(".header-dock-provider-meta");
      if (meta) {
        if (source.disabled) {
          meta.textContent = "无权限";
        } else if (active && source.dataset.quotaKnown === "true") {
          const pct = source.style.getPropertyValue("--orb-quota-pct").trim();
          meta.textContent = pct ? `${pct}%` : "使用中";
        } else if (active) {
          meta.textContent = "使用中";
        } else {
          meta.textContent = "";
        }
      }
    });

    const browserBtn = $("#headerBrowserSwitch");
    const browserRunning = browserBtn?.dataset.browserRunning === "true";
    const browserStatusEl = $("#dockBrowserStatus");
    const browserDotEl = $("#dockBrowserDot");
    if (browserStatusEl) browserStatusEl.textContent = browserRunning ? "运行中" : "远程浏览器";
    if (browserDotEl) browserDotEl.hidden = !browserRunning;

    const serverBtn = $("#headerServerStatus");
    const serverVisible = Boolean(serverBtn && !serverBtn.hidden);
    const serverStatus = serverBtn?.dataset.status || "unknown";
    const serverText = $("#headerServerStatusText")?.textContent?.trim() || "";
    const dockServerBtn = $("#dockServerButton");
    const dockServerStatusEl = $("#dockServerStatus");
    if (dockServerBtn) {
      dockServerBtn.hidden = !serverVisible;
      dockServerBtn.dataset.status = serverStatus;
    }
    if (dockServerStatusEl) {
      const suffix = serverStatus === "online" ? " 在线" : serverStatus === "degraded" ? " 降级" : serverStatus === "offline" ? " 离线" : "";
      dockServerStatusEl.textContent = serverText
        ? (/^\d+\/\d+$/.test(serverText) ? `${serverText}${suffix}` : serverText)
        : "检测中…";
    }

    const dark = document.documentElement.dataset.theme === "dark";
    const themeStatusEl = $("#dockThemeStatus");
    const themePillEl = $("#dockThemePill");
    if (themeStatusEl) themeStatusEl.textContent = dark ? "当前深色" : "当前浅色";
    if (themePillEl) themePillEl.textContent = dark ? "切浅色" : "切深色";

    const badge = $("#headerDockBadge");
    if (badge) {
      if (serverVisible && serverStatus === "offline") {
        badge.hidden = false;
        badge.dataset.tone = "offline";
      } else if (serverVisible && serverStatus === "degraded") {
        badge.hidden = false;
        badge.dataset.tone = "degraded";
      } else if (browserRunning) {
        badge.hidden = false;
        badge.dataset.tone = "running";
      } else {
        badge.hidden = true;
        delete badge.dataset.tone;
      }
    }
  }

  function setHeaderQuickDock(open) {
    const dock = $("#headerQuickDock");
    const toggle = $("#headerDockToggle");
    if (!dock) return;
    const visible = Boolean(open);
    if (visible) {
      setChatMoreMenu(false);
      syncHeaderQuickDock();
    }
    dock.classList.toggle("open", visible);
    dock.setAttribute("aria-hidden", String(!visible));
    toggle?.setAttribute("aria-expanded", String(visible));
  }

  function setChatMoreMenu(open) {
    const menu = $("#chatMoreMenu");
    const visible = Boolean(open);
    if (visible) {
      setHeaderQuickDock(false);
      $("#chatMoreTitle").textContent = state.active?.title || "当前对话";
    }
    menu.classList.toggle("open", visible);
    menu.setAttribute("aria-hidden", String(!visible));
    $("#chatMoreButton").setAttribute("aria-expanded", String(visible));
  }

  function openDrawer() {
    setHeaderQuickDock(false);
    $("#drawer").classList.add("open");
    $("#drawer").setAttribute("aria-hidden", "false");
    scheduleSummaryRefresh();
  }

  function closeDrawer() {
    $("#drawer").classList.remove("open");
    $("#drawer").setAttribute("aria-hidden", "true");
  }

  let imageViewerReturnFocus = null;
  function openImageViewer(url, name, mimeType = "", trigger = document.activeElement) {
    if (!url) return;
    if (!$("#imageViewer").classList.contains("open")) imageViewerReturnFocus = trigger;
    $("#imageViewerImage").src = url;
    $("#imageViewerImage").alt = name || "Witt 图片";
    $("#imageViewerName").textContent = name || "Witt 图片";
    $("#downloadImageViewer").dataset.url = url;
    $("#downloadImageViewer").dataset.name = name || "Witt 图片";
    $("#downloadImageViewer").dataset.mimeType = mimeType;
    $("#imageViewer").classList.add("open");
    $("#imageViewer").setAttribute("aria-hidden", "false");
    $("#closeImageViewer").focus({ preventScroll: true });
  }

  function closeImageViewer() {
    if (!$("#imageViewer").classList.contains("open")) return;
    $("#imageViewer").classList.remove("open");
    $("#imageViewer").setAttribute("aria-hidden", "true");
    $("#imageViewerImage").removeAttribute("src");
    delete $("#downloadImageViewer").dataset.url;
    const target = imageViewerReturnFocus;
    imageViewerReturnFocus = null;
    (target?.isConnected && target.getClientRects().length ? target : $("#messageInput"))?.focus({ preventScroll: true });
  }

  // Capture preview keys before shortcuts belonging to the covered workspace.
  document.addEventListener("keydown", event => {
    if (!$("#imageViewer").classList.contains("open") || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeImageViewer();
    } else if (event.key === "Tab") {
      const controls = [$("#downloadImageViewer"), $("#closeImageViewer")].filter(node => !node.disabled && node.getClientRects().length);
      const index = controls.indexOf(document.activeElement);
      const next = index < 0 ? (event.shiftKey ? controls.at(-1) : controls[0]) : controls[(index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length];
      event.preventDefault();
      event.stopImmediatePropagation();
      next?.focus({ preventScroll: true });
    }
  }, true);

  function conversationTask(item) {
    return item.taskStatus || { state: item.busy ? "running" : "idle", label: item.busy ? "正在执行" : "" };
  }

  const pendingModelSettings = new Map();

  function preservePendingModel(conversation) {
    const pending = pendingModelSettings.get(conversation?.id);
    if (!pending) return conversation;
    if (Date.now() - pending.startedAt > 30000) {
      pendingModelSettings.delete(conversation.id);
      return conversation;
    }
    return { ...conversation, model: pending.model, reasoning: pending.reasoning,
      accessMode: pending.accessMode, codexProfile: pending.codexProfile };
  }

  function conversationModelBadge(item) {
    const current = preservePendingModel(item);
    const selected = item?.id === state.activeId ? state.model : current?.model;
    if (selected) {
      const source = modelSource({ id: selected });
      const label = composerModelDisplayName(selected) || modelDisplayName(selected);
      return { id: source.id === "openai" ? "gpt" : source.id, label };
    }
    const rawModel = String(item?.model || "").toLowerCase();
    const model = rawModel.startsWith("gemini:") ? rawModel.slice(7) : rawModel;
    const provider = String(item?.provider || "").toLowerCase();
    const profile = String(item?.codexProfile || "").toLowerCase();

    if (model.includes("claude") || model.includes("sonnet") || model.includes("opus") || model.includes("haiku")) {
      return { id: "claude", label: "Claude" };
    }
    if (model.includes("gemini")) {
      return { id: "gemini", label: "Gemini" };
    }
    if (model.includes("gpt")) {
      return { id: "gpt", label: "GPT" };
    }
    if (model.includes("deepseek")) {
      return { id: "deepseek", label: "DeepSeek" };
    }
    if (provider === "claude" || profile === "claude") {
      return { id: "claude", label: "Claude" };
    }
    if (provider === "antigravity" || provider === "antigravity2" || profile === "antigravity" || profile === "antigravity2") {
      return { id: "gemini", label: "Gemini" };
    }
    if (provider === "deepseek") {
      return { id: "deepseek", label: "DeepSeek" };
    }
    return { id: "gpt", label: "GPT" };
  }

  function renderDrawerProjects() {
    const list = $("#drawerProjectList");
    const count = $("#drawerProjectCount");
    const toggle = $("#drawerProjectsToggle");
    if (!list) return;
    const collapsed = localStorage.getItem("witt_drawer_projects_collapsed") === "1";
    list.hidden = collapsed;
    if (toggle) toggle.setAttribute("aria-expanded", String(!collapsed));
    if (count) count.textContent = String(state.projects.length);
    const activeFilter = $("#historyProject")?.value || "";
    const rows = [`<div class="drawer-project-row">
      <button type="button" class="drawer-project-btn ${!activeFilter ? "active" : ""}" data-drawer-project="">
        <span>全部对话</span><small>${state.conversations.length}</small>
      </button>
    </div>`];
    for (const p of state.projects) {
      const selected = activeFilter === p.id;
      rows.push(`<div class="drawer-project-row">
        <button type="button" class="drawer-project-btn ${selected ? "active" : ""}" data-drawer-project="${escapeHtml(p.id)}" title="${escapeHtml(p.name)}">
          <span>${escapeHtml(p.name)}</span><small>${Number(p.conversationCount || 0)}</small>
        </button>
        <button type="button" class="drawer-project-icon-btn" data-drawer-project-new="${escapeHtml(p.id)}" title="在「${escapeHtml(p.name)}」中新建对话" aria-label="在 ${escapeHtml(p.name)} 中新建对话">+</button>
        <button type="button" class="drawer-project-icon-btn" data-drawer-project-open="${escapeHtml(p.id)}" title="管理项目与参考文件" aria-label="管理 ${escapeHtml(p.name)}">⋯</button>
      </div>`);
    }
    if (!state.projects.length) {
      rows.push(`<p class="drawer-project-empty">点右上角 + 新建私人项目</p>`);
    }
    list.innerHTML = rows.join("");
  }

  function renderConversations() {
    renderDrawerProjects();
    $("#conversationCount").textContent = String(state.conversations.length);
    const pinned = new Set();
    const selectedProject = $("#historyProject").value;
    const projectOptions = ['<option value="">全部项目</option>'];
    const knownProjectIds = new Set();
    const knownProjectNames = new Set();
    for (const p of state.projects) {
      knownProjectIds.add(p.id);
      knownProjectNames.add(p.name);
      projectOptions.push(`<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`);
    }
    const legacyNames = [...new Set(state.conversations
      .filter((item) => !item.workspaceProjectId && item.project && !knownProjectNames.has(item.project))
      .map((item) => item.project))].sort();
    for (const name of legacyNames) {
      projectOptions.push(`<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`);
    }
    projectOptions.push('<option value="__none__">未归属项目</option>');
    $("#historyProject").innerHTML = projectOptions.join("");
    $("#historyProject").value = selectedProject;
    const effectiveFilter = $("#historyProject").value;
    const q = $("#historySearch").value.trim().toLocaleLowerCase();
    const attachments = $("#historyAttachments").checked;
    const conversations = (state.historyResults || state.conversations).filter((item) => {
      if (state.historyResults) return true;
      const matchesProject = !effectiveFilter
        ? true
        : effectiveFilter === "__none__"
          ? (!item.workspaceProjectId && !item.project)
          : knownProjectIds.has(effectiveFilter)
            ? item.workspaceProjectId === effectiveFilter
            : historyProjectName(item) === effectiveFilter;
      return matchesProject &&
        (!q || `${item.title} ${item.lastMessage || ""}`.toLocaleLowerCase().includes(q)) &&
        (!attachments || item.hasAttachments);
    }).slice().sort((a, b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
    let previousGroup = '';
    const today = new Date(); today.setHours(0,0,0,0);
    const yesterday = new Date(today); yesterday.setDate(yesterday.getDate()-1);
    $("#conversationList").classList.toggle("searching", Boolean(q));
    $("#conversationList").innerHTML = conversations.length ? conversations.map((item) => {
      const stamp = new Date(item.updatedAt);
      const group = q ? "搜索结果" : pinned.has(item.id) ? "置顶" : stamp >= today ? "今天" : stamp >= yesterday ? "昨天" : "更早";
      const heading = group !== previousGroup ? `<div class="history-date-group">${group}</div>` : '';
      previousGroup = group;
      const task = conversationTask(item);
      const showStatus = ["running", "queued", "awaiting_confirmation", "waiting_confirmation", "failed"].includes(task.state);
      const badge = conversationModelBadge(item);
      const projLabel = projectNameForConversation(item);
      return `${heading}<article class="conversation-row ${item.id === state.activeId ? "active" : ""}" data-id="${item.id}" data-task-state="${escapeHtml(task.state)}" data-model-badge="${escapeHtml(badge.id)}">
        <button class="conversation-open" data-open="${item.id}" title="${escapeHtml(item.title)}">
          <span class="conversation-open-main">
            <span class="conversation-title-row">
              <span class="conversation-model-badge model-${escapeHtml(badge.id)}" title="${escapeHtml(badge.label)}" aria-label="${escapeHtml(badge.label)}">${escapeHtml(badge.label)}</span>
              <strong>${escapeHtml(item.title)}</strong>
            </span>
            ${projLabel ? `<span class="conversation-project-pill">${escapeHtml(projLabel)}</span>` : ''}
            ${q ? `<small class="history-search-snippet">${escapeHtml(item.searchSnippet || item.lastMessage || "标题匹配")}</small>` : ''}
            ${showStatus ? `<span class="conversation-task"><i></i>${escapeHtml(task.label)}</span>` : ''}
          </span>
        </button>
        <button class="conversation-more" data-conversation-menu="${item.id}" aria-label="${escapeHtml(item.title)}的更多操作" aria-haspopup="dialog">•••</button>
      </article>`;
    }).join('') : `<div class="drawer-empty">${q || effectiveFilter || attachments ? "没有匹配的对话" : "还没有历史对话"}</div>`;
    window.WittUpgrades?.renderTasks(state.conversations, maxConcurrentTasks);
    scheduleSummaryRefresh();
  }

  function fileVisualMeta(file) {
    const name = String(file?.name || "");
    const ext = extension(name);
    const lower = ext.toLowerCase();
    const mime = String(file?.type || file?.mimeType || "").toLowerCase();
    const isImage = mime.startsWith("image/") || ["png","jpg","jpeg","webp","gif","bmp","svg","avif"].includes(lower);
    if (isImage) {
      return {
        kind: "image",
        ext: ext || "IMG",
        icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 16-5-5-6 6-3-3-4 4"/></svg>',
      };
    }
    if (lower === "pdf" || mime === "application/pdf") {
      return {
        kind: "pdf",
        ext: "PDF",
        icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7Z"/><path d="M14 2v5h5M9 14h6M9 17h4"/></svg>',
      };
    }
    if (["js","mjs","cjs","ts","tsx","jsx","py","go","rs","java","kt","c","cpp","h","css","scss","html","htm","json","yaml","yml","toml","xml","sh","bash","zsh","sql","md"].includes(lower)) {
      return {
        kind: "code",
        ext: ext || "CODE",
        icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 9-4 3 4 3M16 9l4 3-4 3M13.5 6l-3 12"/></svg>',
      };
    }
    if (["csv","xls","xlsx","numbers"].includes(lower)) {
      return {
        kind: "sheet",
        ext: ext || "CSV",
        icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M9 4v16"/></svg>',
      };
    }
    if (["zip","tar","gz","tgz","rar","7z","apk","dmg","ipa"].includes(lower)) {
      return {
        kind: "archive",
        ext: ext || "ZIP",
        icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 8v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8"/><path d="M1 4h22v4H1zM10 12h4"/></svg>',
      };
    }
    if (mime.startsWith("audio/") || mime.startsWith("video/") || ["mp3","wav","m4a","ogg","mp4","mov","webm","mkv"].includes(lower)) {
      return {
        kind: "media",
        ext: ext || "MEDIA",
        icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="8,5 19,12 8,19"/></svg>',
      };
    }
    return {
      kind: "doc",
      ext: ext || "FILE",
      icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7Z"/><path d="M14 2v5h5M9 13h6M9 17h6"/></svg>',
    };
  }

  function attachmentHtml(file) {
    const meta = fileVisualMeta(file);
    return `<span class="message-file" data-file-kind="${meta.kind}">
      <span class="message-file-icon" aria-hidden="true">${meta.icon}</span>
      <span class="message-file-body"><strong>${escapeHtml(file.name)}</strong><small>${escapeHtml(meta.ext)} · ${formatBytes(file.size)}</small></span>
    </span>`;
  }

  function imageUrl(image) {
    const id = String(image?.id || "");
    if (!/^[a-f0-9-]{36}$/.test(id)) return "";
    return new URL(`/vault-api/chat-images/${encodeURIComponent(id)}`, window.location.origin).toString();
  }

  function artifactUrl(messageId, artifact, preview = false, conversationId = state.activeId) {
    if (preview) {
      const previewToken = String(artifact?.previewToken || "");
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(previewToken)) return "";
      return new URL(`/vault-api/chat/artifact-previews/${encodeURIComponent(previewToken)}`,
        window.location.origin).toString();
    }
    conversationId = String(conversationId || "");
    const artifactId = String(artifact?.id || "");
    if (!/^[a-f0-9-]{36}$/.test(conversationId) ||
        !/^[a-f0-9-]{36}$/.test(String(messageId || "")) ||
        !/^[a-f0-9-]{36}$/.test(artifactId)) return "";
    const suffix = preview ? "/preview" : "";
    return new URL(
      `/vault-api/chat/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/artifacts/${encodeURIComponent(artifactId)}${suffix}`,
      window.location.origin,
    ).toString();
  }

  function artifactSourceUrl(artifact) {
    const previewToken = String(artifact?.previewToken || "");
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(previewToken)) return "";
    return new URL(`/vault-api/chat/artifact-sources/${encodeURIComponent(previewToken)}`,
      window.location.origin).toString();
  }

  function isPreviewableArtifact(artifact) {
    const name = String(artifact?.name || "").toLowerCase();
    return /\.(txt|md|markdown|csv|tsv|json|jsonl|js|mjs|cjs|ts|tsx|jsx|py|java|kt|dart|css|scss|html?|xml|svg|yaml|yml|log|sh|bash|sql|c|h|cpp|hpp|rs|go|rb|php|swift|toml|ini|conf|vue|svelte)$/.test(name) && Number(artifact?.size || 0) <= 5 * 1024 * 1024;
  }

  function artifactGroups() {
    const groups = new Map();
    for (const message of state.active?.messages || []) {
      if (message.role !== "assistant") continue;
      const versions = (message.previewVersions || []).filter(isPreviewableArtifact);
      if (versions.length) {
        const key = String(message.livePreview?.artifactKey || versions.at(-1)?.artifactKey || message.id);
        const group = groups.get(key) || {
          key, name: versions.at(-1)?.name || "Artifact", versions: [], updatedAt: "",
        };
        const seen = new Set(group.versions.map((version) => version.id));
        for (const version of versions) {
          if (!seen.has(version.id)) {
            group.versions.push({ ...version, messageId: message.id });
            seen.add(version.id);
          }
        }
        group.name = message.livePreview?.name || versions.at(-1)?.name || group.name;
        group.updatedAt = message.completedAt || message.createdAt || group.updatedAt;
        group.running = message.status === "running" && Boolean(message.livePreview?.live);
        groups.set(key, group);
      }
      for (const artifact of (message.artifacts || []).filter(isPreviewableArtifact)) {
        if (versions.length && versions.some((version) => version.name === artifact.name)) continue;
        const key = `delivery:${message.id}:${artifact.id}`;
        groups.set(key, {
          key, name: artifact.name || "Artifact",
          versions: [{ ...artifact, revision: 1, messageId: message.id }],
          updatedAt: message.completedAt || message.createdAt || "", running: false,
        });
      }
    }
    return [...groups.values()].map((group) => ({
      ...group,
      versions: group.versions.slice().sort((a, b) =>
        Number(a.revision || 0) - Number(b.revision || 0)),
    })).sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
  }

  function selectedArtifactGroup() {
    const groups = artifactGroups();
    return groups.find((group) => group.key === state.artifactKey) || groups.at(-1) || null;
  }

  function isImageArtifact(artifact) {
    return /^image\//i.test(String(artifact?.mimeType || "")) ||
      /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(String(artifact?.name || ""));
  }

  function artifactPreviewHtml(message) {
    const versions = (message.previewVersions || []).filter(isPreviewableArtifact);
    const live = isPreviewableArtifact(message.livePreview) ? message.livePreview : versions.at(-1);
    const allFiles = (message.artifacts || []).map((artifact) => ({ artifact, live: false }));
    if (live && !allFiles.some((file) => file.artifact.name === live.name)) allFiles.push({ artifact: live, live: true });
    if (!allFiles.length) return "";
    const imageFiles = allFiles.filter((file) => !file.live && isImageArtifact(file.artifact));
    const files = allFiles.filter((file) => file.live || !isImageArtifact(file.artifact));
    const imagesHtml = imageFiles.length ? `<div class="message-image-artifacts" aria-label="生成图片">${imageFiles.map((file) => {
      const artifact = file.artifact;
      const attached = (message.images || []).find((image) => image.artifactId === artifact.id);
      const imgUrl = imageUrl(attached) || artifactUrl(message.sourceMessageId || message.id, artifact, false);
      const name = escapeHtml(artifact.name || "生成图片");
      const sizeText = formatBytes(artifact.size);
      return `<figure class="message-image-card message-artifact" data-download-key="${escapeHtml(artifactDownloadKey(state.activeId, message.id, artifact.id))}">
        <button type="button" class="message-image-zoom" data-inline-image="${escapeHtml(imgUrl)}" data-image-name="${name}" data-image-mime="${escapeHtml(artifact.mimeType || "image/png")}" aria-label="放大查看 ${name}">
          <img src="${escapeHtml(imgUrl)}" alt="${name}" loading="lazy" decoding="async">
        </button>
        <figcaption class="message-image-bar">
          <span class="message-image-meta"><strong>${name}</strong><small data-download-caption data-file-caption="${escapeHtml(sizeText)}">${escapeHtml(sizeText)}</small></span>
          <button type="button" class="message-artifact-download" data-download-artifact="${escapeHtml(artifact.id)}" data-message="${escapeHtml(message.id)}" aria-label="下载 ${name}" title="下载图片"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M5 17v4h14v-4"/></svg><span>下载</span></button>
        </figcaption>
      </figure>`;
    }).join("")}</div>` : "";
    const filesHtml = files.length ? `<div class="message-artifacts" aria-label="本轮文件">${files.map((file) => {
      const artifact = file.artifact;
      if (!file.live && /\.mp4$/i.test(artifact.name || "")) {
        const name = escapeHtml(artifact.name);
        const messageId = message.sourceMessageId || message.id;
        const url = artifactUrl(messageId, artifact);
        if (url) {
          const caption = escapeHtml(formatBytes(artifact.size));
          return `<figure class="message-image-card message-artifact" style="display:block;margin:0" data-download-key="${escapeHtml(artifactDownloadKey(state.activeId, messageId, artifact.id))}">
            <button type="button" class="message-artifact-main" style="width:100%;min-height:82px;justify-content:center" data-play-mp4="${escapeHtml(url)}" data-conversation="${escapeHtml(state.activeId)}" data-message="${escapeHtml(messageId)}" data-file="${escapeHtml(artifact.id)}" aria-label="播放 ${name}">▶ 播放视频</button>
            <figcaption class="message-image-bar"><span class="message-image-meta"><strong>${name}</strong><small data-download-caption data-file-caption="${caption}">${caption}</small></span>
            <button type="button" class="message-artifact-download" data-download-artifact="${escapeHtml(artifact.id)}" data-message="${escapeHtml(messageId)}" aria-label="下载 ${name}"><span>下载</span></button></figcaption>
          </figure>`;
        }
      }
      const previewable = isPreviewableArtifact(artifact);
      const useVersions = previewable && versions.some((version) => version.name === artifact.name);
      const key = useVersions || file.live
        ? String(message.livePreview?.artifactKey || versions.at(-1)?.artifactKey || message.id)
        : `delivery:${message.id}:${artifact.id}`;
      const name = escapeHtml(artifact.name || "文件");
      const description = [extension(artifact.name), formatBytes(artifact.size),
        file.live && message.status === "running" ? "正在更新" : previewable ? "点击预览" : "可下载文件"].join(" · ");
      const content = `<span class="message-artifact-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6zM14 3v5h5M9 13h6m-6 4h6"/></svg></span>
        <span class="message-artifact-copy"><strong>${name}</strong><small data-download-caption data-file-caption="${escapeHtml(description)}">${escapeHtml(description)}</small></span>
        ${previewable ? '<svg class="message-artifact-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>' : ""}`;
      return `<article class="message-artifact${previewable ? " previewable" : ""}" data-download-key="${escapeHtml(artifactDownloadKey(state.activeId, message.id, artifact.id))}">
        ${previewable ? `<button type="button" class="message-artifact-main" data-open-artifact="${escapeHtml(key)}" aria-label="预览 ${name}">${content}</button>` : `<div class="message-artifact-main">${content}</div>`}
        <button type="button" class="message-artifact-download" data-download-artifact="${escapeHtml(artifact.id)}" data-message="${escapeHtml(message.id)}" aria-label="下载 ${name}" title="下载文件"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M5 17v4h14v-4"/></svg><span>下载</span></button>
      </article>`;
    }).join("")}</div>` : "";
    return `${imagesHtml}${filesHtml}`;
  }

  async function playMessageVideo(button) {
    if (button.disabled) return;
    button.disabled = true;
    const previous = button.textContent;
    button.textContent = "正在加载…";
    const video = document.createElement("video");
    video.controls = true;
    video.playsInline = true;
    video.preload = "none";
    video.style.cssText = "display:block;width:100%;max-height:65vh;background:#101315";
    video.setAttribute("aria-label", button.getAttribute("aria-label") || "视频");
    function retry() {
      video.remove();
      button.hidden = false;
      button.style.removeProperty("display");
      button.disabled = false;
      button.textContent = "重试播放";
      toast("视频未能播放，可重试或下载原文件");
    }
    try {
      let url = button.dataset.playMp4 + "?play=1";
      if (window.WittNative) {
        const convId = button.dataset.conversation;
        const params = new URLSearchParams({view: "video", messageId: button.dataset.message, artifactId: button.dataset.file});
        const info = await window.WittFeatures.request(`chat/conversations/${convId}/artifact-content?${params}`);
        if (info.kind !== "video" || !/^\/vault-api\/chat\/artifact-downloads\/[A-Za-z0-9_-]+\?play=1$/.test(info.url)) throw Error();
        url = info.url;
      }
      if (!button.isConnected) return;
      button.before(video);
      button.hidden = true;
      button.style.display = "none";
      button.textContent = previous;
      video.addEventListener("error", retry, {once:true});
      video.src = url;
      await video.play();
    } catch (error) {
      if (error?.name !== "NotAllowedError" && button.isConnected && button.disabled) retry();
    }
  }

  function artifactDownloadKey(conversationId, messageId, artifactId) {
    return [conversationId, messageId, artifactId].join(":");
  }

  function applyArtifactDownload(key, transfer) {
    for (const card of document.querySelectorAll(`.message-artifact[data-download-key="${CSS.escape(key)}"]`)) {
      const busy = ["starting", "downloading", "saving"].includes(transfer.status);
      const total = Number(transfer.total) || 0;
      const loaded = Math.max(0, Number(transfer.loaded) || 0);
      const percent = transfer.status === "completed" ? 100
        : total ? Math.min(99, Math.floor(loaded * 100 / total)) : 0;
      card.style.setProperty("--download-progress", `${percent}%`);
      card.dataset.downloadState = transfer.status;
      card.classList.toggle("download-indeterminate", busy && !total);
      card.setAttribute("aria-busy", String(busy));
      const caption = card.querySelector("[data-download-caption]");
      const button = card.querySelector(".message-artifact-download");
      const name = card.querySelector("strong")?.textContent || "文件";
      let label = "";
      if (transfer.status === "completed") label = `下载完成 · ${formatBytes(loaded || total)}`;
      else if (transfer.status === "failed") label = "下载失败 · 点击右侧重试";
      else if (transfer.status === "external") {
        label = document.body.classList.contains("web-browser")
          ? (total ? `已交给浏览器下载 · ${formatBytes(total)}（支持断点续传）` : "已交给浏览器下载 · 支持断点续传")
          : "系统下载中 · 更新客户端可显示进度";
      }
      else if (transfer.status === "starting") label = "正在准备下载…";
      else if (transfer.status === "saving") label = "文件已接收，正在保存…";
      else label = total ? `正在下载 ${percent}% · ${formatBytes(loaded)} / ${formatBytes(total)}`
        : `正在下载 · 已接收 ${formatBytes(loaded)}`;
      if (caption) { caption.textContent = label; caption.title = transfer.error || label; }
      card.setAttribute("aria-label", `${name}，${label}`);
      if (button) {
        button.disabled = busy;
        button.setAttribute("aria-label", busy ? `${name} 正在下载` : `${transfer.status === "failed" ? "重试下载" : "下载"} ${name}`);
        button.title = busy ? label : transfer.status === "failed" ? "重试下载" : "下载文件";
        const text = button.querySelector("span");
        if (text) text.textContent = transfer.status === "failed" ? "重试" : transfer.status === "completed" ? "再次下载" : "下载";
      }
    }
  }

  function onArtifactDownloadProgress(value) {
    let progress;
    try { progress = typeof value === "string" ? JSON.parse(value) : value; } catch { return; }
    if (!progress || ![progress.conversationId, progress.messageId, progress.artifactId]
      .every((id) => /^[a-f0-9-]{36}$/.test(String(id || "")))) return;
    if (!["starting", "downloading", "saving", "completed", "failed", "external"].includes(progress.status)) return;
    const key = artifactDownloadKey(progress.conversationId, progress.messageId, progress.artifactId);
    const previous = state.artifactDownloads.get(key) || {};
    const transfer = { ...previous, ...progress,
      loaded: Math.max(0, Number(progress.loaded) || 0),
      total: Math.max(0, Number(progress.total) || Number(previous.total) || 0),
    };
    state.artifactDownloads.set(key, transfer);
    applyArtifactDownload(key, transfer);
  }

  async function downloadMessageArtifact(messageId, artifact, conversationId = state.activeId) {
    const key = artifactDownloadKey(conversationId, messageId, artifact.id);
    if (["starting", "downloading", "saving"].includes(state.artifactDownloads.get(key)?.status)) return;
    const progress = (status, loaded = 0, total = artifact.size, error = "") =>
      onArtifactDownloadProgress({ conversationId, messageId, artifactId: artifact.id, status, loaded, total, error });
    progress("starting");
    try {
      const delivered = !artifact.artifactKey || (state.active?.messages || [])
        .find((message) => message.id === messageId)?.artifacts?.some((item) => item.id === artifact.id);
      if (delivered && typeof bridge()?.downloadArtifact === "function") {
        bridge().downloadArtifact(conversationId, messageId, artifact.id, artifact.name, artifact.mimeType || "");
        if (!state.supportsArtifactDownloadProgress) progress("external");
        return;
      }
      const sourceUrl = delivered ? artifactUrl(messageId, artifact, false, conversationId) : artifactSourceUrl(artifact);
      if (!sourceUrl) throw new Error("文件链接不可用，请刷新对话");
      const response = await fetch(sourceUrl, { credentials: delivered ? "same-origin" : "omit", cache: "no-store" });
      if (!response.ok) throw new Error(`下载失败（${response.status}）`);
      const total = Number(response.headers.get("Content-Length")) || Number(artifact.size) || 0;
      const chunks = []; let loaded = 0;
      if (response.body) {
        const reader = response.body.getReader();
        let lastProgressAt = 0;
        let lastPercent = -1;
        for (;;) {
          const result = await reader.read();
          if (result.done) break;
          chunks.push(result.value); loaded += result.value.byteLength;
          const now = performance.now();
          const percent = total ? Math.min(99, Math.floor(loaded * 100 / total)) : -1;
          if (now - lastProgressAt >= 120 || (percent !== lastPercent && now - lastProgressAt >= 60)) {
            lastProgressAt = now;
            lastPercent = percent;
            progress("downloading", loaded, total);
          }
        }
      } else { const bytes = await response.arrayBuffer(); chunks.push(bytes); loaded = bytes.byteLength; }
      progress("saving", loaded, total);
      const url = URL.createObjectURL(new Blob(chunks, { type: artifact.mimeType || "application/octet-stream" }));
      downloadArtifactUrl(url, artifact.name);
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      progress("completed", loaded, total || loaded);
    } catch (error) {
      const previous = state.artifactDownloads.get(key);
      progress("failed", previous?.loaded || 0, previous?.total || artifact.size, error.message || "下载失败");
      throw error;
    }
  }

  function setArtifactMode(mode) {
    state.artifactMode = mode === "code" ? "code" : "preview";
    $("#artifactPreviewTab").classList.toggle("active", state.artifactMode === "preview");
    $("#artifactCodeTab").classList.toggle("active", state.artifactMode === "code");
    $("#artifactPreviewTab").setAttribute("aria-selected", String(state.artifactMode === "preview"));
    $("#artifactCodeTab").setAttribute("aria-selected", String(state.artifactMode === "code"));
    $("#artifactCanvas").classList.toggle("show-code", state.artifactMode === "code");
    renderArtifactWorkspace();
  }

  async function loadArtifactSource(version) {
    if (!version) return "";
    if (state.artifactSourceVersion === version.id) return state.artifactSource;
    const url = artifactSourceUrl(version);
    if (!url) throw new Error("源码链接不可用，请刷新对话");
    const response = await fetch(url, { cache: "no-store", credentials: "omit" });
    if (!response.ok) throw new Error("无法读取 Artifact 源码");
    const source = await response.text();
    state.artifactSourceVersion = version.id;
    state.artifactSource = source;
    return source;
  }

  function renderArtifactSwitcher(groups, selectedKey) {
    const switcher = $("#artifactSwitcher");
    switcher.innerHTML = groups.length > 1 ? groups.slice().reverse().map((group) => `
      <button type="button" data-select-artifact="${escapeHtml(group.key)}" class="${group.key === selectedKey ? "active" : ""}">
        <span>◇</span><strong>${escapeHtml(group.name)}</strong><small>${group.versions.length} 个版本</small>
      </button>`).join("") : "";
    $("#artifactSwitch").hidden = groups.length < 2;
  }

  function renderArtifactWorkspace(options = {}) {
    const groups = artifactGroups();
    const live = groups.findLast((group) => group.running);
    if (options.autoOpen && live && state.artifactAutoOpened !== live.key &&
        state.artifactDismissed !== live.key) {
      state.artifactOpen = true;
      state.artifactKey = live.key;
      state.artifactFollowLatest = true;
      state.artifactAutoOpened = live.key;
    }
    const group = groups.find((candidate) => candidate.key === state.artifactKey)
      || groups.at(-1) || null;
    if (state.artifactOpen && group && state.artifactKey !== group.key) {
      state.artifactKey = group.key;
      state.artifactFollowLatest = true;
    }
    document.body.classList.toggle("artifact-open", state.artifactOpen && Boolean(group));
    $("#artifactWorkspace").setAttribute("aria-hidden", String(!(state.artifactOpen && group)));
    if (!group || !state.artifactOpen) return;
    if (state.artifactFollowLatest || state.artifactVersionIndex < 0 ||
        state.artifactVersionIndex >= group.versions.length) {
      state.artifactVersionIndex = group.versions.length - 1;
    }
    const version = group.versions[state.artifactVersionIndex];
    if (!version) return;
    $("#artifactTitle").textContent = group.name;
    $("#artifactCodeTab").textContent = /\.html?$/i.test(group.name) ? "代码" : "原文";
    $("#artifactVersionLabel").textContent = `${state.artifactVersionIndex + 1} / ${group.versions.length}`;
    $("#artifactPreviousVersion").disabled = state.artifactVersionIndex <= 0;
    $("#artifactNextVersion").disabled = state.artifactVersionIndex >= group.versions.length - 1;
    renderArtifactSwitcher(groups, group.key);
    const frame = $("#artifactFrame");
    const previewUrl = artifactUrl(version.messageId, version, true);
    if (frame.dataset.version !== version.id) {
      frame.dataset.version = version.id;
      frame.src = previewUrl || "about:blank";
      $("#artifactLoading").hidden = false;
      $("#artifactRuntimeError").hidden = true;
      state.artifactSourceVersion = "";
      state.artifactSource = "";
    }
    if (state.artifactMode === "code") {
      const code = $("#artifactCode code");
      code.textContent = state.artifactSourceVersion === version.id
        ? state.artifactSource : "正在读取源码…";
      loadArtifactSource(version).then((source) => {
        if (frame.dataset.version === version.id) code.textContent = source;
      }).catch((error) => { code.textContent = error.message; });
    }
  }

  function openArtifact(key) {
    const groups = artifactGroups();
    const group = groups.find((candidate) => candidate.key === key) || groups.at(-1);
    if (!group) return;
    state.artifactOpen = true;
    state.artifactKey = group.key;
    state.artifactVersionIndex = group.versions.length - 1;
    state.artifactFollowLatest = true;
    state.artifactDismissed = "";
    state.artifactMode = "preview";
    setArtifactMode("preview");
  }

  function closeArtifact() {
    const group = selectedArtifactGroup();
    if (group?.running) state.artifactDismissed = group.key;
    state.artifactOpen = false;
    document.body.classList.remove("artifact-open");
    $("#artifactWorkspace").setAttribute("aria-hidden", "true");
    $("#artifactSwitcher").classList.remove("open");
    $("#artifactSwitcher").setAttribute("aria-hidden", "true");
  }

  function downloadArtifactUrl(url, name) {
    if (!url) return;
    const link = document.createElement("a");
    link.href = url;
    link.download = name || "Witt 交付文件";
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
  }

  function showActivation(message = "") {
    dismissBoot(true);
    const gate = $("#authGate");
    if (state.openAccess) {
      $("#authGateTitle").textContent = "连接 Witt 开放版";
      $("#authGateTitle + p").textContent = "本版本自动登录，无需输入激活码。";
      $("label[for=inviteCode]").hidden = true;
      $("#inviteCode").hidden = true;
      $("#activateInviteButton span").textContent = "重新连接";
      $("#activateInviteButton").disabled = false;
    }
    gate.classList.add("open");
    gate.setAttribute("aria-hidden", "false");
    if (message) $("#authGateHint").textContent = message;
    $("#messageInput").disabled = true;
    $("#attachButton").disabled = true;
    $("#sendButton").disabled = true;
  }

  function hideActivation() {
    const gate = $("#authGate");
    gate.classList.remove("open");
    gate.setAttribute("aria-hidden", "true");
    $("#messageInput").disabled = false;
    $("#attachButton").disabled = false;
    $("#sendButton").disabled = false;
  }

  function claimThisDevice() {
    if (state.bootstrapClaiming) return;
    state.bootstrapClaiming = true;
    showActivation("请输入管理员邀请码以激活此设备。");
    state.bootstrapClaiming = false;
  }

  function respondToApproval(approvalId, choiceId) {
    if (!state.activeId || !approvalId) return;
    const card = document.querySelector(`[data-approval-card="${CSS.escape(approvalId)}"]`);
    const buttons = card?.querySelectorAll("button") || [];
    buttons.forEach((button) => { button.disabled = true; });
    card?.querySelectorAll("input, select, textarea").forEach((field) => { field.disabled = true; });
    card?.classList.add("submitting");
    card?.closest(".approval-dock")?.classList.add("submitting");
    bridge()?.resolveApproval?.(state.activeId, approvalId, choiceId);
  }

  function inlineImageHtml(image, className = "") {
    const url = imageUrl(image);
    if (!url) return "";
    const name = String(image.name || "Witt 图片");
    return `<button type="button" class="inline-image ${className}" data-inline-image="${escapeHtml(url)}" data-image-name="${escapeHtml(name)}" data-image-mime="${escapeHtml(image.mimeType || "")}">
      <img src="${escapeHtml(url)}" alt="${escapeHtml(name)}" loading="lazy" decoding="async">
      <span><b>${escapeHtml(name)}</b><small>${formatBytes(image.size)}</small></span>
    </button>`;
  }

  function visibleActivities(message) {
    return (message.activity || []).filter((item) => !(
      (item.type === "thinking" && ["正在阅读并理解消息", "正在理解并处理你的要求", "正在理解并处理你的请求", "正在连接模型…"].includes(item.label)) ||
      (item.type === "queue" && item.label === "消息已送达服务器") ||
      (item.type === "done" && item.label === "处理完成")
    ));
  }

  function activityHtml(message) {
    const activities = visibleActivities(message);
    if (!activities.length) return "";
    return processDisclosure(activities.at(-1).label,
      activities.map((item) => `<p class="process-line ${escapeHtml(item.status || "")}">${escapeHtml(item.label)}</p>`).join(""),
      processKey(message, "activity"), "activity");
  }

  function processKey(message, suffix) {
    return `${state.activeId || "draft"}:${message.sourceMessageId || message.id}:${suffix}`;
  }

  function processDisclosure(label, body, key, classes = "", attributes = "") {
    const open = state.expandedProcess.has(key) ? " open" : "";
    return `<details class="process-node ${classes}" data-process-key="${escapeHtml(key)}"${open} ${attributes}>
      <summary><span class="process-label">${escapeHtml(label)}</span><svg class="process-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg></summary>
      <div class="process-body">${body}</div></details>`;
  }

  function processValueHtml(label, value, key) {
    if (value === undefined || value === null || value === "") return "";
    const body = typeof value === "object"
      ? Object.entries(value).map(([name, child]) => processValueHtml(name, child, `${key}:${name}`)).join("")
      : `<pre class="process-output">${escapeHtml(String(value))}</pre>`;
    return processDisclosure(label, body, key);
  }

  function inlineActionBody(entry, key) {
    const details = entry.details || {};
    if (entry.kind === "command") {
      const meta = [Number.isInteger(details.exitCode) ? `退出码 ${details.exitCode}` : "",
        Number.isInteger(details.durationMs) ? `${(details.durationMs / 1000).toFixed(2)} 秒` : ""].filter(Boolean).join(" · ");
      return `${meta ? `<p class="process-meta">${escapeHtml(meta)}</p>` : ""}
        ${processValueHtml("工作目录", details.cwd, `${key}:cwd`)}
        ${processValueHtml("完整命令", details.command, `${key}:command`)}
        ${processValueHtml("执行输出", details.output || "该命令没有输出", `${key}:output`)}`;
    }
    if (entry.kind === "file") {
      const changes = Array.isArray(details.changes) ? details.changes : [];
      const kinds = { add: "新增", create: "新增", update: "修改", delete: "删除", rename: "重命名" };
      return changes.length ? changes.map((change, index) => processDisclosure(
        `${kinds[change.kind] || "修改"} ${change.path || "文件"}`,
        processValueHtml("移动到", change.movePath, `${key}:${index}:move`) +
          processValueHtml("文件差异", change.diff || "没有可显示的差异内容", `${key}:${index}:diff`),
        `${key}:file:${index}`)).join("") : '<p class="process-meta">暂时没有可显示的文件差异。</p>';
    }
    if (entry.kind === "reasoning") {
      const parts = [
        ...(Array.isArray(details.summary) ? details.summary : []),
        ...(Array.isArray(details.content) ? details.content : []),
      ].filter(Boolean).join("\n\n");
      return parts ? `<pre class="process-output">${escapeHtml(parts)}</pre>` : '<p class="process-meta">暂无可显示的思考摘要。</p>';
    }
    if (entry.kind === "plan") {
      const steps = Array.isArray(entry.steps) ? entry.steps : [];
      const stepLines = steps.map((step) => {
        const icon = step.status === "completed" ? "✓" : step.status === "in_progress" ? "◉" : step.status === "failed" ? "✕" : "○";
        return `${icon} ${step.step}`;
      }).join("\n");
      const text = [details.text || "", entry.explanation || "", stepLines].filter(Boolean).join("\n\n");
      return text ? `<pre class="process-output">${escapeHtml(text)}</pre>` : '<p class="process-meta">暂无计划详情。</p>';
    }
    if (entry.kind === "tool" || entry.kind === "collab") {
      const meta = [
        details.server ? `服务 ${details.server}` : "",
        details.role ? `角色 ${details.role}` : "",
        details.model ? `模型 ${details.model}` : "",
        Number.isInteger(details.durationMs) ? `${(details.durationMs / 1000).toFixed(2)} 秒` : "",
      ].filter(Boolean).join(" · ");
      const argsText = details.arguments && typeof details.arguments === "object"
        ? (Object.keys(details.arguments).length ? JSON.stringify(details.arguments, null, 2) : "")
        : (details.arguments ? String(details.arguments) : "");
      return `${meta ? `<p class="process-meta">${escapeHtml(meta)}</p>` : ""}
        ${processValueHtml("当前进度", details.progress, `${key}:progress`)}
        ${processValueHtml("任务说明", details.prompt, `${key}:prompt`)}
        ${processValueHtml("调用参数", argsText, `${key}:args`)}
        ${processValueHtml("返回结果", details.output, `${key}:output`)}
        ${processValueHtml("错误信息", details.error, `${key}:error`)}` || '<p class="process-meta">暂无详情。</p>';
    }
    return processValueHtml("详情", details, `${key}:details`);
  }

  function cachedActionBody(key) {
    const cached = state.inlineDetails.get(key);
    if (cached?.entry) return inlineActionBody(cached.entry, key);
    if (cached?.error) return `<p class="process-meta">${escapeHtml(cached.error)}<button class="process-retry" type="button" data-process-retry="${escapeHtml(key)}">重试</button></p>`;
    return '<p class="process-meta" role="status">正在读取详情…</p>';
  }

  function refreshInlineDetail(key) {
    document.querySelectorAll("details[data-inline-detail]").forEach((node) => {
      if (node.dataset.processKey === key) node.querySelector(":scope > .process-body").innerHTML = cachedActionBody(key);
    });
  }

  function pumpInlineDetails() {
    if (state.detailRequest || !state.inlineDetailQueue.length) return;
    const request = state.inlineDetailQueue.shift();
    state.detailRequest = request;
    if (typeof bridge()?.requestStreamDetail !== "function") {
      window.DropVault.onStreamDetailError("当前 App 无法读取执行详情，请更新后重试。");
      return;
    }
    bridge().requestStreamDetail(request.conversationId, request.messageId, request.entryId);
  }

  function loadInlineDetail(node) {
    const key = node.dataset.processKey;
    if (state.inlineDetails.has(key) || state.detailRequest?.key === key || state.inlineDetailQueue.some(item => item.key === key)) return;
    state.inlineDetailQueue.push({key, conversationId: state.activeId,
      messageId: node.dataset.messageId, entryId: node.dataset.inlineDetail});
    pumpInlineDetails();
  }

  function streamActionHtml(message, entry) {
    const label = entry.label || "正在处理";
    if (!entry.hasDetails && entry.kind === "plan" && Array.isArray(entry.steps) && entry.steps.length) {
      const key = processKey(message, `plan:${entry.id}`);
      const lines = entry.steps.map((step) => {
        const icon = step.status === "completed" ? "✓" : step.status === "in_progress" ? "◉" : step.status === "failed" ? "✕" : "○";
        return `${icon} ${step.step}`;
      }).join("\n");
      const body = `${entry.explanation ? `<p class="process-meta">${escapeHtml(entry.explanation)}</p>` : ""}<pre class="process-output">${escapeHtml(lines)}</pre>`;
      return processDisclosure(label, body, key, `stream-action plan ${escapeHtml(entry.status || "")}`);
    }
    if (!entry.hasDetails) return `<p class="process-line ${escapeHtml(entry.kind || "tool")} ${escapeHtml(entry.status || "")}">${escapeHtml(label)}</p>`;
    const key = processKey(message, `action:${entry.id}`);
    const cached = state.inlineDetails.get(key);
    if (cached?.entry?.status === "running" && entry.status !== "running") state.inlineDetails.delete(key);
    return processDisclosure(label, cachedActionBody(key), key,
      `stream-action ${escapeHtml(entry.kind || "tool")} ${escapeHtml(entry.status || "")}`,
      `data-inline-detail="${escapeHtml(entry.id)}" data-message-id="${escapeHtml(message.sourceMessageId || message.id)}"`);
  }

  function approvalQuestionFormHtml(entry) {
    const rawQuestions = Array.isArray(entry.approvalQuestions) ? entry.approvalQuestions : [];
    const questions = rawQuestions.length
      ? rawQuestions
      : [{ id: "q-1", header: "", question: entry.reason || "请输入你的回答", options: [], allowOther: false, isMultiSelect: false }];
    const isSingle = questions.length <= 1;
    const fields = questions.map((question, questionIndex) => {
      const options = (Array.isArray(question.options) ? question.options : [])
        .map((option) => (typeof option === "string"
          ? { label: option, description: "" }
          : { label: String(option?.label || "").trim(), description: String(option?.description || "").trim() }))
        .filter((option) => option.label);
      const multi = Boolean(question.isMultiSelect);
      const inputType = multi ? "checkbox" : "radio";
      const input = options.length ? `<div class="approval-choice-grid">${options.map((option, index) => `
        <label><input type="${inputType}" name="approval-question-${questionIndex}" value="${escapeHtml(option.label)}" ${!multi && index === 0 ? "required" : ""}>
          <span><b>${escapeHtml(option.label)}</b>${option.description ? `<small>${escapeHtml(option.description)}</small>` : ""}</span></label>`).join("")}
        ${question.allowOther ? `<label><input type="${inputType}" name="approval-question-${questionIndex}" value="__other__"><span><b>其他</b><small>自定义输入</small></span></label>
          <div class="approval-other-wrap" hidden><input class="approval-other-input" type="text" maxlength="2000" autocomplete="off" placeholder="请输入你的回答…"></div>` : ""}</div>`
        : `<input class="approval-text-input" type="${question.isSecret ? "password" : "text"}" maxlength="2000" required autocomplete="off" placeholder="请输入你的回答…">`;
      const kickerText = question.header
        ? `${question.header}${multi ? " · 可多选" : ""}`
        : (multi ? "可多选" : "");
      const headerTag = kickerText ? `<div class="approval-question-kicker">${escapeHtml(kickerText)}</div>` : "";
      return `<div class="approval-question" role="group" data-question-id="${escapeHtml(question.id || `q-${questionIndex + 1}`)}" data-multi="${multi ? "1" : "0"}" data-approval-slide="${questionIndex}">
        ${headerTag}
        <p>${escapeHtml(question.question || "请选择如何继续")}</p>${input}</div>`;
    }).join("");
    return `<form class="approval-structured-form" data-approval-input-form data-approval-id="${escapeHtml(entry.approvalId)}" novalidate>
      <div class="approval-carousel" data-approval-carousel data-single="${isSingle ? "1" : "0"}">${fields}</div>
      <div class="approval-carousel-actions">
        <button type="button" class="approval-back" data-approval-back hidden aria-label="上一题">← 上一题</button>
        <div class="approval-dots" aria-hidden="true">${questions.length > 1 ? questions.map((_, index) => `<i class="${index === 0 ? "active" : ""}"></i>`).join("") : ""}</div>
        <button type="button" class="approval-next" data-approval-next ${isSingle ? "hidden" : ""}>下一题</button>
        <button type="submit" class="approval-submit" ${questions.length > 1 ? "hidden" : ""}>提交</button>
      </div>
    </form>`;
  }

  function approvalDecisionFormHtml(entry, evidence, options) {
    return `<form class="approval-structured-form" data-approval-decision-form data-approval-id="${escapeHtml(entry.approvalId)}" novalidate>
      <div class="approval-carousel" data-single="1">
        <div class="approval-question" role="group">
          <div class="approval-question-kicker">${escapeHtml(entry.title || "操作确认")}</div>
          ${entry.reason ? `<p>${escapeHtml(entry.reason)}</p>` : ""}
          ${evidence ? `<div class="approval-evidence">${evidence}</div>` : ""}
          <div class="approval-choice-grid">${options.map((option, index) => `
            <label><input type="radio" name="approval-decision" value="${escapeHtml(option.id)}" ${index === 0 ? "required" : ""}>
              <span><b>${escapeHtml(option.label)}</b><small>${escapeHtml(option.description || "")}</small></span></label>`).join("")}</div>
        </div>
      </div>
      <div class="approval-form-actions"><span></span><button type="submit">确认选择</button></div>
    </form>`;
  }

  function approvalSchemaFieldHtml(key, schema, required) {
    const label = schema?.title || key;
    const description = schema?.description || "";
    const enumValues = Array.isArray(schema?.enum) ? schema.enum :
      Array.isArray(schema?.oneOf) ? schema.oneOf.map((item) => item?.const) : [];
    const enumLabels = Array.isArray(schema?.oneOf) ? schema.oneOf.map((item) => item?.title) : enumValues;
    let control;
    if (schema?.type === "boolean") {
      control = `<label class="approval-switch"><input type="checkbox" ${schema.default ? "checked" : ""}><span>确认</span></label>`;
    } else if (enumValues.length) {
      control = `<select ${required ? "required" : ""}>${!required ? "<option value=\"\">请选择</option>" : ""}${enumValues.map((value, index) =>
        `<option value="${escapeHtml(value)}">${escapeHtml(enumLabels[index] || value)}</option>`).join("")}</select>`;
    } else {
      const type = ["number", "integer"].includes(schema?.type) ? "number" :
        schema?.format === "email" ? "email" : schema?.format === "uri" ? "url" :
        schema?.format === "date" ? "date" : schema?.format === "date-time" ? "datetime-local" : "text";
      control = `<input type="${type}" ${required ? "required" : ""} maxlength="2000" value="${escapeHtml(schema?.default ?? "")}">`;
    }
    return `<label class="approval-schema-field" data-field-key="${escapeHtml(key)}" data-value-type="${escapeHtml(schema?.type || "string")}">
      <span><b>${escapeHtml(label)}</b>${description ? `<small>${escapeHtml(description)}</small>` : ""}</span>${control}</label>`;
  }

  function approvalSchemaFormHtml(entry) {
    const schema = entry.approvalForm && typeof entry.approvalForm === "object" ? entry.approvalForm : {};
    const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const fields = Object.entries(properties).slice(0, 24)
      .map(([key, value]) => approvalSchemaFieldHtml(key, value, required.has(key))).join("");
    return `<form class="approval-structured-form" data-approval-mcp-form data-approval-id="${escapeHtml(entry.approvalId)}">
      ${fields || "<p>此连接器未提供可填写字段。</p>"}
      <div class="approval-form-actions"><button type="submit">确认并继续</button>
        <button type="button" class="secondary" data-approval-payload="decline" data-approval-id="${escapeHtml(entry.approvalId)}">拒绝</button></div></form>`;
  }

  function approvalHtml(entry) {
    const statusLabels = {
      accepted: "已允许本次操作",
      declined: "已拒绝",
      expired: "请求已失效",
    };
    const pending = entry.status === "pending";
    const typeLabels = {
      command: "COMMAND",
      file: "FILE CHANGE",
      network: "NETWORK",
      permissions: "PERMISSION",
      connector: "APP CONNECTOR",
      mcp: "MCP ELICITATION",
      user_input: "USER INPUT",
    };
    const evidence = [
      entry.host ? `<div><span>目标</span><code>${escapeHtml(`${entry.protocol || "https"}://${entry.host}`)}</code></div>` : "",
      entry.command ? `<div><span>命令</span><code>${escapeHtml(entry.command)}</code></div>` : "",
      entry.permissionSummary ? `<div><span>范围</span><code>${escapeHtml(entry.permissionSummary)}</code></div>` : "",
      entry.grantRoot ? `<div><span>目录</span><code>${escapeHtml(entry.grantRoot)}</code></div>` : "",
      entry.cwd ? `<div><span>位置</span><code>${escapeHtml(entry.cwd)}</code></div>` : "",
      entry.approvalUrl ? `<div><span>授权页</span><code>${escapeHtml(entry.approvalUrl)}</code></div>` : "",
    ].filter(Boolean).join("");
    const fallbackOptions = [
      { id: "accept", label: "允许一次", description: "仅批准当前这项操作", tone: "accepted" },
      { id: "decline", label: "拒绝并继续", description: "不执行此操作，换一种方式继续", tone: "declined" },
    ];
    const options = Array.isArray(entry.approvalOptions) && entry.approvalOptions.length
      ? entry.approvalOptions : fallbackOptions;
    const structuredHtml = !entry.approvalOptions?.length && entry.approvalQuestions?.length
      ? approvalQuestionFormHtml(entry)
      : !entry.approvalOptions?.length && entry.approvalForm
        ? approvalSchemaFormHtml(entry) : approvalDecisionFormHtml(entry, evidence, options);
    const resolvedLabel = entry.resolutionLabel || statusLabels[entry.status] || "已处理";
    const isUserInput = entry.approvalType === "user_input";
    const questionCount = Array.isArray(entry.approvalQuestions)
      ? entry.approvalQuestions.length : 0;
    const cleanTitle = isUserInput
      ? (questionCount > 1 ? "请完成以下选择" : (entry.title && entry.title !== "需要你的选择" ? entry.title : "请选择"))
      : (entry.title || "操作确认");
    const pageBadge = pending && isUserInput && questionCount > 1
      ? `<b data-approval-page>1 / ${questionCount}</b>`
      : (!pending ? `<b data-approval-page>${escapeHtml(statusLabels[entry.status] || "已处理")}</b>` : "");
    return `<section class="approval-card ${isUserInput ? "user-input" : ""} ${entry.status || "pending"}" data-approval-card="${escapeHtml(entry.approvalId)}" data-approval-type="${escapeHtml(entry.approvalType || "")}">
      <div class="approval-sheet-grabber" aria-hidden="true"></div>
      <header>
        <strong>${escapeHtml(cleanTitle)}</strong>
        <div class="approval-head-actions">${pageBadge}${pending ? `<button type="button" class="approval-minimize-btn" data-approval-minimize aria-label="暂时收起" title="暂时收起以查看对话">×</button>` : ""}</div>
      </header>
      ${pending ? structuredHtml
        : `<footer class="approval-resolution"><i></i><span>${escapeHtml(resolvedLabel)}</span></footer>`}
    </section>`;
  }

  function pendingApproval() {
    const messages = state.active?.messages || [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const pending = messages[i].stream?.findLast(entry => entry.kind === "approval" && entry.status === "pending");
      if (pending) return pending;
    }
    return null;
  }

  function renderApprovalDock() {
    const dock = $("#approvalDock");
    const panel = $("#approvalDockPanel");
    const entry = openingThread?.id === state.activeId ? null : pendingApproval();
    if (!entry) {
      dock.hidden = true;
      dock.classList.remove("submitting", "minimized");
      panel.innerHTML = "";
      delete panel.dataset.signature;
      delete dock.dataset.approvalId;
      document.body.classList.remove("approval-dock-open");
      return;
    }
    const isNewApproval = dock.dataset.approvalId !== entry.approvalId;
    const signature = JSON.stringify([
      entry.approvalId, entry.approvalType, entry.title, entry.reason,
      entry.approvalOptions, entry.approvalQuestions, entry.approvalForm,
      entry.command, entry.cwd, entry.host, entry.permissionSummary,
    ]);
    if (panel.dataset.signature !== signature) {
      const reopenLabel = entry.approvalType === "user_input" ? "有待回答的问题 · 点击继续" : "有待确认的操作 · 点击查看";
      panel.innerHTML = `<button type="button" class="approval-reopen-pill" data-approval-reopen><i aria-hidden="true"></i><span>${escapeHtml(reopenLabel)}</span></button>${approvalHtml(entry)}`;
      panel.dataset.signature = signature;
      const form = panel.querySelector("[data-approval-input-form]");
      const carousel = form?.querySelector("[data-approval-carousel]");
      if (carousel) {
        carousel.scrollLeft = 0;
        carousel.scrollTop = 0;
      }
      if (form) updateApprovalPageState(form, 0);
    }
    if (isNewApproval) {
      dock.dataset.approvalId = entry.approvalId;
      dock.classList.remove("minimized");
    }
    dock.hidden = false;
    document.body.classList.toggle("approval-dock-open", !dock.classList.contains("minimized"));
  }

  function approvalQuestionComplete(field) {
    const textInput = field?.querySelector(".approval-text-input");
    if (textInput) return Boolean(textInput.value.trim());
    const checked = [...(field?.querySelectorAll('input[type="radio"]:checked, input[type="checkbox"]:checked') || [])];
    if (!checked.length) return false;
    const hasOther = checked.some((item) => item.value === "__other__");
    if (hasOther && !field.querySelector(".approval-other-input")?.value.trim()) return false;
    return true;
  }

  function updateApprovalPageState(form, requestedIndex) {
    const slides = [...(form?.querySelectorAll("[data-approval-slide]") || [])];
    if (!slides.length) return;
    const index = Math.max(0, Math.min(slides.length - 1, requestedIndex));
    form.dataset.approvalPage = String(index);
    form.querySelector("[data-approval-back]").hidden = index === 0;
    form.querySelector("[data-approval-next]").hidden = index === slides.length - 1;
    form.querySelector(".approval-submit").hidden = index !== slides.length - 1;
    form.querySelectorAll(".approval-dots i").forEach((dot, dotIndex) =>
      dot.classList.toggle("active", dotIndex === index));
    const page = form.closest(".approval-card")?.querySelector("header [data-approval-page]");
    if (page && page !== form) page.textContent = `${index + 1} / ${slides.length}`;
  }

  function setApprovalPage(form, requestedIndex, smooth = true) {
    const carousel = form?.querySelector("[data-approval-carousel]");
    const slideCount = form?.querySelectorAll("[data-approval-slide]").length || 0;
    if (!carousel || !slideCount) return;
    const index = Math.max(0, Math.min(slideCount - 1, requestedIndex));
    updateApprovalPageState(form, index);
    carousel.scrollTo({
      left: index * carousel.clientWidth,
      behavior: smooth ? "smooth" : "auto",
    });
  }

  function streamGroupLabel(entries) {
    const commands = entries.filter((entry) => entry.kind === "command").length;
    const files = entries
      .filter((entry) => entry.kind === "file")
      .reduce((total, entry) => total + Math.max(1, Number(entry.count) || 1), 0);
    const web = entries.filter((entry) => entry.kind === "web").length;
    const collab = entries.filter((entry) => entry.kind === "collab").length;
    const reasoning = entries.filter((entry) => entry.kind === "reasoning").length;
    const plans = entries.filter((entry) => entry.kind === "plan").length;
    const tools = entries.filter((entry) => !["command", "file", "web", "collab", "reasoning", "plan", "compact", "review"].includes(entry.kind)).length;
    const parts = [];
    if (reasoning) parts.push(`思考 ${reasoning} 次`);
    if (plans) parts.push("更新计划");
    if (commands) parts.push(`执行 ${commands} 条命令`);
    if (files) parts.push(`修改 ${files} 个文件`);
    if (web) parts.push(`查询 ${web} 次`);
    if (collab) parts.push(`协同 ${collab} 次`);
    if (tools) parts.push(`调用 ${tools} 个工具`);
    return parts.join(" · ") || `处理 ${entries.length} 项操作`;
  }

  // Keep the data for a disclosure, but build its DOM only when requested.
  const renderedMessages = new WeakMap();
  function streamHtml(message, streamOverride) {
    const hasOverride = Array.isArray(streamOverride);
    const stream = hasOverride ? streamOverride
      : Array.isArray(message.stream) ? message.stream : [];
    if (!stream.length) {
      if (hasOverride) return "";
      const typing = !message.text &&
        (message.status === "queued" || message.status === "running");
      return `${typing
        ? `<div class="typing"><i></i><i></i><i></i></div>`
        : `<div class="assistant-text">${textHtml(message.text)}</div>`}
        ${activityHtml(message)}`;
    }
    const rendered = [];
    let actionBuffer = [];
    const flushActions = () => {
      if (!actionBuffer.length) return;
      if (actionBuffer.length === 1) {
        rendered.push(streamActionHtml(message, actionBuffer[0]));
      } else {
        const running = actionBuffer.some((entry) => entry.status === "running");
        const failed = actionBuffer.filter((entry) => entry.status === "failed").length;
        const groupStatus = running ? "running" : failed ? "failed" : "completed";
        const statusText = running ? "正在执行" : failed ? `${failed} 项未完成` : "执行完成";
        const key = processKey(message, `group:${actionBuffer[0].id}`);
        const lazy = !hasOverride && !state.expandedProcess.has(key);
        rendered.push(processDisclosure(`${streamGroupLabel(actionBuffer)} · ${statusText}`,
          lazy ? "" : actionBuffer.map((entry) => streamActionHtml(message, entry)).join(""),
          key, `stream-action-group ${groupStatus} ${actionBuffer.some((entry) => entry.kind === "command" && entry.status === "running") ? "command-running" : ""}`,
          lazy ? `data-action-start="${stream.indexOf(actionBuffer[0])}" data-action-count="${actionBuffer.length}"` : ""));
      }
      actionBuffer = [];
    };
    stream.forEach((entry) => {
      if (entry.kind === "message") {
        flushActions();
        if (!entry.text) return;
        const phase = entry.phase === "final_answer" ? "final" : "commentary";
        rendered.push(`<div data-stream-id="${escapeHtml(entry.id)}" class="stream-message ${phase} ${entry.status || ""}">${textHtml(entry.text)}</div>`);
        return;
      }
      if (entry.kind === "image") {
        flushActions();
        const image = (message.images || []).find((candidate) => candidate.id === entry.imageId);
        if (image) rendered.push(inlineImageHtml(image, "execution-image"));
        return;
      }
      if (entry.kind === "approval") {
        flushActions();
        if (entry.status === "pending") {
          const firstQuestion = Array.isArray(entry.approvalQuestions) && entry.approvalQuestions[0]?.question
            ? String(entry.approvalQuestions[0].question).trim() : "";
          const label = entry.approvalType === "user_input"
            ? (firstQuestion || entry.title || "有待回答的问题")
            : (entry.title || "有待确认的操作");
          rendered.push(`<button type="button" class="inline-approval-chip" data-approval-open-inline="${escapeHtml(entry.approvalId || "")}"><i aria-hidden="true"></i><span>${escapeHtml(label)}</span><b>去回答 ›</b></button>`);
        }
        return;
      }
      actionBuffer.push(entry);
    });
    flushActions();
    const entries = rendered.join("");
    const showTyping = message.status === "running" &&
      !stream.some((entry) => entry.kind === "message" && entry.status === "running");
    return `${entries}${showTyping ? `<div class="typing"><i></i><i></i><i></i></div>` : ""}`;
  }

  function completedParts(message) {
    const stream = Array.isArray(message.stream) ? message.stream : [];
    const finalEntries = stream.filter((entry) =>
      entry.kind === "message" && entry.phase === "final_answer" && String(entry.text || "").trim());
    const fallbackMessageEntry = !finalEntries.length && !String(message.text || "").trim()
      ? stream.filter((entry) => entry.kind === "message" && String(entry.text || "").trim()).at(-1)
      : null;
    const finalEntry = finalEntries.at(-1) || fallbackMessageEntry;
    const processEntries = stream.filter((entry) => entry !== finalEntry && entry.kind !== "approval" && entry.kind !== "image");
    return { finalEntry, processEntries };
  }

  function completedMessageHtml(message) {
    const { finalEntry, processEntries } = completedParts(message);
    const key = processKey(message, "process");
    const lazy = !state.expandedProcess.has(key);
    const processHtml = lazy ? "" : streamHtml(message, processEntries) || activityHtml(message);
    const processCount = processEntries.length || visibleActivities(message).length;
    const duration = formatTaskDuration(taskDurationMs(message));
    const failed = message.status === "failed";
    const interrupted = message.status === "interrupted";
    const stateLabel = failed ? "执行未完成" : interrupted ? "执行已暂停" : "执行过程";
    const resultText = finalEntry?.text || message.text || (failed ? "任务未完成。" : "任务已完成。");
    const processSummary = processCount ? processDisclosure(
      `${stateLabel} · ${processCount ? `${processCount} 项 · ` : ""}${duration}`,
      processHtml, key, `completed-process ${message.status || "completed"}`, lazy ? "data-lazy-process" : "")
      : (failed || interrupted) ? `<p class="process-line">${stateLabel} · ${duration}</p>` : "";
    return `${processSummary}<div class="completed-result"><div class="stream-message final ${message.status || "completed"}">${textHtml(resultText)}</div></div>`;
  }

  function copyTextToClipboard(text) {
    const value = String(text || "");
    if (!value) return Promise.resolve(false);
    if (navigator.clipboard?.writeText) {
      return navigator.clipboard.writeText(value).then(() => true).catch(() => fallbackCopy(value));
    }
    return Promise.resolve(fallbackCopy(value));
  }

  function fallbackCopy(value) {
    try {
      const area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function messagePlainText(message) {
    if (!message) return "";
    if (message.role === "user") return String(message.text || "").trim();
    const stream = Array.isArray(message.stream) ? message.stream : [];
    const finalEntries = stream.filter((entry) =>
      entry.kind === "message" && entry.phase === "final_answer" && String(entry.text || "").trim());
    return String(finalEntries.at(-1)?.text || message.text || "").trim();
  }

  function messageInnerHtml(message) {
    const files = (message.attachments || []).map(attachmentHtml).join("");
    const msgId = escapeHtml(message.sourceMessageId || message.id || "");
    const copyIcon = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
    const editIcon = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
    if (message.role === "user") {
      const canAct = message.status !== "sending" && Boolean(String(message.text || "").trim());
      const toolBadgeLabel = message.toolMode ? (GEMINI_TOOL_MODES[message.toolMode]?.label || (message.toolMode === "research_run" ? "Deep Research · 执行中" : "")) : "";
      const toolBadgeHtml = toolBadgeLabel ? `<div class="msg-tool-badge"><span>✦</span>${escapeHtml(toolBadgeLabel)}</div>` : "";
      return `<div class="bubble">${toolBadgeHtml}${message.text
        ? `<div class="user-message-copy"><div class="user-message-rich">${textHtml(message.text)}</div></div>
          <button type="button" class="user-message-toggle" aria-expanded="false" hidden>展开全文</button>`
        : ""}${files ? `<div class="message-files">${files}</div>` : ""}</div>
        <div class="message-meta-row">
          <time>${message.status === "sending"
            ? (message.steeredInto ? "正在引导" : "正在发送")
            : `${message.steeredInto ? "已引导 · " : ""}${formatDate(message.createdAt)}${message.senderDeviceLabel ? ` · ${escapeHtml(message.senderDeviceLabel)}${message.senderDeviceLabel === state.currentDeviceLabel ? "（本机）" : ""}` : ""}${message.status === "failed" ? " · 发送失败，可重试" : ""}`}</time>
          ${canAct ? `<div class="message-actions">
            <button type="button" class="message-action-btn" data-msg-copy="${msgId}" title="复制消息">${copyIcon}<span>复制</span></button>
            <button type="button" class="message-action-btn" data-msg-edit="${msgId}" title="填入输入框编辑重发">${editIcon}<span>编辑重发</span></button>
          </div>` : ""}
        </div>`;
    }
    const finished = ["completed", "failed", "interrupted"].includes(message.status);
    const streamedImageIds = new Set(
      (message.stream || []).filter((entry) => entry.kind === "image").map((entry) => entry.imageId));
    const cardIds = new Set((message.artifacts || []).filter(isImageArtifact).map((artifact) => artifact.id));
    const deliveredImages = (message.images || [])
      .filter((image) => !cardIds.has(image.artifactId) && (finished || !streamedImageIds.has(image.id)))
      .map((image) => inlineImageHtml(image, "delivery-image"))
      .join("");
    const hasCopyable = Boolean(messagePlainText(message));
    const allMsgs = state.active?.messages || [];
    const isLatestAssistant = allMsgs.length > 0 && allMsgs[allMsgs.length - 1]?.id === message.id;
    const researchPlanHtml = finished && message.status === "completed" && message.toolMode === "research" && isLatestAssistant
      ? `<div class="research-plan-card" data-research-plan="${escapeHtml(message.id)}">
          <div class="research-plan-copy">
            <strong>✦ 研究计划已就绪</strong>
            <small>确认后将展开多轮联网检索并生成完整报告</small>
          </div>
          <div class="research-plan-actions">
            <button type="button" class="research-btn-secondary" data-research-edit>修改计划</button>
            <button type="button" class="research-btn-primary" data-research-start>开始深度研究</button>
          </div>
        </div>`
      : "";
    return `<div class="assistant-body">
      ${finished
        ? completedMessageHtml(message) : streamHtml(message)}
      ${deliveredImages ? `<div class="message-image-gallery">${deliveredImages}</div>` : ""}
      ${artifactPreviewHtml(message)}
      ${researchPlanHtml}
      <div class="message-meta-row">
        <time>${formatDate(message.createdAt)}</time>
        ${finished && hasCopyable ? `<div class="message-actions">
          <button type="button" class="message-action-btn" data-msg-copy="${msgId}" title="复制回答（Ctrl+Shift+C）">${copyIcon}<span>复制</span></button>
        </div>` : ""}
      </div>
    </div>`;
  }

  function fingerprint(message) {
    const source = JSON.stringify([
      message.role, message.status, message.text, message.attachments,
      message.activity, message.stream, message.images, message.artifacts,
      message.livePreview, message.previewVersions, message.steeredInto,
      message.startedAt, message.completedAt,
      message.sourceMessageId, message.segmentIndex, message.steerAtStreamIndex,
    ]);
    let hash = 2166136261;
    for (let index = 0; index < source.length; index += 1) {
      hash ^= source.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return `${source.length}-${hash >>> 0}`;
  }

  function scrollToBottom() {
    const stage = $("#chatStage");
    const previous = stage.style.scrollBehavior;
    stage.style.scrollBehavior = "auto";
    stage.scrollTop = $("#welcome").hidden ? stage.scrollHeight : 0;
    requestAnimationFrame(() => { stage.style.scrollBehavior = previous; });
  }

  let rotationAnchor = null;
  let latestPinned = true;
  let lastLandscape = matchMedia("(orientation: landscape)").matches;
  let messageRenderEpoch = 0;
  let pendingLatestConversationId = "";
  let conversationOpenEpoch = 0;

  function distanceFromBottom() {
    const stage = $("#chatStage");
    return Math.max(0, stage.scrollHeight - stage.scrollTop - stage.clientHeight);
  }

  function scrollOpenedConversationToLatest(id, clearPending = false) {
    const epoch = ++conversationOpenEpoch;
    setTimeout(() => {
      if (epoch !== conversationOpenEpoch || state.activeId !== id) return;
      scrollToBottom();
      latestPinned = true;
      if (clearPending && pendingLatestConversationId === id) {
        pendingLatestConversationId = "";
      }
    }, 0);
  }

  function captureMessageScrollAnchor() {
    const stage = $("#chatStage");
    const stageTop = stage.getBoundingClientRect().top;
    const visible = [...$("#messageList").children].find((message) =>
      message.getBoundingClientRect().bottom > stageTop + 1);
    return {
      stickToLatest: latestPinned || distanceFromBottom() < 180,
      bottomGap: distanceFromBottom(),
      scrollTop: stage.scrollTop,
      messageId: visible?.dataset.message || "",
      offset: visible ? visible.getBoundingClientRect().top - stageTop : 0,
    };
  }

  function restoreMessageScrollAnchor(anchor, epoch) {
    if (!anchor || epoch !== messageRenderEpoch) return;
    const stage = $("#chatStage");
    if (anchor.stickToLatest) {
      scrollToBottom();
      latestPinned = true;
      return;
    }
    const message = anchor.messageId
      ? $("#messageList").querySelector(`[data-message="${CSS.escape(anchor.messageId)}"]`)
      : null;
    if (message) {
      const stageTop = stage.getBoundingClientRect().top;
      stage.scrollTop += message.getBoundingClientRect().top - stageTop - anchor.offset;
    } else if (Number.isFinite(anchor.bottomGap)) {
      stage.scrollTop = Math.max(
        0, stage.scrollHeight - stage.clientHeight - anchor.bottomGap);
    } else {
      stage.scrollTop = anchor.scrollTop;
    }
    latestPinned = distanceFromBottom() < 180;
  }

  function captureRotationAnchor() {
    if (rotationAnchor) return;
    const stage = $("#chatStage");
    const stageTop = stage.getBoundingClientRect().top;
    const visible = [...$("#messageList").children].find((message) =>
      message.getBoundingClientRect().bottom > stageTop + 1);
    rotationAnchor = {
      stickToLatest: latestPinned || distanceFromBottom() < 180,
      bottomGap: distanceFromBottom(),
      messageId: visible?.dataset.message || "",
      offset: visible ? visible.getBoundingClientRect().top - stageTop : 0,
    };
  }

  function restoreRotationAnchor(anchor) {
    if (!anchor) return;
    const stage = $("#chatStage");
    if (anchor.stickToLatest) {
      scrollToBottom();
      latestPinned = true;
      return;
    }
    const message = anchor.messageId
      ? $("#messageList").querySelector(`[data-message="${CSS.escape(anchor.messageId)}"]`)
      : null;
    if (message) {
      const stageTop = stage.getBoundingClientRect().top;
      stage.scrollTop += message.getBoundingClientRect().top - stageTop - anchor.offset;
    } else {
      stage.scrollTop = Math.max(
        0, stage.scrollHeight - stage.clientHeight - anchor.bottomGap);
    }
    latestPinned = distanceFromBottom() < 180;
  }

  function beginOrientationChange() {
    captureRotationAnchor();
  }

  function finishViewportResize() {
    const landscape = matchMedia("(orientation: landscape)").matches;
    if (landscape !== lastLandscape && !rotationAnchor) captureRotationAnchor();
    lastLandscape = landscape;
    clearTimeout(collapseResizeTimer);
    collapseResizeTimer = setTimeout(() => {
      const anchor = rotationAnchor;
      renderMessages(true, true);
      requestAnimationFrame(() => requestAnimationFrame(() => restoreRotationAnchor(anchor)));
      setTimeout(() => {
        restoreRotationAnchor(anchor);
        if (rotationAnchor === anchor) rotationAnchor = null;
      }, 240);
    }, 120);
  }

  $("#chatStage").addEventListener("scroll", () => {
    if (!rotationAnchor) latestPinned = distanceFromBottom() < 180;
  }, { passive: true });
  window.addEventListener("orientationchange", beginOrientationChange);
  window.screen.orientation?.addEventListener?.("change", beginOrientationChange);
  window.addEventListener("resize", finishViewportResize);

  function measureUserMessage(article, message) {
    if (message.role !== "user" || !message.text) return;
    const copy = article.querySelector(".user-message-copy");
    const content = copy?.querySelector(".user-message-rich");
    const button = article.querySelector(".user-message-toggle");
    if (!copy || !content || !button) return;
    const style = getComputedStyle(content);
    const lineHeight = Number.parseFloat(style.lineHeight) ||
      Number.parseFloat(style.fontSize) * 1.65;
    const needsCollapse = content.scrollHeight > lineHeight * 7 + 2;
    const expanded = needsCollapse && state.expandedMessages.has(message.id);
    return { article, button, needsCollapse, expanded };
  }

  function applyUserCollapse({ article, button, needsCollapse, expanded }) {
    article.classList.toggle("long-message", needsCollapse);
    article.classList.toggle("expanded", expanded);
    button.hidden = !needsCollapse;
    button.textContent = expanded ? "收起" : "展开全文";
    button.setAttribute("aria-expanded", String(expanded));
  }

  function streamBoundaryForSteer(stream, steer, minimum) {
    const recorded = Number(steer.steerAtStreamIndex);
    if (Number.isInteger(recorded) && recorded >= 0) {
      return Math.max(minimum, Math.min(stream.length, recorded));
    }
    const steeredAt = Date.parse(steer.createdAt || "");
    if (!Number.isFinite(steeredAt)) return stream.length;
    const nextIndex = stream.findIndex((entry, index) =>
      index >= minimum && Date.parse(entry.createdAt || "") > steeredAt);
    return nextIndex < 0 ? stream.length : nextIndex;
  }

  function splitAssistantAroundSteers(message, steers) {
    if (!steers.length) return [message];
    const stream = Array.isArray(message.stream) ? message.stream : [];
    const allStreamImageIds = new Set(
      stream.filter((entry) => entry.kind === "image").map((entry) => entry.imageId));
    const result = [];
    let start = 0;
    let segmentIndex = 0;

    const makeSegment = (end, finalSegment, anchorSteer = null) => {
      const segmentStream = stream.slice(start, end);
      const segmentImageIds = new Set(
        segmentStream.filter((entry) => entry.kind === "image").map((entry) => entry.imageId));
      const images = (message.images || []).filter((image) =>
        segmentImageIds.has(image.id) ||
        (finalSegment && (image.source === "delivery" || !allStreamImageIds.has(image.id))));
      const segment = {
        ...message,
        id: segmentIndex === 0
          ? message.id
          : `${message.id}--continuation-${segmentIndex}`,
        sourceMessageId: message.id,
        segmentIndex,
        stream: segmentStream,
        images,
        artifacts: finalSegment ? message.artifacts : [],
        previewVersions: finalSegment ? message.previewVersions : [],
        livePreview: finalSegment ? message.livePreview : null,
        text: finalSegment ? message.text : "",
        activity: finalSegment
          ? message.activity
          : (segmentIndex === 0 && !segmentStream.length ? message.activity : []),
        status: finalSegment ? message.status : "completed",
        createdAt: anchorSteer?.createdAt || message.createdAt,
      };
      segmentIndex += 1;
      start = end;
      return segment;
    };

    steers.forEach((steer) => {
      const boundary = streamBoundaryForSteer(stream, steer, start);
      const hasVisiblePriorOutput = boundary > start ||
        (result.length === 0 && (message.text || (message.activity || []).length));
      if (hasVisiblePriorOutput) result.push(makeSegment(boundary, false));
      result.push(steer);
    });
    result.push(makeSegment(stream.length, true, steers.at(-1)));
    return result;
  }

  // Streaming DOM updates preserve text nodes, code scroll and disclosure state.
  function patchStreamingMessage(target, html) {
    const template = document.createElement("template");
    template.innerHTML = html;
    const key = node => node.nodeType === 1
      ? node.id || node.getAttribute("data-stream-id") || node.getAttribute("data-process-key") || "" : "";
    const compatible = (left, right) => left && left.nodeType === right.nodeType &&
      left.nodeName === right.nodeName && key(left) === key(right);
    const patch = (parent, nextParent) => {
      const keyed = new Map([...parent.childNodes].filter(key).map(node => [key(node), node]));
      let current = parent.firstChild;
      for (const next of nextParent.childNodes) {
        const existing = key(next) ? keyed.get(key(next)) : current;
        if (!compatible(existing, next)) {
          const added = next.cloneNode(true);
          parent.insertBefore(added, current);
          continue;
        }
        if (existing !== current) parent.insertBefore(existing, current);
        if (!existing.isEqualNode(next)) {
          if (existing.nodeType === 3 || existing.nodeType === 8) existing.nodeValue = next.nodeValue;
          else {
            for (const attr of [...existing.attributes]) {
              if (existing.nodeName === "DETAILS" && attr.name === "open") continue;
              if (!next.hasAttribute(attr.name)) existing.removeAttribute(attr.name);
            }
            for (const attr of next.attributes) {
              if (existing.nodeName === "DETAILS" && attr.name === "open") continue;
              if (existing.getAttribute(attr.name) !== attr.value) existing.setAttribute(attr.name, attr.value);
            }
            patch(existing, next);
          }
        }
        current = existing.nextSibling;
      }
      while (current) { const next = current.nextSibling; current.remove(); current = next; }
    };
    patch(target, template.content);
  }

  let messageRenderFrame = 0;
  function scheduleMessageRender() {
    if (messageRenderFrame) return;
    messageRenderFrame = requestAnimationFrame(() => {
      messageRenderFrame = 0;
      renderMessages(true);
    });
  }

  function renderMessages(keepPosition = false, remeasure = false) {
    if (messageRenderFrame) { cancelAnimationFrame(messageRenderFrame); messageRenderFrame = 0; }
    const list = $("#messageList");
    const scrollAnchor = keepPosition ? (latestPinned ? { stickToLatest: true } : captureMessageScrollAnchor()) : null;
    const renderEpoch = ++messageRenderEpoch;
    const messages = [...(state.active?.messages || [])];
    if (state.optimisticMessage) {
      const runningIndex = messages.findLastIndex((message) =>
        message.role === "assistant" &&
        (message.status === "queued" || message.status === "running"));
      messages.splice(runningIndex >= 0 ? runningIndex + 1 : messages.length, 0, state.optimisticMessage);
    }
    // Split an active assistant turn at each steering boundary so new output appears
    // below the user's guidance instead of making that guidance trail the whole turn.
    const steeringByAssistant = new Map();
    const loadedAssistantIds = new Set(messages.filter((m) => m.role === "assistant").map((m) => m.id));
    messages.forEach((message) => {
      if (!message.steeredInto) return;
      const steering = steeringByAssistant.get(message.steeredInto) || [];
      steering.push(message);
      steeringByAssistant.set(message.steeredInto, steering);
    });
    const orderedMessages = [];
    messages.forEach((message) => {
      if (message.steeredInto && loadedAssistantIds.has(message.steeredInto)) return;
      const steers = steeringByAssistant.get(message.id) || [];
      orderedMessages.push(...(
        message.role === "assistant"
          ? splitAssistantAroundSteers(message, steers)
          : [message, ...steers]
      ));
    });
    const opening = Boolean(openingThread && openingThread.id === state.activeId);
    $("#welcome").hidden = opening || !initialConversationReady || orderedMessages.length > 0;
    list.setAttribute("aria-busy", String(opening));
    let hint = document.getElementById("conversationLoading");
    if (opening && !orderedMessages.length) {
      if (!hint) {
        hint = document.createElement("div");
        hint.id = "conversationLoading";
        hint.setAttribute("role", "status");
        hint.style.cssText = "position:absolute;top:30%;left:10%;width:80%;text-align:center;opacity:.7;font-size:14px;pointer-events:none";
        list.before(hint);
      }
      hint.textContent = "正在读取对话…";
    } else hint?.remove();
    renderComposerProjectStrip();
    $("#chatStage").classList.toggle("empty-conversation", orderedMessages.length === 0);
    if (!orderedMessages.length) $("#chatStage").scrollTop = 0;
    $("#chatTitle").textContent = state.active?.title || "Witt";
    const liveIds = new Set(orderedMessages.map((message) => message.id));
    let changed = false;
    list.querySelectorAll(":scope > .message").forEach((node) => {
      if (!liveIds.has(node.dataset.message)) {
        node.remove();
        changed = true;
      }
    });
    const messageNodes = new Map([...list.children].map(node => [node.dataset.message, node]));
    const measure = [];
    orderedMessages.forEach((message, index) => {
      let article = messageNodes.get(message.id);
      const isNew = !article;
      if (isNew) {
        article = document.createElement("article");
        article.dataset.message = message.id;
      }
      // Delta merges retain prefix objects. Only the local pending message mutates in place.
      const reuse = message !== state.optimisticMessage && renderedMessages.get(article) === message;
      const signature = reuse && article.dataset.fingerprint || fingerprint(message);
      const dirty = article.dataset.fingerprint !== signature;
      renderedMessages.set(article, message);
      if (dirty) {
        article.className = `message ${message.role} ${message.status || ""} ${message.steeredInto ? "guided" : ""}`;
        const html = messageInnerHtml(message);
        if (!isNew && message.role === "assistant" && article.dataset.status === "running" && message.status === "running") {
          patchStreamingMessage(article, html);
        } else article.innerHTML = html;
        article.dataset.status = message.status || "";
        article.dataset.fingerprint = signature;
        changed = true;
      }
      const reference = list.children[index];
      if (reference !== article) {
        list.insertBefore(article, reference || null);
        changed = true;
      }
      if ((dirty || remeasure) && message.role === "user") {
        article.classList.remove("long-message");
        measure.push([article, message]);
      }
    });
    // Read all heights after insertions, then write classes without forcing layout per row.
    measure.map(([article, message]) => measureUserMessage(article, message)).filter(Boolean).forEach(applyUserCollapse);
    if (changed) {
      requestAnimationFrame(() => {
        if (renderEpoch !== messageRenderEpoch) return;
        if (keepPosition) restoreMessageScrollAnchor(scrollAnchor, renderEpoch);
        else {
          scrollToBottom();
          latestPinned = true;
        }
      });
    }
    const busy = messages.some((message) =>
      message.role === "assistant" &&
      (message.status === "queued" || message.status === "running"));
    renderApprovalDock();
    setBusy(busy);
    renderTaskStatus();
    if (!opening) renderArtifactWorkspace({ autoOpen: true });
    for (const [key, transfer] of state.artifactDownloads) applyArtifactDownload(key, transfer);
    clearTimeout(pollTimer);
    if (!state.supportsSse && busy && state.activeId && state.appVisible) {
      pollTimer = setTimeout(requestActiveConversationSync, 1200);
    }
  }

  function requestActiveConversationSync() {
    if (!state.appVisible || !state.activeId || state.supportsSse) return;
    const nativeBridge = bridge();
    if (typeof nativeBridge?.requestConversationDelta === "function") {
      nativeBridge.requestConversationDelta(state.activeId);
    } else {
      nativeBridge?.requestConversation?.(state.activeId);
    }
  }

  function setAppVisible(visible) {
    state.appVisible = Boolean(visible);
    document.body.classList.toggle("power-paused", !state.appVisible);
    clearTimeout(pollTimer);
    clearTimeout(summaryTimer);
    summaryTimer = 0;
    if (!state.appVisible) {
      saveDraft();
      // Native Android keeps a short SSE grace period so brief app switches reconnect instantly.
      if (state.supportsSse && !state.nativeInitialized) bridge()?.unsubscribeConversationEvents?.();
      return;
    }
    scheduleSummaryRefresh();
    applyTheme(document.documentElement.dataset.themePreference || "system");
    if (state.supportsSse && state.activeId) {
      bridge()?.subscribeConversationEvents?.(state.activeId);
    } else if (state.busy && state.activeId) {
      pollTimer = setTimeout(requestActiveConversationSync, 120);
    }
  }

  function setBusy(busy) {
    state.busy = busy;
    if (!busy) state.pausing = false;
    $("#messageInput").disabled = false;
    $("#attachButton").disabled = state.transmitting;
    $(".composer").classList.toggle("has-active-turn", busy);
    refreshActionButton();
    $("#composerHint").textContent = busy
      ? "处理中 · 你可以继续补充要求"
      : `由 ${profileProvider(state.codexProfile)==="gpt" ? "GPT" : profileProvider(state.codexProfile)==="claude" ? "Claude" : "Gemini"} 处理 · 重要操作会先确认`;
  }

  function hasComposerContent() {
    return Boolean($("#messageInput").value.trim() || state.attachments.size);
  }

  function refreshActionButton() {
    const button = $("#sendButton");
    const canGuide = hasComposerContent();
    button.classList.toggle("sending", state.transmitting);
    button.classList.toggle("working", state.busy && !canGuide && !state.transmitting);
    button.classList.toggle("pausing", state.pausing);
    button.disabled = state.transmitting || state.pausing || (!state.busy && !canGuide);
    button.setAttribute("aria-label",
      state.busy && !canGuide ? "暂停当前执行" : state.busy ? "发送引导" : "发送");
  }

  function renderAttachments() {
    const files = [...state.attachments.values()];
    $("#attachmentStrip").innerHTML = files.map((file) => {
      const meta = fileVisualMeta(file);
      const isThumb = Boolean(file.previewUrl && meta.kind === "image");
      const progress = Math.max(0, Math.min(100, Number(file.progress || 0)));
      const subText = file.state === "uploading"
        ? (file.label || `上传中 ${progress}%`)
        : file.state === "error"
          ? (file.label || "上传失败")
          : `${meta.ext} · ${formatBytes(file.size)}`;
      if (isThumb) {
        return `<div class="attachment-chip is-image ${escapeHtml(file.state || "")}" data-file-kind="image" title="${escapeHtml(file.name)}">
          <img class="attachment-thumb" src="${escapeHtml(file.previewUrl)}" alt="${escapeHtml(file.name)}">
          ${file.state === "uploading" ? `<span class="attachment-thumb-badge">${progress}%</span>` : ""}
          <button type="button" class="attachment-remove" data-remove-file="${escapeHtml(file.id)}" ${file.state === "uploading" ? "disabled" : ""} aria-label="移除 ${escapeHtml(file.name)}">×</button>
          <i class="attachment-progress" style="width:${progress}%"></i>
        </div>`;
      }
      return `<div class="attachment-chip is-file ${escapeHtml(file.state || "")}" data-file-kind="${meta.kind}" title="${escapeHtml(file.name)}">
        <span class="attachment-icon" aria-hidden="true">${meta.icon}</span>
        <span class="attachment-info"><strong>${escapeHtml(file.name)}</strong><small>${escapeHtml(subText)}</small></span>
        <button type="button" class="attachment-remove" data-remove-file="${escapeHtml(file.id)}" ${file.state === "uploading" ? "disabled" : ""} aria-label="移除 ${escapeHtml(file.name)}">×</button>
        <i class="attachment-progress" style="width:${progress}%"></i>
      </div>`;
    }).join("");
    $("#attachmentStrip").classList.toggle("visible", files.length > 0);
    refreshActionButton();
  }

  const GEMINI_TOOL_MODES = {
    canvas: {
      id: "canvas",
      label: "Canvas 画布",
      shortLabel: "Canvas",
      promptPrefix: "[Canvas 交互画布模式] 请制作一个自包含的单文件交互网页（.html），不要使用外部 CDN 或网络请求，完成后按规范提供实时预览并交付。",
    },
    research: {
      id: "research",
      label: "Deep Research",
      shortLabel: "深度研究",
      promptPrefix: "[Deep Research 深度研究模式] 请先进行充分的多角度联网检索与交叉验证，再输出结构清晰、论据扎实的深度研究报告，并附关键参考来源。",
    },
    image: {
      id: "image",
      label: "生成图片",
      shortLabel: "生图",
      promptPrefix: "[生成图片模式] 请根据以下要求创作高质量图片，并将生成的图片文件直接交付给我。",
    },
    search: {
      id: "search",
      label: "联网搜索",
      shortLabel: "搜索",
      promptPrefix: "[联网搜索模式] 请先联网检索最新、权威的公开信息后再作答，并附上参考链接。",
    },
  };

  function renderActiveTool() {
    const tool = state.activeTool ? GEMINI_TOOL_MODES[state.activeTool] : null;
    const btn = $("#toolsButton");
    const labelEl = $("#toolsButtonLabel");
    const clearEl = $("#clearActiveTool");
    if (btn) btn.classList.toggle("is-active", Boolean(tool));
    if (labelEl) labelEl.textContent = tool ? tool.shortLabel : "工具";
    if (clearEl) clearEl.hidden = !tool;
    document.querySelectorAll("#toolsMenu [data-tool-mode]").forEach((item) => {
      item.classList.toggle("selected", item.dataset.toolMode === state.activeTool);
    });
  }

  function setActiveTool(modeId) {
    state.activeTool = modeId && GEMINI_TOOL_MODES[modeId]
      ? (state.activeTool === modeId ? null : modeId)
      : null;
    renderActiveTool();
    setToolsMenu(false);
    $("#messageInput")?.focus();
  }

  function setToolsMenu(open) {
    const menu = $("#toolsMenu");
    if (!menu) return;
    const expanded = Boolean(open);
    if (expanded) {
      setAttachmentMenu(false);
      setQuickModelMenu(false);
    }
    menu.classList.toggle("open", expanded);
    menu.setAttribute("aria-hidden", String(!expanded));
    $("#toolsButton")?.setAttribute("aria-expanded", String(expanded));
    const anyOpen = expanded || $("#attachmentMenu")?.classList.contains("open");
    $(".composer-wrap")?.classList.toggle("menu-open", Boolean(anyOpen));
  }

  function setAttachmentMenu(open) {
    const menu = $("#attachmentMenu");
    const expanded = Boolean(open);
    if (expanded) {
      const toolsMenu = $("#toolsMenu");
      if (toolsMenu?.classList.contains("open")) {
        toolsMenu.classList.remove("open");
        toolsMenu.setAttribute("aria-hidden", "true");
        $("#toolsButton")?.setAttribute("aria-expanded", "false");
      }
      setQuickModelMenu(false);
    }
    menu.classList.toggle("open", expanded);
    menu.setAttribute("aria-hidden", String(!expanded));
    const anyOpen = expanded || $("#toolsMenu")?.classList.contains("open");
    $(".composer-wrap").classList.toggle("menu-open", Boolean(anyOpen));
    $("#attachButton").setAttribute("aria-expanded", String(expanded));
  }

  function selectConversation(id) {
    if (!id) return;
    if (state.transmitting) { toast("消息正在送达，完成后即可切换对话"); return; }
    closeDrawer();
    if (state.activeId === id && (state.active?.id === id || openingThread?.id === id) && !state.switchFailed) {
      scrollOpenedConversationToLatest(id);
      return;
    }
    hideSelectionQuoteBar();
    saveDraft();
    rememberTurn(state.active);
    closeArtifact();
    const frame = $("#artifactFrame");
    if (frame?.dataset.version) {
      delete frame.dataset.version;
      frame.src = "about:blank";
    }
    state.artifactKey = "";
    state.artifactAutoOpened = "";
    state.artifactDismissed = "";
    state.activeTool = null;
    renderActiveTool();
    setToolsMenu(false);
    state.activeId = id;
    state.active = null;
    state.optimisticMessage = null;
    state.loadingOlder = false;
    state.olderRequest = null;
    state.switchFailed = false;
    const ticket = openingThread = { id };
    latestPinned = true;
    pendingLatestConversationId = id;
    localStorage.setItem("wit_active_conversation", id);
    restoreDraft();
    // Start the read before rebuilding the message DOM. Keep sidebar buttons in place.
    if (state.supportsSse && state.appVisible) {
      bridge()?.subscribeConversationEvents?.(id);
    } else bridge()?.requestConversation?.(id);
    if (openingThread !== ticket) return;
    for (const row of $("#conversationList").querySelectorAll(".conversation-row")) {
      row.classList.toggle("active", row.dataset.id === id);
    }
    setConnected(true, "读取对话中");
    const summary = state.conversations.find(item => item.id === id);
    const canRestore = state.browser && state.authenticated && verifiedConversationIds.has(id);
    const cached = canRestore && recentTurns.get(id);
    if (cached) {
      applyConversation(cached, false, true);
      return;
    }
    renderMessages();
    if (canRestore && state.cacheScope && summary?.updatedAt) {
      readCachedRecord(`conversation-tail:${id}`).then(tail => {
        if (ticket !== openingThread || state.activeId !== id || state.active || state.transmitting ||
            !verifiedConversationIds.has(id) || tail?.id !== id || !Array.isArray(tail.messages) ||
            tail.updatedAt !== summary.updatedAt) return;
        applyConversation(tail, false, true);
      }).catch(() => {});
    }
  }

  function mergeVisibleConversation(conversation) {
    if (!conversation) return conversation;
    const current = state.active;
    if (current?.id === conversation.id && Number.isInteger(conversation.messageOffset) &&
        Number.isInteger(current.messageOffset) && conversation.messageOffset >= current.messageOffset) {
      const prefixLength = conversation.messageOffset - current.messageOffset;
      if (prefixLength <= current.messages.length) {
        return { ...conversation, messages: [...current.messages.slice(0, prefixLength), ...conversation.messages],
          messageOffset: current.messageOffset, hasMore: current.messageOffset > 0,
          historyBefore: current.historyBefore || conversation.historyBefore };
      }
    }
    return conversation;
  }

  function applyConversation(conversation, streaming = false, cached = false) {
    if (!conversation || conversation.id !== state.activeId) return;
    if (!cached) { openingThread = null; state.switchFailed = false; }
    initialConversationReady = true;
    const wasBusy = state.busy;
    conversation = preservePendingModel(mergeVisibleConversation(conversation));
    state.active = conversation;
    const prevModel = state.model;
    const prevReasoning = state.reasoning;
    const prevAccessMode = state.accessMode;
    const prevProfile = state.codexProfile;
    const prevWorkDir = state.workDir;
    const prevProjectId = state.workspaceProjectId;
    state.model = conversation.model || state.model;
    state.reasoning = conversation.reasoning || state.reasoning;
    state.accessMode = conversation.accessMode || state.accessMode;
    const nextProfile = conversation.codexProfile || "default";
    const profileChanged = prevProfile !== nextProfile;
    if (profileChanged) {
      state.draftModel = null;
      state.draftReasoning = null;
      state.usage = null;
      state.usageStale = false;
    }
    state.codexProfile = nextProfile;
    state.workDir = conversation.workDir || "";
    state.workspaceProjectId = conversation.workspaceProjectId || null;
    const controlsChanged = !streaming || profileChanged ||
      prevModel !== state.model || prevReasoning !== state.reasoning ||
      prevAccessMode !== state.accessMode || prevWorkDir !== state.workDir ||
      prevProjectId !== state.workspaceProjectId;
    if (!streaming || profileChanged) {
      hydrateCachedUsage(state.codexProfile);
    }
    if (cached) {
      // Show the local tail only. Keep the server authoritative for settings and side effects.
      updateModelControls();
      renderMessages();
      setConnected(true, "正在同步对话");
      return;
    }
    if (!streaming) {
      restorePreferredSettings(conversation);
    }
    if (streaming) {
      schedulePersistConversation(state.active);
    } else {
      persistConversation(state.active);
    }
    if (controlsChanged) {
      updateModelControls();
    }
    const nextBusy = (conversation.messages || []).some(message => message.role === "assistant" &&
      (message.status === "queued" || message.status === "running"));
    setConnected(true, (conversation.busy || nextBusy) ? "Witt 正在处理" : "服务器在线");
    if (streaming) {
      // Status transitions must stay synchronous even when painting is coalesced.
      setBusy(nextBusy);
      scheduleMessageRender();
    } else renderMessages(true);
    if (!streaming) dismissBoot();
    if (pendingLatestConversationId === conversation.id) {
      scrollOpenedConversationToLatest(conversation.id, true);
    }
    if (!streaming || profileChanged || (wasBusy && !state.busy)) {
      updateQuotaStatus();
      if (!state.usage || state.usageStale) refreshUsage();
    }
    const summary = state.conversations.find((item) => item.id === conversation.id);
    if (summary) {
      const nextLastMessage = conversation.lastMessage ||
        conversation.messages?.at(-1)?.text || summary.lastMessage;
      const nextTaskState = conversation.taskStatus?.state || "";
      const nextTaskLabel = conversation.taskStatus?.label || "";
      const sidebarChanged = (!streaming && (summary.updatedAt !== conversation.updatedAt || Boolean(state.historyResults))) ||
        summary.title !== conversation.title ||
        Boolean(summary.busy) !== Boolean(state.busy) ||
        (summary.taskStatus?.state || "") !== nextTaskState ||
        (summary.taskStatus?.label || "") !== nextTaskLabel ||
        Boolean(summary.pinned) !== Boolean(conversation.pinned) ||
        (summary.project || "") !== (conversation.project || "") ||
        (summary.workspaceProjectId || null) !== (conversation.workspaceProjectId || null) ||
        (summary.model || "") !== (conversation.model || summary.model || "") ||
        (summary.provider || "") !== (conversation.provider || summary.provider || "") ||
        (summary.codexProfile || "") !== (conversation.codexProfile || summary.codexProfile || "");
      summary.title = conversation.title;
      summary.updatedAt = conversation.updatedAt;
      summary.lastMessage = nextLastMessage;
      summary.busy = state.busy;
      summary.taskStatus = conversation.taskStatus;
      summary.pinned = conversation.pinned;
      summary.project = conversation.project || "";
      summary.workspaceProjectId = conversation.workspaceProjectId || null;
      summary.model = conversation.model || summary.model;
      summary.provider = conversation.provider || summary.provider;
      summary.codexProfile = conversation.codexProfile || summary.codexProfile;
      if (sidebarChanged) {
        renderConversations();
      }
      if (streaming && Boolean(wasBusy) === Boolean(state.busy)) {
        schedulePersistConversationList();
      } else {
        persistConversationList();
      }
    }
    if (wasBusy && !state.busy) {
      persistConversation(state.active);
      persistConversationList();
      bridge()?.requestConversations?.();
      if (completionReminder && state.appVisible) toast(`${conversation.title || "当前任务"} · ${conversation.taskStatus?.label || "执行已结束"}`);
    }
  }

  function requestConversationCreation(workDir, callback = null) {
    state.afterCreate = callback;
    const nativeBridge = bridge();
    if (typeof nativeBridge?.createConversation !== "function") {
      state.afterCreate = null;
      window.DropVault.onMessageSendError("当前版本无法创建对话，请更新 App");
      return;
    }
    try {
      if (typeof nativeBridge.createConversationWithProfile === "function") {
        nativeBridge.createConversationWithProfile(
          state.model, state.reasoning, state.accessMode, workDir || "",
          state.codexProfile || "default");
      } else if (typeof nativeBridge.createConversationWithPath === "function") {
        nativeBridge.createConversationWithPath(
          state.model, state.reasoning, state.accessMode, workDir || "");
      } else if (workDir) {
        state.afterCreate = null;
        window.DropVault.onMessageSendError("选择项目路径需要更新到最新版 App");
      } else if (state.supports21) {
        nativeBridge.createConversation(state.model, state.reasoning, state.accessMode);
      } else {
        nativeBridge.createConversation(state.model, state.reasoning);
      }
    } catch {
      state.afterCreate = null;
      window.DropVault.onMessageSendError("创建对话失败，请重启 App 后再试");
    }
  }

  function ensureConversation(callback) {
    if (state.activeId) {
      callback();
      return;
    }
    requestConversationCreation("", callback);
  }

  function submitUploadedMessage() {
    if (!state.pendingSend) return;
    const { text, toolMode = "" } = state.pendingSend;
    const uploadedIds = state.sendRequest.fileIds.map((id) => state.sendRequest.uploadedByFile[id]);
    sendPreparedMessage(text, uploadedIds, toolMode);
  }

  function sendPreparedMessage(text, uploadedIds, toolMode = "") {
    const transport = bridge();
    // Workspace support does not imply support for request-ID message transport.
    const supportsRequestIds = window.WittNative
      ? state.sendRequestIds
      : typeof transport?.sendChatMessageWithRequestId === "function";
    try {
      if (window.WittNative && state.sendRequest.fastMode) {
        transport.sendChatMessageFast(state.activeId, text, JSON.stringify(uploadedIds), state.sendRequest.id, toolMode);
      } else if (supportsRequestIds) {
        if (window.WittNative) {
          transport.sendChatMessageWithRequestId(state.activeId, text, JSON.stringify(uploadedIds), state.sendRequest.id);
        } else {
          transport.sendChatMessageWithRequestId(state.activeId, text, JSON.stringify(uploadedIds), state.sendRequest.id, toolMode, state.sendRequest.fastMode);
        }
      } else if (typeof transport?.sendChatMessage === "function") {
        if (window.WittNative) {
          transport.sendChatMessage(state.activeId, text, JSON.stringify(uploadedIds));
        } else {
          transport.sendChatMessage(state.activeId, text, JSON.stringify(uploadedIds), toolMode);
        }
      } else {
        window.DropVault.onMessageSendError("发送连接不可用，请重新打开 App 后再试");
      }
    } catch {
      window.DropVault.onMessageSendError("消息未能送达，请重新发送");
    }
  }

  function sendMessage(prefill, options = {}) {
    const isPrefill = typeof prefill === "string";
    const inputText = isPrefill ? prefill.trim() : $("#messageInput").value.trim();
    const activeQuote = !isPrefill && state.quotedReply?.text ? state.quotedReply : null;
    const files = [...state.attachments.values()];
    if (!inputText && !files.length) {
      if (activeQuote) {
        toast("请输入你要回复的内容");
        $("#messageInput")?.focus();
      }
      return;
    }
    if (state.transmitting) {
      toast("上一条消息正在送达，请稍候");
      return;
    }
    const rawText = activeQuote ? composeQuotedMessageText(activeQuote.text, inputText) : inputText;
    const toolMode = String(options.toolMode || state.activeTool || "");
    const fastMode = Boolean(supportsFastMode(state.model) && localStorage.getItem(fastModeKey()) === "1");
    const signature = JSON.stringify([state.activeId, rawText, toolMode, fastMode, files.map((file) => file.id)]);
    if (state.sendRequest?.signature !== signature) state.sendRequest = { signature, fastMode, id: crypto.randomUUID(), fileIds: files.map((file) => file.id), uploadedByFile: {} };
    saveDraft();
    hideSelectionQuoteBar();
    state.transmitting = true;
    state.lastSubmittedText = isPrefill ? "" : inputText;
    state.lastSubmittedQuoteId = activeQuote ? activeQuote.id : "";
    if (!isPrefill && inputText) {
      const inputEl = $("#messageInput");
      if (inputEl) {
        inputEl.value = "";
        inputEl.style.height = "";
      }
    }
    state.optimisticMessage = {
      id: `local-${Date.now()}`,
      role: "user",
      text: rawText,
      ...(toolMode ? { toolMode } : {}),
      attachments: files.map((file) => ({ ...file })),
      createdAt: new Date().toISOString(),
      status: "sending",
      steeredInto: state.busy
        ? state.active?.messages?.findLast((message) =>
          message.role === "assistant" &&
          (message.status === "queued" || message.status === "running"))?.id || "active"
        : null,
      steerAtStreamIndex: state.busy
        ? (state.active?.messages?.findLast((message) =>
          message.role === "assistant" &&
          (message.status === "queued" || message.status === "running"))?.stream || []).length
        : null,
    };
    setBusy(state.busy);
    ensureConversation(() => {
      state.sendRequest.signature = JSON.stringify([state.activeId, rawText, toolMode, fastMode, files.map((file) => file.id)]);
      if (files.length) {
        const waitingFiles = files.filter((file) => !state.sendRequest.uploadedByFile[file.id]);
        state.pendingSend = { text: rawText, toolMode, waiting: new Set(waitingFiles.map((file) => file.id)) };
        if (!waitingFiles.length) { submitUploadedMessage(); return; }
        waitingFiles.forEach((file) => {
          file.state = "uploading";
          file.label = "准备上传";
          if (nativeDroppedFiles.has(file.id)) {
            uploadNativeDroppedFile(file.id);
          } else {
            bridge()?.uploadFile?.(file.id);
          }
        });
        renderAttachments();
      } else {
        sendPreparedMessage(rawText, [], toolMode);
      }
    });
    renderMessages();
  }

  function resetComposer() {
    $("#messageInput").value = "";
    $("#messageInput").style.height = "";
    state.attachments.clear();
    state.quotedReply = null;
    state.pendingSend = null;
    state.optimisticMessage = null;
    state.activeTool = null;
    renderActiveTool();
    renderComposerQuote();
    hideSelectionQuoteBar();
    renderAttachments();
  }

  window.DropVault = {
    nativeReady(info = {}) {
      if (state.nativeInitialized) return;
      if (info.nativeLaunch) {
        window.wittNativeLaunch = true;
        const boot = $("#bootScreen");
        if (boot) boot.style.visibility = "hidden";
      }
      state.nativeInitialized = true;
      state.browser = Boolean(info.browser);
      state.openAccess = Boolean(info.openAccess);
      document.body.classList.add("native");
      const version = String(info.version || window.DropVaultAndroid?.getVersion?.() || "");
      state.nativeVersion = version;
      state.supportsArtifactDownloadProgress = Boolean(info.artifactDownloadProgress);
      state.workspaceFeatures = Boolean(info.workspaceFeatures);
      state.sendRequestIds = Boolean(info.sendRequestIds);
      state.fastModeTransport = Boolean(info.fastMode);
      state.workspaceOperations = Boolean(info.workspaceOperations);
      // Do not expose controls whose native transport is absent in older APKs.
      $("#workspaceOverviewButton").hidden = true;
      syncServerClusterVisibility();
      $("#moreGroupButton").hidden = true;
      if (!state.workspaceFeatures) {
        $("#historySearch").placeholder = "搜索对话标题和摘要";
        $("#historySearchHint").textContent = "搜索标题与摘要 · 置顶仅保存在此设备";
        $("#historyProject").parentElement.hidden = true;
      }
      const cacheScope = String(info.cacheScope || window.DropVaultAndroid?.getCacheScope?.() || "");
      state.supportsSse = Boolean(info.supportsSse);
      if (/^[a-f0-9]{24,64}$/.test(cacheScope)) {
        state.cacheScope = cacheScope;
      }
      hydrateCachedUsage(state.codexProfile);
      hydrateCachedUsage(state.codexProfile);
  updateModelControls();
      restoreDraft();
      if (version) $("#appVersion").textContent = `v${version}`;
      if (versionLessThan(version, "2.1.7")) {
        setTimeout(() => bridge()?.checkForUpdates?.(), 900);
      }
      state.supports21 = /^2\.(?:[1-9]|\d{2,})\.|^[3-9]\./.test(version || "");
      if (typeof bridge()?.requestConversations !== "function" ||
          typeof bridge()?.requestAuthStatus !== "function") {
        dismissBoot();
        setConnected(false, "需要更新 App");
        initialConversationReady = true;
        $("#welcome").hidden = false;
        $("#welcome h1").textContent = "新版对话已经准备好";
        $("#welcome>p").textContent = "请先更新 Witt，更新完成后即可在这里连续对话。";
        $(".suggestions").innerHTML = `<button id="legacyUpdate"><b>立即更新 Witt</b><small>安装支持连续对话的新版本</small></button>`;
        $("#legacyUpdate").addEventListener("click", () => bridge()?.checkForUpdates?.());
        $("#messageInput").disabled = true;
        $("#attachButton").disabled = true;
        $("#sendButton").disabled = true;
        setTimeout(() => bridge()?.checkForUpdates?.(), 500);
        return;
      }
      bridge()?.requestAuthStatus?.();
    },
    onAuthStatus(json) {
      const payload = JSON.parse(json);
      if (payload.authenticated) {
        state.authenticated = true;
        state.admin = Boolean(payload.principal?.admin);
        applyPrincipalPolicy(payload.principal);
        $("#adminSettingsButton").hidden = false;
        updateSyncedDevicesSummary(payload.syncedDeviceCount || 1);
        $("#workspaceOverviewButton").hidden = !(state.workspaceFeatures && state.admin);
      syncServerClusterVisibility();
        $("#codexAccountsButton").hidden = !state.admin && state.allowedCodexProfiles.length < 2;
        hideActivation();
        hydrateCachedUsage(state.codexProfile);
        updateQuotaStatus();
        bridge()?.requestCapabilities?.();
      if (!state.codexAccounts.length) bridge()?.requestCodexAccounts?.();
        refreshUsage();
        loadConversationList();
        return;
      }
      if (payload.initialized) {
        if (payload.bootstrapEligible) {
          claimThisDevice();
          return;
        }
        showActivation(state.openAccess ? "本设备暂时无法访问，请重新连接或联系管理员。" : "此设备尚未获授权，请输入邀请码。邀请码不会保存到网页中。");
        return;
      }
      showActivation("管理员正在初始化访问控制，请稍后重新连接。");
    },
    onAuthError(message) {
      showActivation(message || "无法验证这台设备，请检查网络后重试。");
    },
    onActivation(json) {
      const payload = JSON.parse(json);
      state.authenticated = true;
      state.admin = Boolean(payload.principal?.admin);
      applyPrincipalPolicy(payload.principal);
      $("#adminSettingsButton").hidden = false;
      $("#codexAccountsButton").hidden = !state.admin && state.allowedCodexProfiles.length < 2;
      $("#inviteCode").value = "";
      hideActivation();
      bridge()?.requestCapabilities?.();
      if (!state.codexAccounts.length) bridge()?.requestCodexAccounts?.();
      setConnected(true, "设备已激活");
      toast(`已激活：${payload.principal?.label || "此设备"}`);
      state.cacheHydrated = false;
      state.cacheScope = "";
      resetSwitchCache();
      loadConversationList();
    },
    onPairJoined(json) {
      clearTimeout(pairJoinTimeout);
      pairJoinPending = false;
      const btn = $("#joinPairCodeButton");
      if (btn) { btn.disabled = false; btn.textContent = "绑定并同步"; }
      const payload = JSON.parse(json || "{}");
      if ($("#joinPairCodeInput")) $("#joinPairCodeInput").value = "";
      const hint = $("#joinPairCodeHint");
      if (hint) { hint.textContent = ""; hint.dataset.error = "false"; }
      if (payload.alreadySameAccount) {
        toast("当前设备已属于该账号，无需重复绑定");
        refreshMyDevices();
        return;
      }
      const m = payload.merged;
      const summary = m
        ? `已同步至同一账号（合并 ${m.conversationsMerged || 0} 条对话、${m.filesCopied || 0} 个文件）`
        : "已成功加入目标账号";
      toast(summary);
      closeAdminSettings();
      bridge()?.unsubscribeConversationEvents?.();
      state.activeId = null;
      state.conversations = [];
      state.cacheHydrated = false;
      state.cacheScope = "";
      resetSwitchCache();
      bridge()?.requestAuthStatus?.();
    },
    onPairJoinError(message) {
      clearTimeout(pairJoinTimeout);
      pairJoinPending = false;
      const btn = $("#joinPairCodeButton");
      if (btn) { btn.disabled = false; btn.textContent = "绑定并同步"; }
      const hint = $("#joinPairCodeHint");
      if (hint) {
        hint.textContent = message || "配对绑定失败，请核对配对码后重试";
        hint.dataset.error = "true";
      }
      toast(message || "多端绑定失败");
    },
    onLoggedOut() {
      closeAdminSettings();
      bridge()?.unsubscribeConversationEvents?.();
      state.authenticated = false;
      state.activeId = null;
      state.conversations = [];
      state.cacheHydrated = false;
      state.cacheScope = "";
      resetSwitchCache();
      showActivation("已退出登录。输入邀请码或同账号配对码（WITT-PAIR-...）重新登录。");
      if ($("#activateInviteButton")) {
        $("#activateInviteButton").disabled = false;
        $("#activateInviteButton span").textContent = "激活 / 绑定设备";
      }
      toast("本机已退出登录");
    },
    onActivationError(message) {
      $("#authGateHint").textContent = message || "邀请码无效或该设备未获授权。";
      $("#activateInviteButton").disabled = false;
      $("#activateInviteButton span").textContent = "再次尝试";
    },
    onConversations(json) {
      const payload = JSON.parse(json);
      state.cacheHydrated = true;
      verifiedConversationIds = new Set((payload.conversations || []).map(item => item.id));
      for (const id of recentTurns.keys()) if (!verifiedConversationIds.has(id)) recentTurns.delete(id);
      const finishedElsewhere = (payload.conversations || []).filter((item) =>
        item.id !== state.activeId && !item.busy && state.conversations.some((old) => old.id === item.id && old.busy));
      state.conversations = (payload.conversations || []).map(preservePendingModel);
      if (completionReminder && state.appVisible && finishedElsewhere.length) toast(finishedElsewhere.slice(0,2).map(item => `${item.title} · ${item.taskStatus?.label || "已结束"}`).join("；"));
      state.currentDeviceLabel = payload.currentDeviceLabel || "";
      const wasSummaryRefresh = summaryRefreshPending;
      summaryRefreshPending = false;
      maxConcurrentTasks = Number(payload.maxConcurrentTasks) || maxConcurrentTasks;
      persistConversationList();
      setConnected(true, "服务器在线");
      loadProjects();
      renderConversations();
      if (openingThread?.id === state.activeId && verifiedConversationIds.has(state.activeId)) return;
      if (state.activeId && state.active && state.active.id === state.activeId) {
        const latestSummary = state.conversations.find((item) => item.id === state.activeId);
        if (latestSummary && latestSummary.updatedAt && latestSummary.updatedAt !== state.active.updatedAt) {
          if (typeof bridge()?.requestConversationDelta === "function") bridge().requestConversationDelta(state.activeId);
          else bridge()?.requestConversation?.(state.activeId);
        }
      }
      if (wasSummaryRefresh) return;
      if (state.activeId && state.conversations.some((item) => item.id === state.activeId)) {
        if (!state.active || state.active.id !== state.activeId) {
          selectConversation(state.activeId);
        }
      } else if (state.conversations.length) {
        selectConversation(state.conversations[0].id);
      } else {
        initialConversationReady = true;
        state.activeId = null;
        state.active = null;
        state.workDir = "";
        state.workspaceProjectId = null;
        hydrateCachedUsage(state.codexProfile);
  updateModelControls();
        renderMessages();
        dismissBoot();
      }
    },
    onCapabilities(json) {
      const payload = JSON.parse(json);
      state.capabilitiesByProfile = payload.capabilitiesByProfile || null;
      if (state.capabilitiesByProfile) {
        syncAllowedCodexProfiles(Object.keys(state.capabilitiesByProfile));
      }
      state.capabilities = payload;
      selectAccountCapabilities();
      renderCapabilities();
      $("#modelLabel").textContent = composerModelDisplayName(state.model);
      updateHeaderCapsule();
      if (pendingProviderConversation) {
        const selected = pendingProviderConversation;
        pendingProviderConversation = null;clearTimeout(pendingProviderConversationTimer);
        const capabilities = payload.capabilitiesByProfile?.[selected] || (payload.codexProfile === selected ? payload : null);
        if (capabilities?.models?.length) beginNewConversation(selected);
        else toast(capabilities?.error || "该账号尚未返回可用模型，请检查登录状态后重试");
      }
    },
    onCapabilitiesError(message) {
      if (pendingProviderConversation) {
        pendingProviderConversation = null;clearTimeout(pendingProviderConversationTimer);
        toast(message || "无法读取模型列表，请稍后重试");
      }
      const serverLive = $("#appServerLive");
      if (serverLive) {
        serverLive.classList.add("offline");
        serverLive.innerHTML = "<i></i>OFFLINE";
      }
      $("#appServerStatus").textContent = message || "App Server 能力暂时不可用";
    },
    onLocalSshStatus(json) {
      renderLocalSsh(JSON.parse(json));
    },
    onLocalSshProfiles(json) {
      renderLocalSshProfiles(JSON.parse(json));
    },
    onLocalSshProfileError(message) {
      toast(message || "服务器配置操作失败");
    },
    onLocalSshConnected(json) {
      $("#localSshPassword").value = "";
      state.localSshAdding = false;
      state.localSshLost = false;
      localSshManualDisconnect = false;
      renderLocalSsh(JSON.parse(json));
      ensureLocalTerminal()?.reset();
      appendLocalTerminal("\x1b[38;2;85;214;170mWitt SSH\x1b[0m  手机已直连服务器\r\n");
      toast("服务器已连接");
    },
    onLocalSshOutput(text) {
      appendLocalTerminal(text);
    },
    onLocalSshError(message) {
      $("#localSshPassword").value = "";
      if (!state.localSsh.connected) renderLocalSsh({ connected: false, connecting: false });
      toast(message || "服务器连接失败");
    },
    onLocalSshDisconnected() {
      if (localSshManualDisconnect || !state.localSsh.connected) {
        localSshManualDisconnect = false;
        state.localSshLost = false;
        renderLocalSsh({ connected: false, connecting: false });
        return;
      }
      state.localSsh = { ...state.localSsh, connected: false, connecting: false };
      state.localSshLost = true;
      $("#localSshDrawerStatus").textContent = "连接已中断";
      $("#localTerminalTarget").textContent = `${state.localSsh.username || "root"}@${state.localSsh.host} · 已断开`;
      syncLocalSshPanels();
      appendLocalTerminal("\r\n\x1b[31m[Witt] SSH 连接意外中断，请返回后重新连接。\x1b[0m\r\n");
    },
    onLocalSftpList(json) {
      renderLocalSftp(JSON.parse(json));
    },
    onLocalSftpError(message) {
      toast(message || "SFTP 操作失败");
    },
    onLocalSftpComplete(operation) {
      toast(operation === "upload" ? "文件已上传" : "文件已保存");
    },
    onConversationCreated(json) {
      openingThread = null;
      state.loadingOlder = false;
      state.olderRequest = null;
      const conversation = JSON.parse(json).conversation;
      const previousDraftKey = draftKey();
      state.activeId = conversation.id;
      saveDraft();
      if (previousDraftKey !== draftKey()) {
        try { localStorage.removeItem(previousDraftKey); } catch {}
        state.attachmentDrafts.delete(previousDraftKey);
      }
      state.active = mergeVisibleConversation(conversation);
      state.model = conversation.model || state.model;
      state.reasoning = conversation.reasoning || state.reasoning;
      state.accessMode = conversation.accessMode || state.accessMode;
      state.codexProfile = conversation.codexProfile || "default";
      state.workDir = conversation.workDir || "";
      state.workspaceProjectId = conversation.workspaceProjectId || null;
      hydrateCachedUsage(state.codexProfile);
  updateModelControls();
      localStorage.setItem("wit_active_conversation", conversation.id);
      persistConversation(state.active);
      if (state.supportsSse && state.appVisible) {
        bridge()?.subscribeConversationEvents?.(conversation.id);
      }
      bridge()?.requestConversations?.();
      renderMessages();
      const next = state.afterCreate;
      state.afterCreate = null;
      if (next) {
        next();
      } else {
        state.transmitting = false;
        setBusy(false);
        $("#messageInput").focus();
      }
    },
    onConversationForked(json) {
      state.loadingOlder = false;
      state.olderRequest = null;
      const conversation = JSON.parse(json).conversation;
      saveDraft();
      state.activeId = conversation.id;
      restoreDraft();
      state.active = mergeVisibleConversation(conversation);
      localStorage.setItem("wit_active_conversation", conversation.id);
      persistConversation(state.active);
      if (state.supportsSse && state.appVisible) {
        bridge()?.subscribeConversationEvents?.(conversation.id);
      }
      closeSettings();
      bridge()?.requestConversations?.();
      renderMessages();
      toast("已创建独立对话分支");
    },
    onConversationCompacted(json) {
      const conversation = JSON.parse(json).conversation;
      if (conversation?.id === state.activeId) {
        state.active = mergeVisibleConversation(conversation);
        persistConversation(state.active);
      }
      updateHeaderCapsule();
      closeSettings();
      toast("已开始压缩上下文");
    },
    onReviewStarted(json) {
      const conversation = JSON.parse(json).conversation;
      if (conversation?.id === state.activeId) {
        state.active = mergeVisibleConversation(conversation);
        persistConversation(state.active);
        renderMessages(true);
      }
      closeSettings();
      setBusy(true);
      toast("代码审查已开始");
    },
    onAppServerActionError(message) {
      toast(message || "App Server 操作失败");
      renderCapabilities();
    },
    onConversation(json) {
      const conversation = JSON.parse(json).conversation;
      applyConversation(conversation);
    },
    onConversationDelta(json) {
      const payload = JSON.parse(json);
      const metadata = payload.conversation;
      if (!metadata || metadata.id !== state.activeId) return;
      const currentMessages = state.active?.messages || [];
      const replaceFrom = Number(payload.replaceFrom);
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      const offset = Number(state.active?.messageOffset || 0);
      if (!Number.isInteger(replaceFrom) || replaceFrom < offset || replaceFrom > offset + currentMessages.length ||
          replaceFrom + messages.length !== Number(payload.totalMessages)) {
        bridge()?.requestConversation?.(state.activeId);
        return;
      }
      applyConversation({
        ...state.active,
        ...metadata,
        messageOffset: offset,
        totalMessages: payload.totalMessages,
        hasMore: offset > 0,
        messages: [...currentMessages.slice(0, replaceFrom - offset), ...messages],
      }, true);
    },
    onConversationPage(json) {
      const page = JSON.parse(json).conversation;
      if (!page || page.id !== state.activeId || !state.active) return;
      state.loadingOlder = false;
      const currentOffset = Number(state.active.messageOffset || 0);
      const pageOffset = Number(page.messageOffset);
      if (!Number.isInteger(pageOffset) || pageOffset > currentOffset ||
          page.pageEnd !== currentOffset || page.messages.length !== currentOffset - pageOffset) {
        toast("历史消息已变化，请重新打开对话"); renderTaskStatus(); return;
      }
      const anchor = captureMessageScrollAnchor();
      anchor.stickToLatest = false;
      state.active = { ...state.active, messageOffset: pageOffset, hasMore: pageOffset > 0,
        historyBefore: page.historyBefore, messages: [...page.messages, ...state.active.messages] };
      persistConversation();
      renderMessages(true);
      const epoch = messageRenderEpoch;
      requestAnimationFrame(() => requestAnimationFrame(() => restoreMessageScrollAnchor(anchor, epoch)));
      if (!page.messages.length) toast("这 24 小时没有消息，继续下拉可查看更早记录");
      else if (!page.hasMore) toast("已加载全部历史记录");
    },
    onConversationPageError(message) { state.loadingOlder = false; renderTaskStatus(); toast(message || "加载历史失败，请重试"); },
    onHistorySearch(json) {
      const payload = JSON.parse(json);
      if (String(payload.requestId) !== String(state.historyRequest)) return;
      state.historyResults = payload.conversations || [];
      $("#historySearchHint").textContent = `找到 ${state.historyResults.length} 条对话 · 全文搜索`;
      renderConversations();
    },
    onHistorySearchError(message) { $("#historySearchHint").textContent = message || "搜索失败，请重试"; },
    onConversationMetadataUpdated(json) {
      const conversation = JSON.parse(json).conversation;
      const item = state.conversations.find((entry) => entry.id === conversation?.id);
      if (item) Object.assign(item, {
        title: conversation.title,
        pinned: conversation.pinned,
        project: conversation.project,
        workspaceProjectId: conversation.workspaceProjectId || null,
      });
      if (conversation?.id === state.activeId) applyConversation(conversation);
      renderConversations();
      persistConversationList();
      toast("已同步对话设置");
    },
    onConversationMetadataError(message) { toast(message || "同步失败，请重试"); },
    onWorkspaceOverview(json) {
      workspaceOverviewLoading = false;
      $("#refreshWorkspace").disabled = false;
      const payload = JSON.parse(json);
      workspaceServices = Array.isArray(payload.services) ? payload.services : [];
      const formatUptime = (sec) => {
        if (!Number.isFinite(sec) || sec < 0) return "";
        const days = Math.floor(sec / 86400);
        const hours = Math.floor((sec % 86400) / 3600);
        const mins = Math.floor((sec % 3600) / 60);
        if (days > 0) return `${days}天${hours}小时`;
        if (hours > 0) return `${hours}小时${mins}分`;
        return `${Math.max(1, mins)}分钟`;
      };
      const clusterStatusLabel = { online: "在线", degraded: "部分异常", offline: "离线", unknown: "未知" };
      const clusterRows = Array.isArray(payload.serverCluster) ? payload.serverCluster : [];
      renderServerClusterWidgets(clusterRows);
      const clusterOnline = clusterRows.filter(s => s.status === "online").length;
      const clusterState = !clusterRows.length ? "unknown"
        : clusterOnline === clusterRows.length ? "online"
        : clusterRows.some(s => s.status === "online" || s.status === "degraded") ? "degraded" : "offline";
      const clusterSection = clusterRows.length ? `<section class="server-cluster-section" aria-label="多节点服务器状态"><div class="server-cluster-head"><div><small>SERVER CLUSTER</small><h3>多节点服务器</h3></div><span class="server-cluster-summary" data-status="${clusterState}"><i aria-hidden="true"></i>${clusterOnline} / ${clusterRows.length} 在线</span></div><div class="server-cluster-grid">${clusterRows.map(s => {
        const latencyText = s.isLocal ? "本机" : (Number.isFinite(s.latencyMs) ? `${s.latencyMs} ms` : "超时");
        const metricsHtml = s.metrics ? `<div class="server-cluster-metrics"><span>负载 ${escapeHtml(s.metrics.load1m)}/${escapeHtml(s.metrics.cpuCount)}C</span><span>内存 ${escapeHtml(s.metrics.memUsedGb)}/${escapeHtml(s.metrics.memTotalGb)}G (${escapeHtml(s.metrics.memPercent)}%)</span>${Number.isFinite(s.metrics.uptimeSec) ? `<span>运行 ${escapeHtml(formatUptime(s.metrics.uptimeSec))}</span>` : ""}</div>` : "";
        const checksHtml = Array.isArray(s.checks) && s.checks.length ? `<div class="server-check-list">${s.checks.map(c => `<span class="server-check-chip" data-ok="${c.ok ? "1" : "0"}"><i aria-hidden="true"></i>${escapeHtml(c.label)}${c.port ? ` :${escapeHtml(c.port)}` : ""}</span>`).join("")}</div>` : "";
        return `<article class="server-cluster-card" data-status="${escapeHtml(s.status || "unknown")}"><div class="server-cluster-top"><div class="server-cluster-title"><span class="server-cluster-flag" aria-hidden="true">${escapeHtml(s.flag || "🖥")}</span><div><strong>${escapeHtml(s.name || s.hostname)}</strong><small>${escapeHtml(s.provider || "")}</small></div></div><div class="server-cluster-badges"><span class="server-cluster-latency">${escapeHtml(latencyText)}</span><span class="server-cluster-status"><i aria-hidden="true"></i>${escapeHtml(clusterStatusLabel[s.status] || "未知")}</span></div></div><div class="server-cluster-meta"><code>${escapeHtml(s.ip || "")}</code><span>${escapeHtml(s.spec || "")}</span></div>${metricsHtml}${checksHtml}</article>`;
      }).join("")}</div></section>` : '<p class="services-empty">暂无可显示的服务器节点。</p>';
      $("#workspaceOverviewContent").innerHTML = `${clusterSection}<p class="workspace-checked">最近检查：${escapeHtml(payload.checkedAt ? new Date(payload.checkedAt).toLocaleTimeString() : "未知")}<br>打开面板时每 15 秒自动刷新，后台每 30 秒同步节点延迟。</p>`;
    },
    onWorkspaceOverviewError(message) {
      workspaceOverviewLoading = false;
      $("#refreshWorkspace").disabled = false;
      $("#workspaceOverviewContent").innerHTML = `<p class="services-warning" role="status">${escapeHtml(message || "检查失败，请重试")}</p>`;
    },
    onAppVisibility(visible) {
      setAppVisible(visible);
    },
    onConversationInterruptRequested(json) {
      const conversation = JSON.parse(json).conversation;
      if (conversation?.id === state.activeId) {
        state.active = mergeVisibleConversation(conversation);
        persistConversation(state.active);
      }
      state.pausing = true;
      renderMessages(true);
      toast("正在暂停当前执行");
    },
    onConversationInterruptError(message) {
      state.pausing = false;
      setBusy(state.busy);
      toast(message || "暂时无法暂停");
    },
    onApprovalResolved(json) {
      const wasUserInput = Boolean(document.querySelector(
        '[data-approval-card].submitting[data-approval-type="user_input"]'));
      const payload = JSON.parse(json);
      if (payload.conversation?.id === state.activeId) {
        state.active = mergeVisibleConversation(payload.conversation);
        persistConversation();
        renderMessages(true);
      }
      toast(wasUserInput ? "回答已提交，继续执行" : "权限选择已提交");
    },
    onApprovalError(message) {
      document.querySelectorAll("[data-approval-card].submitting").forEach((card) => {
        card.classList.remove("submitting");
        card.querySelectorAll("button").forEach((button) => { button.disabled = false; });
      });
      $("#approvalDock")?.classList.remove("submitting");
      toast(message || "提交失败");
      if (state.activeId) bridge()?.requestConversation?.(state.activeId);
    },
    onMessageSent(json) {
      const payload = JSON.parse(json);
      if (payload.clientRequestId && payload.clientRequestId !== state.sendRequest?.id) return;
      const conversation = payload.conversation;
      if (conversation?.id !== state.activeId) { state.transmitting = false; bridge()?.requestConversations?.(); return; }
      state.active = mergeVisibleConversation(conversation);
      persistConversation(state.active);
      state.transmitting = false;
      state.optimisticMessage = null;
      if ($("#messageInput").value.trim() === state.lastSubmittedText) {
        $("#messageInput").value = "";
        $("#messageInput").style.height = "";
      }
      if (state.lastSubmittedQuoteId && state.quotedReply?.id === state.lastSubmittedQuoteId) {
        state.quotedReply = null;
      }
      state.lastSubmittedText = "";
      state.lastSubmittedQuoteId = "";
      for (const id of state.sendRequest?.fileIds || []) state.attachments.delete(id);
      state.pendingSend = null;
      state.sendRequest = null;
      saveDraft();
      renderComposerQuote();
      renderAttachments();
      renderMessages();
      bridge()?.requestConversations?.();
    },
    onMessageSendError(message, clientRequestId) {
      if (clientRequestId && clientRequestId !== state.sendRequest?.id) return;
      state.pendingSend = null;
      state.transmitting = false;
      const inputEl = $("#messageInput");
      if (inputEl && !inputEl.value.trim() && state.lastSubmittedText) {
        inputEl.value = state.lastSubmittedText;
        inputEl.style.height = "";
      }
      if (state.optimisticMessage) state.optimisticMessage.status = "failed";
      setBusy(state.busy);
      renderMessages(true);
      toast(message || "消息发送失败");
    },
    onSettingsUpdated(json) {
      const conversation = JSON.parse(json).conversation;
      const pending = pendingModelSettings.get(conversation?.id);
      if (pending && (conversation.model !== pending.model || conversation.reasoning !== pending.reasoning ||
          conversation.accessMode !== pending.accessMode)) return;
      pendingModelSettings.delete(conversation?.id);
      const summary = state.conversations.find((item) => item.id === conversation?.id);
      if (summary) Object.assign(summary, { model: conversation.model, codexProfile: conversation.codexProfile,
        provider: conversation.provider });
      if (conversation?.id !== state.activeId) {
        renderConversations();
        persistConversationList();
        return;
      }
      state.active = mergeVisibleConversation(conversation);
      state.model = conversation.model;
      state.reasoning = conversation.reasoning;
      state.accessMode = conversation.accessMode;
      state.codexProfile = conversation.codexProfile || "default";
      state.workDir = conversation.workDir || "";
      persistConversation(state.active);
      persistModelPreference();
      localStorage.setItem("wit_codex_profile", state.codexProfile);
      hydrateCachedUsage(state.codexProfile);
  updateModelControls();
      closeSettings();
      renderConversations();
      persistConversationList();
      toast(`设置已更新 · ${modelDisplayName(state.model)} · ${reasoningNames[state.reasoning]}`);
      bridge()?.requestConversations?.();
    },
    onConversationProjectUpdated(json) {
      const conversation = JSON.parse(json).conversation;
      const summary = state.conversations.find((entry) => entry.id === conversation?.id);
      if (summary) {
        summary.project = conversation.project || "";
        summary.workspaceProjectId = conversation.workspaceProjectId || null;
        summary.workDir = conversation.workDir || "";
      }
      if (conversation?.id === state.activeId) {
        state.active = mergeVisibleConversation(conversation);
        state.workDir = conversation.workDir || "";
        state.workspaceProjectId = conversation.workspaceProjectId || null;
        persistConversation(state.active);
        hydrateCachedUsage(state.codexProfile);
  updateModelControls();
      }
      renderConversations();
      persistConversationList();
      closeProject();
      const label = projectNameForConversation(conversation);
      toast(label ? `已归入项目「${label}」` : "已设为不归属项目");
      loadProjects(true);
      bridge()?.requestConversations?.();
    },
    onConversationProjectError(message) {
      toast(message || "项目切换失败");
    },
    onUsage(json) {
      state.usageLoading = false;
      const payload = JSON.parse(json);
      if (payload.codexProfile && payload.codexProfile !== state.codexProfile) return;
      const provider = isAntigravityProfile(payload.provider) ? "gemini" : payload.provider === "claude" ? "claude" : "gpt";
      if (provider !== profileProvider(state.codexProfile)) return;
      state.usage = payload;
      state.usageStale = false;
      saveCachedUsage(state.codexProfile || "default", payload);
      updateQuotaStatus();
      renderUsage();
    },
    onUsageError(message) {
      state.usageLoading = false;
      $("#usageContent").innerHTML = `
        <div class="usage-error"><strong>暂时无法读取额度</strong><small>${escapeHtml(message || "稍后再试")}</small><button id="retryUsage">重新读取</button></div>`;
      $("#retryUsage")?.addEventListener("click", () => {
        state.usageLoading = true;
        renderUsage();
        bridge()?.requestUsage?.(state.activeId || "");
      });
    },
    onUsageReset(json) {
      const outcome = JSON.parse(json)?.outcome;
      toast(outcome === "reset" || outcome === "alreadyRedeemed" ? "额度已重置" : outcome === "nothingToReset" ? "当前无需重置" : "没有可用重置额度");
      state.usage = null;
      state.usageLoading = true;
      renderUsage();
      bridge()?.requestUsage?.(state.activeId || "");
    },
    onUsageResetError(message) {
      toast(message || "重置额度失败");
      state.usage = null;
      state.usageLoading = true;
      renderUsage();
      bridge()?.requestUsage?.(state.activeId || "");
    },
    onAdminDevices(json) { renderAdminDevices(JSON.parse(json).devices || []); },
    onInviteCreated(json) {
      const invite = JSON.parse(json).invite;
      $("#latestInvite").innerHTML = `<div class="latest-invite"><small>新邀请码 · ${escapeHtml(invite.label || "新设备")}</small><code>${escapeHtml(invite.code || "")}</code></div>`;
      $("#inviteLabel").value = "";
      toast("邀请码已创建，请安全地发送给对方");
    },
    onDeviceDisabled() { toast("该设备已停止访问"); bridge()?.requestAdminDevices?.(); },
    onCodexAccounts(json) {
      const accounts = JSON.parse(json).accounts || [];
      headerAccountsCheckedAt = Date.now();
      renderCodexAccounts(accounts);
      if (pendingHeaderProvider) {
        const provider = pendingHeaderProvider;pendingHeaderProvider = null;clearTimeout(headerAccountsTimer);
        renderHeaderAccountSwitch();chooseHeaderProvider(provider, accounts);
      }
    },
    onCodexLoginStarted(json) {
      const login = JSON.parse(json);
      state.codexLoginProfile = login.profile || state.codexLoginProfile;
      if (login.label) $("#codexLoginKicker").textContent = `${login.label} 登录`;
      state.codexLoginUrl = login.verificationUrl || "";
      $("#codexDeviceCode").textContent = login.userCode || "";
      setCodexLoginFlow(true);
      $("#codexLoginHint").textContent = "等待你完成授权…";
      startCodexLoginPolling();
    },
    onCodexLoginStatus(json) {
      const result = JSON.parse(json);
      if (result.status === "pending") {
        $("#codexLoginHint").textContent = "等待你完成授权…";
        return;
      }
      stopCodexLoginPolling();
      if (result.status === "authenticated") {
        setCodexLoginFlow(false);
        state.codexLoginUrl = "";
        if (state.codexLoginProfile) syncAllowedCodexProfiles([state.codexLoginProfile]);
        toast(`${codexAccountLabel(state.codexLoginProfile)}已连接`);
        bridge()?.requestCodexAccounts?.();
        bridge()?.requestCapabilities?.();
        return;
      }
      $("#codexLoginHint").textContent =
        result.status === "failed" ? (result.error || "登录未完成，请重试") : "尚未完成登录";
    },
    onCodexLoginCancelled() {
      stopCodexLoginPolling();
      state.codexLoginUrl = "";
      state.codexLoginProfile = "";
      setCodexLoginFlow(false);
      bridge()?.requestCodexAccounts?.();
      toast("已取消账号登录");
    },
    onCodexAccountDeleted(json) {
      const payload = JSON.parse(json || "{}");
      const deletedId = payload.deleted || "";
      if (deletedId) {
        state.codexAccounts = (state.codexAccounts || []).filter((a) => a.id !== deletedId);
        state.allowedCodexProfiles = (state.allowedCodexProfiles || []).filter((id) => id !== deletedId);
        if (state.codexProfile === deletedId) {
          switchHarnessProfile("default");
        }
      }
      toast("账号已删除");
      bridge()?.requestCodexAccounts?.();
      bridge()?.requestCapabilities?.();
    },
    onAdminError(message) {
      if (pendingHeaderProvider) { pendingHeaderProvider = null;clearTimeout(headerAccountsTimer);renderHeaderAccountSwitch();toast(message || "无法读取账号，请重试");return; }
      toast(message || "设备管理操作失败");
    },
    onChatError(message) {
      if (openingThread) state.switchFailed = true;
      openingThread = null;
      pendingModelSettings.clear();
      initialConversationReady = true;
      dismissBoot();
      setConnected(false, "连接失败");
      state.afterCreate = null;
      state.transmitting = false;
      if (state.optimisticMessage) state.optimisticMessage.status = "failed";
      setBusy(state.busy);
      renderMessages(true);
      toast(message || "暂时无法连接服务器");
    },
    onArtifactDownloadProgress,
    onFilesPicked(json) {
      JSON.parse(json).forEach((file) => state.attachments.set(file.id, { ...file, progress: 0 }));
      renderAttachments();
    },
    onUploadProgress(id, percent) {
      const file = state.attachments.get(id);
      if (!file) return;
      file.progress = percent;
      file.state = "uploading";
      file.label = `${percent}%`;
      renderAttachments();
    },
    onUploadFinished(id, ok, message, responseJson) {
      const file = state.attachments.get(id);
      if (!file || !state.pendingSend?.waiting.has(id)) return;
      if (!ok) {
        file.state = "error";
        file.label = "上传失败";
        state.pendingSend = null;
        state.transmitting = false;
        setBusy(state.busy);
        renderAttachments();
        toast(message || "附件上传失败");
        return;
      }
      try {
        const uploadId = JSON.parse(responseJson).file.id;
        state.sendRequest.uploadedByFile[id] = uploadId;
      } catch {
        this.onMessageSendError("服务器没有返回附件编号");
        return;
      }
      file.progress = 100;
      file.state = "done";
      file.label = "已上传";
      state.pendingSend.waiting.delete(id);
      renderAttachments();
      if (!state.pendingSend.waiting.size) submitUploadedMessage();
    },
    onConversationArchived(id) {
      if (state.activeId === id) {
        state.activeId = null;
        state.active = null;
        localStorage.removeItem("wit_active_conversation");
      }
      recentTurns.delete(id);
      verifiedConversationIds.delete(id);
      if (openingThread?.id === id) openingThread = null;
      deleteCachedRecord(`conversation-tail:${id}`);
      deleteCachedRecord(`conversation:${id}`);
      state.archiveId = null;
      closeArchiveDialog();
      bridge()?.requestConversations?.();
      renderMessages();
      toast("对话已移出列表");
    },
    onStreamDetail(json) {
      const payload = JSON.parse(json);
      const request = state.detailRequest;
      if (!request || !payload.entry || payload.entry.id !== request.entryId) return;
      state.inlineDetails.set(request.key, { entry: payload.entry });
      state.detailRequest = null;
      refreshInlineDetail(request.key);
      pumpInlineDetails();
    },
    onStreamDetailError(message) {
      const request = state.detailRequest;
      if (!request) return;
      state.inlineDetails.set(request.key, { error: message || "暂时无法读取执行详情" });
      state.detailRequest = null;
      refreshInlineDetail(request.key);
      pumpInlineDetails();
    },
  };

  let pendingProviderConversation = null, pendingProviderConversationTimer = null;

  function resolveTargetProfile(requestedProfile) {
    const selectedProfile = requestedProfile || state.codexProfile || state.allowedCodexProfiles[0] || "default";
    const allowed = state.allowedCodexProfiles.includes(selectedProfile) ||
      (state.admin && (state.codexAccounts || []).some((a) => a.id === selectedProfile && a.authenticated));
    if (allowed) {
      syncAllowedCodexProfiles([selectedProfile]);
      return selectedProfile;
    }
    return state.allowedCodexProfiles[0] || "default";
  }

  function switchHarnessProfile(profileId) {
    if (state.transmitting) { toast("消息正在送达，请稍候再切换"); return; }
    saveDraft();
    saveAccountPreference();
    const previousProfile = state.codexProfile;
    state.codexProfile = resolveTargetProfile(profileId);
    const hadDirectCapabilities = Boolean(state.capabilitiesByProfile?.[state.codexProfile]?.models?.length);
    selectAccountCapabilities();
    const models = state.capabilities?.models?.length
      ? state.capabilities.models
      : (profileProvider(state.codexProfile) === "gpt"
        ? Object.keys(modelNames).filter(id => !id.includes(":")).map(id => ({ id, defaultReasoningEffort: "medium" }))
        : []);
    const preference = accountPreference(state.codexProfile);
    const chosen = models.find(m => m.id === preference?.model) || models.find(m => m.id === state.model) || models.find(m => m.isDefault) || models[0];
    if (!chosen) {
      state.codexProfile = previousProfile;
      selectAccountCapabilities();
      toast("该账号的模型列表暂时不可用，请稍后重试");
      return;
    }
    if (!hadDirectCapabilities && profileProvider(state.codexProfile) === "gpt") {
      bridge()?.requestCapabilities?.();
    }
    refreshProviderCapabilities();
    state.model = chosen.id;
    const offered = (chosen.reasoningEfforts || []).map(e => e.id);
    state.reasoning = offered.includes(preference?.reasoning) ? preference.reasoning : chosen.defaultReasoningEffort || offered[0] || "medium";
    state.accessMode = preference?.accessMode || state.accessMode;
    state.draftModel = state.model;
    state.draftReasoning = state.reasoning;
    state.usage = null;
    state.usageLoading = false;
    dismissedQuotaAlertKey = "";
    persistModelPreference();
    localStorage.setItem("wit_codex_profile", state.codexProfile);
    const targetLabel = codexAccountLabel(state.codexProfile);

    // 无论当前会话是否已有消息，直接在当前对话切换账号（后端自动重置底层 thread 并在下一轮带入历史上下文接力）
    if (state.activeId) {
      pendingModelSettings.set(state.activeId, {
        model: state.model,
        reasoning: state.reasoning,
        accessMode: state.accessMode,
        codexProfile: state.codexProfile,
        startedAt: Date.now()
      });
      if (state.active) {
        state.active.model = state.model;
        state.active.reasoning = state.reasoning;
        state.active.accessMode = state.accessMode;
        state.active.codexProfile = state.codexProfile;
      }
      const activeSummary = state.conversations.find((item) => item.id === state.activeId);
      if (activeSummary) {
        activeSummary.model = state.model;
        activeSummary.reasoning = state.reasoning;
        activeSummary.codexProfile = state.codexProfile;
      }
      bridge()?.updateConversationSettings?.(state.activeId, state.model, state.reasoning, state.accessMode, state.codexProfile);
    }
    hydrateCachedUsage(state.codexProfile);
    updateHeaderCapsule();
    updateModelControls();
    renderConversations();
    renderMessages();
    const hasMessages = state.active && Array.isArray(state.active.messages) && state.active.messages.length > 0;
    toast(`已切换至 ${targetLabel} (${composerModelDisplayName(state.model) || modelDisplayName(state.model)})${hasMessages ? "，可继续当前对话" : ""}`);
  }

  function beginNewConversation(codexProfile = null) {
    if (state.transmitting) { toast("消息正在送达，完成后即可新建对话"); return; }
    // 如果当前已经是空会话，直接聚焦输入框，不再在左侧无限制堆叠重复的空白对话
    const hasMessages = state.active && Array.isArray(state.active.messages) && state.active.messages.length > 0;
    if (state.activeId && !hasMessages) {
      resetComposer();
      $("#messageInput")?.focus();
      return;
    }
    saveDraft();
    state.activeTool = null;
    renderActiveTool();
    setToolsMenu(false);
    saveAccountPreference();
    const selectedProfile = codexProfile || state.codexProfile || state.allowedCodexProfiles[0] || "default";
    const previousProfile = state.codexProfile;
    state.codexProfile = resolveTargetProfile(selectedProfile);
    selectAccountCapabilities();
    const models = state.capabilities?.models?.length
      ? state.capabilities.models
      : (profileProvider(state.codexProfile) === "gpt"
        ? Object.keys(modelNames).filter(id => !id.includes(":")).map(id => ({ id, defaultReasoningEffort: "medium" }))
        : []);
    const preference=accountPreference(state.codexProfile);
    const chosen=models.find(m=>m.id===preference?.model)||models.find(m=>m.id===state.model)||models.find(m=>m.isDefault)||models[0];
    if(!chosen){
      state.codexProfile=previousProfile;selectAccountCapabilities();
      if (["claude", "antigravity", "antigravity2"].includes(selectedProfile)) {
        if (pendingProviderConversation !== selectedProfile) {
          pendingProviderConversation = selectedProfile;
          clearTimeout(pendingProviderConversationTimer);
          pendingProviderConversationTimer = setTimeout(() => {
            if (pendingProviderConversation === selectedProfile) {
              pendingProviderConversation = null;
              toast("模型列表读取超时，请稍后重试");
            }
          }, 30000);
          providerCapabilitiesRequestedAt = Date.now();
          bridge()?.requestCapabilities?.();
      if (!state.codexAccounts.length) bridge()?.requestCodexAccounts?.();
        }
        toast("正在刷新该账号的模型列表，完成后自动新建聊天");return;
      }
      toast("请先登录对应账号并刷新模型列表");return;
    }
    pendingProviderConversation = null;clearTimeout(pendingProviderConversationTimer);
    refreshProviderCapabilities();
    state.model=chosen.id;
    const offered=(chosen.reasoningEfforts||[]).map(e=>e.id);
    state.reasoning=offered.includes(preference?.reasoning)?preference.reasoning:chosen.defaultReasoningEffort||offered[0]||"medium";
    state.accessMode=preference?.accessMode||state.accessMode;
    state.draftModel=state.model;state.draftReasoning=state.reasoning;state.usage=null;state.usageLoading=false;
    persistModelPreference();
    openingThread = null;
    state.activeId = null;
    state.active = null;
    updateHeaderCapsule();
    state.loadingOlder = false;
    state.olderRequest = null;
    state.workDir = "";
    state.workspaceProjectId = null;
    localStorage.setItem("wit_codex_profile", state.codexProfile);
    localStorage.removeItem("wit_active_conversation");
    resetComposer();
    restoreDraft();
    hydrateCachedUsage(state.codexProfile);
  updateModelControls();
    renderMessages();
    state.transmitting = true;
    setBusy(false);
    requestConversationCreation(state.workDir);
  }

  function openArchiveDialog(id) {
    state.archiveId = id;
    $("#dialogLayer").classList.add("open");
    $("#dialogLayer").setAttribute("aria-hidden", "false");
  }

  function closeArchiveDialog() {
    $("#dialogLayer").classList.remove("open");
    $("#dialogLayer").setAttribute("aria-hidden", "true");
  }

  $("#menuButton").addEventListener("click", openDrawer);
  document.querySelectorAll("[data-header-provider]").forEach(button => button.addEventListener("click", () => {
    setChatMoreMenu(false);
    useHeaderProvider(button.dataset.headerProvider);
  }));
  $("#headerQuotaButton").addEventListener("click", () => { setChatMoreMenu(false); openProfile(); });
  $("#headerContextButton").addEventListener("click", openContextDetails);
  for (const id of ["#contextUsageBackdrop", "#closeContextUsage", "#contextUsageDone"]) $(id).addEventListener("click", closeContextDetails);
  $("#contextUsageSheet").addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeContextDetails(); }
    if (event.key === "Tab") {
      const first = $("#closeContextUsage"), last = $("#contextUsageDone");
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  });
  $("#chatMoreButton").addEventListener("click", () =>
    setChatMoreMenu(!$("#chatMoreMenu").classList.contains("open")));
  $("#headerDockToggle")?.addEventListener("click", () =>
    setHeaderQuickDock(!$("#headerQuickDock")?.classList.contains("open")));
  document.querySelectorAll("[data-dock-provider]").forEach((button) => button.addEventListener("click", () => {
    setHeaderQuickDock(false);
    useHeaderProvider(button.dataset.dockProvider);
  }));
  $("#dockBrowserButton")?.addEventListener("click", () => {
    setHeaderQuickDock(false);
    $("#headerBrowserSwitch")?.click();
  });
  $("#dockServerButton")?.addEventListener("click", () => {
    setHeaderQuickDock(false);
    openWorkspaceOverview();
  });
  $("#dockThemeButton")?.addEventListener("click", () => {
    $("#nightModeButton")?.click();
  });
  const headerBrowserOrb = $("#headerBrowserSwitch");
  if (headerBrowserOrb && typeof MutationObserver === "function") {
    new MutationObserver(() => syncHeaderQuickDock()).observe(headerBrowserOrb, {
      attributes: true,
      attributeFilter: ["data-browser-running"],
    });
  }
  window.addEventListener("resize", () => {
    if (window.innerWidth > 768) setHeaderQuickDock(false);
  });
  syncHeaderQuickDock();
  $("#moreGroupButton").addEventListener("click", () => {
    setChatMoreMenu(false);
    openProject(state.activeId);
  });
  $("#moreNotifyButton").setAttribute("aria-pressed", String(completionReminder));
  $("#completionNotifyLabel").textContent = completionReminder ? "已开启" : "已关闭";
  $("#moreNotifyButton").addEventListener("click", () => {
    completionReminder = !completionReminder;
    try { localStorage.setItem("witt_completion_reminder", completionReminder ? "1" : "0"); } catch {}
    $("#moreNotifyButton").setAttribute("aria-pressed", String(completionReminder));
    $("#completionNotifyLabel").textContent = completionReminder ? "已开启" : "已关闭";
    toast(completionReminder ? "已开启前台完成提醒，不含后台推送" : "已关闭完成提醒");
  });
  $("#historySearch").addEventListener("input", () => { clearTimeout(historySearchTimer); historySearchTimer = setTimeout(refreshHistorySearch, 300); });
  $("#historyProject").addEventListener("change", refreshHistorySearch);
  $("#historyAttachments").addEventListener("change", refreshHistorySearch);
  async function loadOlderDay() {
    if (state.loadingOlder || !state.active?.hasMore || !state.workspaceFeatures) return;
    const request = { id: state.activeId, offset: state.active.messageOffset, until: state.active.historyBefore };
    state.olderRequest = request;
    state.loadingOlder = true;
    renderTaskStatus();
    try {
      const params = new URLSearchParams({ before: String(request.offset), window: "24h" });
      if (request.until) params.set("until", request.until);
      if (!window.WittFeatures?.request) throw new Error("历史加载尚未就绪，请重试");
      // Android's installed bridge allows conversation content, but not /messages.
      const endpoint = window.WittNative ? "artifact-content" : "messages";
      if (window.WittNative) params.set("view", "history");
      const payload = await window.WittFeatures.request(`chat/conversations/${request.id}/${endpoint}?${params}`);
      if (state.olderRequest !== request || state.activeId !== request.id) return;
      window.DropVault.onConversationPage(JSON.stringify(payload));
    } catch (error) {
      if (state.olderRequest === request && state.activeId === request.id)
        window.DropVault.onConversationPageError(error.message);
    } finally {
      if (state.olderRequest === request) state.olderRequest = null;
    }
  }
  $("#loadOlderMessages").addEventListener("click", loadOlderDay);
  // Only an explicit gesture at the top loads history; layout/scroll/SSE never trigger it.
  const historyStage = $("#chatStage");
  let pullStart = null, pullDistance = 0, wheelDistance = 0, wheelUsed = false, wheelTimer;
  const resetPull = () => {
    pullStart = null; pullDistance = 0;
    $("#loadOlderMessages").classList.remove("pull-ready");
    renderTaskStatus();
  };
  historyStage.addEventListener("touchstart", (event) => {
    if (event.touches.length !== 1 || historyStage.scrollTop > 2 || state.loadingOlder || !state.active?.hasMore) return;
    pullStart = { x: event.touches[0].clientX, y: event.touches[0].clientY };
  }, { passive: true });
  historyStage.addEventListener("touchmove", (event) => {
    if (!pullStart || event.touches.length !== 1) return;
    const touch = event.touches[0];
    pullDistance = touch.clientY - pullStart.y;
    if (Math.abs(touch.clientX - pullStart.x) > Math.abs(pullDistance) || pullDistance < 0) { resetPull(); return; }
    if (pullDistance > 8 && event.cancelable) event.preventDefault();
    $("#loadOlderMessages").classList.toggle("pull-ready", pullDistance >= 64);
    $("#loadOlderMessages").textContent = pullDistance >= 64 ? "松开，加载此前 24 小时" : "继续下拉，查看更早记录";
  }, { passive: false });
  historyStage.addEventListener("touchend", () => {
    const ready = pullStart && pullDistance >= 64;
    resetPull();
    if (ready) loadOlderDay();
  }, { passive: true });
  historyStage.addEventListener("touchcancel", resetPull, { passive: true });
  historyStage.addEventListener("wheel", (event) => {
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => { wheelUsed = false; wheelDistance = 0; }, 350);
    if (historyStage.scrollTop > 2 || event.deltaY >= 0 || wheelUsed || state.loadingOlder) return;
    wheelDistance += -event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? historyStage.clientHeight : 1);
    if (wheelDistance >= 64) { wheelUsed = true; loadOlderDay(); }
  }, { passive: true });
  $("#workspaceOverviewButton")?.addEventListener("click", openWorkspaceOverview);
  $("#approvalDock")?.addEventListener("click", (event) => {
    const dock = $("#approvalDock");
    if (!dock || dock.hidden) return;
    if (event.target.closest("[data-approval-reopen]")) {
      dock.classList.remove("minimized");
      document.body.classList.add("approval-dock-open");
      const form = dock.querySelector("[data-approval-input-form]");
      const carousel = form?.querySelector("[data-approval-carousel]");
      if (form && carousel) {
        const page = Number(form.dataset.approvalPage || 0);
        requestAnimationFrame(() => setApprovalPage(form, page, false));
      }
      return;
    }
    if (event.target.closest("[data-approval-minimize]")) {
      dock.classList.add("minimized");
      document.body.classList.remove("approval-dock-open");
    }
  });
  $("#headerServerStatus")?.addEventListener("click", openWorkspaceOverview);
  $("#sidebarServerOpen")?.addEventListener("click", openWorkspaceOverview);
  $("#sidebarServerRows")?.addEventListener("click", (event) => {
    if (event.target.closest(".sidebar-server-row")) openWorkspaceOverview();
  });
  $("#closeWorkspace").addEventListener("click", closeWorkspaceOverview);
  $("#workspaceBackdrop").addEventListener("click", closeWorkspaceOverview);
  $("#refreshWorkspace").addEventListener("click", requestWorkspaceOverview);
  document.addEventListener("keydown", event => {
    if (!$("#workspaceOverview").classList.contains("open") || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") { event.preventDefault(); closeWorkspaceOverview(); $("#menuButton").focus({preventScroll:true}); }
    if (event.key === "Tab") {
      const nodes = [...$("#workspaceOverview .workspace-panel").querySelectorAll('button:not(:disabled),input,select,summary')].filter(node=>node.getClientRects().length);
      const first = nodes[0], last = nodes.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  });
  $("#workspaceOverviewContent").addEventListener("input", event => {
    if (event.target.id === "workspaceServiceSearch") renderWorkspaceServices();
  });
  $("#workspaceOverviewContent").addEventListener("click", event => {
    const button = event.target.closest('[data-service-filter]');
    if (button) { workspaceServiceFilter = button.dataset.serviceFilter; renderWorkspaceServices(); }
  });
  document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeWorkspaceOverview(); });
  $("#closeDrawer").addEventListener("click", closeDrawer);
  $("#drawerBackdrop").addEventListener("click", closeDrawer);
  $("#profileButton").addEventListener("click", openAllAccountsQuota);
  $("#localSshButton").addEventListener("click", openLocalSsh);
  $("#adminSettingsButton").addEventListener("click", openAdminSettings);
  $("#codexAccountsButton").addEventListener("click", openCodexAccounts);
  $(".theme-options").addEventListener("click", (event) => {
    const button = event.target.closest("[data-theme-choice]");
    if (!button) return;
    applyTheme(button.dataset.themeChoice, true);
  });
  $("#nightModeButton").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(next, true);
  });
  $("#closeProfile").addEventListener("click", closeProfile);
  $("#profileBackdrop").addEventListener("click", closeProfile);
  $("#closeLocalSsh").addEventListener("click", closeLocalSsh);
  $("#localSshBackdrop").addEventListener("click", closeLocalSsh);
  $("#addLocalSshProfile").addEventListener("click", () => {
    if (state.localSsh.connected) {
      bridge()?.disconnectLocalSsh?.();
      renderLocalSsh({ connected: false, connecting: false });
    }
    setLocalSshAdding(true);
    requestAnimationFrame(() => $("#localSshLabel").focus());
  });
  $("#cancelLocalSshProfile").addEventListener("click", () => setLocalSshAdding(false));
  $("#localSshProfiles").addEventListener("click", (event) => {
    const deleteId = event.target.closest("[data-delete-ssh-profile]")?.dataset.deleteSshProfile;
    if (deleteId) {
      const profile = state.localSshProfiles.find((item) => item.id === deleteId);
      if (confirm(`删除“${profile?.label || "这台服务器"}”及其本机加密密码？`)) {
        bridge()?.deleteSavedLocalSsh?.(deleteId);
      }
      return;
    }
    const profileId = event.target.closest("[data-connect-ssh-profile]")?.dataset.connectSshProfile;
    if (!profileId) return;
    const profile = state.localSshProfiles.find((item) => item.id === profileId);
    renderLocalSsh({
      connected: false,
      connecting: true,
      profileId,
      host: profile?.host || "",
      username: profile?.username || "root",
      port: profile?.port || 22,
    });
    bridge()?.connectSavedLocalSsh?.(profileId);
  });
  $("#toggleLocalSshPassword").addEventListener("click", () => {
    const input = $("#localSshPassword");
    input.type = input.type === "password" ? "text" : "password";
    $("#toggleLocalSshPassword").setAttribute(
      "aria-label", input.type === "password" ? "显示密码" : "隐藏密码");
  });
  $("#localSshConnectForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const password = $("#localSshPassword").value;
    const port = Number($("#localSshPort").value || 22);
    renderLocalSsh({ connected: false, connecting: true });
    bridge()?.saveAndConnectLocalSsh?.(
      $("#localSshLabel").value.trim(),
      $("#localSshHost").value.trim(),
      $("#localSshUsername").value.trim() || "root",
      port,
      password,
    );
    $("#localSshPassword").value = "";
  });
  $("#localSftpButton").addEventListener("click", () => openLocalSftp());
  $("#localTerminalContext").addEventListener("click", (event) => {
    const action = event.target.closest("[data-terminal-context]")?.dataset.terminalContext;
    if (action) handleLocalTerminalContextAction(action);
  });
  document.addEventListener("pointerdown", (event) => {
    const menu = $("#localTerminalContext");
    if (!menu?.hidden && !menu.contains(event.target)) hideLocalTerminalContext(true);
  });
  $("#closeLocalSftp").addEventListener("click", closeLocalSftp);
  $("#localSftpParent").addEventListener("click", () =>
    openLocalSftp(localSftpParent(state.localSftpPath)));
  $("#uploadLocalSftp").addEventListener("click", () =>
    bridge()?.pickLocalSftpUpload?.(state.localSftpPath));
  $("#localSftpList").addEventListener("click", (event) => {
    const directory = event.target.closest("[data-sftp-directory]")?.dataset.sftpDirectory;
    if (directory) {
      openLocalSftp(directory);
      return;
    }
    const download = event.target.closest("[data-sftp-download]");
    if (download) {
      bridge()?.downloadLocalSftp?.(download.dataset.sftpDownload, download.dataset.sftpName || "file");
    }
  });
  $(".local-terminal-tools").addEventListener("click", (event) => {
    const button = event.target.closest("[data-terminal-key]");
    if (!button) return;
    const key = {
      escape: "\u001b",
      tab: "\t",
      up: "\u001b[A",
      down: "\u001b[B",
      interrupt: "\u0003",
    }[button.dataset.terminalKey];
    sendLocalTerminalInput(key);
    localTerminal?.focus();
  });
  $("#localTerminalControl").addEventListener("click", () => {
    setLocalTerminalControl(!localTerminalControlArmed);
    localTerminal?.focus();
  });
  $("#localTerminalKeyboard").addEventListener("click", () => localTerminal?.focus());
  $("#localTerminalClear").addEventListener("click", () => {
    localTerminal?.clear();
    localTerminal?.focus();
  });
  $("#disconnectLocalSsh").addEventListener("click", () => {
    localSshManualDisconnect = true;
    bridge()?.disconnectLocalSsh?.();
    state.localSshLost = false;
    renderLocalSsh({ connected: false, connecting: false });
  });
  window.visualViewport?.addEventListener("resize", syncLocalSshViewport);
  window.visualViewport?.addEventListener("scroll", syncLocalSshViewport);
  window.addEventListener("resize", () => {
    syncLocalSshViewport();
    fitLocalTerminal();
  });
  $("#closeAdminSettings").addEventListener("click", closeAdminSettings);
  $("#adminSettingsBackdrop").addEventListener("click", closeAdminSettings);
  $("#closeCodexAccounts").addEventListener("click", closeCodexAccounts);
  $("#codexAccountBackdrop").addEventListener("click", closeCodexAccounts);
  $("#codexAccountList").addEventListener("click", (event) => {
    const category=event.target.closest("[data-account-category]")?.dataset.accountCategory;
    if(category){state.accountCategory=category;localStorage.setItem("witt_account_category",category);renderCodexAccounts(state.codexAccounts);return;}
    const provider=event.target.closest("[data-login-provider]")?.dataset.loginProvider;
    if(provider){
      const account=state.codexAccounts.find(a=>a.provider===provider);
      const pattern=provider==="claude" ? /^\/vault-api\/claude\/login#[A-Za-z0-9_-]{43}$/ : /^\/vault-api\/antigravity2?\/login#[A-Za-z0-9_-]{43}$/;
      if(typeof account?.loginUrl==="string"&&pattern.test(account.loginUrl))window.location.href=account.loginUrl;
      else toast("登录入口已失效，请重新打开账号列表");
      return;
    }

    if (event.target.closest("[data-login-claude]")) {
      const url = state.codexAccounts.find((account) => account.provider === "claude")?.loginUrl;
      if (typeof url === "string" && /^\/vault-api\/claude\/login#[A-Za-z0-9_-]{43}$/.test(url)) {
        window.location.href = url;
      } else toast("登录入口已失效，请重新打开账号列表");
      return;
    }
    if (event.target.closest("[data-login-codex-new]")) {
      startNewGptAccountLogin();
      return;
    }
    const delId = event.target.closest("[data-delete-codex]")?.dataset.deleteCodex;
    if (delId) {
      const label = codexAccountLabel(delId);
      if (!window.confirm(`确定删除「${label}」吗？删除后将移除该账号在本机的登录凭据。`)) return;
      if (typeof bridge()?.deleteCodexAccount === "function") {
        bridge().deleteCodexAccount(delId);
      } else {
        toast("当前客户端暂不支持删除账号，请刷新页面后重试");
      }
      return;
    }
    const login = event.target.closest("[data-login-codex]")?.dataset.loginCodex;
    if (login) {
      state.codexLoginProfile = login;
      $("#codexLoginKicker").textContent = `${codexAccountLabel(login)}登录`;
      $("#codexDeviceCode").textContent = "";
      $("#codexLoginHint").textContent = "正在创建安全登录流程…";
      setCodexLoginFlow(true);
      if (!codexLoginAction("start", login)) setCodexLoginFlow(false);
      return;
    }
    const profile = event.target.closest("[data-new-codex-chat]")?.dataset.newCodexChat;
    if (!profile) return;
    closeCodexAccounts();
    switchHarnessProfile(profile);
  });
  $("#copyCodexDeviceCode").addEventListener("click", async () => {
    const code = $("#codexDeviceCode").textContent.trim();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      toast("一次性代码已复制");
    } catch {
      toast("长按代码即可复制");
    }
  });
  $("#openCodexLogin").addEventListener("click", () => {
    if (!state.codexLoginUrl) return;
    window.location.href = state.codexLoginUrl;
  });
  $("#cancelCodexLogin").addEventListener("click", () =>
    codexLoginAction("cancel"));
  $("#createPairCodeButton")?.addEventListener("click", async () => {
    const button = $("#createPairCodeButton");
    if (!button || button.disabled) return;
    button.disabled = true;
    try {
      if (!currentSyncCode) await refreshPermanentSyncCode(false);
      if (!currentSyncCode) throw new Error("暂时无法读取固定同步码，请稍后重试");
      await navigator.clipboard.writeText(currentSyncCode);
      toast("固定同步码已复制");
    } catch (error) {
      toast(currentSyncCode ? "长按上方同步码即可复制" : (error.message || "读取同步码失败"));
    } finally {
      button.disabled = false;
    }
  });
  $("#rotatePairCodeButton")?.addEventListener("click", async () => {
    const button = $("#rotatePairCodeButton");
    if (!button || button.disabled) return;
    if (!window.confirm("确定重置固定同步码？重置后旧同步码会立刻失效，但已登录的手机和电脑不受影响。")) return;
    button.disabled = true;
    button.textContent = "正在重置…";
    try {
      const pair = await refreshPermanentSyncCode(true);
      if (pair?.code) toast("已生成新的固定同步码，旧同步码已作废");
    } finally {
      button.disabled = false;
      button.textContent = "重置同步码";
    }
  });
  $("#latestPairCode")?.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-copy-pair-code]");
    if (!btn) return;
    const code = btn.dataset.copyPairCode || "";
    try {
      await navigator.clipboard.writeText(code);
      toast("配对码已复制");
    } catch {
      toast("长按配对码即可复制");
    }
  });
  $("#joinPairCodeButton")?.addEventListener("click", () => {
    if (pairJoinPending) return;
    const code = ($("#joinPairCodeInput")?.value || "").trim();
    const hint = $("#joinPairCodeHint");
    if (!code) {
      if (hint) { hint.textContent = "请先输入另一台设备生成的 WITT-PAIR-... 配对码"; hint.dataset.error = "true"; }
      return;
    }
    const mergeData = $("#joinMergeDataCheckbox") ? $("#joinMergeDataCheckbox").checked : true;
    pairJoinPending = true;
    const btn = $("#joinPairCodeButton");
    if (btn) { btn.disabled = true; btn.textContent = "正在同步…"; }
    if (hint) { hint.textContent = mergeData ? "正在合并历史对话与附件并同步账号…" : "正在绑定账号…"; hint.dataset.error = "false"; }
    clearTimeout(pairJoinTimeout);
    if (window.WittNative) {
      pairJoinTimeout = setTimeout(() => {
        if (!pairJoinPending) return;
        window.DropVault.onPairJoinError("当前旧版 App 暂不支持本机直接加入，请先升级最新版 APK，或在本机点击上方「生成同账号配对码」并在电脑 Web 端输入。");
      }, 12000);
    }
    bridge()?.pairJoin?.(code, mergeData);
  });
  $("#joinPairCodeInput")?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") $("#joinPairCodeButton")?.click();
  });
  $("#logoutCurrentDeviceButton")?.addEventListener("click", () => {
    if (!window.confirm("确定退出当前设备登录？退出后需要使用邀请码或配对码重新绑定，云端历史对话不会丢失。")) return;
    bridge()?.logoutDevice?.();
  });
  $("#myDeviceList")?.addEventListener("click", async (event) => {
    const edit = event.target.closest("[data-edit-my-device-note]");
    const cancel = event.target.closest("[data-cancel-my-device-note]");
    if (edit || cancel) {
      const row = (edit || cancel).closest(".device-row");
      const form = row.querySelector(".device-note-editor");
      if (form.dataset.saving === "true") return;
      const device = myDevices.find((item) => item.id === row.dataset.myDeviceId);
      form.querySelector("textarea").value = device?.note || "";
      form.querySelector(".device-note-hint").textContent = "";
      form.hidden = Boolean(cancel);
      if (edit) form.querySelector("textarea").focus();
      return;
    }
    const disableId = event.target.closest("[data-disable-my-device]")?.dataset.disableMyDevice;
    if (disableId) {
      if (!window.confirm("确定让这台设备下线？下线后该设备将失去访问权限，你的云端对话不受影响。")) return;
      try {
        await window.WittFeatures.request(syncApiEndpoint("my-device-disable", disableId), "POST", {});
        toast("该设备已下线");
        refreshMyDevices();
        if (state.admin) bridge()?.requestAdminDevices?.();
      } catch (error) {
        toast(error.message || "下线设备失败");
      }
    }
  });
  $("#myDeviceList")?.addEventListener("submit", (event) => {
    const form = event.target.closest("[data-my-device-note-form]");
    if (!form) return;
    event.preventDefault();
    saveMyDeviceNote(form);
  });
  $("#createInviteButton").addEventListener("click", () => {
    if (!state.canInvite) { toast("此账号没有邀请用户的权限"); return; }
    const label = $("#inviteLabel").value.trim() || "新设备";
    bridge()?.createInvite?.(label, 1);
  });
  $("#deviceList").addEventListener("click", async (event) => {
    const restore = event.target.closest("[data-restore-device]");
    if (restore) {
      restore.disabled = true;
      const id = encodeURIComponent(restore.dataset.restoreDevice);
      try {
        const endpoint = window.WittNative ? `chat/projects?view=device-restore&deviceId=${id}` : `admin/devices/${id}/restore`;
        await window.WittFeatures.request(endpoint, "POST", {});
        toast("已恢复访问");
        bridge()?.requestAdminDevices?.();
      } catch (error) {
        restore.disabled = false;
        toast(error.message || "恢复失败，请重试");
      }
      return;
    }
    const edit = event.target.closest("[data-edit-device-note]");
    const cancel = event.target.closest("[data-cancel-device-note]");
    if (edit || cancel) {
      const row = (edit || cancel).closest(".device-row");
      const form = row.querySelector(".device-note-editor");
      if (form.dataset.saving === "true") return;
      const device = adminDevices.find(item => item.id === row.dataset.deviceId);
      form.querySelector("textarea").value = device?.note || "";
      form.querySelector(".device-note-hint").textContent = "";
      form.hidden = Boolean(cancel);
      if (edit) form.querySelector("textarea").focus();
      return;
    }
    const id = event.target.closest("[data-disable-device]")?.dataset.disableDevice;
    if (id) bridge()?.disableDevice?.(id);
  });
  $("#deviceList").addEventListener("submit", (event) => {
    const form = event.target.closest("[data-device-note-form]");
    if (!form) return;
    event.preventDefault();
    saveDeviceNote(form);
  });
  $("#quotaConfirmBackdrop").addEventListener("click", closeQuotaResetConfirm);
  $("#cancelQuotaReset").addEventListener("click", closeQuotaResetConfirm);
  $("#confirmQuotaReset").addEventListener("click", consumeQuotaReset);
  $("#usageContent").addEventListener("click", (event) => {
    if (event.target.closest("[data-reset-rate-limit]")) {
      openQuotaResetConfirm();
      return;
    }
    const switchBtn = event.target.closest("[data-quota-switch]");
    if (switchBtn?.dataset.quotaSwitch) {
      closeProfile();
      switchHarnessProfile(switchBtn.dataset.quotaSwitch);
      return;
    }
    if (event.target.closest("[data-quota-add-gpt]")) {
      closeProfile();
      startNewGptAccountLogin();
      return;
    }
  });
  $("#refreshQuota")?.addEventListener("click", () => {
    if (state.usageLoading) return;
    state.usage = null;renderUsage();refreshUsage();
  });
  $("#quotaButton").addEventListener("click", () => {
    setChatMoreMenu(false);
    openProfile();
  });
  $("#moreProjectButton").addEventListener("click", () => {
    setChatMoreMenu(false);
    openProject();
  });
  $("#moreArchiveButton").addEventListener("click", () => {
    setChatMoreMenu(false);
    if (!state.activeId) { toast("当前没有可归档的对话"); return; }
    openArchiveDialog(state.activeId);
  });
  $("#moreDeleteButton").addEventListener("click", () => {
    setChatMoreMenu(false);
    if (!state.activeId) { toast("当前没有可删除的对话"); return; }
    openArchiveDialog(state.activeId);
  });
  $("#closeImageViewer").addEventListener("click", closeImageViewer);
  $("#downloadImageViewer").addEventListener("click", () => {
    const button = $("#downloadImageViewer");
    if (!button.dataset.url) return;
    if (typeof bridge()?.downloadImage === "function") {
      bridge().downloadImage(button.dataset.url, button.dataset.name, button.dataset.mimeType);
      toast("正在下载图片");
      return;
    }
    const link = document.createElement("a");
    link.href = button.dataset.url;
    link.download = button.dataset.name || "Witt 图片";
    link.click();
  });
  $("#imageViewerBackdrop").addEventListener("click", closeImageViewer);
  $("#messageList").addEventListener("click", (event) => {
    const play = event.target.closest("[data-play-mp4]");
    if (play) { playMessageVideo(play); return; }
    const download = event.target.closest("[data-download-artifact]");
    if (download) {
      const messageId = download.dataset.message;
      const message = (state.active?.messages || []).find((item) => item.id === messageId);
      const artifact = [...(message?.artifacts || []), ...(message?.previewVersions || [])]
        .find((item) => item.id === download.dataset.downloadArtifact);
      if (!artifact) return;
      downloadMessageArtifact(messageId, artifact).catch((error) => toast(error.message || "下载失败"));
      return;
    }
    const handoff = event.target.closest("[data-open-artifact]");
    if (handoff) openArtifact(handoff.dataset.openArtifact);
  });
  $("#artifactClose").addEventListener("click", closeArtifact);
  $("#artifactPreviewTab").addEventListener("click", () => setArtifactMode("preview"));
  $("#artifactCodeTab").addEventListener("click", () => setArtifactMode("code"));
  $("#artifactPreviousVersion").addEventListener("click", () => {
    const group = selectedArtifactGroup();
    if (!group || state.artifactVersionIndex <= 0) return;
    state.artifactVersionIndex -= 1;
    state.artifactFollowLatest = false;
    renderArtifactWorkspace();
  });
  $("#artifactNextVersion").addEventListener("click", () => {
    const group = selectedArtifactGroup();
    if (!group || state.artifactVersionIndex >= group.versions.length - 1) return;
    state.artifactVersionIndex += 1;
    state.artifactFollowLatest = state.artifactVersionIndex === group.versions.length - 1;
    renderArtifactWorkspace();
  });
  $("#artifactSwitch").addEventListener("click", () => {
    const switcher = $("#artifactSwitcher");
    const open = !switcher.classList.contains("open");
    switcher.classList.toggle("open", open);
    switcher.setAttribute("aria-hidden", String(!open));
    $("#artifactSwitch").setAttribute("aria-expanded", String(open));
  });
  $("#artifactSwitcher").addEventListener("click", (event) => {
    const button = event.target.closest("[data-select-artifact]");
    if (!button) return;
    openArtifact(button.dataset.selectArtifact);
    $("#artifactSwitcher").classList.remove("open");
    $("#artifactSwitcher").setAttribute("aria-hidden", "true");
  });
  $("#artifactFrame").addEventListener("load", () => {
    $("#artifactLoading").hidden = true;
  });
  $("#artifactCopy").addEventListener("click", async () => {
    const group = selectedArtifactGroup();
    const version = group?.versions[state.artifactVersionIndex];
    if (!version) return;
    try {
      const source = await loadArtifactSource(version);
      await navigator.clipboard.writeText(source);
      toast("Artifact 源码已复制");
    } catch (error) { toast(error.message || "复制失败"); }
  });
  $("#artifactDownload").addEventListener("click", () => {
    const group = selectedArtifactGroup();
    const version = group?.versions[state.artifactVersionIndex];
    if (version) downloadMessageArtifact(version.messageId, version)
      .catch((error) => toast(error.message || "下载失败"));
  });
  $("#artifactFixError").addEventListener("click", () => {
    const group = selectedArtifactGroup();
    const detail = $("#artifactErrorMessage").textContent;
    closeArtifact();
    $("#messageInput").value = `请修复 Artifact「${group?.name || "当前页面"}」的运行错误：${detail}`;
    $("#messageInput").dispatchEvent(new Event("input"));
    $("#messageInput").focus();
  });
  window.addEventListener("message", (event) => {
    if (event.source !== $("#artifactFrame").contentWindow) return;
    if (event.data?.type === "witt-artifact-ready") {
      $("#artifactLoading").hidden = true;
      $("#artifactRuntimeError").hidden = true;
    } else if (event.data?.type === "witt-artifact-error") {
      $("#artifactLoading").hidden = true;
      $("#artifactErrorMessage").textContent = `${event.data.message || "页面脚本发生错误"}${event.data.line ? `（第 ${event.data.line} 行）` : ""}`;
      $("#artifactRuntimeError").hidden = false;
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.artifactOpen) closeArtifact();
  });
  $("#drawerNewChat").addEventListener("click", () => {
    closeDrawer();
    beginNewConversation();
  });
  $("#attachButton").addEventListener("click", () => {
    setAttachmentMenu(!$("#attachmentMenu").classList.contains("open"));
  });
  $("#attachFileButton")?.addEventListener("click", () => {
    setAttachmentMenu(false);
    bridge()?.pickFiles?.();
  });
  $("#attachFolderButton")?.addEventListener("click", () => {
    setAttachmentMenu(false);
    if (bridge()?.pickFolder) {
      bridge().pickFolder();
    } else {
      toast("当前客户端暂不支持选文件夹，已切换为多文件选择");
      bridge()?.pickFiles?.();
    }
  });
  $("#attachCaptureButton")?.addEventListener("click", () => {
    setAttachmentMenu(false);
    if (bridge()?.captureMedia) {
      bridge().captureMedia();
    } else {
      bridge()?.pickFiles?.();
    }
  });
  $("#toolsButton")?.addEventListener("click", (event) => {
    if (event.target.closest("#clearActiveTool")) {
      event.preventDefault();
      event.stopPropagation();
      setActiveTool(null);
      return;
    }
    setToolsMenu(!$("#toolsMenu")?.classList.contains("open"));
  });
  $("#toolsMenu")?.addEventListener("click", (event) => {
    const modeBtn = event.target.closest("[data-tool-mode]");
    if (modeBtn) {
      setActiveTool(modeBtn.dataset.toolMode);
      return;
    }
    if (event.target.closest("#toolScheduleShortcut")) {
      setToolsMenu(false);
      $("#featureSchedules")?.click();
    }
  });
  $("#messageList")?.addEventListener("click", (event) => {
    const startBtn = event.target.closest("[data-research-start]");
    if (startBtn) {
      startBtn.disabled = true;
      startBtn.textContent = "已开始研究…";
      sendMessage("按以上研究计划开始深度研究", { toolMode: "research_run" });
      return;
    }
    if (event.target.closest("[data-research-edit]")) {
      const input = $("#messageInput");
      if (input) {
        input.value = "请帮我调整一下研究计划：";
        input.dispatchEvent(new Event("input"));
        input.focus();
      }
    }
  });
  $("#activateInviteButton").addEventListener("click", () => {
    if (state.openAccess) { bridge()?.requestAuthStatus?.(); return; }
    const code = $("#inviteCode").value.trim();
    if (!code) { $("#authGateHint").textContent = "请先输入邀请码。"; return; }
    const button = $("#activateInviteButton");
    button.disabled = true;
    button.querySelector("span").textContent = "正在验证";
    $("#authGateHint").textContent = "正在为这台设备创建独立访问凭据…";
    bridge()?.activateInvite?.(code);
  });
  $("#inviteCode").addEventListener("keydown", (event) => {
    if (event.key === "Enter") $("#activateInviteButton").click();
  });
  $("#sendButton").addEventListener("click", () => {
    if (!state.busy || hasComposerContent()) {
      sendMessage();
      return;
    }
    if (!state.activeId || state.pausing) return;
    if (typeof bridge()?.interruptConversation !== "function") {
      toast("暂停功能需要更新到最新版 App");
      bridge()?.checkForUpdates?.();
      return;
    }
    state.pausing = true;
    setBusy(true);
    bridge().interruptConversation(state.activeId);
  });
  $("#messageInput").addEventListener("input", (event) => {
    event.target.style.height = "auto";
    event.target.style.height = `${Math.min(128, event.target.scrollHeight)}px`;
    refreshActionButton();
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(saveDraft, 250);
  });
  $("#messageInput").addEventListener("keydown", (event) => {
    // Candidate confirmation belongs to the IME, including legacy WebViews.
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      sendMessage();
    }
  });
  $("#attachmentStrip").addEventListener("click", (event) => {
    const id = event.target.closest("[data-remove-file]")?.dataset.removeFile;
    if (!id) return;
    const removed = state.attachments.get(id);
    if (removed?.previewUrl) { try { URL.revokeObjectURL(removed.previewUrl); } catch {} }
    nativeDroppedFiles.delete(id);
    state.attachments.delete(id);
    renderAttachments();
  });
  $("#approvalDock").addEventListener("click", (event) => {
    const form = event.target.closest("[data-approval-input-form]");
    if (!form) return;
    const current = Number(form.dataset.approvalPage || 0);
    if (event.target.closest("[data-approval-back]")) {
      setApprovalPage(form, current - 1);
      return;
    }
    if (event.target.closest("[data-approval-next]")) {
      const slide = form.querySelector(`[data-approval-slide="${current}"]`);
      if (!approvalQuestionComplete(slide)) {
        toast("请先完成当前问题");
        slide?.classList.add("needs-answer");
        setTimeout(() => slide?.classList.remove("needs-answer"), 360);
        return;
      }
      setApprovalPage(form, current + 1);
    }
  });
  let approvalScrollFrame = 0;
  $("#approvalDock").addEventListener("scroll", (event) => {
    const carousel = event.target.closest?.("[data-approval-carousel]");
    if (!carousel || carousel.dataset.single === "1") return;
    cancelAnimationFrame(approvalScrollFrame);
    approvalScrollFrame = requestAnimationFrame(() => {
      const form = carousel.closest("[data-approval-input-form]");
      const index = carousel.clientWidth
        ? Math.round(carousel.scrollLeft / carousel.clientWidth) : 0;
      updateApprovalPageState(form, index);
    });
  }, true);
  $("#messageList").addEventListener("click", (event) => {
    const codeCopy = event.target.closest("[data-copy-code]");
    if (codeCopy) {
      copyCodeBlock(codeCopy);
      return;
    }
    const messageToggle = event.target.closest(".user-message-toggle");
    if (messageToggle) {
      const article = messageToggle.closest(".message.user");
      if (!article) return;
      if (state.expandedMessages.has(article.dataset.message)) {
        state.expandedMessages.delete(article.dataset.message);
      } else {
        state.expandedMessages.add(article.dataset.message);
      }
      article.classList.toggle("expanded", state.expandedMessages.has(article.dataset.message));
      messageToggle.textContent = article.classList.contains("expanded") ? "收起" : "展开全文";
      messageToggle.setAttribute("aria-expanded", String(article.classList.contains("expanded")));
      return;
    }
    const inlineApproval = event.target.closest("[data-approval-open-inline]");
    if (inlineApproval) {
      renderApprovalDock();
      const dock = $("#approvalDock");
      if (dock && !dock.hidden) {
        dock.classList.remove("minimized");
        document.body.classList.add("approval-dock-open");
        const firstControl = dock.querySelector('input:not([hidden]), button[type="submit"]:not([hidden])');
        firstControl?.focus?.({ preventScroll: true });
      }
      return;
    }
    const approvalButton = event.target.closest("[data-approval-choice]");
    if (approvalButton) {
      respondToApproval(
        approvalButton.dataset.approvalId,
        approvalButton.dataset.approvalChoice,
      );
      return;
    }
    const approvalPayload = event.target.closest("[data-approval-payload]");
    if (approvalPayload) {
      respondToApproval(approvalPayload.dataset.approvalId, JSON.stringify({
        action: approvalPayload.dataset.approvalPayload,
        content: null,
      }));
      return;
    }
    const image = event.target.closest("[data-inline-image]");
    if (image) {
      openImageViewer(image.dataset.inlineImage, image.dataset.imageName, image.dataset.imageMime, image);
      return;
    }
    const retry = event.target.closest("[data-process-retry]");
    if (retry) {
      const node = retry.closest("details[data-inline-detail]");
      state.inlineDetails.delete(retry.dataset.processRetry);
      refreshInlineDetail(node.dataset.processKey);
      loadInlineDetail(node);
    }
  });
  document.addEventListener("toggle", (event) => {
    const node = event.target;
    if (!node.matches?.("details[data-process-key]")) return;
    if (!node.isConnected) return;
    if (node.open) state.expandedProcess.add(node.dataset.processKey);
    else state.expandedProcess.delete(node.dataset.processKey);
    if (node.open && node.matches("[data-lazy-process], [data-action-start]")) {
      const message = renderedMessages.get(node.closest("article.message"));
      const body = node.querySelector(":scope > .process-body");
      if (message && body && !body.hasChildNodes()) {
        if (node.hasAttribute("data-lazy-process")) {
          body.innerHTML = streamHtml(message, completedParts(message).processEntries) || activityHtml(message);
        } else {
          const start = Number(node.dataset.actionStart);
          body.innerHTML = message.stream.slice(start, start + Number(node.dataset.actionCount))
            .map(entry => streamActionHtml(message, entry)).join("");
        }
      }
    }
    if (node.open && node.hasAttribute("data-inline-detail")) loadInlineDetail(node);
  }, true);
  document.addEventListener("submit", (event) => {
    const inputForm = event.target.closest("[data-approval-input-form]");
    const mcpForm = event.target.closest("[data-approval-mcp-form]");
    const decisionForm = event.target.closest("[data-approval-decision-form]");
    if (!inputForm && !mcpForm && !decisionForm) return;
    event.preventDefault();
    if (decisionForm) {
      const checked = decisionForm.querySelector('input[name="approval-decision"]:checked');
      if (!checked) { toast("请选择一项后继续"); return; }
      respondToApproval(decisionForm.dataset.approvalId, checked.value);
      return;
    }
    if (inputForm) {
      const answers = {};
      let valid = true;
      let invalidIndex = -1;
      inputForm.querySelectorAll(".approval-question").forEach((field, index) => {
        const textInput = field.querySelector(".approval-text-input");
        let values = [];
        if (textInput) {
          const v = textInput.value.trim();
          if (v) values.push(v);
        } else {
          const checked = [...field.querySelectorAll('input[type="radio"]:checked, input[type="checkbox"]:checked')];
          for (const item of checked) {
            if (item.value === "__other__") {
              const otherText = field.querySelector(".approval-other-input")?.value.trim() || "";
              if (!otherText) { valid = false; if (invalidIndex < 0) invalidIndex = index; }
              else values.push(otherText);
            } else if (item.value) {
              values.push(item.value);
            }
          }
        }
        if (!values.length) {
          valid = false;
          if (invalidIndex < 0) invalidIndex = index;
        }
        answers[field.dataset.questionId] = { answers: values };
      });
      if (!valid) {
        toast("请完成所有问题");
        setApprovalPage(inputForm, invalidIndex);
        return;
      }
      respondToApproval(inputForm.dataset.approvalId, JSON.stringify({ answers }));
      return;
    }
    const content = {};
    mcpForm.querySelectorAll(".approval-schema-field").forEach((field) => {
      const input = field.querySelector("input, select, textarea");
      if (!input) return;
      const type = field.dataset.valueType;
      if (type === "boolean") content[field.dataset.fieldKey] = Boolean(input.checked);
      else if (["number", "integer"].includes(type)) {
        if (input.value !== "") content[field.dataset.fieldKey] = Number(input.value);
      } else if (input.value !== "") content[field.dataset.fieldKey] = input.value;
    });
    respondToApproval(mcpForm.dataset.approvalId, JSON.stringify({ action: "accept", content }));
  });
  document.addEventListener("change", (event) => {
    const choice = event.target.closest('.approval-choice-grid input[type="radio"], .approval-choice-grid input[type="checkbox"]');
    if (!choice) return;
    const question = choice.closest(".approval-question");
    const otherWrap = question?.querySelector(".approval-other-wrap");
    if (!otherWrap) return;
    const otherInput = question.querySelector('input[value="__other__"]');
    const isOther = Boolean(otherInput?.checked);
    otherWrap.hidden = !isOther;
    if (isOther && choice === otherInput) question.querySelector(".approval-other-input")?.focus({ preventScroll: true });
  });
  $("#conversationList").addEventListener("click", (event) => {
    const openId = event.target.closest("[data-open]")?.dataset.open;
    const menuId = event.target.closest("[data-conversation-menu]")?.dataset.conversationMenu;
    if (openId) selectConversation(openId);
    if (menuId) window.WittUpgrades?.openConversationMenu(menuId);
  });
  $(".suggestions")?.addEventListener("click", (event) => {
    const prompt = event.target.closest("[data-prompt]")?.dataset.prompt;
    if (prompt) {
      $("#messageInput").value = prompt;
      $("#messageInput").dispatchEvent(new Event("input"));
      $("#messageInput").focus();
    }
  });
  $("#cancelArchive").addEventListener("click", closeArchiveDialog);
  $(".dialog-backdrop").addEventListener("click", closeArchiveDialog);
  $("#confirmArchive").addEventListener("click", () => {
    if (state.archiveId) bridge()?.archiveConversation?.(state.archiveId);
  });
  $("#updateButton").addEventListener("click", () => bridge()?.checkForUpdates?.());
  $("#projectButton").addEventListener("click", () => {
    setAttachmentMenu(false);
    openProject(state.activeId);
  });
  $("#closeProject").addEventListener("click", closeProject);
  $("#projectBackdrop").addEventListener("click", closeProject);
  $("#projectSearchInput")?.addEventListener("input", () => renderProjectSheet());
  $("#toggleCreateProjectBtn")?.addEventListener("click", () => {
    const form = $("#inlineProjectCreateForm");
    setInlineProjectFormOpen(Boolean(form?.hidden));
  });
  $("#cancelInlineProjectBtn")?.addEventListener("click", () => setInlineProjectFormOpen(false));
  $("#inlineProjectCreateForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const nameInput = $("#inlineProjectName");
    const instructionsInput = $("#inlineProjectInstructions");
    const submitBtn = $("#submitInlineProjectBtn");
    const name = String(nameInput?.value || "").trim();
    const instructions = String(instructionsInput?.value || "");
    if (!name || name.length > 80) {
      toast("项目名称须为 1–80 个字符");
      nameInput?.focus();
      return;
    }
    if (typeof window.WittFeatures?.request !== "function") {
      toast("项目功能尚未就绪，请刷新后重试");
      return;
    }
    const targetId = state.projectSheetTargetId || state.activeId;
    if (submitBtn) submitBtn.disabled = true;
    try {
      const data = await window.WittFeatures.request("chat/projects", "POST", { name, instructions, shortcuts: [] });
      const created = data?.project;
      if (created) {
        state.projects = [created, ...state.projects.filter((item) => item.id !== created.id)];
        state.projectsLoaded = true;
      }
      setInlineProjectFormOpen(false);
      renderProjectSheet();
      renderConversations();
      if (targetId && created?.id) {
        bindConversationProject(targetId, created.id);
      } else {
        toast(`已创建项目「${name}」`);
      }
    } catch (error) {
      toast(error.message || "创建项目失败");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
  $(".project-options").addEventListener("click", (event) => {
    const manageBtn = event.target.closest("[data-project-manage]");
    if (manageBtn) {
      const projectId = manageBtn.dataset.projectManage;
      closeProject();
      window.WittFeatures?.openProject?.(projectId);
      return;
    }
    const button = event.target.closest("[data-project-id]");
    const targetId = state.projectSheetTargetId || state.activeId;
    if (!button || !targetId) return;
    const projectId = button.dataset.projectId || "";
    const targetConv = targetId === state.activeId
      ? state.active
      : state.conversations.find((item) => item.id === targetId) || null;
    const currentId = targetConv?.workspaceProjectId || "";
    if (projectId === currentId) {
      closeProject();
      return;
    }
    document.querySelectorAll("[data-project-id]").forEach((item) =>
      item.classList.toggle("selected", item === button));
    bindConversationProject(targetId, projectId);
  });
  $("#composerProjectStrip")?.addEventListener("click", (event) => {
    if (event.target.closest("[data-clear-project]")) {
      if (!state.activeId) return;
      if (state.busy) { toast("当前任务完成后再切换项目"); return; }
      bindConversationProject(state.activeId, "");
      return;
    }
    if (event.target.closest("[data-open-project-picker]")) {
      openProject(state.activeId);
    }
  });
  $("#projectShortcutsStrip")?.addEventListener("click", (event) => {
    const chip = event.target.closest("[data-project-shortcut]");
    if (!chip) return;
    const linked = activeProjectObject();
    const shortcut = linked?.shortcuts?.[Number(chip.dataset.projectShortcut)];
    if (!shortcut?.prompt) return;
    $("#messageInput").value = shortcut.prompt;
    $("#messageInput").dispatchEvent(new Event("input"));
    $("#messageInput").focus();
  });
  $("#modelButton").addEventListener("click", () => {
    if (state.busy) { toast("当前任务完成后再切换模型"); return; }
    state.draftModel = state.model;
    state.draftReasoning = state.reasoning;
    state.draftAccessMode = state.accessMode;
    hydrateCachedUsage(state.codexProfile);
  updateModelControls();
    const opening = !$("#quickModelMenu").classList.contains("open");
    setQuickModelMenu(opening);
    if (opening && !state.usage && !state.usageLoading) refreshUsage();
  });
  $("#quickModelQuotaBar")?.addEventListener("click", () => {
    setQuickModelMenu(false);
    openProfile();
  });
  $("#codexFastMode").addEventListener("click", () => {
    if (!supportsFastMode(state.draftModel || state.model)) return;
    localStorage.setItem(fastModeKey(), localStorage.getItem(fastModeKey()) === "1" ? "0" : "1");
    renderQuickModelPicker();
  });
  $("#composerQuotaPill")?.addEventListener("click", () => {
    openProfile();
  });
  $("#composerQuotaAlert")?.addEventListener("click", (event) => {
    const dismiss = event.target.closest("[data-quota-dismiss]");
    if (dismiss) {
      dismissedQuotaAlertKey = dismiss.dataset.quotaDismiss || "";
      renderQuotaSurfaces(currentQuotaSummary());
      return;
    }
    const switchBtn = event.target.closest("[data-quota-switch]");
    if (switchBtn) {
      const targetId = switchBtn.dataset.quotaSwitch;
      if (targetId) {
        switchHarnessProfile(targetId);
      }
      return;
    }
    if (event.target.closest("[data-quota-accounts]")) {
      state.accountCategory = profileProvider(state.codexProfile);
      openCodexAccounts();
      return;
    }
    if (event.target.closest("[data-quota-add-gpt]")) {
      startNewGptAccountLogin();
      return;
    }
    if (event.target.closest("[data-quota-open]")) {
      openProfile();
    }
  });
  $("#quickModelExpand")?.addEventListener("click", () => {
    const menu = $("#quickModelMenu");
    if (!menu) return;
    const open = !menu.classList.contains("models-open");
    menu.classList.toggle("models-open", open);
    $("#quickModelExpand")?.setAttribute("aria-expanded", String(open));
  });
  // 1:1 Codex: 点击模型名展开二级模型列表
  $("#codexModelTrigger")?.addEventListener("click", () => {
    const sliderView = $("#codexSliderView");
    const listView = $("#codexModelListView");
    if (sliderView) sliderView.hidden = true;
    if (listView) listView.hidden = false;
  });
  // 1:1 Codex: 点击返回切回滑块面板
  $("#codexBackToSlider")?.addEventListener("click", () => {
    const sliderView = $("#codexSliderView");
    const listView = $("#codexModelListView");
    if (sliderView) sliderView.hidden = false;
    if (listView) listView.hidden = true;
  });
  // 1:1 Codex: 点击右上角重置图标恢复默认中档
  $("#codexResetBtn")?.addEventListener("click", () => {
    const offered = availableReasoningEfforts();
    state.draftReasoning = offered.includes("medium") ? "medium" : offered[0];
    applySettings({ closeSheet: false, announce: false });
    renderQuickModelPicker();
  });
  $("#quickModelOptions")?.addEventListener("click", (event) => {
    const model = event.target.closest("[data-quick-model]")?.dataset.quickModel;
    if (!model) return;
    state.draftModel = model;
    const offered = availableReasoningEfforts();
    if (!offered.includes(state.draftReasoning)) state.draftReasoning = offered.includes("medium") ? "medium" : offered[0];
    applySettings({ closeSheet: false, announce: false });
    renderQuickModelPicker();
    const sliderView = $("#codexSliderView");
    const listView = $("#codexModelListView");
    if (sliderView) sliderView.hidden = false;
    if (listView) listView.hidden = true;
  });
  const handleQuickReasoningSelect = (event) => {
    const reasoning = event.target.closest("[data-quick-reasoning]")?.dataset.quickReasoning;
    if (!reasoning) return;
    state.draftReasoning = reasoning;
    applySettings({ closeSheet: false, announce: false });
    renderQuickModelPicker();
  };
  $("#codexSliderHitbox")?.addEventListener("click", handleQuickReasoningSelect);
  $("#quickReasoningSection")?.addEventListener("click", handleQuickReasoningSelect);
  $("#quickReasoningOptions")?.addEventListener("click", handleQuickReasoningSelect);
  window.WittV3Bridge?.bindLegacyHandlers?.({
    selectReasoning(reasoning) {
      state.draftReasoning = reasoning;
      applySettings({ closeSheet: false, announce: false });
      renderQuickModelPicker();
    },
    selectModel(model) {
      state.draftModel = model;
      const offered = availableReasoningEfforts();
      if (!offered.includes(state.draftReasoning)) {
        state.draftReasoning = offered.includes("medium") ? "medium" : offered[0];
      }
      applySettings({ closeSheet: false, announce: false });
      renderQuickModelPicker();
    },
    resetReasoning() {
      const offered = availableReasoningEfforts();
      state.draftReasoning = offered.includes("medium") ? "medium" : offered[0];
      applySettings({ closeSheet: false, announce: false });
      renderQuickModelPicker();
    },
    openQuota() {
      setQuickModelMenu(false);
      openProfile();
    },
    closeMenu() {
      setQuickModelMenu(false);
    },
  });
  $("#quickModelMenu")?.addEventListener("pointerdown", (event) => {
    event.stopPropagation();
  });
  document.addEventListener("pointerdown", (event) => {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    const inComposer = Boolean(event.target?.closest?.(".composer-wrap, #wittV3QuickModelMenu, #quickModelMenu")) ||
      path.some((node) => node?.classList?.contains?.("composer-wrap") ||
        node?.id === "wittV3QuickModelMenu" || node?.id === "quickModelMenu");
    if (!inComposer) {
      setAttachmentMenu(false);
      setToolsMenu(false);
      setQuickModelMenu(false);
    }
    if (!event.target?.closest?.(".compact-nav")) {
      setChatMoreMenu(false);
      setHeaderQuickDock(false);
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      setAttachmentMenu(false);
      setToolsMenu(false);
      setQuickModelMenu(false);
      setChatMoreMenu(false);
      setHeaderQuickDock(false);
    }
  });
  $("#closeSettings").addEventListener("click", closeSettings);
  $("#sheetBackdrop").addEventListener("click", closeSettings);
  $(".model-options").addEventListener("click", (event) => {
    const model = event.target.closest("[data-model]")?.dataset.model;
    if (!model) return;
    state.draftModel = model;
    hydrateCachedUsage(state.codexProfile);
  updateModelControls();
  });
  const selectReasoning = (event) => {
    const reasoning = event.target.closest("[data-reasoning]")?.dataset.reasoning;
    if (!reasoning) return;
    state.draftReasoning = reasoning;
    hydrateCachedUsage(state.codexProfile);
  updateModelControls();
  };
  $("#reasoningStops").addEventListener("click", selectReasoning);
  $("#reasoningSegments").addEventListener("click", selectReasoning);
  $(".access-options").addEventListener("click", (event) => {
    const accessMode = event.target.closest("[data-access]")?.dataset.access;
    if (!accessMode) return;
    state.draftAccessMode = accessMode;
    hydrateCachedUsage(state.codexProfile);
  updateModelControls();
  });
  $("#saveSettings").addEventListener("click", () => applySettings());
  $("#forkConversationButton").addEventListener("click", () => {
    if (state.activeId) bridge()?.forkConversation?.(state.activeId);
  });
  $("#compactConversationButton").addEventListener("click", () => {
    if (state.activeId) bridge()?.compactConversation?.(state.activeId);
  });
  $("#reviewConversationButton").addEventListener("click", () => {
    if (state.activeId) bridge()?.reviewConversation?.(state.activeId);
  });

  window.WittUI = {
    settings: () => ({model:state.model,codexProfile:state.codexProfile,reasoning:state.reasoning,accessMode:state.accessMode}),
    workspaceOperations: () => Boolean(state.workspaceOperations),
    draft: text => { $("#messageInput").value=text; $("#messageInput").dispatchEvent(new Event("input")); $("#messageInput").focus(); },
    download: (id,a) => downloadMessageArtifact(a.messageId,a,id).catch(error=>toast(error.message||'下载失败')),
    conversations: () => state.conversations,
    task: conversationTask,
    select: selectConversation,
    archive: openArchiveDialog,
    toast,
    refresh: renderConversations,
    openProjectPicker: (id) => openProject(id || state.activeId),
    syncProjects: (list) => {
      if (Array.isArray(list)) {
        state.projects = list;
        state.projectsLoaded = true;
        hydrateCachedUsage(state.codexProfile);
  updateModelControls();
        renderConversations();
        if ($("#projectSheet")?.classList.contains("open")) renderProjectSheet();
      } else {
        loadProjects(true);
      }
    },
    refreshSummaries: () => { summaryRefreshPending = true; summaryRefreshAt = Date.now(); bridge()?.requestConversations?.(); },
    updateMetadata: (id, changes) => {
      if (!state.workspaceFeatures) { toast("此操作需要新版客户端，请先检查更新"); return false; }
      bridge()?.updateConversationMetadata?.(id, JSON.stringify(changes));
      return true;
    },
    togglePin: (id) => {
      const pins = pinnedIds(); const added = !pins.has(id);
      if (state.workspaceFeatures) bridge()?.updateConversationMetadata?.(id, JSON.stringify({ pinned: added }));
      else { if (added) pins.add(id); else pins.delete(id); localStorage.setItem("wit_pinned_conversations", JSON.stringify([...pins])); renderConversations(); }
    },
    refreshMath: () => { document.querySelectorAll(".message").forEach((node) => delete node.dataset.fingerprint); renderMessages(true); },
    activeConversationId: () => state.activeId || "",
    activeConversationMeta: () => state.active ? {
      id: state.active.id,
      totalMessages: Number(state.active.totalMessages || state.active.messages?.length || 0),
      messageOffset: Number(state.active.messageOffset || 0),
      hasMore: Boolean(state.active.hasMore),
    } : null,
    ensureMessageLoaded: async (messageId, targetIndex = 0) => {
      if (!state.active || !state.activeId) return false;
      const findNode = () => messageId
        ? $("#messageList")?.querySelector(`:scope > article.message[data-message="${CSS.escape(messageId)}"]`)
        : null;
      if (findNode()) {
        latestPinned = false;
        return true;
      }
      if (!state.active.hasMore || !window.WittFeatures?.request) return Boolean(findNode());
      const convId = state.activeId;
      let guard = 0;
      let loadedAny = false;
      while (state.active && state.activeId === convId && state.active.hasMore && guard < 25) {
        if (findNode()) break;
        const currentOffset = Number(state.active.messageOffset || 0);
        if (currentOffset <= 0) break;
        const wanted = Number.isInteger(targetIndex) && targetIndex >= 0
          ? Math.max(20, currentOffset - targetIndex + 2)
          : 40;
        const limit = Math.min(100, wanted);
        const params = new URLSearchParams({ before: String(currentOffset), limit: String(limit) });
        const endpoint = window.WittNative ? "artifact-content" : "messages";
        if (window.WittNative) params.set("view", "history-page");
        const payload = await window.WittFeatures.request(`chat/conversations/${convId}/${endpoint}?${params}`);
        if (!state.active || state.activeId !== convId) return false;
        const page = payload?.conversation;
        const pageOffset = Number(page?.messageOffset);
        if (!page || !Number.isInteger(pageOffset) || pageOffset < 0 || pageOffset >= currentOffset ||
            !Array.isArray(page.messages) || !page.messages.length) {
          break;
        }
        const existingIds = new Set((state.active.messages || []).map((m) => m.id));
        const prepended = page.messages.filter((m) => m && !existingIds.has(m.id));
        latestPinned = false;
        state.active = {
          ...state.active,
          messageOffset: pageOffset,
          hasMore: pageOffset > 0,
          historyBefore: page.historyBefore || prepended[0]?.createdAt || state.active.historyBefore,
          messages: [...prepended, ...(state.active.messages || [])],
        };
        loadedAny = true;
        guard += 1;
        const hasTarget = state.active.messages.some((m) => m.id === messageId);
        if (pageOffset <= targetIndex || hasTarget) break;
      }
      if (loadedAny && state.active && state.activeId === convId) {
        latestPinned = false;
        persistConversation();
        renderMessages(true);
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }
      return Boolean(findNode());
    },
  };
  // Message action buttons: copy, edit-resend, regenerate
  $("#messageList").addEventListener("click", async (event) => {
    const copyBtn = event.target.closest("[data-msg-copy]");
    if (copyBtn) {
      const id = copyBtn.dataset.msgCopy;
      const msg = (state.active?.messages || []).find((m) => m.id === id);
      const text = messagePlainText(msg);
      if (!text) return;
      const ok = await copyTextToClipboard(text);
      if (ok) {
        copyBtn.classList.add("copied");
        const span = copyBtn.querySelector("span");
        if (span) span.textContent = "已复制";
        setTimeout(() => {
          copyBtn.classList.remove("copied");
          if (span) span.textContent = "复制";
        }, 1600);
        toast("已复制到剪贴板");
      } else {
        toast("复制失败，请手动选中复制");
      }
      return;
    }
    const editBtn = event.target.closest("[data-msg-edit]");
    if (editBtn) {
      const id = editBtn.dataset.msgEdit;
      const msg = (state.active?.messages || []).find((m) => m.id === id);
      if (!msg?.text) return;
      const input = $("#messageInput");
      const parsedQuote = extractLeadingQuote(msg.text);
      if (parsedQuote) {
        setQuotedReply({ text: parsedQuote.quoteText, role: "assistant" });
        input.value = parsedQuote.bodyText;
      } else {
        setQuotedReply(null);
        input.value = msg.text;
      }
      input.dispatchEvent(new Event("input"));
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      toast("已填入输入框，修改后发送即可");
      return;
    }
  });

  // Selection-to-quote listeners: float action bar above composer to avoid mobile OS selection callout collisions
  document.addEventListener("selectionchange", () => syncSelectionQuoteBar(false));
  $("#messageList")?.addEventListener("mouseup", () => setTimeout(() => syncSelectionQuoteBar(false), 12));
  $("#messageList")?.addEventListener("touchend", () => setTimeout(() => syncSelectionQuoteBar(false), 45));
  $("#messageList")?.addEventListener("keyup", () => syncSelectionQuoteBar(false));

  const selectionQuoteBtn = $("#selectionQuoteButton");
  if (selectionQuoteBtn) {
    selectionQuoteBtn.addEventListener("pointerdown", markSelectionBarInteracting);
    selectionQuoteBtn.addEventListener("touchstart", markSelectionBarInteracting, { passive: true });
    selectionQuoteBtn.addEventListener("mousedown", (event) => {
      markSelectionBarInteracting();
      event.preventDefault();
    });
    selectionQuoteBtn.addEventListener("click", (event) => {
      event.preventDefault();
      commitPendingSelectionQuote();
    });
  }

  const selectionQuoteDismissBtn = $("#selectionQuoteDismiss");
  if (selectionQuoteDismissBtn) {
    selectionQuoteDismissBtn.addEventListener("pointerdown", markSelectionBarInteracting);
    selectionQuoteDismissBtn.addEventListener("touchstart", markSelectionBarInteracting, { passive: true });
    selectionQuoteDismissBtn.addEventListener("mousedown", (event) => {
      markSelectionBarInteracting();
      event.preventDefault();
    });
    selectionQuoteDismissBtn.addEventListener("click", (event) => {
      event.preventDefault();
      selectionBarInteracting = false;
      clearTimeout(selectionBarInteractTimer);
      try { window.getSelection?.()?.removeAllRanges?.(); } catch {}
      hideSelectionQuoteBar();
    });
  }

  $("#composerQuoteClear")?.addEventListener("click", () => {
    setQuotedReply(null);
    $("#messageInput")?.focus();
  });

  $("#composerQuoteBody")?.addEventListener("click", () => {
    $("#composerQuoteBody")?.classList.toggle("expanded");
  });

  // Global keyboard shortcut: Ctrl+Shift+C / Cmd+Shift+C copies latest assistant reply
  document.addEventListener("keydown", async (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "c") {
      if (window.getSelection?.()?.toString()) return;
      const msgs = state.active?.messages || [];
      const latest = [...msgs].reverse().find((m) => m.role === "assistant" && messagePlainText(m));
      if (!latest) return;
      event.preventDefault();
      const ok = await copyTextToClipboard(messagePlainText(latest));
      if (ok) toast("已复制最新回复（Ctrl+Shift+C）");
    }
  });

  // Normalize pasted/dropped files (give unnamed clipboard screenshots readable timestamps)
  function normalizeDroppedFile(file) {
    if (!file) return null;
    if ((!file.name || file.name === "image.png") && String(file.type || "").startsWith("image/")) {
      const stamp = new Date().toTimeString().slice(0, 8).replaceAll(":", "");
      const ext = file.type === "image/jpeg" ? ".jpg" : file.type === "image/webp" ? ".webp" : file.type === "image/gif" ? ".gif" : ".png";
      return new File([file], `screenshot-${stamp}${ext}`, { type: file.type });
    }
    return file;
  }

  function isAuthGateBlocking() {
    const gate = $("#authGate");
    return Boolean(gate && gate.getAttribute("aria-hidden") === "false");
  }

  function readDroppedEntries(dataTransfer) {
    // Snapshot files & entries synchronously before any async tick (browsers clear DataTransfer after drop returns).
    const fallbackFiles = [...(dataTransfer?.files || [])].map(normalizeDroppedFile).filter(Boolean);
    const items = [...(dataTransfer?.items || [])];
    const entries = items
      .map((item) => (item.kind === "file" && typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null))
      .filter(Boolean);
    const hasDirectory = entries.some((entry) => entry.isDirectory);
    if (!hasDirectory) {
      return Promise.resolve(fallbackFiles);
    }
    const collected = [];
    const MAX_DROP_FILES = 60;
    const walk = (entry, prefix = "") => new Promise((resolve) => {
      if (collected.length >= MAX_DROP_FILES) { resolve(); return; }
      if (entry.isFile) {
        entry.file((file) => {
          const normalized = normalizeDroppedFile(file);
          if (normalized && collected.length < MAX_DROP_FILES) {
            if (prefix) {
              try { Object.defineProperty(normalized, "webkitRelativePath", { value: `${prefix}${normalized.name}` }); } catch {}
            }
            collected.push(normalized);
          }
          resolve();
        }, () => resolve());
        return;
      }
      if (entry.isDirectory) {
        const reader = entry.createReader();
        const readBatch = () => {
          reader.readEntries(async (batch) => {
            if (!batch.length || collected.length >= MAX_DROP_FILES) { resolve(); return; }
            for (const child of batch) {
              if (collected.length >= MAX_DROP_FILES) break;
              await walk(child, `${prefix}${entry.name}/`);
            }
            readBatch();
          }, () => resolve());
        };
        readBatch();
        return;
      }
      resolve();
    });
    return Promise.all(entries.map((entry) => walk(entry))).then(() => collected.length ? collected : fallbackFiles);
  }

  const nativeDroppedFiles = new Map();

  async function uploadNativeDroppedFile(id) {
    const file = nativeDroppedFiles.get(id);
    if (!file) {
      window.DropVault.onUploadFinished(id, false, "文件已失效，请重新拖入", "");
      return;
    }
    try {
      window.DropVault.onUploadProgress(id, 15, "正在读取…");
      const buf = new Uint8Array(await file.arrayBuffer());
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) {
        bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      }
      window.DropVault.onUploadProgress(id, 55, "正在上传…");
      const data = await window.WittFeatures.request("chat/files-base64", "POST", {
        name: file.webkitRelativePath ? file.webkitRelativePath.replace(/^\/+/, "") : (file.name || `file-${Date.now()}`),
        mimeType: file.type || "application/octet-stream",
        contentBase64: btoa(bin),
      });
      nativeDroppedFiles.delete(id);
      window.DropVault.onUploadFinished(id, true, "已上传", data?.file?.id || "");
    } catch (err) {
      window.DropVault.onUploadFinished(id, false, err?.message || "上传失败，请重试", "");
    }
  }

  function attachFilesFromInteraction(fileList, sourceLabel = "添加") {
    if (!fileList?.length) return 0;
    let added = 0;
    if (!window.WittNative && typeof bridge()?.addPickedFiles === "function") {
      added = bridge().addPickedFiles(fileList);
    } else {
      const selected = [];
      for (const file of fileList) {
        if (!file) continue;
        if (file.size > 25 * 1024 * 1024) {
          toast(`${file.name || "文件"} 超过 25 MB，请用「+ 上传文件」`);
          continue;
        }
        const id = crypto.randomUUID();
        const relName = file.webkitRelativePath ? file.webkitRelativePath.replace(/^\/+/, "") : (file.name || `file-${Date.now()}`);
        nativeDroppedFiles.set(id, file);
        const isImg = /^image\//i.test(file.type || "") || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(relName);
        let previewUrl = "";
        if (isImg) { try { previewUrl = URL.createObjectURL(file); } catch {} }
        selected.push({ id, name: relName, size: file.size, type: file.type || "application/octet-stream", ...(previewUrl ? { previewUrl } : {}) });
      }
      if (selected.length) {
        window.DropVault.onFilesPicked(JSON.stringify(selected));
        added = selected.length;
      }
    }
    if (added > 0) {
      toast(`已${sourceLabel} ${added} 个文件`);
      $("#messageInput")?.focus({ preventScroll: true });
    }
    return added;
  }

  // Global paste (capture phase: works in #messageInput and anywhere in Witt outside other text fields)
  document.addEventListener("paste", (event) => {
    const active = document.activeElement;
    if (active && active.id !== "messageInput" && active.matches("input, textarea, [contenteditable='true']")) return;
    if (isAuthGateBlocking()) return;
    const dt = event.clipboardData;
    if (!dt) return;
    const files = [];
    if (dt.files?.length) {
      for (const f of dt.files) {
        const norm = normalizeDroppedFile(f);
        if (norm) files.push(norm);
      }
    }
    if (!files.length && dt.items?.length) {
      for (const item of dt.items) {
        if (item.kind === "file") {
          const norm = normalizeDroppedFile(item.getAsFile());
          if (norm) files.push(norm);
        }
      }
    }
    if (!files.length) return;
    const added = attachFilesFromInteraction(files, "粘贴");
    if (added > 0 && !dt.getData("text/plain")) event.preventDefault();
  }, true);

  // Gemini-style full-window drag-and-drop: entering anywhere in Witt activates the drop overlay
  let globalDragDepth = 0;
  let globalDragTimer = null;
  const globalDropOverlay = $("#globalDropOverlay");
  function setGlobalDropActive(active) {
    const on = Boolean(active && !isAuthGateBlocking());
    document.body.classList.toggle("global-drop-active", on);
    $("#composer")?.classList.toggle("drop-active", on);
    if (globalDropOverlay) {
      globalDropOverlay.classList.toggle("open", on);
      globalDropOverlay.setAttribute("aria-hidden", String(!on));
    }
    if (!on) {
      clearTimeout(globalDragTimer);
      globalDragTimer = null;
    }
  }
  function isFileDragEvent(event) {
    const dt = event.dataTransfer;
    if (!dt) return false;
    const types = Array.from(dt.types || []);
    if (types.includes("Files") || types.includes("application/x-moz-file")) return true;
    return Array.from(dt.items || []).some((item) => item.kind === "file");
  }
  window.addEventListener("dragenter", (event) => {
    if (!isFileDragEvent(event)) return;
    event.preventDefault();
    globalDragDepth += 1;
    setGlobalDropActive(true);
  }, true);
  window.addEventListener("dragover", (event) => {
    if (!isFileDragEvent(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    if (!document.body.classList.contains("global-drop-active")) setGlobalDropActive(true);
    clearTimeout(globalDragTimer);
    globalDragTimer = setTimeout(() => {
      globalDragDepth = 0;
      setGlobalDropActive(false);
    }, 260);
  }, true);
  window.addEventListener("dragleave", () => {
    if (!document.body.classList.contains("global-drop-active")) return;
    globalDragDepth = Math.max(0, globalDragDepth - 1);
    if (globalDragDepth === 0) setGlobalDropActive(false);
  }, true);
  window.addEventListener("drop", (event) => {
    const hadFiles = isFileDragEvent(event);
    globalDragDepth = 0;
    setGlobalDropActive(false);
    if (!hadFiles) return;
    event.preventDefault();
    event.stopPropagation();
    if (isAuthGateBlocking()) return;
    const filesPromise = readDroppedEntries(event.dataTransfer);
    filesPromise.then((files) => {
      if (files.length) attachFilesFromInteraction(files, "拖入");
    });
  }, true);
  window.addEventListener("blur", () => {
    globalDragDepth = 0;
    setGlobalDropActive(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && document.body.classList.contains("global-drop-active")) {
      globalDragDepth = 0;
      setGlobalDropActive(false);
    }
  });

  // Sidebar "My Projects" quick controls
  $("#drawerProjectsToggle")?.addEventListener("click", () => {
    const list = $("#drawerProjectList");
    if (!list) return;
    const nextCollapsed = !list.hidden;
    try { localStorage.setItem("witt_drawer_projects_collapsed", nextCollapsed ? "1" : "0"); } catch {}
    renderDrawerProjects();
  });
  $("#drawerProjectsAdd")?.addEventListener("click", () => {
    closeDrawer();
    openProject(state.activeId);
    setInlineProjectFormOpen(true);
  });
  $("#drawerProjectList")?.addEventListener("click", async (event) => {
    const openBtn = event.target.closest("[data-drawer-project-open]");
    if (openBtn) {
      closeDrawer();
      window.WittFeatures?.openProject?.(openBtn.dataset.drawerProjectOpen);
      return;
    }
    const newBtn = event.target.closest("[data-drawer-project-new]");
    if (newBtn) {
      const projectId = newBtn.dataset.drawerProjectNew;
      if (typeof window.WittFeatures?.request !== "function") return;
      try {
        const data = await window.WittFeatures.request(`chat/projects/${projectId}/conversations`, "POST", window.WittUI.settings());
        window.DropVault.onConversationCreated(JSON.stringify(data));
        closeDrawer();
        loadProjects(true);
      } catch (err) {
        toast(err.message || "无法创建项目对话");
      }
      return;
    }
    const filterBtn = event.target.closest("[data-drawer-project]");
    if (filterBtn) {
      const projectId = filterBtn.dataset.drawerProject || "";
      const select = $("#historyProject");
      if (select) {
        select.value = projectId;
        refreshHistorySearch();
      }
      renderDrawerProjects();
    }
  });

  hydrateCachedUsage(state.codexProfile);
  updateModelControls();
  let lastFocusSyncAt = 0;
  function syncOnReturn() {
    if (!state.authenticated || document.hidden) return;
    const nowMs = Date.now();
    if (nowMs - lastFocusSyncAt < 3000) return;
    lastFocusSyncAt = nowMs;
    bridge()?.requestConversations?.();
    if (state.activeId && !state.supportsSse) requestActiveConversationSync();
  }
  document.addEventListener("visibilitychange", () => setAppVisible(!document.hidden));
  window.addEventListener("focus", syncOnReturn);
  setInterval(() => {
    if (!state.authenticated || !state.appVisible || document.hidden || summaryTimer) return;
    bridge()?.requestConversations?.();
  }, 20000);
  // Native calls nativeReady with version and cache scope after the main frame is loaded.
})();
