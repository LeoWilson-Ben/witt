(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const escapeHtml = (value) => {
    const node = document.createElement("span");
    node.textContent = String(value ?? "");
    return node.innerHTML;
  };

  async function request(path, method = "GET", body) {
    if (!window.WittFeatures?.request) throw new Error("页面尚未就绪，请刷新 Witt");
    return window.WittFeatures.request(path, method, body || {});
  }

  let pollTimer = null;
  let activeCode = "";
  let pairStatusText = "";
  let cachedPeers = [];
  let hasAgentKit = false;

  function ensureStyles() {
    if ($("remoteAssistPanelStyles")) return;
    const style = document.createElement("style");
    style.id = "remoteAssistPanelStyles";
    style.textContent = `
      #featureSheet #featureClose {
        padding: 0 !important;
        line-height: 1 !important;
        display: grid !important;
        place-items: center !important;
      }
      .ra-root {
        display: flex;
        flex-direction: column;
        gap: 12px;
        font-size: 13px;
        color: var(--ink, #1f2937);
      }
      .ra-lead {
        margin: 0;
        color: var(--muted, #64748b);
        line-height: 1.5;
        font-size: 12.5px;
      }
      .ra-card {
        border: 1px solid var(--line, rgba(127, 127, 127, .18));
        border-radius: 14px;
        padding: 14px;
        background: var(--surface, rgba(255, 255, 255, .75));
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      :root[data-theme="dark"] .ra-card {
        background: rgba(255, 255, 255, .04);
      }
      .ra-card-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }
      .ra-card-title {
        font-weight: 650;
        font-size: 13.5px;
      }
      .ra-badge {
        display: inline-flex;
        align-items: center;
        padding: 2px 8px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 600;
        background: rgba(34, 123, 112, .12);
        color: var(--ws-accent, #227b70);
      }
      :root[data-theme="dark"] .ra-badge {
        background: rgba(121, 202, 188, .15);
        color: #79cabc;
      }
      .ra-code-row {
        display: flex;
        align-items: center;
        gap: 10px;
        flex-wrap: wrap;
      }
      .ra-code-box {
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 24px;
        font-weight: 700;
        letter-spacing: 4px;
        padding: 4px 12px;
        border-radius: 10px;
        background: rgba(34, 123, 112, .1);
        color: var(--ws-accent, #227b70);
      }
      :root[data-theme="dark"] .ra-code-box {
        background: rgba(121, 202, 188, .14);
        color: #8ee0d2;
      }
      .ra-cmd-row {
        display: flex;
        align-items: center;
        gap: 6px;
        background: rgba(0, 0, 0, .05);
        border-radius: 10px;
        padding: 7px 10px;
      }
      :root[data-theme="dark"] .ra-cmd-row {
        background: rgba(0, 0, 0, .35);
      }
      .ra-cmd-code {
        flex: 1;
        min-width: 0;
        overflow-x: auto;
        white-space: nowrap;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 11.5px;
        user-select: all;
      }
      .ra-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .ra-btn {
        height: 32px;
        padding: 0 12px;
        border-radius: 9px;
        border: 1px solid rgba(127, 127, 127, .24);
        background: transparent;
        color: inherit;
        font-size: 12px;
        font-weight: 550;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        text-decoration: none;
      }
      .ra-btn-sm {
        height: 27px;
        padding: 0 9px;
        font-size: 11.5px;
      }
      .ra-btn-primary {
        background: var(--ws-accent, #227b70);
        border-color: transparent;
        color: #fff;
      }
      .ra-btn-danger {
        color: #dc2626;
        border-color: rgba(220, 38, 38, .35);
      }
      .ra-btn:disabled {
        opacity: .55;
        cursor: not-allowed;
      }
      .ra-input {
        width: 100%;
        box-sizing: border-box;
        padding: 8px 10px;
        border-radius: 9px;
        border: 1px solid rgba(127, 127, 127, .28);
        background: transparent;
        color: inherit;
        font-size: 12px;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
      }
      .ra-meta {
        font-size: 11.5px;
        color: var(--muted, #64748b);
      }
      .ra-test-out {
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 11px;
        padding: 6px 8px;
        border-radius: 8px;
        background: rgba(0, 0, 0, .06);
        word-break: break-all;
        display: none;
      }
      .ra-test-out.show {
        display: block;
      }
      :root[data-theme="dark"] .ra-test-out {
        background: rgba(0, 0, 0, .35);
      }
      details.ra-details summary {
        cursor: pointer;
        font-size: 12px;
        color: var(--muted, #64748b);
        user-select: none;
      }
    `;
    document.head.appendChild(style);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function copyText(text, btn) {
    if (!navigator.clipboard?.writeText) {
      window.WittUI?.toast?.("当前环境不支持一键复制，请手动选择");
      return;
    }
    navigator.clipboard.writeText(text).then(() => {
      if (btn) {
        const old = btn.textContent;
        btn.textContent = "已复制";
        setTimeout(() => { if (btn.isConnected) btn.textContent = old; }, 1400);
      }
      window.WittUI?.toast?.("已复制到剪贴板");
    }).catch(() => window.WittUI?.toast?.("复制失败，请手动复制"));
  }

  function setSheetContent(html) {
    ensureStyles();
    if ($("featureTitle")) $("featureTitle").textContent = "远程 SSH 协作（维特控制端）";
    if ($("featureContent")) $("featureContent").innerHTML = html;
  }

  function renderPeerCard(p) {
    return `
      <article class="ra-card" data-peer-card="${escapeHtml(p.peerId)}">
        <div class="ra-card-head">
          <span class="ra-card-title">${escapeHtml(p.alias)}</span>
          <span class="ra-badge">SSH :${escapeHtml(p.port)} · ${escapeHtml(p.username)}</span>
        </div>
        <div class="ra-meta">设备 ID：${escapeHtml(p.peerId)} · 地址：${escapeHtml(p.host)}:${escapeHtml(p.port)}</div>
        <div class="ra-cmd-row">
          <code class="ra-cmd-code">${escapeHtml(p.fullSshCommand)}</code>
          <button type="button" class="ra-btn ra-btn-sm ra-btn-primary" data-ra-copy="${escapeHtml(p.fullSshCommand)}">复制 SSH</button>
        </div>
        <div class="ra-actions">
          <button type="button" class="ra-btn ra-btn-sm" data-ra-copy="${escapeHtml(p.shortSshCommand)}">复制短命令 (${escapeHtml(p.shortSshCommand)})</button>
          <button type="button" class="ra-btn ra-btn-sm" data-ra-test="${escapeHtml(p.peerId)}">测试连通性</button>
          <button type="button" class="ra-btn ra-btn-sm ra-btn-danger" data-ra-delete="${escapeHtml(p.peerId)}">移除密钥</button>
        </div>
        <div class="ra-test-out" id="ra-test-${escapeHtml(p.peerId)}"></div>
      </article>
    `;
  }

  function renderPanelHtml() {
    const peerListHtml = cachedPeers.length
      ? cachedPeers.map(renderPeerCard).join("")
      : '<div class="ra-card"><p class="ra-lead">暂未接入任何被控 Windows 客户机。点上方「生成 6 位接收码」，在客户机运行一键配置即可直传 SSH 密钥到维特服务器。</p></div>';

    return `
      <div class="ra-root">
        <p class="ra-lead">
          维特所在服务器作为 <strong>SSH 控制端（Controller）</strong>：接收客户机加密直传的 Ed25519 私钥并自动写入服务器 <code>~/.ssh/config</code>（带连接复用），维特与 Codex 可直接 <code>ssh &lt;别名&gt;</code> 远程操控多台 Windows 客户机。
        </p>

        <section class="ra-card">
          <div class="ra-card-head">
            <span class="ra-card-title">1. 接收客户机 SSH 密钥（端到端加密 · 阅后即焚）</span>
            <span class="ra-badge">FRP + SSH</span>
          </div>
          <div class="ra-code-row">
            <button type="button" class="ra-btn ra-btn-primary" id="raGenCodeBtn">生成 6 位接收码</button>
            ${activeCode ? `
              <span class="ra-code-box" id="raActiveCode">${escapeHtml(activeCode)}</span>
              <button type="button" class="ra-btn ra-btn-sm" data-ra-copy="${escapeHtml(activeCode)}">复制接收码</button>
            ` : ""}
          </div>
          ${pairStatusText ? `<div class="ra-meta" id="raPairStatus">${escapeHtml(pairStatusText)}</div>` : '<div class="ra-meta" id="raPairStatus">下载单文件 Setup-Agent.bat 在客户机双击运行，输入上方 6 位验证码即可一键配置成功（已内置完整配置）。</div>'}
          <div class="ra-actions">
            <a class="ra-btn ra-btn-sm ra-btn-primary" href="/vault-api/remote-assist/ssh/download/Setup-Agent.bat" download="Setup-Agent.bat">下载被控端 Setup-Agent.bat</a>
            <a class="ra-btn ra-btn-sm" href="/vault-api/remote-assist/ssh/download/Receive-Key.bat" download="Receive-Key.bat">下载主控端 Receive-Key.bat</a>
            <a class="ra-btn ra-btn-sm" href="/vault-api/remote-assist/ssh/download/Uninstall-Agent.bat" download="Uninstall-Agent.bat">下载卸载工具 Uninstall-Agent.bat</a>
          </div>
          <details class="ra-details">
            <summary>离线兜底：手动粘贴客户机 Base64 密钥包</summary>
            <div style="display:flex;gap:6px;margin-top:8px;">
              <input class="ra-input" id="raBundleInput" placeholder="粘贴客户机输出的 Base64 密钥包..." />
              <button type="button" class="ra-btn ra-btn-primary" id="raImportBundleBtn">导入</button>
            </div>
          </details>
        </section>

        <section style="display:flex;flex-direction:column;gap:10px;">
          <div class="ra-card-head">
            <span class="ra-card-title">2. 已接入被控端（${cachedPeers.length} 台）</span>
            <button type="button" class="ra-btn ra-btn-sm" id="raRefreshPeersBtn">刷新列表</button>
          </div>
          ${peerListHtml}
        </section>
      </div>
    `;
  }

  async function refreshPeers() {
    const data = await request("remote-assist/ssh/peers");
    cachedPeers = Array.isArray(data.peers) ? data.peers : [];
    hasAgentKit = Boolean(data.hasAgentKit);
    setSheetContent(renderPanelHtml());
  }

  async function startPairing() {
    stopPolling();
    activeCode = "";
    pairStatusText = "正在向阿里云上海中继申请 6 位接收码…";
    setSheetContent(renderPanelHtml());
    try {
      const res = await request("remote-assist/ssh/pair/create", "POST", {});
      activeCode = String(res.code || "");
      pairStatusText = "接收码已生成（5 分钟有效），等待客户机加密推送密钥…";
      setSheetContent(renderPanelHtml());

      pollTimer = setInterval(async () => {
        if ($("featureSheet")?.hidden || !activeCode) {
          stopPolling();
          return;
        }
        try {
          const poll = await request(`remote-assist/ssh/pair/poll?code=${encodeURIComponent(activeCode)}`);
          if (poll.status === "ready" && poll.peer) {
            stopPolling();
            activeCode = "";
            pairStatusText = `已成功接收「${poll.peer.alias}」密钥并写入服务器 SSH 配置！`;
            window.WittUI?.toast?.(`已接入 ${poll.peer.alias} (${poll.peer.shortSshCommand})`);
            await refreshPeers();
          } else if (poll.status === "expired") {
            stopPolling();
            activeCode = "";
            pairStatusText = "接收码已过期，请重新生成。";
            setSheetContent(renderPanelHtml());
          }
        } catch {}
      }, 2000);
    } catch (e) {
      pairStatusText = `申请失败：${e.message || e}`;
      setSheetContent(renderPanelHtml());
    }
  }

  async function openPanel() {
    stopPolling();
    setSheetContent('<div class="ra-root"><p class="ra-lead">正在加载远程 SSH 控制端…</p></div>');
    try {
      await refreshPeers();
    } catch (e) {
      setSheetContent(`<div class="ra-root"><p class="ra-lead">加载失败：${escapeHtml(e.message || e)}</p></div>`);
    }
  }

  $("remoteAssistEntry")?.addEventListener("click", () => {
    $("closeDrawerAccount")?.click();
    $("featureSheet").hidden = false;
    openPanel();
  });

  $("featureClose")?.addEventListener("click", () => {
    stopPolling();
  });

  $("featureContent")?.addEventListener("click", async (event) => {
    const copyBtn = event.target.closest("[data-ra-copy]");
    if (copyBtn) {
      copyText(copyBtn.dataset.raCopy, copyBtn);
      return;
    }

    if (event.target.closest("#raGenCodeBtn")) {
      await startPairing();
      return;
    }

    if (event.target.closest("#raRefreshPeersBtn")) {
      try {
        await refreshPeers();
        window.WittUI?.toast?.("已刷新");
      } catch (e) {
        window.WittUI?.toast?.(e.message || "刷新失败");
      }
      return;
    }

    if (event.target.closest("#raImportBundleBtn")) {
      const input = $("raBundleInput");
      const bundle = input?.value?.trim() || "";
      if (!bundle) {
        window.WittUI?.toast?.("请先粘贴 Base64 密钥包");
        return;
      }
      const btn = $("raImportBundleBtn");
      try {
        btn.disabled = true;
        const res = await request("remote-assist/ssh/import", "POST", { bundle });
        pairStatusText = `已导入「${res.peer.alias}」密钥并完成服务器 SSH 配置！`;
        window.WittUI?.toast?.(`已导入 ${res.peer.alias}`);
        await refreshPeers();
      } catch (e) {
        window.WittUI?.toast?.(e.message || "导入失败");
      } finally {
        if (btn?.isConnected) btn.disabled = false;
      }
      return;
    }

    const testBtn = event.target.closest("[data-ra-test]");
    if (testBtn) {
      const peerId = testBtn.dataset.raTest;
      const outEl = $(`ra-test-${peerId}`);
      testBtn.disabled = true;
      if (outEl) {
        outEl.textContent = "正在从维特服务器测试 SSH 连通性…";
        outEl.classList.add("show");
      }
      try {
        const res = await request(`remote-assist/ssh/peers/${encodeURIComponent(peerId)}/test`, "POST", {});
        if (outEl) {
          outEl.textContent = (res.ok ? "[通] " : "[失败] ") + (res.output || "");
        }
        window.WittUI?.toast?.(res.ok ? "SSH 连通正常" : "SSH 连接失败");
      } catch (e) {
        if (outEl) outEl.textContent = `[异常] ${e.message || e}`;
      } finally {
        if (testBtn.isConnected) testBtn.disabled = false;
      }
      return;
    }

    const delBtn = event.target.closest("[data-ra-delete]");
    if (delBtn) {
      const peerId = delBtn.dataset.raDelete;
      delBtn.disabled = true;
      try {
        await request(`remote-assist/ssh/peers/${encodeURIComponent(peerId)}/delete`, "POST", {});
        window.WittUI?.toast?.("已移除本地 SSH 密钥与配置");
        await refreshPeers();
      } catch (e) {
        window.WittUI?.toast?.(e.message || "移除失败");
      } finally {
        if (delBtn.isConnected) delBtn.disabled = false;
      }
    }
  });
})();
