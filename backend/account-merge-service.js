"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { ConversationStore } = require("./sqlite-store");

const UUID_RE = /^[a-f0-9-]{36}$/;

function rewriteUserPaths(value, sourceUserId, targetUserId) {
  if (!sourceUserId || !targetUserId || sourceUserId === targetUserId) return value;
  const fromSlash = `/users/${sourceUserId}`;
  const toSlash = `/users/${targetUserId}`;
  if (typeof value === "string") {
    return value.includes(fromSlash) ? value.split(fromSlash).join(toSlash) : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteUserPaths(item, sourceUserId, targetUserId));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = rewriteUserPaths(v, sourceUserId, targetUserId);
    }
    return out;
  }
  return value;
}

function copyTreeNonDestructive(srcDir, dstDir, stats = { filesCopied: 0 }) {
  if (!fs.existsSync(srcDir)) return stats;
  const stat = fs.statSync(srcDir);
  if (!stat.isDirectory()) return stats;
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeNonDestructive(srcPath, dstPath, stats);
    } else if (entry.isFile()) {
      if (!fs.existsSync(dstPath)) {
        fs.copyFileSync(srcPath, dstPath);
        try { fs.chmodSync(dstPath, 0o600); } catch {}
        stats.filesCopied += 1;
      }
    }
  }
  return stats;
}

function backupFileIfExists(srcFile, dstFile) {
  if (!fs.existsSync(srcFile)) return;
  fs.mkdirSync(path.dirname(dstFile), { recursive: true, mode: 0o700 });
  fs.copyFileSync(srcFile, dstFile);
}

