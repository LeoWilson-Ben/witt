"use strict";

const fs = require("fs");

function createAssistRoutes({ sessions, sshController, chatFor, readJsonBody, sendJson, prepareWorkspace }) {
  const json = (req) => new Promise((resolve, reject) => readJsonBody(req, 131072, (e, b) => e ? reject(e) : resolve(b || {})));
  const bearer = req => String(req.headers.authorization || "").replace(/^Bearer /, "");
  const handle = (req, res, work) => {
    res.setHeader("Cache-Control", "no-store");
    Promise.resolve().then(work).then(body => sendJson(res, 200, body)).catch(e => {
      console.error("[remote-assist]", req.method, req.url, e?.stack || e);
      sendJson(res, /RATE_LIMIT|SESSION_LIMIT/.test(e?.code) ? 429 : /NOT_FOUND/.test(e?.code) ? 404 : 403, { error: e?.code || e?.message || "ASSIST_REQUEST_FAILED" });
    });
    return true;
  };
  function handleCustomer(req, res, url) {
    if (!url.pathname.startsWith("/assist/")) return false;
    // These endpoints accept no browser cookies and permit no cross-origin API.
    if (req.headers.origin || req.headers.cookie) { sendJson(res, 403, {error:"NATIVE_CLIENT_REQUIRED"}); return true; }
    return handle(req, res, async () => {
      if (req.method === "POST" && url.pathname === "/assist/preview") return sessions.preview((await json(req)).code, req.socket.remoteAddress);
      if (req.method === "POST" && url.pathname === "/assist/authorize") return sessions.authorize(await json(req));
      const s = sessions.customer(bearer(req));
      if (req.method === "POST" && url.pathname === "/assist/state") return sessions.transition(s, (await json(req)).state);
      if (req.method === "GET" && url.pathname === "/assist/status") return { session: sessions.public(s), audit: sessions.audit(s) };
      throw Object.assign(new Error(), {code:"INVALID_ROUTE"});
    });
  }
  function handleOperator(req, res, url, principal) {
    if (!url.pathname.startsWith("/remote-assist/")) return false;
    if (!principal?.admin || !principal.userId) { sendJson(res, 403, {error:"admin_required"}); return true; }
    if (sshController && req.method === "GET" && url.pathname.startsWith("/remote-assist/ssh/download/")) {
      const fileName = decodeURIComponent(url.pathname.slice("/remote-assist/ssh/download/".length));
      const allowedFiles = new Set(["Setup-Agent.bat", "Receive-Key.bat", "Uninstall-Agent.bat"]);
      if (!allowedFiles.has(fileName)) { sendJson(res, 404, { error: "FILE_NOT_FOUND" }); return true; }
      const filePath = `/srv/projects/rustdesk-custom/standalone/${fileName}`;
      if (!fs.existsSync(filePath)) { sendJson(res, 404, { error: "FILE_NOT_FOUND" }); return true; }
      const stat = fs.statSync(filePath);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": stat.size,
        "Content-Disposition": `attachment; filename="${fileName}"`,
        "Cache-Control": "no-store",
      });
      fs.createReadStream(filePath).pipe(res);
      return true;
    }
    if (sshController && req.method === "GET" && url.pathname === "/remote-assist/ssh/agent-kit") {
      const kitPath = sshController.getAgentKitPath();
      if (!kitPath) { sendJson(res, 404, { error: "AGENT_KIT_NOT_FOUND" }); return true; }
      const stat = fs.statSync(kitPath);
      res.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Length": stat.size,
        "Content-Disposition": 'attachment; filename="RemoteDev-Standalone-Preconfigured.zip"',
        "Cache-Control": "no-store",
      });
      fs.createReadStream(kitPath).pipe(res);
      return true;
    }
    return handle(req, res, async () => {
      if (sshController && url.pathname.startsWith("/remote-assist/ssh/")) {
        if (req.method === "GET" && url.pathname === "/remote-assist/ssh/peers") {
          return { peers: sshController.listPeers(), hasAgentKit: Boolean(sshController.getAgentKitPath()) };
        }
        if (req.method === "POST" && url.pathname === "/remote-assist/ssh/pair/create") {
          return await sshController.createPairCode();
        }
        if (req.method === "GET" && url.pathname === "/remote-assist/ssh/pair/poll") {
          return await sshController.pollPairCode(url.searchParams.get("code"));
        }
        if (req.method === "POST" && url.pathname === "/remote-assist/ssh/import") {
          const body = await json(req);
          return { peer: sshController.importBundle(body.bundle) };
        }
        const peerMatch = url.pathname.match(/^\/remote-assist\/ssh\/peers\/([^/]+)\/(test|delete)$/);
        if (peerMatch && req.method === "POST") {
          const peerId = decodeURIComponent(peerMatch[1]);
          if (peerMatch[2] === "test") return await sshController.testPeer(peerId);
          if (peerMatch[2] === "delete") return sshController.removePeer(peerId);
        }
      }
      if (url.pathname === "/remote-assist/sessions") {
        if (req.method === "POST") return sessions.create(principal, await json(req));
        if (req.method === "GET") { sessions.sweep(); return {sessions:[...sessions.sessions.values()].filter(s => s.operator_id === principal.userId).map(s => sessions.public(s))}; }
      }
      const m = url.pathname.match(/^\/remote-assist\/sessions\/([a-f0-9-]{36})\/(workspace|revoke|audit)$/);
      if (m) {
        const s = sessions.owned(m[1], principal);
        if (req.method === "POST" && m[2] === "workspace") {
          const result = sessions.bindWorkspace(s, chatFor(principal), await json(req));
          await prepareWorkspace?.(result.workspace);
          return result;
        }
        if (req.method === "POST" && m[2] === "revoke") return sessions.transition(s, "revoked");
        if (req.method === "GET" && m[2] === "audit") return {audit:sessions.audit(s)};
      }
      throw Object.assign(new Error(), {code:"INVALID_ROUTE"});
    });
  }
  return { handleCustomer, handleOperator };
}
module.exports = { createAssistRoutes };
