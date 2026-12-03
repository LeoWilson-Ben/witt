"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const DEFAULT_ENV_FILE = process.env.WITT_REMOTE_DEV_ENV || "/etc/witt/rd-remote-dev.env";
const DEFAULT_KIT_ZIP =
  process.env.WITT_REMOTE_DEV_KIT_ZIP ||
  "/var/lib/witt/runtime/users/5c29bb2e-5000-4edf-a900-94c6b5772276/files/RemoteDev-Standalone-Preconfigured-v4.zip";

function normalizePeerId(raw) {
  return String(raw || "").replace(/\s+/g, "").replace(/[^A-Za-z0-9._-]/g, "");
}

function sanitizeAlias(raw, fallbackId) {
  const cleaned = String(raw || "").trim().replace(/[^A-Za-z0-9._-]/g, "-");
  return cleaned || `win-${fallbackId}`;
}

function loadRemoteDevEnv(envPath = DEFAULT_ENV_FILE) {
  const out = {
    FRP_HOST: process.env.WITT_FRP_HOST || "47.100.76.46",
    FRP_PORT: process.env.WITT_FRP_PORT || "7000",
    HELPER_PORT: process.env.WITT_HELPER_PORT || "8088",
    HELPER_API_TOKEN: process.env.WITT_HELPER_API_TOKEN || "",
  };
  try {
    if (fs.existsSync(envPath)) {
      const text = fs.readFileSync(envPath, "utf8");
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#") || !line.includes("=")) continue;
        const idx = line.indexOf("=");
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if (k) out[k] = v;
      }
    }
  } catch (e) {
    console.warn("[remote-ssh] failed to load env file:", e.message);
  }
  return out;
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest();
}

function decryptE2EEPayload(envelope, secret) {
  if (!envelope || typeof envelope !== "object") {
    throw new Error("INVALID_PAYLOAD");
  }
  if (envelope.e2ee !== "sha256-ctr-v1") {
    return envelope;
  }
  const key = sha256(Buffer.from(String(secret), "utf8"));
  const nonce = Buffer.from(String(envelope.nonce || ""), "base64");
  const ct = Buffer.from(String(envelope.ct || ""), "base64");
  const expectedMac = sha256(
    Buffer.concat([Buffer.from("rd-e2ee-mac-v1", "utf8"), key, nonce, ct])
  ).toString("base64");
  if (expectedMac !== String(envelope.mac || "")) {
    throw new Error("E2EE_MAC_MISMATCH");
  }

  const plain = Buffer.alloc(ct.length);
  let counter = 0;
  let pos = 0;
  while (pos < ct.length) {
    const ctr = Buffer.alloc(4);
    ctr.writeUInt32BE(counter, 0);
    const ks = sha256(Buffer.concat([key, nonce, ctr]));
    for (let i = 0; i < 32 && pos < ct.length; i += 1, pos += 1) {
      plain[pos] = ct[pos] ^ ks[i];
    }
    counter += 1;
  }
  return JSON.parse(plain.toString("utf8"));
}

function formatFullSshCommand(entry) {
  const quotedKey = entry.keyPath.includes(" ") ? `"${entry.keyPath}"` : entry.keyPath;
  return `ssh -i ${quotedKey} -p ${entry.port} -o BatchMode=yes -o StrictHostKeyChecking=accept-new ${entry.username}@${entry.host}`;
}

