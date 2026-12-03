"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { AppServerClient } = require("./app-server-client");

class CodexAccountService {
  constructor(options) {
    this.codexBin = options.codexBin;
    this.profiles = options.profiles;
    this.sendJson = options.sendJson;
    this.accountsRoot = options.accountsRoot || "/var/lib/witt/.codex-accounts";
    this.workDir = options.workDir || Object.values(this.profiles)[0]?.workDir || "/var/lib/witt";
    this.onProfilesChanged = typeof options.onProfilesChanged === "function" ? options.onProfilesChanged : null;
    this.logins = new Map();
    for (const profile of Object.values(this.profiles)) {
      fs.mkdirSync(profile.codexHome, { recursive: true, mode: 0o700 });
    }
  }

  profile(id) {
    return this.profiles[String(id || "")] || null;
  }

  client(profile) {
    return new AppServerClient({
      codexBin: this.codexBin,
      cwd: profile.workDir,
      home: "/home/ubuntu",
      codexHome: profile.codexHome,
    });
  }

  publicAccount(profile, result) {
    const account = result?.account || null;
    return {
      id: profile.id,
      label: profile.label,
      workDir: profile.workDir,
      authenticated: Boolean(account),
      deletable: profile.id !== "default",
      account: account ? {
        type: String(account.type || ""),
        email: account.email ? String(account.email) : "",
        planType: account.planType ? String(account.planType) : "",
      } : null,
      loginPending: this.logins.has(profile.id),
    };
  }

