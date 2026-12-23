"use strict";

const fs = require("node:fs");
const http = require("node:http");
const { loadConfig } = require("./core/config");
const {
  sendJson,
  readJsonBody,
  parseName,
  sendFile,
  previewContentType,
  browserCookieRequest,
  createBrowserOriginChecker,
} = require("./core/http-utils");
const { createRemoteAssistServices } = require("./core/remote-assist-wiring");
const { createSessionContext } = require("./core/session-context");
const { createFilesService } = require("./routes/files-routes");
const { createTasksService } = require("./routes/tasks-routes");
const { createLicreRouter } = require("./routes/licre-routes");
const { createCodexRouter } = require("./routes/codex-routes");
const { createBrowserRouter } = require("./routes/browser-routes");
const { AuthService } = require("./auth-service");
const { mergeUserAccounts } = require("./account-merge-service");
const {
  ChatService, servePublicArtifactPreview, servePublicArtifactSource, servePublicArtifactDownload,
} = require("./chat-service");
const { CodexAccountService } = require("./codex-account-service");
const { ClaudeAccountService } = require("./claude-account-service");
const { AntigravityAccountService } = require("./antigravity-account-service");
const { ProviderRuntime } = require("./provider-runtime");
const { claimStandby } = require("./failover");
const { WindowsNodeService } = require("./windows-node-service");

const { createInputCompletionRouter } = require("./routes/input-completion-routes");
const inputCompletionRouter = createInputCompletionRouter({ sendJson, readJsonBody });

const config = loadConfig();
const {
  host,
  port,
  dataDir,
  taskDir,
  chatDir,
  imageDir,
  usersDir,
  authDir,
  remoteAssistDir,
  tokenFile,
  codexBin,
  codexWorkDir,
  codexProfiles,
  allowedBrowserOrigins,
  serverMigrationTargetUrl,
  downloadOrigin,
  licreBuildDir,
  licreConsoleDir,
  xuanyuPreviewDir,
  maxBytes,
  maxPromptBytes,
  maxTaskOutputBytes,
} = config;