function createSshController({
  dataDir,
  sshDir = path.join(os.homedir(), ".ssh"),
  envFile = DEFAULT_ENV_FILE,
  kitZipPath = DEFAULT_KIT_ZIP,
} = {}) {
  const storeDir = dataDir || "/var/lib/witt/remote-assist";
  const peersFile = path.join(storeDir, "ssh-peers.json");
  const keysDir = path.join(sshDir, "codex_keys");

  function helperConfig() {
    const cfg = loadRemoteDevEnv(envFile);
    const baseUrl = `http://${cfg.FRP_HOST}:${cfg.HELPER_PORT}`;
    if (!cfg.HELPER_API_TOKEN) {
      const err = new Error("未配置阿里云配对服务 Token (/etc/witt/rd-remote-dev.env)");
      err.code = "HELPER_NOT_CONFIGURED";
      throw err;
    }
    return { baseUrl, token: cfg.HELPER_API_TOKEN, frpHost: cfg.FRP_HOST };
  }

  function loadPeersMap() {
    try {
      if (!fs.existsSync(peersFile)) return {};
      const parsed = JSON.parse(fs.readFileSync(peersFile, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function savePeersMap(map) {
    fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    const tmp = `${peersFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, peersFile);
  }

  function decoratePeer(entry) {
    return {
      peerId: entry.peerId,
      alias: entry.alias,
      host: entry.host,
      port: entry.port,
      username: entry.username,
      keyPath: entry.keyPath,
      updatedAt: entry.updatedAt,
      fullSshCommand: formatFullSshCommand(entry),
      shortSshCommand: `ssh ${entry.alias}`,
    };
  }

  function listPeers() {
    const map = loadPeersMap();
    return Object.values(map)
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
      .map(decoratePeer);
  }

  function upsertSshConfig(entry) {
    fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    const cfgPath = path.join(sshDir, "config");
    let content = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : "";
    const begin = `# BEGIN WITT-SSH:${entry.peerId}`;
    const end = `# END WITT-SSH:${entry.peerId}`;
    const block = [
      begin,
      `Host ${entry.alias}`,
      `    HostName ${entry.host}`,
      `    Port ${entry.port}`,
      `    User ${entry.username}`,
      `    IdentityFile ${entry.keyPath}`,
      "    BatchMode yes",
      "    ConnectTimeout 10",
      "    StrictHostKeyChecking accept-new",
      "    ServerAliveInterval 30",
      "    ServerAliveCountMax 3",
      "    ControlMaster auto",
      "    ControlPath ~/.ssh/cm-%r@%h:%p",
      "    ControlPersist 15m",
      end,
    ].join("\n");

    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`${esc(begin)}[\\s\\S]*?${esc(end)}`, "m");
    if (re.test(content)) {
      content = content.replace(re, block);
    } else {
      if (content.length && !content.endsWith("\n")) content += "\n";
      content += `\n${block}\n`;
    }
    fs.writeFileSync(cfgPath, content, { mode: 0o600 });
  }

  function removeFromSshConfig(peerId) {
    const cfgPath = path.join(sshDir, "config");
    if (!fs.existsSync(cfgPath)) return;
    const content = fs.readFileSync(cfgPath, "utf8");
    const begin = `# BEGIN WITT-SSH:${peerId}`;
    const end = `# END WITT-SSH:${peerId}`;
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\n?${esc(begin)}[\\s\\S]*?${esc(end)}\\n?`, "m");
    fs.writeFileSync(cfgPath, content.replace(re, "\n"), { mode: 0o600 });
  }

  function importPayload(payload) {
    if (!payload || typeof payload !== "object") {
      throw Object.assign(new Error("无效的密钥数据"), { code: "INVALID_PAYLOAD" });
    }
    const peerId = normalizePeerId(payload.peerId || payload.alias || `peer-${Date.now()}`);
    if (!peerId) throw Object.assign(new Error("缺少设备标识"), { code: "INVALID_PAYLOAD" });
    const alias = sanitizeAlias(payload.alias, peerId);
    const host = String(payload.host || loadRemoteDevEnv(envFile).FRP_HOST || "47.100.76.46").trim();
    const port = Number(payload.port) || 22222;
    const username = String(payload.username || "Administrator").trim();
    const rawKey = String(payload.privateKey || "").replace(/\r\n/g, "\n").trimEnd();
    if (!rawKey.includes("PRIVATE KEY")) {
      throw Object.assign(new Error("私钥格式无效"), { code: "INVALID_PRIVATE_KEY" });
    }

    fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
    const keyPath = path.join(keysDir, `${peerId}_ed25519`);
    fs.writeFileSync(keyPath, `${rawKey}\n`, { mode: 0o600 });
    fs.chmodSync(keyPath, 0o600);

    const entry = {
      peerId,
      alias,
      host,
      port,
      username,
      keyPath,
      updatedAt: new Date().toISOString(),
    };
    upsertSshConfig(entry);
    const map = loadPeersMap();
    map[peerId] = entry;
    savePeersMap(map);
    return decoratePeer(entry);
  }

  function importBundle(bundleBase64) {
    const raw = String(bundleBase64 || "").trim();
    if (!raw) throw Object.assign(new Error("请粘贴 Base64 密钥包"), { code: "INVALID_BUNDLE" });
    let payload;
    try {
      payload = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
    } catch {
      throw Object.assign(new Error("密钥包解码失败，请检查内容是否完整"), { code: "INVALID_BUNDLE" });
    }
    return importPayload(payload);
  }

  async function createPairCode() {
    const { baseUrl, token } = helperConfig();
    const resp = await fetch(`${baseUrl}/api/pair/create`, {
      method: "POST",
      headers: { "X-Api-Token": token },
      signal: AbortSignal.timeout(12000),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.code) {
      throw new Error(`申请接收码失败 (${resp.status}): ${data.error || "unknown"}`);
    }
    return { code: String(data.code), expiresIn: Number(data.expires_in) || 300 };
  }

  async function pollPairCode(code) {
    const cleanCode = String(code || "").trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      throw Object.assign(new Error("无效的 6 位接收码"), { code: "INVALID_CODE" });
    }
    const { baseUrl, token } = helperConfig();
    const resp = await fetch(`${baseUrl}/api/pair/poll?code=${encodeURIComponent(cleanCode)}`, {
      method: "GET",
      headers: { "X-Api-Token": token },
      signal: AbortSignal.timeout(12000),
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 404 || data.status === "expired_or_invalid") {
      return { status: "expired" };
    }
    if (data.status === "ready" && data.payload) {
      const decrypted = decryptE2EEPayload(data.payload, `${token}:${cleanCode}`);
      const peer = importPayload(decrypted);
      return { status: "ready", peer };
    }
    return { status: "waiting", expiresIn: Number(data.expires_in) || 0 };
  }

  function removePeer(rawPeerId) {
    const peerId = normalizePeerId(rawPeerId);
    const map = loadPeersMap();
    const existing = map[peerId];
    if (!existing) {
      throw Object.assign(new Error("设备不存在"), { code: "NOT_FOUND" });
    }
    delete map[peerId];
    savePeersMap(map);
    try {
      if (existing.keyPath && fs.existsSync(existing.keyPath)) fs.unlinkSync(existing.keyPath);
    } catch {}
    removeFromSshConfig(peerId);
    return { ok: true, peerId };
  }

  function testPeer(rawPeerId) {
    const peerId = normalizePeerId(rawPeerId);
    const map = loadPeersMap();
    const entry = map[peerId];
    if (!entry) {
      return Promise.reject(Object.assign(new Error("设备不存在"), { code: "NOT_FOUND" }));
    }
    const args = [
      "-i",
      entry.keyPath,
      "-p",
      String(entry.port),
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=8",
      "-o",
      "StrictHostKeyChecking=accept-new",
      `${entry.username}@${entry.host}`,
      'Write-Output "SSH_OK_PWSH_$($PSVersionTable.PSVersion)"',
    ];
    return new Promise((resolve) => {
      execFile("ssh", args, { timeout: 12000 }, (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, output: String(stdout || "").trim() || "连接成功" });
        } else {
          resolve({
            ok: false,
            output: String(stderr || stdout || err.message || "连接失败").trim(),
          });
        }
      });
    });
  }

  function getAgentKitPath() {
    if (kitZipPath && fs.existsSync(kitZipPath)) return kitZipPath;
    return null;
  }

  return {
    listPeers,
    createPairCode,
    pollPairCode,
    importBundle,
    importPayload,
    removePeer,
    testPeer,
    getAgentKitPath,
    decryptE2EEPayload,
  };
}

module.exports = { createSshController, decryptE2EEPayload };