  allocateProfile() {
    const existingCount = Object.keys(this.profiles).length;
    if (existingCount >= 20) {
      throw new Error("最多同时连接 20 个 GPT 账号，请先删除不再使用的账号");
    }
    fs.mkdirSync(this.accountsRoot, { recursive: true, mode: 0o700 });
    let index = 2;
    while (
      this.profiles[`gpt-${index}`] ||
      fs.existsSync(path.join(this.accountsRoot, `gpt-${index}`))
    ) {
      index += 1;
    }
    const id = `gpt-${index}`;
    const label = `GPT 账号 ${index}`;
    const codexHome = path.join(this.accountsRoot, id);
    fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(codexHome, "witt-profile.json"),
      `${JSON.stringify({ id, label, createdAt: new Date().toISOString() }, null, 2)}\n`,
      { mode: 0o600 },
    );
    const profile = { id, label, codexHome, workDir: this.workDir, dynamic: true };
    this.profiles[id] = profile;
    if (this.onProfilesChanged) this.onProfilesChanged({ added: profile });
    return profile;
  }

  async createAndStartLogin(res) {
    let profile;
    try {
      profile = this.allocateProfile();
    } catch (error) {
      this.sendJson(res, 400, { error: error.message || "无法创建新账号" });
      return;
    }
    await this.startLogin(res, profile.id);
  }

  cleanupEmptyDynamicProfile(profileId) {
    const profile = this.profile(profileId);
    if (!profile?.dynamic) return;
    if (fs.existsSync(path.join(profile.codexHome, "auth.json"))) return;
    delete this.profiles[profileId];
    try { fs.rmSync(profile.codexHome, { recursive: true, force: true }); } catch {}
    if (this.onProfilesChanged) this.onProfilesChanged({ removed: profileId });
  }

  async deleteAccount(res, profileId) {
    const id = String(profileId || "");
    if (!id || id === "default") {
      this.sendJson(res, 400, { error: "默认主账号不可删除" });
      return;
    }
    const profile = this.profile(id);
    if (!profile) {
      this.sendJson(res, 404, { error: "Codex 账号配置不存在" });
      return;
    }
    const login = this.logins.get(id);
    if (login) {
      try { await login.client.request("account/login/cancel", { loginId: login.loginId }); } catch {}
      login.client.close();
      this.logins.delete(id);
    }
    const resolvedRoot = path.resolve(this.accountsRoot);
    const resolvedHome = path.resolve(profile.codexHome || "");
    try {
      if (resolvedHome.startsWith(`${resolvedRoot}${path.sep}`)) {
        fs.rmSync(resolvedHome, { recursive: true, force: true });
      } else if (profile.codexHome) {
        fs.rmSync(path.join(profile.codexHome, "auth.json"), { force: true });
      }
    } catch (error) {
      this.sendJson(res, 500, { error: `删除账号凭据失败：${String(error.message || error).slice(0, 120)}` });
      return;
    }
    delete this.profiles[id];
    if (this.onProfilesChanged) this.onProfilesChanged({ removed: id });
    this.sendJson(res, 200, { ok: true, deleted: id });
  }

  async readProfile(profile) {
    const client = this.client(profile);
    try {
      await client.start();
      const result = await client.request("account/read", { refreshToken: false });
      return this.publicAccount(profile, result);
    } finally {
      client.close();
    }
  }

  async list(res, allowedProfileIds = null, extraAccounts = []) {
    try {
      const accounts = [];
      const allowed = Array.isArray(allowedProfileIds) ? new Set(allowedProfileIds) : null;
      for (const profile of Object.values(this.profiles)
        .filter((item) => !allowed || allowed.has(item.id))) {
        try {
          accounts.push(await this.readProfile(profile));
        } catch (error) {
          const authRequired = /unauthori[sz]ed|\b401\b|token.*expired|invalid.*refresh/i.test(String(error.message || ""));
          accounts.push({ ...this.publicAccount(profile, null),
            authenticationRequired: authRequired,
            readError: authRequired ? "该账号授权已失效，请重新登录" : "该账号暂时无法读取，请稍后重试",
          });
        }
      }
      this.sendJson(res, 200, { accounts: [...accounts, ...extraAccounts] });
    } catch (error) {
      this.sendJson(res, 502, {
        error: `暂时无法读取 Codex 账号：${String(error.message || error).slice(0, 160)}`,
      });
    }
  }

  async startLogin(res, profileId) {
    const profile = this.profile(profileId);
    if (!profile || profile.id === "default") {
      this.sendJson(res, 404, { error: "Codex 账号配置不存在" });
      return;
    }
    const previous = this.logins.get(profile.id);
    if (previous) {
      this.sendJson(res, 200, previous.publicResult);
      return;
    }
    const client = this.client(profile);
    try {
      await client.start();
      const result = await client.request("account/login/start", {
        type: "chatgptDeviceCode",
      });
      const publicResult = {
        profile: profile.id,
        label: profile.label,
        loginId: String(result.loginId || ""),
        verificationUrl: String(result.verificationUrl || ""),
        userCode: String(result.userCode || ""),
      };
      const login = { client, loginId: publicResult.loginId, publicResult, completed: false };
      this.logins.set(profile.id, login);
      client.on("notification", (method, params) => {
        if (method !== "account/login/completed" ||
            String(params?.loginId || "") !== login.loginId) return;
        login.completed = true;
        login.success = Boolean(params?.success);
        login.error = params?.error ? String(params.error) : "";
      });
      client.on("closed", () => {
        if (this.logins.get(profile.id) === login && !login.completed) {
          login.completed = true;
          login.success = false;
          login.error = "Codex 登录连接已关闭";
        }
      });
      this.sendJson(res, 200, publicResult);
    } catch (error) {
      client.close();
      this.cleanupEmptyDynamicProfile(profile.id);
      this.sendJson(res, 502, {
        error: `无法启动子账号登录：${String(error.message || error).slice(0, 160)}`,
      });
    }
  }

  async loginStatus(res, profileId) {
    const profile = this.profile(profileId);
    if (!profile) {
      this.sendJson(res, 404, { error: "Codex 账号配置不存在" });
      return;
    }
    const login = this.logins.get(profile.id);
    if (login?.completed) {
      login.client.close();
      this.logins.delete(profile.id);
      if (!login.success) {
        this.sendJson(res, 200, { status: "failed", error: login.error || "登录未完成" });
        return;
      }
      if (this.onProfilesChanged) this.onProfilesChanged({ refreshed: profile.id });
    }
    if (login && !login.completed) {
      this.sendJson(res, 200, { status: "pending" });
      return;
    }
    try {
      const account = await this.readProfile(profile);
      this.sendJson(res, 200, {
        status: account.authenticated ? "authenticated" : "signedOut",
        account,
      });
    } catch (error) {
      this.sendJson(res, 502, {
        error: `无法确认登录状态：${String(error.message || error).slice(0, 160)}`,
      });
    }
  }

  async cancelLogin(res, profileId) {
    const login = this.logins.get(profileId);
    if (!login) {
      this.cleanupEmptyDynamicProfile(profileId);
      this.sendJson(res, 200, { ok: true });
      return;
    }
    try {
      await login.client.request("account/login/cancel", { loginId: login.loginId });
    } catch {}
    login.client.close();
    this.logins.delete(profileId);
    this.cleanupEmptyDynamicProfile(profileId);
    this.sendJson(res, 200, { ok: true });
  }
}

module.exports = { CodexAccountService };