function backupUserSnapshot(userDir, backupSubdir) {
  backupFileIfExists(
    path.join(userDir, "chat", "conversations.sqlite"),
    path.join(backupSubdir, "conversations.sqlite"),
  );
  backupFileIfExists(
    path.join(userDir, "chat", "conversations.sqlite-wal"),
    path.join(backupSubdir, "conversations.sqlite-wal"),
  );
  backupFileIfExists(
    path.join(userDir, "chat", "conversations.sqlite-shm"),
    path.join(backupSubdir, "conversations.sqlite-shm"),
  );
  backupFileIfExists(
    path.join(userDir, "chat", "workspace-state.json"),
    path.join(backupSubdir, "workspace-state.json"),
  );
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function mergeWorkspaceState(sourceChatDir, targetChatDir, sourceUserId, targetUserId) {
  const srcFile = path.join(sourceChatDir, "workspace-state.json");
  const dstFile = path.join(targetChatDir, "workspace-state.json");
  const srcState = readJsonSafe(srcFile, null);
  if (!srcState) return { projectsMerged: 0, schedulesMerged: 0 };

  const dstState = readJsonSafe(dstFile, { projects: [], schedules: [], events: [], sequence: 0 });
  dstState.projects = Array.isArray(dstState.projects) ? dstState.projects : [];
  dstState.schedules = Array.isArray(dstState.schedules) ? dstState.schedules : [];
  dstState.events = Array.isArray(dstState.events) ? dstState.events : [];

  const existingProjectIds = new Set(dstState.projects.map((item) => item?.id).filter(Boolean));
  let projectsMerged = 0;
  for (const project of Array.isArray(srcState.projects) ? srcState.projects : []) {
    if (!project?.id || existingProjectIds.has(project.id)) continue;
    dstState.projects.push(rewriteUserPaths(project, sourceUserId, targetUserId));
    existingProjectIds.add(project.id);
    projectsMerged += 1;
  }

  const existingScheduleIds = new Set(dstState.schedules.map((item) => item?.id).filter(Boolean));
  let schedulesMerged = 0;
  for (const schedule of Array.isArray(srcState.schedules) ? srcState.schedules : []) {
    if (!schedule?.id || existingScheduleIds.has(schedule.id)) continue;
    dstState.schedules.push(rewriteUserPaths(schedule, sourceUserId, targetUserId));
    existingScheduleIds.add(schedule.id);
    schedulesMerged += 1;
  }

  const seq = Math.max(Number(dstState.sequence) || 0, Number(srcState.sequence) || 0);
  dstState.sequence = seq;
  fs.mkdirSync(targetChatDir, { recursive: true, mode: 0o700 });
  const tmp = `${dstFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(dstState, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, dstFile);
  return { projectsMerged, schedulesMerged };
}

function mergeClaudeSessions(claudeRoot, sourceUserId, targetUserId) {
  if (!claudeRoot) return 0;
  const srcDir = path.join(claudeRoot, sourceUserId);
  if (!fs.existsSync(srcDir)) return 0;
  const dstDir = path.join(claudeRoot, targetUserId);
  let copied = 0;

  const srcSessions = path.join(srcDir, "witt-sessions");
  const dstSessions = path.join(dstDir, "witt-sessions");
  if (fs.existsSync(srcSessions)) {
    fs.mkdirSync(dstSessions, { recursive: true, mode: 0o700 });
    for (const entry of fs.readdirSync(srcSessions)) {
      if (!entry.endsWith(".json")) continue;
      const srcPath = path.join(srcSessions, entry);
      const dstPath = path.join(dstSessions, entry);
      if (fs.existsSync(dstPath)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(srcPath, "utf8"));
        const rewritten = rewriteUserPaths(parsed, sourceUserId, targetUserId);
        fs.writeFileSync(dstPath, JSON.stringify(rewritten), { mode: 0o600 });
        copied += 1;
      } catch {
        fs.copyFileSync(srcPath, dstPath);
        try { fs.chmodSync(dstPath, 0o600); } catch {}
        copied += 1;
      }
    }
  }

  const srcProjects = path.join(srcDir, "projects");
  if (fs.existsSync(srcProjects)) {
    const stats = copyTreeNonDestructive(srcProjects, path.join(dstDir, "projects"));
    copied += stats.filesCopied;
  }
  return copied;
}

function evictLoadedService(userChatServices, userId) {
  if (!userChatServices || !userChatServices.has(userId)) return;
  const service = userChatServices.get(userId);
  userChatServices.delete(userId);
  try {
    if (service?.sseHub?.subscribers) {
      for (const subscribers of service.sseHub.subscribers.values()) {
        for (const sub of [...subscribers]) {
          try { sub.close(); } catch {}
        }
      }
    }
  } catch {}
  try {
    service?.store?.close?.();
  } catch {}
}

function mergeUserAccounts({
  usersDir,
  backupsDir = null,
  authService = null,
  userChatServices = null,
  claudeRoot = "/home/ubuntu/.claude-witt",
  sourceUserId,
  targetUserId,
  moveDevices = true,
  sourceDeviceIds = null,
  includeDisabledDevices = false,
  allowActiveTurns = false,
}) {
  if (!UUID_RE.test(String(sourceUserId || "")) || !UUID_RE.test(String(targetUserId || ""))) {
    throw new Error("源账号或目标账号编号无效");
  }
  if (sourceUserId === targetUserId) {
    return {
      sourceUserId,
      targetUserId,
      alreadySameAccount: true,
      conversationsMerged: 0,
      messagesMerged: 0,
      filesCopied: 0,
      projectsMerged: 0,
      schedulesMerged: 0,
      claudeSessionsCopied: 0,
      devicesMoved: 0,
      backupDir: null,
    };
  }

  if (!allowActiveTurns && userChatServices) {
    for (const uid of [sourceUserId, targetUserId]) {
      const svc = userChatServices.get(uid);
      if (svc?.activeTurns && svc.activeTurns.size > 0) {
        const running = [...svc.activeTurns.values()].some((turn) => !turn.finished);
        if (running) {
          throw new Error("当前有正在执行的任务，请等待任务完成后再合并账号");
        }
      }
    }
  }

  // Flush and close live SQLite stores so WAL contents are cleanly persisted before merge.
  evictLoadedService(userChatServices, sourceUserId);
  evictLoadedService(userChatServices, targetUserId);

  const srcDir = path.join(usersDir, sourceUserId);
  const dstDir = path.join(usersDir, targetUserId);
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });

  let backupDir = null;
  if (backupsDir) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backupDir = path.join(
      backupsDir,
      "account-merges",
      `${stamp}-${sourceUserId.slice(0, 8)}-into-${targetUserId.slice(0, 8)}`,
    );
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    if (authService?.file) {
      backupFileIfExists(authService.file, path.join(backupDir, "auth.json"));
    }
    if (fs.existsSync(srcDir)) backupUserSnapshot(srcDir, path.join(backupDir, "source"));
    if (fs.existsSync(dstDir)) backupUserSnapshot(dstDir, path.join(backupDir, "target"));
  }

  const srcChatDir = path.join(srcDir, "chat");
  const dstChatDir = path.join(dstDir, "chat");
  fs.mkdirSync(dstChatDir, { recursive: true, mode: 0o700 });

  let conversationsMerged = 0;
  let messagesMerged = 0;

  if (fs.existsSync(srcChatDir)) {
    const srcStore = new ConversationStore(srcChatDir);
    const dstStore = new ConversationStore(dstChatDir);
    try {
      srcStore.importJsonFiles();
      dstStore.importJsonFiles();
      const sourceConversations = srcStore.all();
      for (const rawConv of sourceConversations) {
        if (!rawConv?.id) continue;
        const conv = rewriteUserPaths(rawConv, sourceUserId, targetUserId);
        const existing = dstStore.load(conv.id);
        if (!existing) {
          dstStore.persist(conv);
          conversationsMerged += 1;
          messagesMerged += Array.isArray(conv.messages) ? conv.messages.length : 0;
        } else {
          const existingIds = new Set((existing.messages || []).map((m) => m?.id).filter(Boolean));
          let added = 0;
          for (const msg of Array.isArray(conv.messages) ? conv.messages : []) {
            if (!msg?.id || existingIds.has(msg.id)) continue;
            existing.messages.push(msg);
            existingIds.add(msg.id);
            added += 1;
          }
          if (added > 0) {
            existing.messages.sort((a, b) =>
              String(a?.createdAt || "").localeCompare(String(b?.createdAt || "")));
            if (String(conv.updatedAt || "") > String(existing.updatedAt || "")) {
              existing.updatedAt = conv.updatedAt;
            }
            dstStore.persist(existing);
            conversationsMerged += 1;
            messagesMerged += added;
          }
        }
      }
    } finally {
      srcStore.close();
      dstStore.close();
    }
  }

  const fileStats = { filesCopied: 0 };
  for (const subdir of ["files", "chat-images", "projects", "workspace"]) {
    copyTreeNonDestructive(path.join(srcDir, subdir), path.join(dstDir, subdir), fileStats);
  }

  const wsStats = mergeWorkspaceState(srcChatDir, dstChatDir, sourceUserId, targetUserId);
  const claudeSessionsCopied = mergeClaudeSessions(claudeRoot, sourceUserId, targetUserId);

  let devicesMoved = 0;
  if (moveDevices && authService) {
    const store = authService.read();
    const filterSet = Array.isArray(sourceDeviceIds) && sourceDeviceIds.length
      ? new Set(sourceDeviceIds)
      : null;
    const now = new Date().toISOString();
    for (const device of store.devices || []) {
      if (device.userId !== sourceUserId) continue;
      if (!includeDisabledDevices && device.disabled) continue;
      if (filterSet && !filterSet.has(device.id)) continue;
      device.mergedFromUserId = device.mergedFromUserId || device.userId;
      device.userId = targetUserId;
      device.mergedAt = now;
      devicesMoved += 1;
    }
    if (devicesMoved > 0) {
      authService.write(store);
    }
  }

  // Ensure target service is freshly loaded on the next request.
  evictLoadedService(userChatServices, sourceUserId);
  evictLoadedService(userChatServices, targetUserId);

  return {
    sourceUserId,
    targetUserId,
    alreadySameAccount: false,
    conversationsMerged,
    messagesMerged,
    filesCopied: fileStats.filesCopied,
    projectsMerged: wsStats.projectsMerged,
    schedulesMerged: wsStats.schedulesMerged,
    claudeSessionsCopied,
    devicesMoved,
    backupDir,
  };
}

module.exports = {
  mergeUserAccounts,
  rewriteUserPaths,
};
