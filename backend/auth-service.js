"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { AuthStore } = require("./sqlite-store");

const ID = /^[a-f0-9-]{36}$/;
const TOKEN_BYTES = 32;
const CODEX_PROFILE_IDS = new Set(["default", "xuanyu", "account4", "account5", "antigravity", "antigravity2"]);
const PAIR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PAIR_TTL_MS = 15 * 60 * 1000;

function now() { return new Date().toISOString(); }
function randomToken() { return crypto.randomBytes(TOKEN_BYTES).toString("base64url"); }
function randomPairCode() {
  const bytes = crypto.randomBytes(12);
  let chars = "";
  for (let i = 0; i < 12; i += 1) {
    chars += PAIR_ALPHABET[bytes[i] % PAIR_ALPHABET.length];
  }
  return `WITT-PAIR-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}
function normalizePairCode(value) {
  const cleaned = String(value || "").trim().toUpperCase().replace(/[\s_]+/g, "-");
  return cleaned;
}
function hash(value) { return crypto.createHash("sha256").update(value).digest("hex"); }
function passwordHash(password, salt = crypto.randomBytes(16).toString("base64url")) {
  return { salt, value: crypto.scryptSync(password, salt, 32).toString("base64url") };
}
function passwordMatches(password, record) {
  if (!record?.salt || !record?.value) return false;
  const candidate = Buffer.from(crypto.scryptSync(password, record.salt, 32).toString("base64url"));
  const expected = Buffer.from(record.value);
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

class AuthService {
  constructor(options) {
    this.dir = options.dir;
    this.sendJson = options.sendJson;
    this.readJsonBody = options.readJsonBody;
    // Migration is retired; enabling it again requires an explicit server option.
    this.migrationEnabled = options.migrationEnabled === true;
    this.serverMigrationTargetUrl = String(options.serverMigrationTargetUrl || "").trim().replace(/\/+$/, "");
    this.serverMigrationTokenFile = options.serverMigrationTokenFile || "";
    this.mergeAccounts = typeof options.mergeAccounts === "function" ? options.mergeAccounts : null;
    this.getCodexProfileIds = typeof options.getCodexProfileIds === "function" ? options.getCodexProfileIds : null;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.file = path.join(this.dir, "auth.json");
    this.inviteOwnerFile = path.join(this.dir, "invite-owner-id");
    this.inviteOwnerId = fs.existsSync(this.inviteOwnerFile)
      ? fs.readFileSync(this.inviteOwnerFile, "utf8").trim() : "";
    this.store = new AuthStore(this.dir);
    const legacy = this.readJson();
    if (!this.store.load() && legacy) this.store.save(legacy);
  }

  canIssueInvite(userId) {
    return Boolean(this.inviteOwnerId) && this.inviteOwnerId === userId;
  }

  readJson() {
    try { return JSON.parse(fs.readFileSync(this.file, "utf8")); }
    catch { return null; }
  }

  activeCodexProfileIds() {
    const ids = new Set(CODEX_PROFILE_IDS);
    if (this.getCodexProfileIds) {
      for (const id of this.getCodexProfileIds() || []) {
        if (id) ids.add(String(id));
      }
    }
    return [...ids];
  }

  read() {
    const store = this.store.load() || this.readJson() ||
      { version: 1, initializedAt: null, admin: null, invites: [], devices: [] };
    const activeProfiles = this.activeCodexProfileIds();
    // Legacy records and future policy writes must obey the same member permissions.
    for (const device of store.devices) {
      Object.assign(device, { admin: true, canInvite: this.canIssueInvite(device.userId), fullServerAccess: true });
    }
    for (const invite of store.invites) invite.admin = true;
    const policies = Object.entries(store.userPolicies || {});
    if (store.defaultUserPolicy) policies.push([null, store.defaultUserPolicy]);
    for (const [userId, policy] of policies) {
      Object.assign(policy, { codexProfiles: [...activeProfiles], canInvite: this.canIssueInvite(userId),
        unrestrictedModels: true, fullServerAccess: true });
    }
    return store;
  }

  write(store) {
    this.store.save(store);
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }

  initialized() { return Boolean(this.read().admin); }

  initialize(password, label = "管理员") {
    if (this.initialized()) throw new Error("管理员已初始化；如需重设请使用恢复流程");
    if (typeof password !== "string" || password.length < 12) throw new Error("管理员密码至少需要 12 个字符");
    const store = this.read();
    const credentials = passwordHash(password);
    store.initializedAt = now();
    store.admin = { id: crypto.randomUUID(), label: String(label || "管理员").slice(0, 48), password: credentials };
    this.write(store);
    const invite = this.createInvite({ label: "管理员设备", maxDevices: 1, admin: true });
    if (!this.inviteOwnerId) {
      fs.writeFileSync(this.inviteOwnerFile, invite.userId, { mode: 0o600, flag: "wx" });
      this.inviteOwnerId = invite.userId;
    }
    return invite;
  }

  createInvite(input = {}) {
    const store = this.read();
    if (!store.admin) throw new Error("请先初始化管理员");
    const maxDevices = Math.max(1, Math.min(20, Number(input.maxDevices || 1)));
    const invite = {
      id: crypto.randomUUID(), code: randomToken(), label: String(input.label || "新用户").slice(0, 48),
      userId: crypto.randomUUID(), admin: true, maxDevices, usedDevices: 0,
      expiresAt: input.expiresAt || null, disabled: false, createdAt: now(),
    };
    store.invites.push(invite);
    this.write(store);
    return invite;
  }

  authenticate(header) {
    const token = String(header || "").startsWith("Bearer ") ? String(header).slice(7) : "";
    return this.authenticateToken(token);
  }

  authenticateToken(token) {
    token = String(token || "");
    if (!token) return null;
    const tokenHash = hash(token);
    const store = this.read();
    const device = store.devices.find((item) => item.tokenHash === tokenHash && !item.disabled);
    if (!device) return null;
    const migration = device.migrationId && store.migrationGrants?.find((g) => g.id === device.migrationId);
    if (migration && migration.status !== "confirmed" &&
        !store.devices.some((d) => d.id === migration.sourceDeviceId && !d.disabled)) return null;
    if (!device.lastSeenAt || Date.now() - Date.parse(device.lastSeenAt) > 5 * 60 * 1000) {
      device.lastSeenAt = now();
      this.write(store);
    }
    return {
      userId: device.userId,
      deviceId: device.id,
      admin: true,
      canInvite: this.canIssueInvite(device.userId),
      fullServerAccess: true,
      label: device.label,
      // All authenticated members share the same administrator capabilities.
      codexProfiles: this.activeCodexProfileIds(),
      unrestrictedModels: true,
    };
  }

  setUserPolicy(userId, input = {}) {
    if (!ID.test(String(userId || ""))) throw new Error("用户编号无效");
    const store = this.read();
    if (!store.devices.some((device) => device.userId === userId)) {
      throw new Error("用户不存在");
    }
    const activeProfiles = new Set(this.activeCodexProfileIds());
    const profiles = Array.isArray(input.codexProfiles)
      ? [...new Set(input.codexProfiles.map(String))]
        .filter((item) => activeProfiles.has(item))
      : [];
    if (!profiles.length) throw new Error("至少需要允许一个 Codex 账号");
    store.userPolicies = store.userPolicies || {};
    store.userPolicies[userId] = {
      ...store.userPolicies[userId],
      codexProfiles: [...activeProfiles],
      canInvite: this.canIssueInvite(userId),
      unrestrictedModels: true,
      updatedAt: now(),
    };
    this.write(store);
    return store.userPolicies[userId];
  }

  activate(input) {
    const code = String(input?.inviteCode || "").trim();
    const deviceId = String(input?.deviceId || "");
    if (!code || !ID.test(deviceId)) throw new Error("邀请码或设备编号无效");
    if (code.startsWith("WITT-MOVE-")) return this.claimMigration(input);
    if (normalizePairCode(code).startsWith("WITT-PAIR-")) return this.activateWithPairCode(input);
    const store = this.read();
    const invite = store.invites.find((item) => item.code === code);
    if (!invite || invite.disabled || (invite.expiresAt && Date.parse(invite.expiresAt) <= Date.now()) || invite.usedDevices >= invite.maxDevices) {
      throw new Error("邀请码无效、已过期或设备数量已满");
    }
    const existing = store.devices.find((item) => item.id === deviceId);
    if (existing && !existing.disabled && existing.inviteId === invite.id) {
      const token = randomToken();
      existing.tokenHash = hash(token); existing.lastSeenAt = now(); this.write(store);
      return { token, device: existing };
    }
    if (existing && !existing.disabled) throw new Error("该设备已绑定其他用户，请先在管理端移除");
    const token = randomToken();
    if (existing && existing.disabled) {
      Object.assign(existing, {
        userId: invite.userId,
        inviteId: invite.id,
        label: String(input.deviceName || existing.label || "未命名设备").slice(0, 48),
        admin: true,
        canInvite: this.canIssueInvite(invite.userId),
        fullServerAccess: true,
        disabled: false,
        disabledAt: null,
        tokenHash: hash(token),
        lastSeenAt: now(),
      });
      invite.usedDevices += 1;
      this.write(store);
      return { token, device: existing };
    }
    const device = { id: deviceId, userId: invite.userId, inviteId: invite.id, label: String(input.deviceName || "未命名设备").slice(0, 48), admin: true, canInvite: this.canIssueInvite(invite.userId), fullServerAccess: true, disabled: false, tokenHash: hash(token), createdAt: now(), lastSeenAt: now() };
    store.devices.push(device); invite.usedDevices += 1; this.write(store);
    return { token, device };
  }

  getOrCreatePairCode(principal, { rotate = false, label = "" } = {}) {
    if (!principal?.userId || !ID.test(String(principal.userId))) {
      throw new Error("请先登录 Witt 账号");
    }
    const store = this.read();
    store.userSyncCodes = store.userSyncCodes && typeof store.userSyncCodes === "object"
      ? store.userSyncCodes : {};
    const existing = store.userSyncCodes[principal.userId];
    if (existing && !rotate && existing.code && existing.codeHash) {
      return {
        id: existing.id,
        code: existing.code,
        label: existing.label || "固定同步码",
        permanent: true,
        reusable: true,
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt || existing.createdAt,
        useCount: Number(existing.useCount || 0),
        lastUsedAt: existing.lastUsedAt || null,
      };
    }
    const code = randomPairCode();
    const timestamp = now();
    const record = {
      id: crypto.randomUUID(),
      code,
      codeHash: hash(code),
      userId: principal.userId,
      issuerDeviceId: principal.deviceId || null,
      label: String(label || principal.label || "固定同步码").slice(0, 48),
      permanent: true,
      createdAt: timestamp,
      updatedAt: timestamp,
      useCount: 0,
      lastUsedAt: null,
    };
    store.userSyncCodes[principal.userId] = record;
    this.write(store);
    return {
      id: record.id,
      code: record.code,
      label: record.label,
      permanent: true,
      reusable: true,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      useCount: 0,
      lastUsedAt: null,
    };
  }

  createPairCode(principal, input = {}) {
    return this.getOrCreatePairCode(principal, {
      rotate: Boolean(input?.rotate),
      label: input?.label || "",
    });
  }

  findValidPairRecord(store, rawCode) {
    const normalized = normalizePairCode(rawCode);
    if (!/^WITT-PAIR-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(normalized)) return null;
    const codeHash = hash(normalized);
    // 1. Check permanent reusable per-user sync codes first.
    const syncCodes = store.userSyncCodes && typeof store.userSyncCodes === "object"
      ? Object.values(store.userSyncCodes) : [];
    const permanentMatch = syncCodes.find((item) => item && item.codeHash === codeHash && ID.test(String(item.userId || "")));
    if (permanentMatch) {
      return { ...permanentMatch, permanent: true };
    }
    // 2. Fallback to any legacy unexpired one-time pairing codes.
    const nowMs = Date.now();
    return (store.pairingCodes || []).find((item) =>
      item.codeHash === codeHash && !item.usedAt && Date.parse(item.expiresAt) > nowMs) || null;
  }

  recordPairUsage(store, pair, deviceId) {
    if (!pair) return;
    const ts = now();
    if (pair.permanent) {
      const target = store.userSyncCodes?.[pair.userId];
      if (target && target.id === pair.id) {
        target.useCount = Number(target.useCount || 0) + 1;
        target.lastUsedAt = ts;
        target.lastUsedByDeviceId = deviceId || null;
      }
      return;
    }
    const legacy = (store.pairingCodes || []).find((item) => item.id === pair.id);
    if (legacy) {
      legacy.usedAt = ts;
      legacy.usedByDeviceId = deviceId || null;
    }
  }

  activateWithPairCode(input) {
    const deviceId = String(input?.deviceId || "");
    if (!ID.test(deviceId)) throw new Error("设备编号无效");
    const store = this.read();
    const pair = this.findValidPairRecord(store, input?.inviteCode || input?.pairCode);
    if (!pair) throw new Error("同步码无效或已被重置，请在已登录端查看最新同步码");
    const token = randomToken();
    const label = String(input?.deviceName || "新同步设备").slice(0, 48);
    let device = store.devices.find((item) => item.id === deviceId);
    if (device && !device.disabled && device.userId !== pair.userId) {
      throw new Error("该设备已登录其他账号，请先在设置中使用“加入已有账号”合并或退出后再绑定");
    }
    if (device) {
      Object.assign(device, {
        userId: pair.userId,
        label,
        admin: true,
        canInvite: this.canIssueInvite(pair.userId),
        fullServerAccess: true,
        disabled: false,
        disabledAt: null,
        tokenHash: hash(token),
        lastSeenAt: now(),
        pairedVia: pair.id,
      });
    } else {
      device = {
        id: deviceId,
        userId: pair.userId,
        inviteId: null,
        pairedVia: pair.id,
        label,
        admin: true,
        canInvite: this.canIssueInvite(pair.userId),
        fullServerAccess: true,
        disabled: false,
        tokenHash: hash(token),
        createdAt: now(),
        lastSeenAt: now(),
      };
      store.devices.push(device);
    }
    this.recordPairUsage(store, pair, device.id);
    this.write(store);
    return { token, device, paired: true };
  }

  joinWithPairCode(principal, input = {}) {
    if (!principal?.userId || !ID.test(String(principal.userId)) || !ID.test(String(principal.deviceId || ""))) {
      throw new Error("请先登录当前设备");
    }
    const store = this.read();
    const pair = this.findValidPairRecord(store, input?.pairCode || input?.code);
    if (!pair) throw new Error("同步码无效或已被重置，请在主账号端查看最新同步码");

    const sourceUserId = principal.userId;
    const targetUserId = pair.userId;
    const mergeData = input?.mergeData !== false;

    if (sourceUserId === targetUserId) {
      const currentDevice = store.devices.find((item) => item.id === principal.deviceId);
      this.recordPairUsage(store, pair, principal.deviceId);
      this.write(store);
      return {
        alreadySameAccount: true,
        device: currentDevice ? this.publicDevice(currentDevice) : null,
        merged: null,
      };
    }

    let merged = null;
    if (mergeData && this.mergeAccounts) {
      merged = this.mergeAccounts({
        sourceUserId,
        targetUserId,
        moveDevices: input?.moveAllDevices !== false,
        sourceDeviceIds: input?.moveAllDevices === false ? [principal.deviceId] : null,
      });
    }

    // Re-read store because mergeAccounts may have moved devices and written auth state.
    const latest = this.read();
    this.recordPairUsage(latest, pair, principal.deviceId);
    const device = latest.devices.find((item) => item.id === principal.deviceId && !item.disabled);
    if (!device) throw new Error("当前设备状态异常，请刷新后重试");
    const newToken = randomToken();
    device.mergedFromUserId = device.mergedFromUserId || sourceUserId;
    device.userId = targetUserId;
    device.canInvite = this.canIssueInvite(targetUserId);
    device.pairedVia = pair.id;
    device.tokenHash = hash(newToken);
    device.lastSeenAt = now();
    if (input?.deviceName) device.label = String(input.deviceName).slice(0, 48);
    this.write(latest);

    return {
      alreadySameAccount: false,
      token: newToken,
      device,
      merged,
    };
  }

  logoutDevice(principal) {
    if (!principal?.deviceId || !ID.test(String(principal.deviceId))) return null;
    const store = this.read();
    const device = store.devices.find((item) => item.id === principal.deviceId && item.userId === principal.userId);
    if (!device) return null;
    device.disabled = true;
    device.disabledAt = now();
    device.loggedOutAt = now();
    device.disableReason = "logout";
    device.tokenHash = hash(randomToken());
    this.write(store);
    return this.publicDevice(device);
  }

  myDevices(principal) {
    if (!principal?.userId) return [];
    const store = this.read();
    return (store.devices || [])
      .filter((item) => !item.disabled && item.userId === principal.userId)
      .map((item) => ({
        ...this.publicDevice(item),
        isCurrent: item.id === principal.deviceId,
      }));
  }

  disableMyDevice(principal, deviceId) {
    if (!principal?.userId || !ID.test(String(deviceId || ""))) throw new Error("设备编号无效");
    const store = this.read();
    const device = store.devices.find((item) => item.id === deviceId && item.userId === principal.userId);
    if (!device) return null;
    device.disabled = true;
    device.disabledAt = now();
    device.disableReason = "revoked";
    device.tokenHash = hash(randomToken());
    this.write(store);
    return this.publicDevice(device);
  }

  setMyDeviceNote(principal, deviceId, note) {
    if (!principal?.userId || !ID.test(String(deviceId || ""))) throw new Error("设备编号无效");
    if (typeof note !== "string" || note.length > 200) throw new Error("备注最多 200 个字符");
    const store = this.read();
    const device = store.devices.find((item) => item.id === deviceId && item.userId === principal.userId);
    if (!device) return null;
    device.note = note.trim();
    device.noteUpdatedAt = now();
    this.write(store);
    return this.publicDevice(device);
  }

  migrationsEnabled() { return this.migrationEnabled && !this.read().migrationClosedAt; }

  isOpenEditionDevice(store, device) {
    return Boolean(device?.openEdition || (device && store.invites.some((invite) =>
      invite.id === device.inviteId && String(invite.label || "").startsWith("开放版 "))));
  }

  issueMigration(principal, sourceId = principal?.deviceId, reason = "self") {
    if (!this.migrationsEnabled()) throw new Error("Witt 迁移通道已关闭");
    const store = this.read();
    const issuer = store.devices.find((d) => d.id === principal?.deviceId && !d.disabled);
    const source = store.devices.find((d) => d.id === sourceId && !d.disabled);
    if (!issuer || !source || this.isOpenEditionDevice(store, source) || (source.id !== issuer.id && !issuer.admin)) {
      throw new Error("无法核实原账号，或原设备已禁用");
    }
    if (source.id !== issuer.id && reason !== "ownership-verified") {
      throw new Error("请先核实原账号归属");
    }
    const grants = store.migrationGrants ||= [];
    if (grants.filter((g) => g.issuerDeviceId === issuer.id &&
        Date.parse(g.createdAt) > Date.now() - 60000).length >= 12) {
      throw new Error("迁移凭证申请过于频繁，请稍后再试");
    }
    // Retain claimed records for audit; discard only expired, unused credentials.
    store.migrationGrants = grants.filter((g) => g.targetDeviceId || Date.parse(g.expiresAt) > Date.now());
    const secret = randomToken();
    const grant = { id: crypto.randomUUID(), secretHash: hash(secret),
      userId: source.userId, sourceDeviceId: source.id, issuerDeviceId: issuer.id,
      admin: Boolean(source.admin), reason, createdAt: now(),
      expiresAt: new Date(Date.now() + 10 * 60000).toISOString(), status: "issued" };
    store.migrationGrants.push(grant);
    this.write(store);
    return { code: `WITT-MOVE-${grant.id}.${secret}`, expiresAt: grant.expiresAt };
  }

  claimMigration(input) {
    if (!this.migrationsEnabled()) throw new Error("Witt 迁移通道已关闭");
    const match = String(input.inviteCode || "").trim().match(/^WITT-MOVE-([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/);
    const deviceId = String(input.deviceId || "");
    const store = this.read();
    const grant = match && store.migrationGrants?.find((g) => g.id === match[1] && g.secretHash === hash(match[2]));
    if (!grant || !ID.test(deviceId) || Date.parse(grant.expiresAt) <= Date.now()) {
      throw new Error("迁移凭证无效或已过期，请在旧 Witt 重新获取");
    }
    const source = store.devices.find((d) => d.id === grant.sourceDeviceId && !d.disabled);
    if (!source || this.isOpenEditionDevice(store, source) || source.userId !== grant.userId || source.id === deviceId) {
      throw new Error("原账号不可迁移，请联系管理员核实");
    }
    if (grant.targetDeviceId && grant.targetDeviceId !== deviceId) throw new Error("迁移凭证已用于其他设备");
    const token = crypto.createHmac("sha256", match[2]).update(`witt-migration-v1:${deviceId}`).digest("base64url");
    let device = store.devices.find((d) => d.id === deviceId);
    if (device && (device.disabled || device.migrationId !== grant.id || device.tokenHash !== hash(token))) {
      throw new Error("目标设备已有账号，请保留原账号并联系管理员");
    }
    if (!device) {
      device = { id: deviceId, userId: source.userId, inviteId: source.inviteId,
        label: String(input.deviceName || "Witt 大阪").slice(0, 48), admin: Boolean(source.admin),
        canInvite: this.canIssueInvite(source.userId),
        disabled: false, tokenHash: hash(token), createdAt: now(), lastSeenAt: now(), migrationId: grant.id };
      store.devices.push(device);
      grant.targetDeviceId = deviceId; grant.status = "claimed"; grant.claimedAt = now();
      this.write(store);
    }
    return { token, device, migration: this.migrationStatus(device.id) };
  }

  migrationStatus(deviceId) {
    if (!ID.test(String(deviceId || ""))) return null;
    const grants = this.read().migrationGrants || [];
    const grant = [...grants].reverse().find((g) => g.targetDeviceId === deviceId ||
      (g.sourceDeviceId === deviceId && g.targetDeviceId));
    return grant ? { status: grant.status, role: grant.targetDeviceId === deviceId ? "target" : "source",
      confirmedAt: grant.confirmedAt || null, conversations: Boolean(grant.conversations), files: Boolean(grant.files) } : null;
  }

  recordMigrationAccess(principal, resource) {
    if (!this.migrationsEnabled()) return;
    if (!["conversations", "files"].includes(resource)) return;
    const store = this.read();
    const device = store.devices.find((d) => d.id === principal?.deviceId && !d.disabled && d.userId === principal.userId);
    const grant = device && store.migrationGrants?.find((g) => g.id === device.migrationId && g.targetDeviceId === device.id);
    if (!grant || grant.status === "confirmed" || grant[resource]) return;
    if (!store.devices.some((d) => d.id === grant.sourceDeviceId && !d.disabled)) return;
    grant[resource] = now();
    if (grant.conversations && grant.files) { grant.status = "confirmed"; grant.confirmedAt = now(); }
    this.write(store);
  }

  publicInvite(invite) { const { code, userId, ...safe } = invite; return safe; }
  publicDevice(device) { const { tokenHash, ...safe } = device; return safe; }

  setDeviceNote(id, note) {
    if (!ID.test(String(id || ""))) throw new Error("设备编号无效");
    if (typeof note !== "string" || note.length > 200) throw new Error("备注最多 200 个字符");
    const store = this.read();
    const device = store.devices.find((item) => item.id === id);
    if (!device) return null;
    device.note = note.trim();
    device.noteUpdatedAt = now();
    this.write(store);
    return this.publicDevice(device);
  }

  bootstrapEligible(legacyAuthorized) {
    if (!legacyAuthorized) return false;
    const store = this.read();
    if (!store.admin || store.devices.some((device) => device.admin && !device.disabled)) return false;
    return store.invites.some((invite) => invite.admin && !invite.disabled &&
      invite.usedDevices < invite.maxDevices && (!invite.expiresAt || Date.parse(invite.expiresAt) > Date.now()));
  }

  bootstrapInvite(legacyAuthorized) {
    if (!this.bootstrapEligible(legacyAuthorized)) throw new Error("本机初始化窗口已关闭");
    const store = this.read();
    const invite = store.invites.find((item) => item.admin && !item.disabled &&
      item.usedDevices < item.maxDevices && (!item.expiresAt || Date.parse(item.expiresAt) > Date.now()));
    if (!invite) throw new Error("未找到可用的管理员邀请码");
    return invite.code;
  }

  serverMigrationSecret() {
    if (!this.serverMigrationTokenFile) return "";
    try { return fs.readFileSync(this.serverMigrationTokenFile, "utf8").trim(); }
    catch { return ""; }
  }

  verifyServerMigrationToken(headerValue) {
    const expected = this.serverMigrationSecret();
    const candidate = String(headerValue || "").trim();
    if (!expected || !candidate) return false;
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(candidate, "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  issueServerMigrationInvite(userId, label = "服务器迁移激活") {
    const uid = String(userId || "").trim();
    if (!ID.test(uid)) throw new Error("用户编号无效");
    const store = this.read();
    if (!store.admin) throw new Error("目标服务器尚未初始化");
    const exists = store.devices.some((d) => d.userId === uid) || store.invites.some((i) => i.userId === uid);
    if (!exists) throw new Error("目标服务器未找到对应账号");
    const invite = {
      id: crypto.randomUUID(),
      code: randomToken(),
      label: String(label || "服务器迁移激活").slice(0, 48),
      userId: uid,
      admin: true,
      maxDevices: 1,
      usedDevices: 0,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      disabled: false,
      createdAt: now(),
    };
    store.invites.push(invite);
    this.write(store);
    return { code: invite.code, expiresAt: invite.expiresAt };
  }

  handle(req, res, url, principal, legacyAuthorized = false) {
    if (req.method === "POST" && url.pathname === "/auth/server-migration-issue") {
      if (!this.verifyServerMigrationToken(req.headers["x-witt-migration-token"])) {
        this.sendJson(res, 403, { error: "迁移鉴权失败" });
        return true;
      }
      this.readJsonBody(req, 8 * 1024, (error, body) => {
        try {
          if (error) throw error;
          const issued = this.issueServerMigrationInvite(body?.userId, body?.label);
          this.sendJson(res, 201, issued, { "Cache-Control": "no-store" });
        } catch (err) {
          this.sendJson(res, 400, { error: err.message || "无法签发迁移凭证" });
        }
      });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/auth/server-migration-code") {
      if (!principal?.userId) {
        this.sendJson(res, 401, { error: "请先登录 Witt" });
        return true;
      }
      if (!this.serverMigrationTargetUrl) {
        this.sendJson(res, 404, { error: "当前服务器未配置迁移目标" });
        return true;
      }
      const secret = this.serverMigrationSecret();
      if (!secret) {
        this.sendJson(res, 503, { error: "服务器迁移密钥未就绪" });
        return true;
      }
      const targetBase = this.serverMigrationTargetUrl;
      fetch(`${targetBase}/vault-api/auth/server-migration-issue`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "X-Witt-Migration-Token": secret,
        },
        body: JSON.stringify({
          userId: principal.userId,
          label: principal.label ? `迁移 · ${principal.label}` : "服务器迁移激活",
        }),
      }).then(async (resp) => {
        const text = await resp.text();
        let data = {};
        try { data = text ? JSON.parse(text) : {}; } catch {}
        if (!resp.ok || !data.code) {
          throw new Error(data.error || `新服务器签发失败（${resp.status}）`);
        }
        this.sendJson(res, 200, {
          targetUrl: `${targetBase}/vault/index.html`,
          code: data.code,
          expiresAt: data.expiresAt,
        }, { "Cache-Control": "no-store" });
      }).catch((err) => {
        this.sendJson(res, 502, { error: err.message || "连接新服务器失败，请稍后重试" });
      });
      return true;
    }
    if (req.method === "GET" && url.pathname === "/auth/status") {
      let migrationOffer = null;
      // Existing native clients can only fetch this established endpoint.
      // Offers are never notifications and are shown only by the legacy, private UI.
      if (this.migrationsEnabled() && principal && !principal.admin && this.migrationStatus(principal.deviceId)?.role !== "target" &&
          req.headers["x-witt-client"] !== "browser") {
        try { migrationOffer = this.issueMigration(principal); } catch { /* Rate limited or unavailable. */ }
      }
      const syncedDeviceCount = principal?.userId ? this.myDevices(principal).length : 0;
      this.sendJson(res, 200, { initialized: this.initialized(), authenticated: Boolean(principal), principal: principal || null,
        syncedDeviceCount,
        migrationSupported: this.migrationsEnabled(), migrationOffer, migration: this.migrationsEnabled() ? this.migrationStatus(principal?.deviceId) : null,
        serverMigration: this.serverMigrationTargetUrl ? { targetUrl: `${this.serverMigrationTargetUrl}/vault/index.html` } : null,
        bootstrapEligible: this.bootstrapEligible(legacyAuthorized) }, { "Cache-Control": "no-store" }); return true;
    }
    if ((req.method === "GET" || req.method === "POST") && (url.pathname === "/auth/pair-code" ||
        (url.pathname === "/chat/projects" && url.searchParams?.get("view") === "pair-code"))) {
      if (!principal?.userId) { this.sendJson(res, 401, { error: "请先登录 Witt" }); return true; }
      if (req.method === "GET") {
        try {
          const pair = this.getOrCreatePairCode(principal, { rotate: false });
          this.sendJson(res, 200, { pair }, { "Cache-Control": "no-store" });
        } catch (err) {
          this.sendJson(res, 400, { error: err.message || "无法读取固定同步码" });
        }
        return true;
      }
      this.readJsonBody(req, 8 * 1024, (error, body) => {
        try {
          if (error) throw error;
          const pair = this.getOrCreatePairCode(principal, {
            rotate: Boolean(body?.rotate),
            label: body?.label || "",
          });
          this.sendJson(res, body?.rotate ? 201 : 200, { pair }, { "Cache-Control": "no-store" });
        } catch (err) {
          this.sendJson(res, 400, { error: err.message || "无法生成固定同步码" });
        }
      });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/auth/pair-join") {
      if (!principal?.userId) { this.sendJson(res, 401, { error: "请先登录当前设备" }); return true; }
      this.readJsonBody(req, 8 * 1024, (error, body) => {
        try {
          if (error) throw error;
          const result = this.joinWithPairCode(principal, body || {});
          const browser = req.headers["x-witt-client"] === "browser";
          const headers = { "Cache-Control": "no-store" };
          if (browser && result.token) {
            headers["Set-Cookie"] = `witt_session=${encodeURIComponent(result.token)}; Path=/vault-api/; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict`;
          }
          this.sendJson(res, 200, {
            alreadySameAccount: Boolean(result.alreadySameAccount),
            ...(!browser && result.token ? { token: result.token } : {}),
            principal: result.device ? this.publicDevice(result.device) : null,
            merged: result.merged || null,
          }, headers);
        } catch (err) {
          this.sendJson(res, 400, { error: err.message || "多端绑定失败" });
        }
      });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/auth/logout") {
      const browser = req.headers["x-witt-client"] === "browser";
      const headers = { "Cache-Control": "no-store" };
      if (browser) {
        headers["Set-Cookie"] = "witt_session=; Path=/vault-api/; Max-Age=0; HttpOnly; Secure; SameSite=Strict";
      }
      if (principal?.deviceId) {
        try { this.logoutDevice(principal); } catch {}
      }
      this.sendJson(res, 200, { ok: true }, headers);
      return true;
    }
    if (req.method === "GET" && (url.pathname === "/auth/my-devices" ||
        (url.pathname === "/chat/projects" && url.searchParams?.get("view") === "my-devices"))) {
      if (!principal?.userId) { this.sendJson(res, 401, { error: "请先登录 Witt" }); return true; }
      this.sendJson(res, 200, {
        userId: principal.userId,
        currentDeviceId: principal.deviceId || null,
        devices: this.myDevices(principal),
      }, { "Cache-Control": "no-store" });
      return true;
    }
    const myDisableMatch = url.pathname.match(/^\/auth\/my-devices\/([a-f0-9-]{36})\/disable$/);
    const nativeMyDisable = url.pathname === "/chat/projects" && url.searchParams?.get("view") === "my-device-disable";
    if (req.method === "POST" && (myDisableMatch || nativeMyDisable)) {
      if (!principal?.userId) { this.sendJson(res, 401, { error: "请先登录 Witt" }); return true; }
      const id = myDisableMatch?.[1] || url.searchParams.get("deviceId");
      try {
        const device = this.disableMyDevice(principal, id);
        if (!device) { this.sendJson(res, 404, { error: "设备不存在或不属于当前账号" }); return true; }
        this.sendJson(res, 200, { device }, { "Cache-Control": "no-store" });
      } catch (err) {
        this.sendJson(res, 400, { error: err.message || "无法下线该设备" });
      }
      return true;
    }
    const myNoteMatch = url.pathname.match(/^\/auth\/my-devices\/([a-f0-9-]{36})\/note$/);
    const nativeMyNote = url.pathname === "/chat/projects" && url.searchParams?.get("view") === "my-device-note";
    if (req.method === "PATCH" && (myNoteMatch || nativeMyNote)) {
      if (!principal?.userId) { this.sendJson(res, 401, { error: "请先登录 Witt" }); return true; }
      const id = myNoteMatch?.[1] || url.searchParams.get("deviceId");
      this.readJsonBody(req, 8 * 1024, (error, body) => {
        try {
          if (error) throw error;
          const device = this.setMyDeviceNote(principal, id, body?.note);
          if (!device) { this.sendJson(res, 404, { error: "设备不存在或不属于当前账号" }); return true; }
          this.sendJson(res, 200, { device }, { "Cache-Control": "no-store" });
        } catch (err) {
          this.sendJson(res, 400, { error: err.message || "备注保存失败" });
        }
      });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/auth/activate") {
      this.readJsonBody(req, 8 * 1024, (error, body) => {
        try {
          if (error) throw error;
          const result = this.activate(body);
          const browser = req.headers["x-witt-client"] === "browser";
          const headers = browser ? {
            "Set-Cookie": `witt_session=${encodeURIComponent(result.token)}; Path=/vault-api/; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict`,
          } : {};
          this.sendJson(res, 201, {
            ...(!browser ? { token: result.token } : {}),
            principal: this.publicDevice(result.device),
            ...(result.migration ? { migration: result.migration } : {}),
          }, headers);
        }
        catch (err) { this.sendJson(res, 400, { error: err.message || "无法激活设备" }); }
      }); return true;
    }
    if (req.method === "POST" && url.pathname === "/auth/bootstrap-invite") {
      try { this.sendJson(res, 200, { inviteCode: this.bootstrapInvite(legacyAuthorized) }); }
      catch (err) { this.sendJson(res, 403, { error: err.message || "本机初始化不可用" }); }
      return true;
    }
    const noteMatch = url.pathname.match(/^\/admin\/devices\/([a-f0-9-]{36})\/note$/);
    // Existing Android clients allow workspaceRequest only for established chat
    // paths. Keep this narrow alias until they support the canonical admin route.
    const nativeNote = url.pathname === "/chat/projects" && url.searchParams?.get("view") === "device-note";
    if (noteMatch || nativeNote) {
      if (!principal?.admin) { this.sendJson(res, principal ? 403 : 401, { error: "只有管理员可以修改设备备注" }); return true; }
      if (req.method !== "PATCH") { this.sendJson(res, 405, { error: "请求方式不支持" }); return true; }
      const id = noteMatch?.[1] || url.searchParams.get("deviceId");
      this.readJsonBody(req, 8 * 1024, (error, body) => {
        try {
          if (error) throw error;
          const device = this.setDeviceNote(id, body?.note);
          if (!device) { this.sendJson(res, 404, { error: "设备不存在" }); return; }
          this.sendJson(res, 200, { device });
        } catch (err) { this.sendJson(res, 400, { error: err.message || "备注保存失败" }); }
      });
      return true;
    }
    const restoreMatch = url.pathname.match(/^\/admin\/devices\/([a-f0-9-]{36})\/restore$/);
    const nativeRestore = url.pathname === "/chat/projects" && url.searchParams?.get("view") === "device-restore";
    const canRestore = device => device.disabled && (device.disableReason === "stopped" ||
      (!device.disableReason && !device.loggedOutAt));
    if (restoreMatch || nativeRestore) {
      if (!principal?.admin) { this.sendJson(res, principal ? 403 : 401, { error: "需要管理员权限" }); return true; }
      if (req.method !== "POST") { this.sendJson(res, 405, { error: "请使用 POST" }); return true; }
      const id = restoreMatch?.[1] || url.searchParams.get("deviceId");
      const store = this.read();
      const device = store.devices.find(item => item.id === id);
      if (!device) { this.sendJson(res, 404, { error: "设备不存在" }); return true; }
      if (!canRestore(device)) { this.sendJson(res, 409, { error: "该设备当前不可恢复" }); return true; }
      device.disabled = false;
      device.disabledAt = null;
      delete device.disableReason;
      this.write(store);
      this.sendJson(res, 200, { device: this.publicDevice(device) });
      return true;
    }
    if (!principal?.admin) return false;
    if (req.method === "GET" && url.pathname === "/admin/invites") { this.sendJson(res, 200, { invites: this.read().invites.map((item) => this.publicInvite(item)) }); return true; }
    if (req.method === "GET" && url.pathname === "/admin/devices") {
      this.sendJson(res, 200, {
        devices: this.read().devices.filter((item) => !item.disabled || canRestore(item)).map((item) => ({
          ...this.publicDevice(item),
          sameAccount: item.userId === principal.userId,
          isCurrent: item.id === principal.deviceId,
        })),
      });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/admin/invites") {
      if (!this.canIssueInvite(principal.userId)) { this.sendJson(res, 403, { error: "此账号没有邀请用户的权限" }); return true; }
      this.readJsonBody(req, 8 * 1024, (error, body) => { try { if (error) throw error; if (String(body?.label || "").startsWith("WITT-RECOVERY:")) {
          const parts = body.label.split(":");
          if (parts.length !== 3 || parts[2] !== "ownership-verified") throw new Error("恢复请求无效");
          const offer = this.issueMigration(principal, parts[1], parts[2]);
          this.sendJson(res, 201, { migrationRecovery: true, invite: { ...offer, label: "原账号迁移凭证" } }, { "Cache-Control": "no-store" });
        } else this.sendJson(res, 201, { invite: this.createInvite(body) }); } catch (err) { this.sendJson(res, 400, { error: err.message }); } }); return true;
    }
    const deviceMatch = url.pathname.match(/^\/admin\/devices\/([a-f0-9-]{36})\/disable$/);
    if (req.method === "POST" && deviceMatch) {
      const store = this.read(); const device = store.devices.find((item) => item.id === deviceMatch[1]);
      if (!device) { this.sendJson(res, 404, { error: "设备不存在" }); return true; }
      if (!device.disabled) device.disableReason = "stopped";
      device.disabled = true; device.disabledAt = now(); this.write(store); this.sendJson(res, 200, { device: this.publicDevice(device) }); return true;
    }
    const policyMatch = url.pathname.match(/^\/admin\/users\/([a-f0-9-]{36})\/policy$/);
    if (req.method === "POST" && policyMatch) {
      this.readJsonBody(req, 8 * 1024, (error, body) => {
        try {
          if (error) throw error;
          const policy = this.setUserPolicy(policyMatch[1], body);
          this.sendJson(res, 200, { userId: policyMatch[1], policy });
        } catch (err) {
          this.sendJson(res, 400, { error: err.message || "无法更新用户权限" });
        }
      });
      return true;
    }
    return false;
  }
}

module.exports = { AuthService };
