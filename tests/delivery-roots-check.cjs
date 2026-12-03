"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChatService } = require("../backend/chat-service");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "witt-delivery-roots-test-"));

function makeService(name, serverAdministrator) {
  const base = path.join(tmpRoot, name);
  return new ChatService({
    serverAdministrator,
    chatDir: path.join(base, "chat"),
    dataDir: path.join(base, "files"),
    imageDir: path.join(base, "chat-images"),
    codexBin: "/bin/false",
    codexWorkDir: path.join(tmpRoot, "codex-work"),
    allowedModels: null,
    startWorkspace: false,
    sendJson() {},
    readJsonBody() {},
  });
}

try {
  fs.mkdirSync(path.join(tmpRoot, "codex-work"), { recursive: true });
  const apkFile = path.join(tmpRoot, "sample-2.2.34.apk");
  fs.writeFileSync(apkFile, Buffer.from("PK\x03\x04fake-apk-bytes"));

  const envFile = path.join(tmpRoot, ".env.local");
  fs.writeFileSync(envFile, "SECRET=1\n");

  const keyFile = path.join(tmpRoot, "aliyun-shanghai-accesskey.csv");
  fs.writeFileSync(keyFile, "dummy\n");

  const jksFile = path.join(tmpRoot, "release.keystore");
  fs.writeFileSync(jksFile, "dummy\n");

  const authDir = path.join(tmpRoot, "runtime", "auth");
  fs.mkdirSync(authDir, { recursive: true });
  const authStore = path.join(authDir, "store.json");
  fs.writeFileSync(authStore, "{}\n");

  const adminService = makeService("admin", true);
  const userService = makeService("user", false);

  // 1. Admin can deliver files from /tmp (and /var/lib/witt/exports when present).
  const adminResult = adminService.extractDeliveries(
    `这是安装包：\n\n[[deliver:${apkFile}]]`,
    { workDir: "" },
  );
  assert.equal(adminResult.text, "这是安装包：");
  assert.equal(adminResult.artifacts.length, 1);
  assert.equal(adminResult.artifacts[0].name, "sample-2.2.34.apk");
  assert.equal(adminResult.artifacts[0].mimeType, "application/vnd.android.package-archive");
  assert.equal(adminResult.artifacts[0].versioned, true);
  assert.ok(fs.existsSync(adminResult.artifacts[0].sourcePath));

  // 2. Backtick-wrapped [[deliver:...]] line is also accepted.
  const backtickResult = adminService.extractDeliveries(
    `请下载：\n\`[[deliver:${apkFile}]]\``,
    { workDir: "" },
  );
  assert.equal(backtickResult.text, "请下载：");
  assert.equal(backtickResult.artifacts.length, 1);

  // 3. Real /var/lib/witt/exports APK (if present on server) is accepted for admin, rejected for non-admin.
  const realExportApk = "/var/lib/witt/exports/witt-2.2.34.apk";
  if (fs.existsSync(realExportApk)) {
    const exported = adminService.deliveryArtifact(realExportApk, { workDir: "" });
    assert.ok(exported, "admin should be able to deliver /var/lib/witt/exports/witt-2.2.34.apk");
    assert.equal(exported.name, "witt-2.2.34.apk");
    assert.equal(userService.deliveryArtifact(realExportApk, { workDir: "" }), null);
  }

  // 4. Sensitive files are strictly blocked even for admin.
  assert.equal(adminService.deliveryArtifact(envFile), null);
  assert.equal(adminService.deliveryArtifact(keyFile), null);
  assert.equal(adminService.deliveryArtifact(jksFile), null);
  assert.equal(adminService.deliveryArtifact(authStore), null);
  if (fs.existsSync("/etc/passwd")) {
    assert.equal(adminService.deliveryArtifact("/etc/passwd"), null);
  }

  // 5. Non-admin cannot deliver files outside their own dataDir/projectsDir/userWorkspaceDir.
  assert.equal(userService.deliveryArtifact(apkFile), null);
  const userOwnFile = path.join(userService.userWorkspaceDir, "report.txt");
  fs.writeFileSync(userOwnFile, "ok\n");
  const userOwnResult = userService.extractDeliveries(`完成\n[[deliver:${userOwnFile}]]`);
  assert.equal(userOwnResult.artifacts.length, 1);
  assert.equal(userOwnResult.artifacts[0].name, "report.txt");

  console.log("delivery-roots-check ok");
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
