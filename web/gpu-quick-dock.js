(() => {
  const btn = document.getElementById("dockGpuPowerButton");
  const titleEl = document.getElementById("dockGpuPowerTitle");
  const statusEl = document.getElementById("dockGpuPowerStatus");
  const dotEl = document.getElementById("dockGpuPowerDot");
  if (!btn || !statusEl) return;

  let audioCtx = null;
  let lastState = null;
  let notifiedBoot = false;
  let notifiedReady = false;
  let lastErrorAt = null;
  let userTriggered = false;
  let busy = false;
  let drawerOpen = false;

  const esc = (v) => {
    const d = document.createElement("span");
    d.textContent = String(v ?? "");
    return d.innerHTML;
  };

  function injectStyles() {
    if (document.getElementById("wittGpuDrawerStyles")) return;
    const style = document.createElement("style");
    style.id = "wittGpuDrawerStyles";
    style.textContent = `
      #wittGpuDrawerBackdrop {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.32);
        z-index: 9990;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.2s ease;
      }
      #wittGpuDrawerBackdrop.open {
        opacity: 1;
        pointer-events: auto;
      }
      #wittGpuDrawer {
        position: fixed;
        top: 0;
        right: 0;
        bottom: 0;
        width: min(410px, 100vw);
        background: var(--bg-elevated, #12151c);
        color: var(--text-primary, #eef2f7);
        border-left: 1px solid rgba(148, 163, 184, 0.18);
        box-shadow: -12px 0 40px rgba(0, 0, 0, 0.35);
        z-index: 9991;
        display: flex;
        flex-direction: column;
        transform: translateX(100%);
        transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
      }
      #wittGpuDrawer.open {
        transform: translateX(0);
      }
      .wgd-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 14px 16px;
        border-bottom: 1px solid rgba(148, 163, 184, 0.14);
        gap: 10px;
      }
      .wgd-title-wrap {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
      }
      .wgd-title {
        font-size: 15px;
        font-weight: 700;
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .wgd-sub {
        font-size: 11px;
        color: #94a3b8;
      }
      .wgd-badge {
        font-size: 11px;
        font-weight: 600;
        padding: 2px 8px;
        border-radius: 999px;
        background: rgba(148, 163, 184, 0.18);
        color: #cbd5e1;
      }
      .wgd-badge.running { background: rgba(16, 185, 129, 0.2); color: #34d399; }
      .wgd-badge.warn { background: rgba(245, 158, 11, 0.2); color: #fbbf24; }
      .wgd-badge.info { background: rgba(59, 130, 246, 0.2); color: #60a5fa; }
      .wgd-badge.error { background: rgba(239, 68, 68, 0.22); color: #f87171; }
      .wgd-close {
        border: none;
        background: rgba(148, 163, 184, 0.12);
        color: #cbd5e1;
        width: 30px;
        height: 30px;
        border-radius: 8px;
        font-size: 18px;
        cursor: pointer;
        flex-shrink: 0;
      }
      .wgd-close:hover { background: rgba(148, 163, 184, 0.24); }
      .wgd-body {
        flex: 1;
        overflow-y: auto;
        padding: 14px 16px 20px;
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .wgd-card {
        background: rgba(30, 41, 59, 0.45);
        border: 1px solid rgba(148, 163, 184, 0.14);
        border-radius: 12px;
        padding: 12px;
      }
      .wgd-card-title {
        font-size: 12px;
        font-weight: 700;
        color: #cbd5e1;
        margin-bottom: 10px;
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
      .wgd-actions {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
      }
      .wgd-btn {
        flex: 1;
        min-width: 110px;
        border: none;
        border-radius: 9px;
        padding: 9px 12px;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        color: #fff;
        background: linear-gradient(135deg, #2563eb, #3b82f6);
        text-align: center;
        text-decoration: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
      }
      .wgd-btn.start { background: linear-gradient(135deg, #059669, #10b981); }
      .wgd-btn.stop { background: linear-gradient(135deg, #dc2626, #ef4444); }
      .wgd-btn.warn { background: linear-gradient(135deg, #d97706, #f59e0b); }
      .wgd-btn.ghost {
        flex: 0 0 auto;
        min-width: 0;
        background: rgba(148, 163, 184, 0.16);
        color: #e2e8f0;
      }
      .wgd-steps {
        display: flex;
        flex-direction: column;
        gap: 9px;
      }
      .wgd-step {
        display: grid;
        grid-template-columns: 20px 1fr;
        gap: 8px;
        align-items: start;
      }
      .wgd-step-dot {
        width: 18px;
        height: 18px;
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 11px;
        font-weight: 700;
        margin-top: 1px;
        background: rgba(148, 163, 184, 0.2);
        color: #94a3b8;
      }
      .wgd-step.done .wgd-step-dot { background: #10b981; color: #fff; }
      .wgd-step.active .wgd-step-dot { background: #3b82f6; color: #fff; box-shadow: 0 0 0 3px rgba(59,130,246,0.28); }
      .wgd-step.warn .wgd-step-dot { background: #f59e0b; color: #fff; }
      .wgd-step.error .wgd-step-dot { background: #ef4444; color: #fff; }
      .wgd-step-label { font-size: 12.5px; font-weight: 600; color: #f1f5f9; }
      .wgd-step-detail { font-size: 11.5px; color: #94a3b8; margin-top: 1px; line-height: 1.4; }
      .wgd-step.error .wgd-step-detail { color: #fca5a5; }
      .wgd-step.warn .wgd-step-detail { color: #fcd34d; }
      .wgd-list {
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .wgd-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 10px;
        border-radius: 9px;
        background: rgba(15, 23, 42, 0.55);
        border: 1px solid rgba(148, 163, 184, 0.1);
        font-size: 12px;
      }
      .wgd-item.selected {
        border-color: rgba(59, 130, 246, 0.65);
        background: rgba(30, 58, 138, 0.22);
      }
      .wgd-item-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .wgd-item-name { font-weight: 600; display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
      .wgd-tag {
        font-size: 10px;
        padding: 1px 5px;
        border-radius: 4px;
        background: rgba(16, 185, 129, 0.2);
        color: #34d399;
        font-weight: 600;
      }
      .wgd-tag.blue { background: rgba(59, 130, 246, 0.22); color: #93c5fd; }
      .wgd-tag.amber { background: rgba(245, 158, 11, 0.22); color: #fcd34d; }
      .wgd-item-meta { font-size: 11px; color: #94a3b8; }
      .wgd-item-price { font-weight: 700; color: #fbbf24; white-space: nowrap; font-size: 12px; }
      .wgd-logs {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 11px;
        line-height: 1.55;
        color: #cbd5e1;
        background: rgba(2, 6, 23, 0.65);
        border: 1px solid rgba(148, 163, 184, 0.12);
        border-radius: 8px;
        padding: 10px;
        max-height: 220px;
        overflow-y: auto;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .wgd-err-box {
        background: rgba(220, 38, 38, 0.16);
        border: 1px solid rgba(239, 68, 68, 0.45);
        color: #fecaca;
        border-radius: 9px;
        padding: 9px 11px;
        font-size: 12px;
        line-height: 1.45;
      }
      .wgd-auto-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 9px;
        font-size: 12px;
      }
      .wgd-switch {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        cursor: pointer;
        user-select: none;
        font-weight: 600;
        color: #e2e8f0;
      }
      .wgd-switch input { accent-color: #10b981; width: 15px; height: 15px; cursor: pointer; }
      .wgd-auto-status {
        font-size: 11.5px;
        color: #93c5fd;
        background: rgba(59, 130, 246, 0.14);
        border: 1px solid rgba(59, 130, 246, 0.25);
        border-radius: 8px;
        padding: 7px 10px;
        margin-bottom: 9px;
      }
      .wgd-auto-status.off {
        color: #94a3b8;
        background: rgba(148, 163, 184, 0.1);
        border-color: rgba(148, 163, 184, 0.16);
      }
      .wgd-presets {
        display: flex;
        gap: 6px;
        flex-wrap: wrap;
        margin-bottom: 8px;
      }
      .wgd-preset {
        border: 1px solid rgba(148, 163, 184, 0.22);
        background: rgba(15, 23, 42, 0.5);
        color: #cbd5e1;
        font-size: 11.5px;
        font-weight: 600;
        padding: 4px 9px;
        border-radius: 7px;
        cursor: pointer;
      }
      .wgd-preset.active {
        background: rgba(16, 185, 129, 0.22);
        border-color: rgba(16, 185, 129, 0.55);
        color: #34d399;
      }
      .wgd-custom-row {
        display: flex;
        align-items: center;
        gap: 7px;
      }
      .wgd-input {
        width: 82px;
        padding: 6px 8px;
        border-radius: 7px;
        border: 1px solid rgba(148, 163, 184, 0.26);
        background: rgba(15, 23, 42, 0.75);
        color: #f8fafc;
        font-size: 12.5px;
        font-weight: 600;
      }
      .wgd-save-btn {
        border: none;
        border-radius: 7px;
        padding: 6px 12px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        background: #2563eb;
        color: #fff;
      }
      .wgd-wallet {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }
      .wgd-wallet-amount {
        font-size: 22px;
        font-weight: 800;
        color: #34d399;
        letter-spacing: -0.02em;
        line-height: 1.15;
      }
      .wgd-wallet-amount.warn { color: #fbbf24; }
      .wgd-wallet-amount.low { color: #f87171; }
      .wgd-wallet-meta {
        font-size: 11.5px;
        color: #94a3b8;
        margin-top: 3px;
      }
      .wgd-wallet-link {
        flex-shrink: 0;
        font-size: 12px;
        font-weight: 600;
        padding: 6px 10px;
        border-radius: 8px;
        background: rgba(59, 130, 246, 0.18);
        border: 1px solid rgba(59, 130, 246, 0.35);
        color: #93c5fd;
        text-decoration: none;
      }
      .wgd-wallet-link:hover { background: rgba(59, 130, 246, 0.28); }
    `;
    document.head.appendChild(style);
  }

  function ensureDrawer() {
    injectStyles();
    let drawer = document.getElementById("wittGpuDrawer");
    let backdrop = document.getElementById("wittGpuDrawerBackdrop");
    if (drawer && backdrop) return drawer;

    backdrop = document.createElement("div");
    backdrop.id = "wittGpuDrawerBackdrop";
    backdrop.addEventListener("click", closeDrawer);

    drawer = document.createElement("aside");
    drawer.id = "wittGpuDrawer";
    drawer.setAttribute("aria-label", "GPU 启动与调度过程");
    drawer.innerHTML = `
      <div class="wgd-head">
        <div class="wgd-title-wrap">
          <div class="wgd-title">
            <span>⚡ GPU 启动过程</span>
            <span class="wgd-badge" id="wgdStatusBadge">检测中</span>
          </div>
          <div class="wgd-sub" id="wgdSubText">优先最便宜有卡机器 · 克隆也算启动</div>
        </div>
        <button type="button" class="wgd-close" id="wgdCloseBtn" aria-label="关闭">×</button>
      </div>
      <div class="wgd-body" id="wgdBody"></div>
    `;
    document.body.appendChild(backdrop);
    document.body.appendChild(drawer);
    drawer.querySelector("#wgdCloseBtn").addEventListener("click", closeDrawer);
    return drawer;
  }

  function openDrawer() {
    ensureDrawer();
    drawerOpen = true;
    document.getElementById("wittGpuDrawer").classList.add("open");
    document.getElementById("wittGpuDrawerBackdrop").classList.add("open");
    if (lastState) renderDrawer(lastState);
    refresh();
  }

  function closeDrawer() {
    drawerOpen = false;
    document.getElementById("wittGpuDrawer")?.classList.remove("open");
    document.getElementById("wittGpuDrawerBackdrop")?.classList.remove("open");
  }

  function ensureAudio() {
    try {
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) audioCtx = new AC();
      }
      if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();
    } catch {}
  }

  function playSuccessChime() {
    try {
      ensureAudio();
      if (!audioCtx) return;
      const now = audioCtx.currentTime;
      [659.25, 880, 1318.5].forEach((freq, idx) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(freq, now + idx * 0.14);
        gain.gain.setValueAtTime(0.001, now + idx * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.32, now + idx * 0.14 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.14 + 0.24);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + idx * 0.14);
        osc.stop(now + idx * 0.14 + 0.26);
      });
    } catch {}
  }

  function showToast(text, kind = "info", durationMs = 7000) {
    let box = document.getElementById("wittGpuToast");
    if (!box) {
      box = document.createElement("div");
      box.id = "wittGpuToast";
      Object.assign(box.style, {
        position: "fixed",
        top: "16px",
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: "99999",
        padding: "12px 20px",
        borderRadius: "12px",
        fontSize: "14px",
        fontWeight: "600",
        color: "#ffffff",
        boxShadow: "0 10px 30px rgba(0,0,0,0.35)",
        transition: "opacity 0.25s ease",
        maxWidth: "90vw",
        textAlign: "center",
      });
      document.body.appendChild(box);
    }
    box.style.background =
      kind === "success" ? "linear-gradient(135deg,#059669,#10b981)" :
      kind === "error" ? "linear-gradient(135deg,#dc2626,#ef4444)" :
      kind === "warn" ? "linear-gradient(135deg,#d97706,#f59e0b)" :
      "linear-gradient(135deg,#2563eb,#3b82f6)";
    box.textContent = text;
    box.style.opacity = "1";
    box.hidden = false;
    clearTimeout(box._t);
    box._t = setTimeout(() => {
      box.style.opacity = "0";
      setTimeout(() => { box.hidden = true; }, 260);
    }, durationMs);
  }

  function notifyDesktop(title, body) {
    try {
      if ("Notification" in window && Notification.permission === "granted") {
        new Notification(title, { body });
      }
    } catch {}
  }

  async function api(path, method = "GET", payload = null) {
    const res = await fetch("/vault-api/c02-watch/" + path, {
      method,
      cache: "no-store",
      headers: method === "POST" ? { "content-type": "application/json" } : {},
      ...(method === "POST" ? { body: JSON.stringify(payload || {}) } : {}),
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  }

  function fmtDur(sec) {
    sec = Math.max(0, Math.floor(Number(sec || 0)));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  async function saveAutoShutdown(enabled, minutes, switchCheaper) {
    try {
      const payload = {
        autoShutdownEnabled: Boolean(enabled),
        autoShutdownMinutes: Number(minutes),
      };
      if (typeof switchCheaper === "boolean") {
        payload.autoSwitchCheaperEnabled = switchCheaper;
      }
      const next = await api("settings", "POST", payload);
      applyState(next);
      showToast(
        `⚙ 设置已保存（空闲 ${next.autoShutdownEnabled ? next.autoShutdownMinutes + " 分钟关机" : "不自动关机"} · 自动切更便宜机：${next.autoSwitchCheaperEnabled !== false ? "开" : "关"}）`,
        "success",
        4500
      );
    } catch (e) {
      showToast("保存设置失败：" + (e.message || e), "error", 5000);
    }
  }

  async function doStart() {
    if (busy) return;
    busy = true;
    userTriggered = true;
    ensureAudio();
    try {
      const next = await api("start", "POST");
      applyState(next);
      if (next.powerError) {
        // Error toast already shown in applyState
      } else if (next.instanceStatus === "running" && next.modelReady) {
        playSuccessChime();
        showToast("🎉 GPU 服务器已在运行且 Qwen4 就绪！", "success", 7000);
      } else if (next.instanceStatus === "starting") {
        showToast(`🚀 已对最便宜有卡机器发出开机指令！`, "success", 7000);
      } else if (next.phase === "clone_available" && next.bestCloneCandidate) {
        showToast(`📋 现成实例全无卡，同区最便宜可克隆 ${next.bestCloneCandidate.alias} (${next.bestCloneCandidate.priceText})`, "warn", 8000);
      } else {
        showToast("⚡ 已开启自动选机盯卡（每 1 秒检测），有卡自动开最便宜的！", "info", 6000);
      }
    } catch (e) {
      showToast("启动失败：" + (e.message || e), "error", 5000);
    } finally {
      busy = false;
    }
  }

  async function doStop() {
    if (busy) return;
    busy = true;
    userTriggered = false;
    try {
      const next = await api("stop", "POST");
      applyState(next);
      showToast("已停止自动盯卡。", "warn", 4000);
    } catch (e) {
      showToast("停止失败：" + (e.message || e), "error", 5000);
    } finally {
      busy = false;
    }
  }

  async function doPowerOff() {
    if (busy) return;
    const targetName = lastState?.instanceAlias || "GPU 服务器";
    if (!window.confirm(`确定要关闭 ${targetName} 吗？关闭后将停止计费并断开 Qwen4 模型。`)) return;
    busy = true;
    userTriggered = false;
    try {
      const next = await api("power-off", "POST");
      applyState(next);
      if (!next.powerError) {
        showToast("🛑 已发送关闭 GPU 服务器指令，正在关机…", "warn", 6000);
      }
    } catch (e) {
      showToast("关机失败：" + (e.message || e), "error", 5000);
    } finally {
      busy = false;
    }
  }

  function renderDrawer(d) {
    if (!drawerOpen) return;
    const body = document.getElementById("wgdBody");
    const badge = document.getElementById("wgdStatusBadge");
    const sub = document.getElementById("wgdSubText");
    if (!body || !badge) return;

    const status = String(d.instanceStatus || "unknown");
    const isRunning = status === "running";
    const isStarting = ["starting", "creating", "booting"].includes(status);
    const isStopping = ["stopping", "shutting_down"].includes(status);
    const isWatching = Boolean(d.running);
    const hasPowerErr = Boolean(d.powerError);

    badge.className = "wgd-badge";
    if (isRunning && d.modelReady) {
      badge.classList.add("running");
      badge.textContent = "运行中 · 就绪";
    } else if (isRunning) {
      badge.classList.add("warn");
      badge.textContent = "拉起模型中";
    } else if (isStarting) {
      badge.classList.add("info");
      badge.textContent = "开机中";
    } else if (isStopping) {
      badge.classList.add("warn");
      badge.textContent = "关机中";
    } else if (hasPowerErr) {
      badge.classList.add("error");
      badge.textContent = d.powerErrorCode === "insufficient_balance" ? "余额不足" : "启动失败";
    } else if (d.phase === "clone_available") {
      badge.classList.add("warn");
      badge.textContent = "可克隆启动";
    } else if (isWatching) {
      badge.classList.add("info");
      badge.textContent = "自动盯卡中";
    } else {
      badge.textContent = "已关机";
    }

    if (sub) {
      sub.textContent = `每 ${isWatching ? d.pollIntervalSec || 1 : d.idlePollIntervalSec || 5} 秒刷新 · 上次 ${d.lastCheckedAt || "--:--:--"} · 第 ${d.pollCount || 0} 次`;
    }

    const stepIcon = (st) => st === "done" ? "✓" : st === "active" ? "…" : st === "warn" ? "!" : st === "error" ? "×" : "·";
    const stepsHtml = (Array.isArray(d.steps) ? d.steps : []).map((s) => `
      <div class="wgd-step ${esc(s.status)}">
        <div class="wgd-step-dot">${stepIcon(s.status)}</div>
        <div>
          <div class="wgd-step-label">${esc(s.label)}</div>
          <div class="wgd-step-detail">${esc(s.detail || "")}</div>
        </div>
      </div>
    `).join("");

    let primaryBtnHtml = "";
    if (isRunning) {
      primaryBtnHtml = `<button type="button" class="wgd-btn stop" id="wgdPowerOffBtn">🛑 关闭 GPU 服务器</button>`;
    } else if (isWatching) {
      primaryBtnHtml = `<button type="button" class="wgd-btn warn" id="wgdStopBtn">⏹ 停止自动盯卡</button>`;
    } else {
      primaryBtnHtml = `<button type="button" class="wgd-btn start" id="wgdStartBtn">🚀 自动启动（选最便宜）</button>`;
    }

    const cloneBtnHtml = (!isRunning && d.bestCloneCandidate)
      ? `<a class="wgd-btn warn" href="https://www.autodl.com/console/instance/list" target="_blank" rel="noopener noreferrer">📋 去控制台克隆 ${esc(d.bestCloneCandidate.alias)} (${esc(d.bestCloneCandidate.priceText)})</a>`
      : "";

    const errHtml = hasPowerErr
      ? `<div class="wgd-err-box">⚠ ${esc(d.powerErrorCode === "insufficient_balance" ? `启动失败：${d.powerError}（请先充值后再试）` : d.powerError)}</div>`
      : "";

    const instList = Array.isArray(d.instances) ? d.instances : [];
    const instHtml = instList.length
      ? instList.map((x) => `
          <div class="wgd-item ${x.isSelected ? "selected" : ""}">
            <div class="wgd-item-main">
              <div class="wgd-item-name">
                <span>${esc(x.alias)}</span>
                ${x.isCheapest ? `<span class="wgd-tag">最便宜</span>` : ""}
                ${x.status === "running" ? `<span class="wgd-tag blue">运行中</span>` : ""}
                ${x.isSelected && x.status !== "running" ? `<span class="wgd-tag amber">当前目标</span>` : ""}
              </div>
              <div class="wgd-item-meta">${esc(x.regionName)} · ${esc(x.status)} · 空卡 ${x.gpuIdle}/${x.gpuAll}</div>
            </div>
            <div class="wgd-item-price">${esc(x.priceText)}</div>
          </div>
        `).join("")
      : `<div class="wgd-item-meta">暂无实例数据</div>`;

    const cloneList = Array.isArray(d.cloneCandidates) ? d.cloneCandidates : [];
    const cloneHtml = cloneList.length
      ? cloneList.slice(0, 5).map((c, idx) => `
          <div class="wgd-item">
            <div class="wgd-item-main">
              <div class="wgd-item-name">
                <span>${esc(c.alias)}</span>
                ${idx === 0 ? `<span class="wgd-tag">最便宜可克隆</span>` : ""}
              </div>
              <div class="wgd-item-meta">${esc(c.gpuName)} · ${esc(c.regionName)} · 可租 ${c.orderable} 卡</div>
            </div>
            <div class="wgd-item-price">${esc(c.priceText)}</div>
          </div>
        `).join("")
      : `<div class="wgd-item-meta">当前同区暂无可克隆的 48G 空卡</div>`;

    const logsText = Array.isArray(d.logs) && d.logs.length
      ? d.logs.join("\n")
      : "暂无启动日志，点击「自动启动」后这里会实时记录每一步选机、克隆与开机过程。";

    const autoEnabled = d.autoShutdownEnabled !== false;
    const autoMins = Number(d.autoShutdownMinutes || 15);
    const switchCheaper = d.autoSwitchCheaperEnabled !== false;
    const mig = d.migration || null;
    const migHtml = mig
      ? `<div class="wgd-auto-status" style="background:rgba(16,185,129,0.16);border-color:rgba(16,185,129,0.45);color:#a7f3d0;margin-bottom:0;">
           <div style="font-weight:700;margin-bottom:3px;">🔄 正在静默切换更便宜机器：${esc(mig.fromAlias)} (${esc(mig.fromPriceText)}) → ${esc(mig.toAlias)} (${esc(mig.toPriceText)})</div>
           <div>${esc(mig.message || "后台静默预热中，当前对话不中断…")}</div>
         </div>`
      : "";

    const w = d.wallet || null;
    let walletHtml = "";
    if (w && typeof w.balanceYuan === "number") {
      const totalY = Number(w.totalYuan ?? w.balanceYuan);
      const amtCls = totalY < 1 ? "low" : totalY < 5 ? "warn" : "";
      const hourly = Number(d.instancePriceYuan || 0);
      const estHours = hourly > 0 ? ` · 预计可跑 ${(totalY / hourly).toFixed(1)} 小时` : "";
      const voucherTxt = w.voucherYuan > 0 ? `（含代金券 ¥${w.voucherYuan.toFixed(2)}）` : "";
      walletHtml = `
        <div class="wgd-card">
          <div class="wgd-card-title"><span>💰 AutoDL 账户余额</span><span>更新于 ${esc(w.updatedAt || "--:--")}</span></div>
          <div class="wgd-wallet">
            <div>
              <div class="wgd-wallet-amount ${amtCls}">¥${totalY.toFixed(2)}</div>
              <div class="wgd-wallet-meta">现金 ¥${w.balanceYuan.toFixed(2)}${voucherTxt}${estHours}</div>
            </div>
            <a class="wgd-wallet-link" href="https://www.autodl.com/console/wallet/recharge" target="_blank" rel="noopener noreferrer">去充值 ↗</a>
          </div>
        </div>
      `;
    }
    let autoStatusText = "";
    if (!autoEnabled) {
      autoStatusText = "空闲自动关机已关闭（需手动关机）";
    } else if (!isRunning) {
      autoStatusText = `已开启：开机后连续空闲 ${autoMins} 分钟无推理请求将自动关机`;
    } else if (d.anySlotProcessing) {
      autoStatusText = `⚡ 检测到正在推理中 · 空闲计时已暂停（阈值 ${autoMins} 分钟）`;
    } else {
      autoStatusText = `已空闲 ${fmtDur(d.idleSeconds)} · 剩余 ${fmtDur(d.autoShutdownRemainingSec)} 后自动关机`;
    }

    // Avoid stealing focus while the user is typing custom minutes
    if (document.activeElement && document.activeElement.id === "wgdAutoMinutesInput") {
      const stEl = document.getElementById("wgdAutoStatusBox");
      if (stEl) {
        stEl.textContent = autoStatusText;
        stEl.className = "wgd-auto-status" + (autoEnabled ? "" : " off");
      }
      return;
    }

    const presetsHtml = [10, 15, 30, 60].map((m) =>
      `<button type="button" class="wgd-preset ${autoEnabled && autoMins === m ? "active" : ""}" data-auto-min="${m}">${m} 分钟</button>`
    ).join("");

    body.innerHTML = `
      ${errHtml}
      ${migHtml}
      ${walletHtml}
      <div class="wgd-card">
        <div class="wgd-actions">
          ${primaryBtnHtml}
          <button type="button" class="wgd-btn ghost" id="wgdRefreshBtn">刷新</button>
          ${cloneBtnHtml}
        </div>
      </div>

      <div class="wgd-card">
        <div class="wgd-card-title"><span>⏱ 自动化策略设置</span><span>${autoEnabled ? `${autoMins} 分钟` : "已关闭"}</span></div>
        <div class="wgd-auto-row">
          <label class="wgd-switch">
            <input type="checkbox" id="wgdAutoToggle" ${autoEnabled ? "checked" : ""}>
            <span>无推理请求自动关机省钱</span>
          </label>
        </div>
        <div class="wgd-auto-row">
          <label class="wgd-switch">
            <input type="checkbox" id="wgdSwitchCheaperToggle" ${switchCheaper ? "checked" : ""}>
            <span>运行中发现更便宜机器自动静默热切换</span>
          </label>
        </div>
        <div id="wgdAutoStatusBox" class="wgd-auto-status ${autoEnabled ? "" : "off"}">${esc(autoStatusText)}</div>
        <div class="wgd-presets">${presetsHtml}</div>
        <div class="wgd-custom-row">
          <span style="font-size:12px;color:#94a3b8;">自定义：</span>
          <input type="number" id="wgdAutoMinutesInput" class="wgd-input" min="1" max="1440" value="${autoMins}">
          <span style="font-size:12px;color:#94a3b8;">分钟</span>
          <button type="button" class="wgd-save-btn" id="wgdAutoSaveBtn">保存</button>
        </div>
      </div>

      <div class="wgd-card">
        <div class="wgd-card-title"><span>启动全流程进度</span><span>克隆也算启动</span></div>
        <div class="wgd-steps">${stepsHtml}</div>
      </div>

      <div class="wgd-card">
        <div class="wgd-card-title"><span>现成实例（按价格从低到高）</span><span>${instList.length} 台</span></div>
        <div class="wgd-list">${instHtml}</div>
      </div>

      <div class="wgd-card">
        <div class="wgd-card-title"><span>同区可克隆 48G 空卡</span><span>${d.westbOrderable48g || 0} 张</span></div>
        <div class="wgd-list">${cloneHtml}</div>
      </div>

      <div class="wgd-card">
        <div class="wgd-card-title"><span>完整启动 / 克隆日志</span><span>最近 ${(d.logs || []).length} 条</span></div>
        <div class="wgd-logs" id="wgdLogsBox">${esc(logsText)}</div>
      </div>
    `;

    body.querySelector("#wgdStartBtn")?.addEventListener("click", doStart);
    body.querySelector("#wgdStopBtn")?.addEventListener("click", doStop);
    body.querySelector("#wgdPowerOffBtn")?.addEventListener("click", doPowerOff);
    body.querySelector("#wgdRefreshBtn")?.addEventListener("click", refresh);
    body.querySelector("#wgdAutoToggle")?.addEventListener("change", (e) => {
      const inp = body.querySelector("#wgdAutoMinutesInput");
      const sw = body.querySelector("#wgdSwitchCheaperToggle");
      saveAutoShutdown(e.target.checked, inp ? inp.value : autoMins, sw ? sw.checked : switchCheaper);
    });
    body.querySelector("#wgdSwitchCheaperToggle")?.addEventListener("change", (e) => {
      const inp = body.querySelector("#wgdAutoMinutesInput");
      const tog = body.querySelector("#wgdAutoToggle");
      saveAutoShutdown(tog ? tog.checked : autoEnabled, inp ? inp.value : autoMins, e.target.checked);
    });
    body.querySelectorAll("[data-auto-min]").forEach((el) => {
      el.addEventListener("click", () => {
        const sw = body.querySelector("#wgdSwitchCheaperToggle");
        saveAutoShutdown(true, Number(el.dataset.autoMin), sw ? sw.checked : switchCheaper);
      });
    });
    body.querySelector("#wgdAutoSaveBtn")?.addEventListener("click", () => {
      const inp = body.querySelector("#wgdAutoMinutesInput");
      const tog = body.querySelector("#wgdAutoToggle");
      const sw = body.querySelector("#wgdSwitchCheaperToggle");
      saveAutoShutdown(tog ? tog.checked : true, inp ? inp.value : autoMins, sw ? sw.checked : switchCheaper);
    });
  }

  function applyState(d) {
    const prev = lastState;
    lastState = d;

    const status = String(d.instanceStatus || "unknown");
    const isRunning = status === "running";
    const isStarting = ["starting", "creating", "booting"].includes(status);
    const isStopping = ["stopping", "shutting_down"].includes(status);
    const isReady = Boolean(d.modelReady);
    const isWatching = Boolean(d.running);
    const isBalanceErr = d.powerErrorCode === "insufficient_balance";
    const hasPowerErr = Boolean(d.powerError);
    const shortAlias = String(d.instanceAlias || "GPU").split(" ")[0];
    const priceTag = d.instancePriceYuan ? ` ¥${Number(d.instancePriceYuan).toFixed(2)}/时` : "";

    statusEl.style.color = "";

    if (isRunning && isReady) {
      if (titleEl) titleEl.textContent = "关闭 GPU 服务器";
      statusEl.textContent = `${shortAlias} 运行中${priceTag} · Qwen4 就绪`;
      if (dotEl) { dotEl.hidden = false; dotEl.style.background = "#10b981"; }
    } else if (isRunning) {
      if (titleEl) titleEl.textContent = "关闭 GPU 服务器";
      statusEl.textContent = `${shortAlias} 已开机${priceTag} · 拉起 Qwen4…`;
      if (dotEl) { dotEl.hidden = false; dotEl.style.background = "#f59e0b"; }
    } else if (isStarting) {
      if (titleEl) titleEl.textContent = "正在启动 GPU 服务器";
      statusEl.textContent = `${shortAlias} 开机中${priceTag} · 点击看进度`;
      if (dotEl) { dotEl.hidden = false; dotEl.style.background = "#f59e0b"; }
    } else if (isStopping) {
      if (titleEl) titleEl.textContent = "正在关闭 GPU 服务器";
      statusEl.textContent = `${shortAlias} 关机中 · 点击看进度`;
      if (dotEl) { dotEl.hidden = false; dotEl.style.background = "#9ca3af"; }
    } else if (isWatching) {
      if (titleEl) titleEl.textContent = "正在自动选卡启动";
      statusEl.textContent = d.bestCloneCandidate
        ? `无现成卡 · 可克隆 ${d.bestCloneCandidate.alias}`
        : `盯卡中 · 点击查看完整过程`;
      if (dotEl) { dotEl.hidden = false; dotEl.style.background = "#3b82f6"; }
    } else if (isBalanceErr) {
      if (titleEl) titleEl.textContent = "启动 GPU 服务器";
      statusEl.textContent = `余额不足，请先充值`;
      statusEl.style.color = "#ef4444";
      if (dotEl) { dotEl.hidden = false; dotEl.style.background = "#ef4444"; }
    } else if (hasPowerErr) {
      if (titleEl) titleEl.textContent = "启动 GPU 服务器";
      statusEl.textContent = d.powerError;
      statusEl.style.color = "#ef4444";
      if (dotEl) { dotEl.hidden = false; dotEl.style.background = "#ef4444"; }
    } else {
      if (titleEl) titleEl.textContent = "启动 GPU 服务器";
      statusEl.textContent = d.bestCloneCandidate
        ? `自动选最便宜 · 可克隆 ${d.bestCloneCandidate.priceText}`
        : `自动选 ${shortAlias}${priceTag}（空卡 ${d.gpuIdle}/${d.gpuAll}）`;
      if (dotEl) { dotEl.hidden = true; }
    }

    if (hasPowerErr && d.powerErrorAt && d.powerErrorAt !== lastErrorAt) {
      lastErrorAt = d.powerErrorAt;
      userTriggered = false;
      const errText = isBalanceErr
        ? `⚠️ 启动失败：${d.powerError || "余额不足，请充值后再开机"}`
        : `⚠️ ${d.powerError}`;
      showToast(errText, "error", 9000);
      if (isBalanceErr) notifyDesktop("GPU 服务器启动失败", d.powerError || "余额不足，请充值后再开机");
    }

    const becameRunning = isRunning && prev && prev.instanceStatus !== "running";
    const becameReady = isRunning && isReady && prev && !prev.modelReady;
    const becameShutdown = status === "shutdown" && prev && (prev.instanceStatus === "running" || prev.instanceStatus === "stopping");

    if (becameRunning && !notifiedBoot) {
      notifiedBoot = true;
      playSuccessChime();
      showToast(`🚀 ${shortAlias} 开机成功！正在自动拉起 Qwen4…`, "success", 9000);
      notifyDesktop("GPU 服务器已开机", `${shortAlias} 正在自动拉起 Qwen4 模型`);
    }
    if (becameReady || (userTriggered && isRunning && isReady && !notifiedReady)) {
      notifiedReady = true;
      userTriggered = false;
      playSuccessChime();
      showToast(`🎉 ${shortAlias} 启动成功，Qwen4 已就绪可用！`, "success", 10000);
      notifyDesktop("GPU 服务器已完全就绪", `${shortAlias} 与 Qwen4 模型已上线，可直接对话！`);
    }
    if (becameShutdown) {
      showToast(`✅ GPU 服务器已关机，已停止计费。`, "info", 6000);
    }
    if (!isRunning) {
      notifiedBoot = false;
      notifiedReady = false;
    }

    renderDrawer(d);
  }

  async function refresh() {
    try {
      const data = await api("status");
      applyState(data);
    } catch {}
  }

  btn.addEventListener("click", async () => {
    ensureAudio();
    if ("Notification" in window && Notification.permission === "default") {
      try { Notification.requestPermission(); } catch {}
    }
    openDrawer();
    const status = String(lastState?.instanceStatus || "unknown");
    // When completely idle & shutdown, clicking the shortcut starts automatically and shows the full process on the right.
    if (status === "shutdown" && !lastState?.running && !lastState?.powerError) {
      await doStart();
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
  });

  refresh();
  setInterval(refresh, 3000);
})();
