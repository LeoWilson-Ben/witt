(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (v) => {
    const n = document.createElement("span");
    n.textContent = String(v ?? "");
    return n.innerHTML;
  };

  let activeFilter = "all";
  let lastData = null;
  let loading = false;
  let getActiveProfile = () => "";
  let onSwitchAccount = null;

  function ensureStyles() {
    if ($("aqConsoleStyles")) return;
    const style = document.createElement("style");
    style.id = "aqConsoleStyles";
    style.textContent = `
      /* Swiss Telemetry / Precision Quota Console — standalone visual identity */
      #profileSheet.aq-console-sheet .sheet-card,
      #profileSheet.aq-console-sheet > div:not(.sheet-backdrop) {
        width: min(860px, calc(100vw - 24px)) !important;
        max-width: 860px !important;
        max-height: min(88vh, 840px) !important;
        background: #f3f5f8 !important;
        border: 1px solid #d7dde6 !important;
        border-radius: 10px !important;
        box-shadow: 0 24px 64px rgba(15, 23, 42, .22) !important;
        color: #0f172a !important;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Inter", system-ui, sans-serif;
      }
      :root[data-theme="dark"] #profileSheet.aq-console-sheet .sheet-card,
      :root[data-theme="dark"] #profileSheet.aq-console-sheet > div:not(.sheet-backdrop) {
        background: #0b0e14 !important;
        border-color: #222938 !important;
        color: #e6edf7 !important;
        box-shadow: 0 28px 80px rgba(0, 0, 0, .65) !important;
      }
      #profileSheet.aq-console-sheet .sheet-head {
        border-bottom: 1px solid #dce2eb;
        padding-bottom: 12px;
        margin-bottom: 14px;
      }
      :root[data-theme="dark"] #profileSheet.aq-console-sheet .sheet-head {
        border-bottom-color: #1d2432;
      }
      #profileSheet.aq-console-sheet .sheet-head .eyebrow {
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 10px;
        letter-spacing: .16em;
        color: #64748b;
        text-transform: uppercase;
      }
      #profileSheet.aq-console-sheet .sheet-head h2 {
        font-size: 18px;
        font-weight: 700;
        letter-spacing: -.02em;
        margin: 2px 0 0;
      }
      #profileSheet.aq-console-sheet .quota-panel-refresh {
        border-radius: 6px !important;
        border: 1px solid #cbd5e1 !important;
        background: #ffffff !important;
        color: #0f172a !important;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 11.5px !important;
        font-weight: 600 !important;
        padding: 5px 11px !important;
      }
      :root[data-theme="dark"] #profileSheet.aq-console-sheet .quota-panel-refresh {
        background: #141923 !important;
        border-color: #2b3548 !important;
        color: #e6edf7 !important;
      }

      .aq-wrap {
        display: flex;
        flex-direction: column;
        gap: 14px;
        padding-bottom: 8px;
      }
      .aq-kpi-grid {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        gap: 8px;
      }
      @media (max-width: 640px) {
        .aq-kpi-grid {
          grid-template-columns: repeat(2, minmax(0, 1fr));
        }
      }
      .aq-kpi {
        background: #ffffff;
        border: 1px solid #dde3ec;
        border-radius: 8px;
        padding: 10px 12px;
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      :root[data-theme="dark"] .aq-kpi {
        background: #121722;
        border-color: #202838;
      }
      .aq-kpi-label {
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 10px;
        letter-spacing: .08em;
        text-transform: uppercase;
        color: #64748b;
      }
      .aq-kpi-val {
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 20px;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
        line-height: 1.1;
      }
      .aq-kpi-val.ok { color: #059669; }
      .aq-kpi-val.warn { color: #d97706; }
      .aq-kpi-val.danger { color: #dc2626; }
      :root[data-theme="dark"] .aq-kpi-val.ok { color: #34d399; }
      :root[data-theme="dark"] .aq-kpi-val.warn { color: #fbbf24; }
      :root[data-theme="dark"] .aq-kpi-val.danger { color: #f87171; }
      .aq-kpi-sub {
        font-size: 11px;
        color: #64748b;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .aq-toolbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }
      .aq-tabs {
        display: inline-flex;
        background: #e5eaf1;
        padding: 3px;
        border-radius: 7px;
        gap: 2px;
      }
      :root[data-theme="dark"] .aq-tabs {
        background: #151b26;
        border: 1px solid #202838;
      }
      .aq-tab {
        border: 0;
        background: transparent;
        color: #475569;
        font-size: 12px;
        font-weight: 600;
        padding: 5px 10px;
        border-radius: 5px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 5px;
      }
      :root[data-theme="dark"] .aq-tab {
        color: #94a3b8;
      }
      .aq-tab.active {
        background: #ffffff;
        color: #0f172a;
        box-shadow: 0 1px 2px rgba(15, 23, 42, .08);
      }
      :root[data-theme="dark"] .aq-tab.active {
        background: #232d40;
        color: #f8fafc;
      }
      .aq-tab-count {
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 10.5px;
        opacity: .75;
      }

      .aq-cards {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 10px;
      }
      @media (max-width: 700px) {
        .aq-cards {
          grid-template-columns: 1fr;
        }
      }
      .aq-card {
        position: relative;
        background: #ffffff;
        border: 1px solid #dce2ec;
        border-left: 3px solid #64748b;
        border-radius: 8px;
        padding: 13px 14px;
        display: flex;
        flex-direction: column;
        gap: 11px;
      }
      :root[data-theme="dark"] .aq-card {
        background: #121722;
        border-color: #202838;
      }
      .aq-card[data-provider="gpt"] { border-left-color: #10b981; }
      .aq-card[data-provider="gemini"] { border-left-color: #3b82f6; }
      .aq-card[data-provider="claude"] { border-left-color: #f97316; }
      .aq-card.is-current {
        box-shadow: 0 0 0 1px #0f172a;
      }
      :root[data-theme="dark"] .aq-card.is-current {
        box-shadow: 0 0 0 1px #38bdf8;
      }

      .aq-card-head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 8px;
      }
      .aq-ident {
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 3px;
      }
      .aq-name-row {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .aq-name {
        font-size: 14px;
        font-weight: 700;
        letter-spacing: -.01em;
      }
      .aq-tag {
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 10px;
        font-weight: 700;
        padding: 2px 6px;
        border-radius: 4px;
        text-transform: uppercase;
        background: #eef2f7;
        color: #334155;
      }
      :root[data-theme="dark"] .aq-tag {
        background: #1e2636;
        color: #cbd5e1;
      }
      .aq-tag.pro { background: #e0e7ff; color: #3730a3; }
      :root[data-theme="dark"] .aq-tag.pro { background: #312e81; color: #c7d2fe; }
      .aq-tag.live { background: #dcfce7; color: #166534; }
      :root[data-theme="dark"] .aq-tag.live { background: #064e3b; color: #6ee7b7; }
      .aq-id-sub {
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 11px;
        color: #64748b;
      }
      .aq-switch-btn {
        flex: none;
        border: 1px solid #cbd5e1;
        background: #f8fafc;
        color: #0f172a;
        font-size: 11px;
        font-weight: 600;
        padding: 4px 9px;
        border-radius: 5px;
        cursor: pointer;
      }
      .aq-switch-btn:hover { background: #e2e8f0; }
      :root[data-theme="dark"] .aq-switch-btn {
        background: #1a2232;
        border-color: #2e3a50;
        color: #e2e8f0;
      }
      :root[data-theme="dark"] .aq-switch-btn:hover { background: #263147; }

      .aq-meters {
        display: flex;
        flex-direction: column;
        gap: 9px;
      }
      .aq-meter {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .aq-meter-top {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 8px;
      }
      .aq-meter-name {
        font-size: 12px;
        font-weight: 600;
        color: #334155;
      }
      :root[data-theme="dark"] .aq-meter-name { color: #cbd5e1; }
      .aq-meter-pct {
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 13px;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
      }
      .aq-meter-pct.ok { color: #059669; }
      .aq-meter-pct.warn { color: #d97706; }
      .aq-meter-pct.danger { color: #dc2626; }
      :root[data-theme="dark"] .aq-meter-pct.ok { color: #34d399; }
      :root[data-theme="dark"] .aq-meter-pct.warn { color: #fbbf24; }
      :root[data-theme="dark"] .aq-meter-pct.danger { color: #f87171; }

      .aq-bar-track {
        height: 7px;
        border-radius: 3px;
        background: #e6ebf2;
        overflow: hidden;
        position: relative;
      }
      :root[data-theme="dark"] .aq-bar-track { background: #1e2636; }
      .aq-bar-fill {
        height: 100%;
        border-radius: 3px;
        transition: width .3s ease;
      }
      .aq-bar-fill.ok { background: #10b981; }
      .aq-bar-fill.warn { background: #f59e0b; }
      .aq-bar-fill.danger { background: #ef4444; }
      .aq-meter-reset {
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 10.5px;
        color: #64748b;
      }

      .aq-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding-top: 8px;
        border-top: 1px dashed #e2e8f0;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 11px;
        color: #64748b;
        flex-wrap: wrap;
      }
      :root[data-theme="dark"] .aq-foot { border-top-color: #202838; }

      .aq-alert {
        padding: 8px 10px;
        border-radius: 6px;
        font-size: 12px;
        background: #fef2f2;
        border: 1px solid #fecaca;
        color: #991b1b;
      }
      :root[data-theme="dark"] .aq-alert {
        background: rgba(239, 68, 68, .12);
        border-color: rgba(239, 68, 68, .35);
        color: #fca5a5;
      }
      .aq-loading {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 10px;
        padding: 40px 16px;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 12.5px;
        color: #64748b;
      }
      .aq-spinner {
        width: 16px;
        height: 16px;
        border: 2px solid #cbd5e1;
        border-top-color: #0f172a;
        border-radius: 50%;
        animation: aqSpin .7s linear infinite;
      }
      :root[data-theme="dark"] .aq-spinner {
        border-color: #334155;
        border-top-color: #38bdf8;
      }
      @keyframes aqSpin { to { transform: rotate(360deg); } }
    `;
    document.head.appendChild(style);
  }

  function toneOf(pct) {
    if (typeof pct !== "number" || !Number.isFinite(pct)) return "ok";
    if (pct <= 10) return "danger";
    if (pct <= 25) return "warn";
    return "ok";
  }

  function formatReset(val) {
    if (!val) return "暂未提供";
    let ms = 0;
    if (typeof val === "number") {
      ms = val > 1e12 ? val : val * 1000;
    } else {
      ms = Date.parse(String(val));
    }
    if (!Number.isFinite(ms) || ms <= 0) return "暂未提供";
    return new Date(ms).toLocaleString("zh-CN", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function formatTokens(n) {
    const v = Number(n || 0);
    if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
    return String(v);
  }

  function minRemainingOfAccount(acc) {
    if (!acc.available) return -1;
    const vals = [];
    if (acc.provider === "gpt" && acc.rateLimits) {
      for (const w of [acc.rateLimits.primary, acc.rateLimits.secondary]) {
        if (w && typeof w.usedPercent === "number") vals.push(Math.max(0, 100 - Math.round(w.usedPercent)));
      }
    } else if (acc.quota?.groups) {
      for (const g of acc.quota.groups) {
        for (const b of g.buckets || []) {
          if (!b.disabled && typeof b.remainingPercent === "number") vals.push(Math.round(b.remainingPercent));
        }
      }
    }
    return vals.length ? Math.min(...vals) : 100;
  }

  function renderMeter(name, pct, resetText) {
    const known = typeof pct === "number" && Number.isFinite(pct);
    const clamped = known ? Math.max(0, Math.min(100, Math.round(pct))) : 0;
    const tone = toneOf(clamped);
    return `
      <div class="aq-meter">
        <div class="aq-meter-top">
          <span class="aq-meter-name">${esc(name)}</span>
          <span class="aq-meter-pct ${known ? tone : ""}">${known ? `${clamped}%` : "—"}</span>
        </div>
        <div class="aq-bar-track" role="progressbar" aria-valuenow="${clamped}" aria-valuemin="0" aria-valuemax="100">
          <div class="aq-bar-fill ${tone}" style="width:${known ? clamped : 0}%"></div>
        </div>
        <span class="aq-meter-reset">重置：${esc(resetText)}</span>
      </div>`;
  }

  function renderAccountCard(acc, activeId) {
    const isCurrent = acc.id === activeId;
    const providerLabel = acc.provider === "gemini" ? "GEMINI" : acc.provider === "claude" ? "CLAUDE" : "GPT";
    const planBadge = acc.planType ? `<span class="aq-tag ${/pro/i.test(acc.planType) ? "pro" : ""}">${esc(acc.planType)}</span>` : `<span class="aq-tag">${providerLabel}</span>`;
    const liveBadge = isCurrent ? `<span class="aq-tag live">● 当前使用</span>` : "";
    const switchBtn = !isCurrent && acc.authenticated
      ? `<button type="button" class="aq-switch-btn" data-aq-switch="${esc(acc.id)}">切换</button>`
      : "";

    let bodyHtml = "";
    let footHtml = "";

    if (!acc.available) {
      bodyHtml = `<div class="aq-alert">${esc(acc.error || "暂时无法读取该账号额度")}</div>`;
    } else if (acc.provider === "gpt") {
      const rl = acc.rateLimits || {};
      const meters = [];
      const isPro = /pro/i.test(rl.planType || "");
      if (rl.primary && !isPro) {
        const rem = Math.max(0, 100 - Math.round(Number(rl.primary.usedPercent || 0)));
        const label = rl.primary.windowDurationMins >= 1440 ? "周期额度" : "5 小时额度";
        meters.push(renderMeter(label, rem, formatReset(rl.primary.resetsAt)));
      }
      if (rl.secondary) {
        const rem = Math.max(0, 100 - Math.round(Number(rl.secondary.usedPercent || 0)));
        meters.push(renderMeter(isPro ? "Pro 本周额度" : "本周额度", rem, formatReset(rl.secondary.resetsAt)));
      } else if (rl.primary && isPro) {
        const rem = Math.max(0, 100 - Math.round(Number(rl.primary.usedPercent || 0)));
        meters.push(renderMeter("Pro 额度", rem, formatReset(rl.primary.resetsAt)));
      }
      bodyHtml = `<div class="aq-meters">${meters.join("") || '<div class="aq-alert">暂无窗口数据</div>'}</div>`;
      const sum = acc.summary || {};
      const credits = Number(rl.resetCredits || 0);
      footHtml = `
        <div class="aq-foot">
          <span>累计 ${esc(formatTokens(sum.lifetimeTokens))} · 峰值 ${esc(formatTokens(sum.peakDailyTokens))}</span>
          <span>${credits > 0 ? `重置券 ${credits} 次` : `连续 ${Number(sum.currentStreakDays || 0)} 天`}</span>
        </div>`;
    } else {
      const meters = [];
      for (const g of acc.quota?.groups || []) {
        for (const b of g.buckets || []) {
          if (b.disabled) continue;
          const label = b.window === "weekly" ? `${g.name} · 本周` : b.window === "5h" ? `${g.name} · 5h` : `${g.name}${b.name && b.name !== g.name ? ` · ${b.name}` : ""}`;
          meters.push(renderMeter(label, b.remainingPercent, formatReset(b.resetsAt)));
        }
      }
      bodyHtml = meters.length
        ? `<div class="aq-meters">${meters.join("")}</div>`
        : `<div class="aq-alert">${esc(acc.quota?.message || "官方未返回额度池明细")}</div>`;
      footHtml = `<div class="aq-foot"><span>${providerLabel} 官方池</span><span>共 ${meters.length} 项指标</span></div>`;
    }

    return `
      <article class="aq-card${isCurrent ? " is-current" : ""}" data-provider="${esc(acc.provider)}">
        <div class="aq-card-head">
          <div class="aq-ident">
            <div class="aq-name-row">
              <span class="aq-name">${esc(acc.label || acc.id)}</span>
              ${planBadge}
              ${liveBadge}
            </div>
            <span class="aq-id-sub">ID: ${esc(acc.id)}</span>
          </div>
          ${switchBtn}
        </div>
        ${bodyHtml}
        ${footHtml}
      </article>`;
  }

  function renderView() {
    ensureStyles();
    const container = $("usageContent");
    if (!container) return;

    if (loading && !lastData) {
      container.innerHTML = `<div class="aq-loading"><span class="aq-spinner"></span><span>正在并行拉取全部账号实时额度…</span></div>`;
      return;
    }

    const accounts = Array.isArray(lastData?.accounts) ? lastData.accounts : [];
    const activeId = getActiveProfile() || "";

    const counts = { all: accounts.length, gpt: 0, gemini: 0, claude: 0 };
    let healthy = 0;
    let attention = 0;
    for (const acc of accounts) {
      if (counts[acc.provider] !== undefined) counts[acc.provider] += 1;
      const minRem = minRemainingOfAccount(acc);
      if (minRem < 0 || minRem <= 25) attention += 1;
      else healthy += 1;
    }

    const filtered = activeFilter === "all"
      ? accounts
      : accounts.filter((a) => a.provider === activeFilter);

    const updatedTime = lastData?.checkedAt
      ? new Date(lastData.checkedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
      : "—";

    const tabs = [
      { key: "all", label: "全部", count: counts.all },
      { key: "gpt", label: "GPT", count: counts.gpt },
      { key: "gemini", label: "Gemini", count: counts.gemini },
      { key: "claude", label: "Claude", count: counts.claude },
    ].filter((t) => t.key === "all" || t.count > 0);

    container.innerHTML = `
      <div class="aq-wrap">
        <section class="aq-kpi-grid" aria-label="账号额度总览">
          <div class="aq-kpi">
            <span class="aq-kpi-label">ACCOUNTS</span>
            <strong class="aq-kpi-val">${counts.all}</strong>
            <span class="aq-kpi-sub">GPT ${counts.gpt} · Gem ${counts.gemini}${counts.claude ? ` · Cla ${counts.claude}` : ""}</span>
          </div>
          <div class="aq-kpi">
            <span class="aq-kpi-label">HEALTHY</span>
            <strong class="aq-kpi-val ok">${healthy}</strong>
            <span class="aq-kpi-sub">剩余 &gt; 25%</span>
          </div>
          <div class="aq-kpi">
            <span class="aq-kpi-label">ATTENTION</span>
            <strong class="aq-kpi-val ${attention > 0 ? "warn" : ""}">${attention}</strong>
            <span class="aq-kpi-sub">偏低或读取异常</span>
          </div>
          <div class="aq-kpi">
            <span class="aq-kpi-label">SYNCED</span>
            <strong class="aq-kpi-val" style="font-size:15px;padding-top:4px;">${esc(updatedTime)}</strong>
            <span class="aq-kpi-sub">${loading ? "正在刷新…" : "所有平台实时汇总"}</span>
          </div>
        </section>

        <div class="aq-toolbar">
          <div class="aq-tabs" role="tablist">
            ${tabs.map((t) => `<button type="button" role="tab" class="aq-tab${activeFilter === t.key ? " active" : ""}" data-aq-filter="${t.key}">${t.label}<span class="aq-tab-count">${t.count}</span></button>`).join("")}
          </div>
        </div>

        <section class="aq-cards">
          ${filtered.length ? filtered.map((a) => renderAccountCard(a, activeId)).join("") : '<div class="aq-alert">当前筛选条件下暂无已登录账号</div>'}
        </section>
      </div>`;
  }

  async function fetchAll(force = false) {
    if (loading) return;
    loading = true;
    renderView();
    try {
      const endpoint = force ? "chat/usage/all?force=1" : "chat/usage/all";
      if (window.WittFeatures?.request) {
        lastData = await window.WittFeatures.request(endpoint, "GET");
      } else {
        const resp = await fetch(`/vault-api/${endpoint}`, { credentials: "same-origin", cache: "no-store" });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || "读取全账号额度失败");
        lastData = data;
      }
    } catch (e) {
      window.WittUI?.toast?.(e.message || "读取全账号额度失败");
    } finally {
      loading = false;
      renderView();
    }
  }

  function bindEventsOnce() {
    const content = $("usageContent");
    if (!content || content.dataset.aqBound) return;
    content.dataset.aqBound = "1";
    content.addEventListener("click", (event) => {
      const tab = event.target.closest("[data-aq-filter]");
      if (tab) {
        activeFilter = tab.dataset.aqFilter || "all";
        renderView();
        return;
      }
      const sw = event.target.closest("[data-aq-switch]");
      if (sw && typeof onSwitchAccount === "function") {
        onSwitchAccount(sw.dataset.aqSwitch);
      }
    });
  }

  window.WittQuotaConsole = {
    open({ activeProfileFn, switchAccountFn, force = false } = {}) {
      if (typeof activeProfileFn === "function") getActiveProfile = activeProfileFn;
      if (typeof switchAccountFn === "function") onSwitchAccount = switchAccountFn;
      ensureStyles();
      bindEventsOnce();
      const sheet = $("profileSheet");
      if (sheet) {
        sheet.classList.add("aq-console-sheet");
        const title = sheet.querySelector(".sheet-head h2");
        if (title) title.textContent = "全账号额度看板";
        const eyebrow = sheet.querySelector(".sheet-head .eyebrow");
        if (eyebrow) eyebrow.textContent = "ALL ACCOUNTS QUOTA TELEMETRY";
      }
      renderView();
      fetchAll(force);
    },
    refresh() {
      fetchAll(true);
    },
  };
})();