const token = fs.readFileSync(tokenFile, "utf8").trim();
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(taskDir, { recursive: true });
fs.mkdirSync(usersDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(remoteAssistDir, { recursive: true, mode: 0o700 });

const browserOriginAllowed = createBrowserOriginChecker(allowedBrowserOrigins);
const filesService = createFilesService({ dataDir, maxBytes, sendJson, parseName });
const tasksService = createTasksService({
  taskDir,
  dataDir,
  codexBin,
  codexWorkDir,
  maxPromptBytes,
  maxTaskOutputBytes,
  sendJson,
  readJsonBody,
});
const licreRouter = createLicreRouter({
  licreBuildDir,
  licreConsoleDir,
  xuanyuPreviewDir,
  sendJson,
  sendFile,
  previewContentType,
});

let sessionContext = null;
const {
  deviceGateway,
  remoteAssist,
  remoteWorkspaceService,
} = createRemoteAssistServices({
  remoteAssistDir,
  host,
  port,
  readJsonBody,
  sendJson,
  chatFor: (principal) => sessionContext.chatFor(principal),
});

const chatService = new ChatService({
  serverAdministrator: true,
  chatDir,
  imageDir,
  dataDir,
  codexBin,
  codexWorkDir,
  sendJson,
  readJsonBody,
  codexProfiles,
  remoteWorkspaceService,
  downloadOrigin,
});
const userChatServices = new Map();
const authService = new AuthService({
  dir: authDir,
  sendJson,
  readJsonBody,
  getCodexProfileIds: () => Object.keys(codexProfiles),
  serverMigrationTargetUrl,
  serverMigrationTokenFile: tokenFile,
  mergeAccounts: (params) => mergeUserAccounts({
    usersDir,
    backupsDir: "/var/lib/witt/backups",
    authService,
    userChatServices,
    claudeRoot: "/home/ubuntu/.claude-witt",
    ...params,
  }),
});
const windowsNodeService = new WindowsNodeService({ dir: authDir, sendJson, readJsonBody });
const isProviderAuthorized = (ticket) => {
  if (ticket.owner === "legacy") return !authService.initialized();
  return authService.read().devices.some((device) => device.id === ticket.deviceId &&
    device.userId === ticket.owner && device.admin && !device.disabled);
};
const SHARED_ACCOUNT_OWNER = "5c29bb2e-5000-4edf-a900-94c6b5772276";
const claudeAccountService = new ClaudeAccountService({
  sharedOwner: SHARED_ACCOUNT_OWNER,
  sendJson,
  readJsonBody,
  isAuthorized: isProviderAuthorized,
});
const antigravityAccountService = new AntigravityAccountService({
  id: "antigravity",
  label: "Gemini 1",
  routePrefix: "/antigravity",
  root: "/home/ubuntu/.antigravity-witt",
  sharedOwner: SHARED_ACCOUNT_OWNER,
  sendJson,
  readJsonBody,
  isAuthorized: isProviderAuthorized,
});
const antigravity2AccountService = new AntigravityAccountService({
  id: "antigravity2",
  label: "Gemini 2",
  routePrefix: "/antigravity2",
  root: "/home/ubuntu/.antigravity-witt-2",
  sharedOwner: SHARED_ACCOUNT_OWNER,
  sendJson,
  readJsonBody,
  isAuthorized: isProviderAuthorized,
});
const providerRuntimeFor = (owner) => new ProviderRuntime({
  owner,
  services: { claude: claudeAccountService, antigravity: antigravityAccountService, antigravity2: antigravity2AccountService },
});
chatService.providerRuntime = providerRuntimeFor("legacy");
const codexAccountService = new CodexAccountService({
  codexBin,
  workDir: codexWorkDir,
  profiles: Object.fromEntries(Object.entries(codexProfiles).filter(([, profile]) => !profile.provider)),
  sendJson,
  onProfilesChanged({ added, removed, refreshed }) {
    if (added?.id) {
      codexProfiles[added.id] = added;
      chatService.codexProfiles[added.id] = added;
      chatService.allowedCodexProfiles.add(added.id);
      for (const service of userChatServices.values()) {
        service.codexProfiles[added.id] = added;
        if (service.serverAdministrator) service.allowedCodexProfiles.add(added.id);
      }
    }
    if (refreshed) {
      chatService.capabilityCache.delete(refreshed);
      chatService.usageCache?.delete?.(refreshed);
      for (const service of userChatServices.values()) {
        service.capabilityCache.delete(refreshed);
        service.usageCache?.delete?.(refreshed);
      }
    }
    if (removed) {
      delete codexProfiles[removed];
      delete chatService.codexProfiles[removed];
      chatService.allowedCodexProfiles.delete(removed);
      chatService.capabilityCache.delete(removed);
      chatService.usageCache?.delete?.(removed);
      for (const service of userChatServices.values()) {
        delete service.codexProfiles[removed];
        service.allowedCodexProfiles.delete(removed);
        service.capabilityCache.delete(removed);
        service.usageCache?.delete?.(removed);
      }
    }
  },
});
const handleCodexAndFailover = createCodexRouter({
  codexAccountService,
  claudeAccountService,
  antigravityAccountService,
  antigravity2AccountService,
  claimStandby,
  sendJson,
});
sessionContext = createSessionContext({
  token,
  authService,
  chatService,
  userChatServices,
  usersDir,
  dataDir,
  codexBin,
  codexWorkDir,
  codexProfiles,
  remoteWorkspaceService,
  providerRuntimeFor,
  downloadOrigin,
  sendJson,
  readJsonBody,
});

setImmediate(sessionContext.restoreScheduledUsers);
const scheduleRestoreTimer = setInterval(sessionContext.restoreScheduledUsers, 60000);
scheduleRestoreTimer.unref();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${host}:${port}`);
  if (remoteWorkspaceService.handleInternalMcp(req, res, url, readJsonBody, sendJson)) return;
  if (url.pathname === "/health") {
    sendJson(res, 200, { ok: true, nonAdminExecution: "sandboxed", serverAccessPolicy: "per-device" });
    return;
  }
  if (url.pathname === "/xuanyu-preview") {
    res.writeHead(302, { Location: "/vault-api/xuanyu-preview/" });
    res.end();
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/xuanyu-preview/")) {
    licreRouter.sendXuanyuPreview(res, url.pathname);
    return;
  }
  if (licreRouter.handleLicre(req, res, url)) return;
  const publicPreviewMatch = url.pathname.match(/^\/chat\/artifact-previews\/([A-Za-z0-9_-]{32,128})$/);
  if (req.method === "GET" && publicPreviewMatch) {
    if (servePublicArtifactPreview(res, publicPreviewMatch[1])) return;
    sendJson(res, 404, { error: "交互预览已失效，请刷新对话后重试" });
    return;
  }
  const publicSourceMatch = url.pathname.match(/^\/chat\/artifact-sources\/([A-Za-z0-9_-]{32,128})$/);
  if (req.method === "GET" && publicSourceMatch) {
    if (servePublicArtifactSource(res, publicSourceMatch[1])) return;
    sendJson(res, 404, { error: "Artifact 源码已失效，请刷新对话后重试" });
    return;
  }
  const publicDownloadMatch = url.pathname.match(/^\/chat\/artifact-downloads\/([A-Za-z0-9_-]{32,128})$/);
  if ((req.method === "GET" || req.method === "HEAD") && publicDownloadMatch) {
    if (servePublicArtifactDownload(req, res, publicDownloadMatch[1])) return;
    sendJson(res, 404, { error: "下载链接已失效，请重新点击下载" });
    return;
  }
  const compatiblePreviewMatch = url.pathname.match(
    /^\/chat\/conversations\/([a-f0-9-]{36})\/messages\/([a-f0-9-]{36})\/artifacts\/([a-f0-9-]{36})\/preview$/);
  if (req.method === "GET" && compatiblePreviewMatch) {
    const services = [chatService, ...userChatServices.values()];
    if (services.some((service) => service.previewArtifactByIds(
      res, compatiblePreviewMatch[1], compatiblePreviewMatch[2], compatiblePreviewMatch[3]))) return;
    sendJson(res, 404, { error: "交互预览不存在或已失效" });
    return;
  }
  if (claudeAccountService.handle(req, res, url)) return;
  if (antigravityAccountService.handle(req, res, url)) return;
  if (antigravity2AccountService.handle(req, res, url)) return;
  const legacyAuthorized = sessionContext.authorized(req);
  const imageRequest = /^\/chat-images\/[a-f0-9-]{36}$/.test(url.pathname);
  const principal = sessionContext.principalFor(req);
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      url.pathname !== "/auth/activate" && browserCookieRequest(req) &&
      !browserOriginAllowed(req)) {
    sendJson(res, 403, { error: "请求来源无效，请刷新页面后重试" });
    return;
  }
  if (authService.handle(req, res, url, principal, legacyAuthorized)) return;
  if (windowsNodeService.handle(req, res, url, principal)) return;
  if (remoteAssist.routes.handleCustomer(req, res, url)) return;
  if (!principal) {
    sendJson(res, 401, { error: "未授权" });
    return;
  }
  if (inputCompletionRouter.handle(req, res, url, principal)) return;
  if (remoteAssist.routes.handleOperator(req, res, url, principal)) return;
  if (browserRouter.handle(req, res, url, principal)) return;
  if (req.method === "GET" && ["/chat/conversations", "/files"].includes(url.pathname)) {
    res.once("finish", () => {
      if (res.statusCode !== 200) return;
      try { authService.recordMigrationAccess(principal, url.pathname === "/files" ? "files" : "conversations"); }
      catch { console.error("Migration access confirmation could not be saved"); }
    });
  }
  if (handleCodexAndFailover(req, res, url, principal)) return;
  const userChat = sessionContext.chatFor(principal);
  if (req.method === "POST" && url.pathname === "/usage/reset") {
    url.pathname = "/chat/usage/reset";
  }
  if (imageRequest && userChat.handlePublicImage(req, res, url)) return;
  if (userChat.handle(req, res, url, principal)) return;
  if (req.method === "GET" && url.pathname === "/files") {
    filesService.listFiles(res, url, sessionContext.filesFor(principal));
    return;
  }
  if (req.method === "POST" && url.pathname === "/files") {
    filesService.upload(req, res, sessionContext.filesFor(principal));
    return;
  }
  if (req.method === "POST" && url.pathname === "/chat/files-base64") {
    filesService.uploadBase64(req, res, readJsonBody, sessionContext.filesFor(principal));
    return;
  }
  if (!principal.legacy && url.pathname.startsWith("/tasks")) {
    sendJson(res, 404, { error: "接口不存在" });
    return;
  }
  if (req.method === "GET" && url.pathname === "/tasks") {
    tasksService.listTasks(res, url);
    return;
  }
  if (req.method === "POST" && url.pathname === "/tasks") {
    tasksService.createTask(req, res);
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/tasks/")) {
    const task = tasksService.readTask(url.pathname.slice("/tasks/".length));
    if (!task) {
      sendJson(res, 404, { error: "任务不存在" });
      return;
    }
    sendJson(res, 200, { task: tasksService.publicTask(task) });
    return;
  }
  sendJson(res, 404, { error: "接口不存在" });
});
const browserRouter = createBrowserRouter({
  sendJson,
  readJsonBody,
  principalFor: sessionContext.principalFor,
});

deviceGateway.attach(server);
browserRouter.attachUpgrade(server);
server.listen(port, host, () => {
  console.log(`Witt API listening on http://${host}:${port}`);
  tasksService.recoverTasks();
});
