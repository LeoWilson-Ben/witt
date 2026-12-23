"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const {
  MediaArtifacts,
  parseByteRange,
  servePublicArtifactDownload,
} = require("../backend/chat/media-artifacts");

function request(port, method, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on("error", reject);
    req.end();
  });
}

(async () => {
  // 1. Unit tests for parseByteRange
  assert.deepEqual(parseByteRange("bytes=0-9", 26), { start: 0, end: 9 });
  assert.deepEqual(parseByteRange("bytes=10-", 26), { start: 10, end: 25 });
  assert.deepEqual(parseByteRange("bytes=-4", 26), { start: 22, end: 25 });
  assert.deepEqual(parseByteRange("bytes=0-999", 26), { start: 0, end: 25 });
  assert.deepEqual(parseByteRange("bytes=-999", 26), { start: 0, end: 25 });
  assert.equal(parseByteRange("bytes=999-", 26).invalid, true);
  assert.equal(parseByteRange("bytes=10-5", 26).invalid, true);
  assert.equal(parseByteRange("bytes=-", 26).invalid, true);
  assert.equal(parseByteRange("bytes=0-0", 0).invalid, true);
  assert.equal(parseByteRange("bytes=0-1, 4-5", 26), null);

  // 2. HTTP integration tests for Range, HEAD, If-Range, 416, and download ticket token
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "witt-resume-test-"));
  const filePath = path.join(tmpDir, "rustdesk-test.bin");
  const content = "abcdefghijklmnopqrstuvwxyz";
  fs.writeFileSync(filePath, content, "utf8");

  const conversationId = "11111111-1111-4111-8111-111111111111";
  const messageId = "22222222-2222-4222-8222-222222222222";
  const artifactId = "33333333-3333-4333-8333-333333333333";

  const videoId = "44444444-4444-4444-8444-444444444444";
  const videoPath = path.join(tmpDir, "legacy.MP4");
  fs.copyFileSync(filePath, videoPath);
  const fakeService = {
    deliveryRoots: [fs.realpathSync(tmpDir)],
    readConversation: (id) => (id === conversationId ? {
      id: conversationId,
      messages: [{
        id: messageId,
        artifacts: [{
          id: artifactId,
          name: "rustdesk-test.bin",
          size: content.length,
          mimeType: "application/octet-stream",
          sourcePath: filePath,
        }, { id: videoId, name: "legacy.MP4", mimeType: "application/octet-stream", sourcePath: videoPath }],
      }],
    } : null),
    sendJson: (res, status, payload) => {
      const buf = Buffer.from(JSON.stringify(payload), "utf8");
      res.writeHead(status, { "Content-Type": "application/json", "Content-Length": buf.length });
      res.end(buf);
    },
  };
  const media = new MediaArtifacts(fakeService);
  fakeService.downloadArtifactForToken = (req, res, entry) => media.downloadArtifactForToken(req, res, entry);

  const issued = media.issueArtifactDownloadToken(conversationId, messageId, artifactId);
  assert.ok(issued.token && issued.token.length >= 32, "should issue download token");
  assert.equal(issued.size, 26);

  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/video")) {
      media.downloadArtifact(req, res, conversationId, messageId, videoId);
      return;
    }
    if (req.url.split("?")[0] === "/direct") {
      media.downloadArtifact(req, res, conversationId, messageId, artifactId);
      return;
    }
    if (req.url.startsWith("/token/")) {
      const token = req.url.slice("/token/".length);
      if (!servePublicArtifactDownload(req, res, token)) {
        fakeService.sendJson(res, 404, { error: "not found" });
      }
      return;
    }
    fakeService.sendJson(res, 404, { error: "not found" });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    // HEAD check
    const headRes = await request(port, "HEAD", "/direct");
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers["accept-ranges"], "bytes");
    assert.equal(headRes.headers["content-length"], "26");
    assert.ok(headRes.headers.etag);
    assert.equal(headRes.body.length, 0);

    const inline = await request(port, "GET", "/video?play=1", { Range: "bytes=2-5" });
    assert.equal(inline.status, 206);
    assert.equal(inline.headers["content-type"], "video/mp4");
    assert.match(inline.headers["content-disposition"], /^inline;/);
    assert.equal(inline.body.toString(), "cdef");
    const original = await request(port, "HEAD", "/video");
    const unrelated = await request(port, "HEAD", "/direct?play=1");
    for (const response of [original, unrelated]) {
      assert.match(response.headers["content-disposition"], /^attachment;/);
    }

    // Full GET
    const fullRes = await request(port, "GET", "/direct");
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.body.toString("utf8"), content);

    // Partial GET part 1 + part 2 (resumed download)
    const part1 = await request(port, "GET", `/token/${issued.token}`, { Range: "bytes=0-9" });
    assert.equal(part1.status, 206);
    assert.equal(part1.headers["content-range"], "bytes 0-9/26");
    assert.equal(part1.headers["content-length"], "10");
    assert.equal(part1.body.toString("utf8"), "abcdefghij");

    const part2 = await request(port, "GET", `/token/${issued.token}`, {
      Range: "bytes=10-",
      "If-Range": headRes.headers.etag,
    });
    assert.equal(part2.status, 206);
    assert.equal(part2.headers["content-range"], "bytes 10-25/26");
    assert.equal(part1.body.toString("utf8") + part2.body.toString("utf8"), content);

    // Suffix range
    const suffixRes = await request(port, "GET", `/token/${issued.token}`, { Range: "bytes=-4" });
    assert.equal(suffixRes.status, 206);
    assert.equal(suffixRes.body.toString("utf8"), "wxyz");

    // Stale If-Range falls back to 200 full body
    const staleRes = await request(port, "GET", `/token/${issued.token}`, {
      Range: "bytes=10-",
      "If-Range": "\"stale-etag\"",
    });
    assert.equal(staleRes.status, 200);
    assert.equal(staleRes.body.toString("utf8"), content);

    // Out-of-bounds Range returns 416
    const badRange = await request(port, "GET", `/token/${issued.token}`, { Range: "bytes=999-" });
    assert.equal(badRange.status, 416);
    assert.equal(badRange.headers["content-range"], "bytes */26");

    // Unknown token returns 404
    const badToken = await request(port, "GET", "/token/nonexistent-token-12345678901234567890");
    assert.equal(badToken.status, 404);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log("PASS artifact-download-resume-check");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
