"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync, backup } = require("node:sqlite");

const sourceRoot = path.resolve(process.env.DROP_VAULT_ROOT || "/data/drop-vault");
const backupRoot = path.resolve(process.env.DROP_VAULT_BACKUP_ROOT ||
  path.join(sourceRoot, "backups", "snapshots"));
const backupRetention = Math.max(1,
  Number.parseInt(process.env.WITT_BACKUP_RETENTION || "3", 10) || 3);
const minFreeGb = Math.max(2,
  Number.parseInt(process.env.WITT_BACKUP_MIN_FREE_GB || "15", 10) || 15);
const MIN_FREE_BYTES = minFreeGb * 1024 * 1024 * 1024;
const SNAPSHOT_DIR_RE = /^\d{8}T\d{6}Z$/;
const EXCLUDED_VIDEO_EXT = /\.(mp4|mov|mkv|webm|avi|m4v|ts|flv|wmv|mpg|mpeg|ogv)$/i;

function digest(file) {
  const hash = crypto.createHash("sha256");
  const descriptor = fs.openSync(file, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let count;
    while ((count = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, count));
    }
  } finally { fs.closeSync(descriptor); }
  return hash.digest("hex");
}

function walk(directory, output = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (absolute === path.join(sourceRoot, "backups")) continue;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) walk(absolute, output);
    else if (entry.isFile() && !/-(wal|shm)$/.test(entry.name) && !EXCLUDED_VIDEO_EXT.test(entry.name)) {
      output.push(absolute);
    }
  }
  return output;
}

function getFreeBytes(targetDir) {
  try {
    const st = fs.statfsSync(targetDir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

function pruneBackups() {
  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const entries = fs.readdirSync(backupRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && SNAPSHOT_DIR_RE.test(entry.name))
    .map((entry) => path.join(backupRoot, entry.name));

  // Remove stale incomplete timestamp snapshots older than 2 hours
  const staleCutoffMs = Date.now() - 2 * 60 * 60 * 1000;
  let removedIncomplete = 0;
  const snapshots = [];
  for (const directory of entries) {
    if (fs.existsSync(path.join(directory, "COMPLETE"))) {
      snapshots.push(directory);
    } else {
      try {
        const mtimeMs = fs.statSync(directory).mtimeMs;
        if (mtimeMs < staleCutoffMs) {
          fs.rmSync(directory, { recursive: true, force: true });
          removedIncomplete += 1;
        }
      } catch {}
    }
  }

  snapshots.sort((left, right) => path.basename(right).localeCompare(path.basename(left)));
  const expired = snapshots.slice(backupRetention);
  for (const directory of expired) fs.rmSync(directory, { recursive: true, force: true });
  process.stdout.write(
    `retained ${Math.min(snapshots.length, backupRetention)} snapshots, removed ${expired.length} expired, ${removedIncomplete} incomplete\n`
  );
}

async function createBackup() {
  pruneBackups();
  const freeBytes = getFreeBytes(backupRoot);
  if (freeBytes < MIN_FREE_BYTES) {
    const freeGb = (freeBytes / (1024 * 1024 * 1024)).toFixed(2);
    throw new Error(`insufficient free disk space for backup: ${freeGb} GiB available (< ${minFreeGb} GiB required)`);
  }
  const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const destination = path.join(backupRoot, timestamp);
  const payloadRoot = path.join(destination, "data");
  fs.mkdirSync(payloadRoot, { recursive: true, mode: 0o700 });
  const manifest = { version: 1, createdAt: new Date().toISOString(), sourceRoot, files: [] };

  for (const source of walk(sourceRoot)) {
    const relative = path.relative(sourceRoot, source);
    const target = path.join(payloadRoot, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (source.endsWith(".sqlite")) {
      const database = new DatabaseSync(source, { readOnly: true });
      await backup(database, target);
      database.close();
      fs.chmodSync(target, 0o600);
    } else {
      fs.copyFileSync(source, target, fs.constants.COPYFILE_FICLONE);
    }
    const stat = fs.statSync(target);
    manifest.files.push({ path: relative, size: stat.size, sha256: digest(target) });
  }
  fs.writeFileSync(path.join(destination, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(destination, "COMPLETE"), `${manifest.createdAt}\n`, { mode: 0o600 });
  process.stdout.write(`${destination}\n`);
  pruneBackups();
}

function verifyBackup(directory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
  for (const entry of manifest.files) {
    const file = path.join(directory, "data", entry.path);
    const stat = fs.statSync(file);
    if (stat.size !== entry.size || digest(file) !== entry.sha256) {
      throw new Error(`backup verification failed: ${entry.path}`);
    }
  }
  process.stdout.write(`verified ${manifest.files.length} files\n`);
}

if (process.argv[2] === "verify") verifyBackup(path.resolve(process.argv[3] || ""));
else if (process.argv[2] === "prune") pruneBackups();
else createBackup().catch((error) => { console.error(error.message); process.exitCode = 1; });
