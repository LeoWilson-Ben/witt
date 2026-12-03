"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { AuthService } = require("../backend/auth-service");
const { mergeUserAccounts } = require("../backend/account-merge-service");
const { ConversationStore } = require("../backend/sqlite-store");
const { ChatService } = require("../backend/chat-service");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "witt-multi-device-"));
const authDir = path.join(root, "auth");
const usersDir = path.join(root, "users");
const backupsDir = path.join(root, "backups");
const claudeRoot = path.join(root, "claude-witt");
fs.mkdirSync(usersDir, { recursive: true });

try {
  const userChatServices = new Map();
  let lastRes = null;
  const auth = new AuthService({
    dir: authDir,
    sendJson(_res, status, body, headers) { lastRes = { status, body, headers }; },
    readJsonBody(req, _limit, cb) { cb(null, req.body || {}); },
    mergeAccounts: (params) => mergeUserAccounts({
      usersDir,
      backupsDir,
      authService: auth,
      userChatServices,
      claudeRoot,
      ...params,
    }),
  });

  // 1. Initialize and activate Phone (Account A) and Web (Account B) as two separate accounts.
  const phoneInvite = auth.initialize("correct horse battery staple", "owner");
  const webInvite = auth.createInvite({ label: "web-separate", maxDevices: 1 });
  const phoneDevId = "11111111-1111-4111-8111-111111111111";
  const webDevId = "22222222-2222-4222-8222-222222222222";
  const tabletDevId = "33333333-3333-4333-8333-333333333333";

  const phoneAct = auth.activate({ inviteCode: phoneInvite.code, deviceId: phoneDevId, deviceName: "Xiaomi Phone" });
  const webAct = auth.activate({ inviteCode: webInvite.code, deviceId: webDevId, deviceName: "Win32 Web" });
  assert.notEqual(phoneAct.device.userId, webAct.device.userId, "separate invites should create separate userIds");

  const phoneUserId = phoneAct.device.userId;
  const webUserId = webAct.device.userId;

  // Populate Phone account with conversation, file, project.
  const phoneStore = new ConversationStore(path.join(usersDir, phoneUserId, "chat"));
  const phoneConvId = crypto.randomUUID();
  phoneStore.persist({
    id: phoneConvId,
    title: "手机端旧对话",
    codexThreadId: "thread-phone-1",
    codexProfile: "antigravity",
    model: "gemini:gemini-4-neon",
    updatedAt: "2026-12-01T10:00:00.000Z",
    messages: [{ id: crypto.randomUUID(), role: "user", text: "手机提问", createdAt: "2026-12-01T10:00:00.000Z" }],
  });
  phoneStore.close();

  // Populate Web account with conversation, project workDir, uploaded file, image, workspace-state, Claude session.
  const webStore = new ConversationStore(path.join(usersDir, webUserId, "chat"));
  const webConvId = crypto.randomUUID();
  webStore.persist({
    id: webConvId,
    title: "Web端旧对话",
    codexThreadId: "thread-web-1",
    codexProfile: "default",
    workDir: path.join(usersDir, webUserId, "projects", "proj-1"),
    updatedAt: "2026-12-02T10:00:00.000Z",
    messages: [
      {
        id: crypto.randomUUID(),
        role: "assistant",
        text: "Web回复",
        artifacts: [{ id: "art-1", path: path.join(usersDir, webUserId, "files", "demo.html") }],
        createdAt: "2026-12-02T10:00:00.000Z",
      },
    ],
  });
  webStore.close();

  fs.mkdirSync(path.join(usersDir, webUserId, "files"), { recursive: true });
  fs.writeFileSync(path.join(usersDir, webUserId, "files", "demo.html"), "<h1>ok</h1>");
  fs.mkdirSync(path.join(usersDir, webUserId, "chat-images"), { recursive: true });
  fs.writeFileSync(path.join(usersDir, webUserId, "chat-images", "img-1.png"), "pngdata");
  fs.mkdirSync(path.join(usersDir, webUserId, "projects", "proj-1"), { recursive: true });
  fs.writeFileSync(path.join(usersDir, webUserId, "projects", "proj-1", "README.md"), "hello");
  fs.writeFileSync(path.join(usersDir, webUserId, "chat", "workspace-state.json"), JSON.stringify({
    projects: [{ id: "proj-1", name: "Web项目", dir: path.join(usersDir, webUserId, "projects", "proj-1") }],
    schedules: [{ id: "sched-1", name: "每日巡检" }],
    events: [],
    sequence: 5,
  }));
  fs.mkdirSync(path.join(claudeRoot, webUserId, "witt-sessions"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeRoot, webUserId, "witt-sessions", "claude-s1.json"),
    JSON.stringify({ id: "claude-s1", cwd: path.join(usersDir, webUserId, "projects", "proj-1"), nativeSession: "nat-1" }),
  );

  // 2. Phone gets its permanent reusable sync code; Web joins & merges into Phone's account!
  const phonePrincipal = auth.authenticateToken(phoneAct.token);
  const webPrincipal = auth.authenticateToken(webAct.token);
  const pair = auth.createPairCode(phonePrincipal, { label: "固定同步码" });
  assert.match(pair.code, /^WITT-PAIR-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(pair.permanent, true);
  // Fetching again without rotate returns the exact same permanent sync code!
  const pairAgain = auth.getOrCreatePairCode(phonePrincipal);
  assert.equal(pairAgain.code, pair.code, "permanent sync code should stay stable until rotated");

  const joinResult = auth.joinWithPairCode(webPrincipal, { pairCode: pair.code, mergeData: true });
  assert.equal(joinResult.alreadySameAccount, false);
  assert.equal(joinResult.device.userId, phoneUserId);
  assert.equal(joinResult.merged.conversationsMerged, 1);
  assert.equal(joinResult.merged.messagesMerged, 1);
  assert.equal(joinResult.merged.projectsMerged, 1);
  assert.equal(joinResult.merged.schedulesMerged, 1);
  assert.equal(joinResult.merged.claudeSessionsCopied, 1);
  assert.ok(joinResult.merged.filesCopied >= 3);
  assert.ok(fs.existsSync(joinResult.merged.backupDir), "merge backup should exist");

  // Verify Web's new token resolves to phoneUserId.
  const webAfter = auth.authenticateToken(joinResult.token);
  assert.equal(webAfter.userId, phoneUserId);

  // Verify merged SQLite has BOTH conversations and rewritten paths + preserved codexThreadId.
  const mergedStore = new ConversationStore(path.join(usersDir, phoneUserId, "chat"));
  const convA = mergedStore.load(phoneConvId);
  const convB = mergedStore.load(webConvId);
  assert.ok(convA && convA.codexThreadId === "thread-phone-1");
  assert.ok(convB && convB.codexThreadId === "thread-web-1");
  assert.equal(convB.workDir, path.join(usersDir, phoneUserId, "projects", "proj-1"));
  assert.equal(convB.messages[0].artifacts[0].path, path.join(usersDir, phoneUserId, "files", "demo.html"));
  mergedStore.close();

  // Verify files, chat-images, projects, workspace-state, and claude session copied & rewritten.
  assert.equal(fs.readFileSync(path.join(usersDir, phoneUserId, "files", "demo.html"), "utf8"), "<h1>ok</h1>");
  assert.equal(fs.readFileSync(path.join(usersDir, phoneUserId, "chat-images", "img-1.png"), "utf8"), "pngdata");
  assert.equal(fs.readFileSync(path.join(usersDir, phoneUserId, "projects", "proj-1", "README.md"), "utf8"), "hello");
  const ws = JSON.parse(fs.readFileSync(path.join(usersDir, phoneUserId, "chat", "workspace-state.json"), "utf8"));
  assert.equal(ws.projects[0].dir, path.join(usersDir, phoneUserId, "projects", "proj-1"));
  assert.equal(ws.schedules[0].id, "sched-1");
  const claudeSess = JSON.parse(fs.readFileSync(path.join(claudeRoot, phoneUserId, "witt-sessions", "claude-s1.json"), "utf8"));
  assert.equal(claudeSess.cwd, path.join(usersDir, phoneUserId, "projects", "proj-1"));

  // 3. Reuse the EXACT SAME permanent sync code for a 3rd device (Tablet) via /auth/activate!
  const tabletAct = auth.activate({ inviteCode: pair.code, deviceId: tabletDevId, deviceName: "iPad Web" });
  assert.equal(tabletAct.device.userId, phoneUserId);
  assert.equal(auth.myDevices(webAfter).length, 3);

  // 4. Logout tablet & verify token invalidated, then re-activate same deviceId with the SAME permanent sync code!
  const tabletPrincipal = auth.authenticateToken(tabletAct.token);
  auth.logoutDevice(tabletPrincipal);
  assert.equal(auth.authenticateToken(tabletAct.token), null, "logged-out token must be invalid");
  assert.equal(auth.myDevices(webAfter).length, 2);
  const tabletReact = auth.activate({ inviteCode: pair.code, deviceId: tabletDevId, deviceName: "iPad Web 2" });
  assert.equal(tabletReact.device.userId, phoneUserId);
  assert.equal(auth.myDevices(webAfter).length, 3);

  // 5. Rotating the permanent sync code invalidates the old code while keeping existing devices logged in!
  const rotated = auth.createPairCode(webAfter, { rotate: true });
  assert.notEqual(rotated.code, pair.code);
  assert.throws(() => auth.activate({ inviteCode: pair.code, deviceId: crypto.randomUUID(), deviceName: "Old Code" }), /同步码无效/);
  assert.equal(auth.authenticateToken(webAfter ? joinResult.token : "").userId, phoneUserId);

  // Verify HTTP route /auth/pair-join with rotated permanent code on same account returns alreadySameAccount.
  auth.handle(
    { method: "POST", headers: { "x-witt-client": "browser" }, body: { pairCode: rotated.code } },
    {},
    new URL("http://localhost/auth/pair-join"),
    webAfter,
  );
  assert.equal(lastRes.status, 200);
  assert.equal(lastRes.body.alreadySameAccount, true);

  // 6. Verify cross-device active task visibility, approval resolution, and interrupt on ChatService.
  const chatSvc = new ChatService({
    chatDir: path.join(root, "cross-chat", "chat"),
    imageDir: path.join(root, "cross-chat", "images"),
    dataDir: path.join(root, "cross-chat", "files"),
    codexBin: "/bin/false",
    codexWorkDir: root,
    sendJson(res, status, payload) { res.status = status; res.payload = payload; },
    readJsonBody(req, _limit, cb) { cb(null, req.body || {}); },
    allowedModels: null,
    codexProfiles: { default: { id: "default", label: "test", codexHome: root, workDir: root } },
  });
  const conv = chatSvc.createConversation();
  const assistantMsg = {
    id: crypto.randomUUID(), role: "assistant", text: "", status: "running",
    stream: [{ kind: "approval", approvalId: "apr-1", status: "pending" }],
    activity: [],
  };
  conv.messages.push({ id: crypto.randomUUID(), role: "user", text: "hi", status: "running" }, assistantMsg);
  chatSvc.writeConversation(conv);
  let approvalResolved = false;
  const pendingApprovals = new Map();
  pendingApprovals.set("apr-1", {
    rpcId: 1,
    choices: new Map([["accept", { id: "accept", response: { decision: "accept" }, outcome: "accepted", label: "允许" }]]),
  });
  const mockClient = chatSvc.clientFor(chatSvc.codexProfiles.default);
  mockClient.respond = () => { approvalResolved = true; };
  chatSvc.active = {
    conversationId: conv.id,
    messageId: assistantMsg.id,
    ownerDeviceId: phoneDevId,
    finished: false,
    turnId: null,
    turnStarted: false,
    pendingSteers: [],
    pendingApprovals,
    client: mockClient,
  };

  // Device B (webDevId) sees active conversation in list!
  const listRes = {};
  chatSvc.handle({ method: "GET", headers: {} }, listRes, new URL("http://localhost/chat/conversations"), { userId: phoneUserId, deviceId: webDevId, admin: true });
  assert.equal(listRes.status, 200);
  assert.ok(listRes.payload.activeConversationIds.includes(conv.id), "second device must see active conversation");

  // Device B can resolve approval started on Device A!
  const approveRes = {};
  chatSvc.resolveApproval({ body: { decision: "accept" } }, approveRes, conv.id, "apr-1", webDevId);
  assert.equal(approveRes.status, 200);
  assert.equal(approvalResolved, true);

  // Device B can interrupt turn started on Device A!
  const intRes = {};
  chatSvc.interruptConversation(intRes, conv.id, webDevId);
  assert.equal(intRes.status, 202);
  chatSvc.store.close();

  console.log("multi-device sync & account merge checks passed");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
