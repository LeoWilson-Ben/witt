"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChatService } = require("./chat-service");
const { ProviderRuntime } = require("./provider-runtime");

function makeFakeChild() {
  const child = new EventEmitter();
  child.pid = 999998;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdinChunks = [];
  child.stdinEnded = false;
  const origWrite = child.stdin.write.bind(child.stdin);
  const origEnd = child.stdin.end.bind(child.stdin);
  child.stdin.write = (chunk, ...rest) => {
    child.stdinChunks.push(String(chunk));
    return origWrite(chunk, ...rest);
  };
  child.stdin.end = (chunk, ...rest) => {
    if (chunk) child.stdinChunks.push(String(chunk));
    child.stdinEnded = true;
    return origEnd(chunk, ...rest);
  };
  child.kill = () => {};
  return child;
}

async function testCodexProtocolCompat(root) {
  let lastJson = null;
  const service = new ChatService({
    serverAdministrator: true,
    chatDir: path.join(root, "codex-chats"),
    dataDir: path.join(root, "codex-files"),
    imageDir: path.join(root, "codex-images"),
    codexBin: "/bin/false",
    codexWorkDir: root,
    allowedModels: null,
    sendJson(_res, status, body) { lastJson = { status, body }; },
    readJsonBody(req, _limit, cb) { cb(null, req.body || {}); },
  });
  service.runNext = () => {};

  const conversationId = "10000000-0000-4000-8000-000000000001";
  const userId = "10000000-0000-4000-8000-000000000002";
  const messageId = "10000000-0000-4000-8000-000000000003";
  service.writeConversation({
    id: conversationId,
    title: "Codex 0.172 协议兼容测试",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    archived: false,
    messages: [
      { id: userId, role: "user", text: "测试", status: "running" },
      { id: messageId, role: "assistant", text: "", status: "running", stream: [], activity: [] },
    ],
  });
  const responses = [];
  service.activeTurns.set(conversationId, {
    conversationId,
    messageId,
    userId,
    turnId: "turn-1",
    client: { respond(id, result) { responses.push({ id, result }); } },
    pendingApprovals: new Map(),
    previewMessageBuffers: new Map(),
  });

  // 1. Reasoning deltas + completion
  service.handleNotification(conversationId, messageId, "item/reasoning/summaryPartAdded", { itemId: "r-1", summaryIndex: 0 });
  service.handleNotification(conversationId, messageId, "item/reasoning/summaryTextDelta", { itemId: "r-1", summaryIndex: 0, delta: "**分析问题**\n先看协议" });
  service.handleNotification(conversationId, messageId, "item/completed", { item: { id: "r-1", type: "reasoning", summary: ["**分析问题**\n先看协议"], content: ["详细推理"] } });

  // 2. Plan delta + item
  service.handleNotification(conversationId, messageId, "item/plan/delta", { itemId: "p-1", delta: "1. 审计\n2. 修复" });
  service.handleNotification(conversationId, messageId, "item/completed", { item: { id: "p-1", type: "plan", text: "1. 审计\n2. 修复" } });

  // 3. Command outputDelta streaming
  service.handleNotification(conversationId, messageId, "item/started", { item: { id: "c-1", type: "commandExecution", command: "npm test", cwd: root } });
  service.handleNotification(conversationId, messageId, "item/commandExecution/outputDelta", { itemId: "c-1", delta: "running...\n" });
  service.handleNotification(conversationId, messageId, "item/commandExecution/outputDelta", { itemId: "c-1", delta: "ok\n" });

  // 4. File change patchUpdated
  service.handleNotification(conversationId, messageId, "item/fileChange/patchUpdated", {
    itemId: "f-1",
    changes: [{ path: "/srv/witt/a.js", kind: { type: "update" }, diff: "+line" }],
  });

  // 5. MCP progress + completed details
  service.handleNotification(conversationId, messageId, "item/started", { item: { id: "m-1", type: "mcpToolCall", server: "github", tool: "list_prs", arguments: { repo: "witt" } } });
  service.handleNotification(conversationId, messageId, "item/mcpToolCall/progress", { itemId: "m-1", message: "正在拉取 PR 列表" });
  service.handleNotification(conversationId, messageId, "item/completed", {
    item: { id: "m-1", type: "mcpToolCall", server: "github", tool: "list_prs", arguments: { repo: "witt" }, result: { content: [{ type: "text", text: "PR #1" }] }, durationMs: 320 },
  });

  // 6. Codex 0.172 collabAgentToolCall & subAgentActivity & webSearch action & imageGeneration failure
  service.handleNotification(conversationId, messageId, "item/completed", {
    item: { id: "col-1", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed", prompt: "Audit frontend", model: "gpt-6-sol" },
  });
  service.handleNotification(conversationId, messageId, "item/completed", {
    item: { id: "sub-1", type: "subAgentActivity", kind: "completed", agentPath: "/root/researcher" },
  });
  service.handleNotification(conversationId, messageId, "item/completed", {
    item: { id: "w-1", type: "webSearch", action: { type: "search", query: "codex app-server protocol" } },
  });
  service.handleNotification(conversationId, messageId, "item/started", { item: { id: "img-1", type: "imageGeneration" } });
  service.handleNotification(conversationId, messageId, "item/completed", { item: { id: "img-1", type: "imageGeneration", failure: { message: "content policy" } } });

  // 7. Error retry, warning, thread/compacted
  service.handleNotification(conversationId, messageId, "error", { error: { message: "rate limited" }, willRetry: true });
  service.handleNotification(conversationId, messageId, "warning", { message: "context near limit" });
  service.handleNotification(conversationId, messageId, "thread/compacted", {});

  // 8. agentMessage delta strips [[ask:...]] control marker cleanly
  service.handleNotification(conversationId, messageId, "item/agentMessage/delta", {
    itemId: "msg-1",
    delta: '请确认方向：\n[[ask:{"questions":[{"question":"选哪个","options":["A","B"]}]}]]',
  });

  // 9. serverRequest/resolved clears pending approval
  service.handleServerRequest(conversationId, messageId, {
    id: 901,
    method: "item/commandExecution/requestApproval",
    params: { command: "echo test", cwd: root },
  });
  assert.equal(service.activeTurns.get(conversationId).pendingApprovals.size, 1);
  service.handleNotification(conversationId, messageId, "serverRequest/resolved", { requestId: 901 });
  assert.equal(service.activeTurns.get(conversationId).pendingApprovals.size, 0);

  // 10. Legacy execCommandApproval supported
  service.handleServerRequest(conversationId, messageId, {
    id: 902,
    method: "execCommandApproval",
    params: { command: ["ls", "-la"], cwd: root },
  });
  let conv = service.readConversation(conversationId);
  const legacyApproval = conv.messages[1].stream.findLast((e) => e.kind === "approval" && e.status === "pending");
  assert.ok(legacyApproval && legacyApproval.command === "ls -la");
  service.resolveApproval({ body: { choiceId: "legacy-approved" } }, {}, conversationId, legacyApproval.approvalId);
  assert.deepEqual(responses.at(-1), { id: 902, result: { decision: "approved" } });

  // 11. Verify stream entries and streamDetails for reasoning/plan/tool/collab/command
  conv = service.readConversation(conversationId);
  const stream = conv.messages[1].stream;
  assert.ok(stream.find((e) => e.id === "r-1" && e.kind === "reasoning" && e.label.includes("分析问题")));
  assert.ok(stream.find((e) => e.id === "p-1" && e.kind === "plan" && e.details?.text?.includes("审计")));
  assert.ok(stream.find((e) => e.id === "c-1" && e.details?.output === "running...\nok\n"));
  assert.ok(stream.find((e) => e.id === "f-1" && e.kind === "file" && e.count === 1));
  assert.ok(stream.find((e) => e.id === "m-1" && e.kind === "tool" && e.label.includes("github / list_prs")));
  assert.ok(stream.find((e) => e.id === "col-1" && e.kind === "collab" && e.label.includes("委派子任务")));
  assert.ok(stream.find((e) => e.id === "sub-1" && e.kind === "collab" && e.label.includes("子代理已完成")));
  assert.ok(stream.find((e) => e.id === "w-1" && e.kind === "web" && e.label.includes("codex app-server protocol")));
  assert.ok(stream.find((e) => e.id === "img-1-progress" && e.status === "failed" && e.label.includes("content policy")));
  assert.equal(stream.find((e) => e.id === "msg-1")?.text, "请确认方向：");
  assert.equal(conv.contextCompaction?.status, "completed");

  for (const entryId of ["r-1", "p-1", "c-1", "m-1", "col-1"]) {
    lastJson = null;
    service.streamDetails({}, conversationId, messageId, entryId);
    assert.equal(lastJson.status, 200, `streamDetails should allow ${entryId}`);
  }

  service.store.close();
}

async function testAntigravityProtocolCompat(root) {
  const profile = { id: "antigravity", provider: "antigravity", label: "Antigravity CLI", workDir: root };
  const rows = [{ slug: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" }];
  const spawned = [];
  const runtime = new ProviderRuntime({
    owner: "test-owner",
    services: {
      antigravity: {
        bin: "/usr/local/bin/agy",
        modelCache: new Map([["test-owner", { models: rows }]]),
        env: () => ({ HOME: root }),
        account: async () => ({ authenticated: true, email: "test@example.com" }),
      },
    },
    spawn: (bin, args) => {
      const child = makeFakeChild();
      spawned.push({ bin, args, child });
      return child;
    },
  });

  const client = runtime.client(profile);
  const events = [];
  client.on("notification", (method, params) => events.push({ method, params }));

  const { thread } = await client.request("thread/start", { cwd: root, developerInstructions: "SYS_V1", sandbox: "danger-full-access" });
  await client.request("turn/start", {
    threadId: thread.id,
    model: "gemini:gemini-4-neon",
    effort: "medium",
    input: [{ type: "text", text: "测试反重力全消息类型" }],
  });
  await new Promise((r) => setTimeout(r, 20));
  const child = spawned[0].child;
  const emit = (obj) => child.stdout.write(JSON.stringify(obj) + "\n");

  // 1. Thought/reasoning step
  emit({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "thought", thought_delta: "先思考一下" } });
  emit({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "thought" } });
  // 2. delete_file & edit_file with Edits array
  emit({ event: "step_update", step_update: { step_index: 2, state: "DONE", step_type: "tool", tool_name: "delete_file", tool_info: { parameters: { Path: path.join(root, "old.js") } } } });
  emit({ event: "step_update", step_update: { step_index: 3, state: "DONE", step_type: "tool", tool_name: "edit_file", tool_info: { parameters: { Path: path.join(root, "new.js"), Edits: [{ Target: "a", Replacement: "b" }] } } } });
  // 3. MCP tool & image-generator subagent
  emit({ event: "step_update", step_update: { step_index: 4, state: "DONE", step_type: "tool", tool_name: "mcp_github_get_issue", tool_info: { parameters: { id: 1 }, output: "issue body" } } });
  emit({ event: "step_update", step_update: { step_index: 5, state: "DONE", step_type: "tool", tool_name: "invoke_subagent", tool_info: { parameters: { TypeName: "image-generator", Prompt: "cat" }, output: `Saved to ${path.join(root, "cat.png")}` } } });
  // 4. Normal subagent -> collabAgentToolCall
  emit({ event: "step_update", step_update: { step_index: 6, state: "DONE", step_type: "tool", tool_name: "invoke_subagent", tool_info: { parameters: { TypeName: "research", Role: "Code Auditor", Prompt: "check" }, output: "ok" } } });
  // 5. Non-delta agent_response with text only on DONE
  emit({ event: "step_update", step_update: { step_index: 7, state: "DONE", step_type: "agent_response", text: "直接返回完成" } });
  emit({ event: "result", result: { status: "SUCCESS", response: "直接返回完成" } });
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(events.some((e) => e.method === "item/reasoning/summaryTextDelta" && e.params.delta === "先思考一下"));
  assert.ok(events.some((e) => e.method === "item/completed" && e.params.item?.type === "reasoning"));
  assert.ok(events.some((e) => e.method === "item/completed" && e.params.item?.type === "fileChange" && e.params.item.changes[0].kind.type === "delete"));
  assert.ok(events.some((e) => e.method === "item/completed" && e.params.item?.type === "fileChange" && e.params.item.changes[0].diff.includes("b")));
  assert.ok(events.some((e) => e.method === "item/completed" && e.params.item?.type === "mcpToolCall" && e.params.item.server === "github" && e.params.item.tool === "get_issue"));
  assert.ok(events.some((e) => e.method === "item/completed" && e.params.item?.type === "imageGeneration" && e.params.item.savedPath.endsWith("cat.png")));
  assert.ok(events.some((e) => e.method === "item/completed" && e.params.item?.type === "collabAgentToolCall" && e.params.item.tool === "spawnAgent"));
  assert.ok(events.some((e) => e.method === "item/completed" && e.params.item?.type === "agentMessage" && e.params.item.text === "直接返回完成"));

  // 6. Changing developerInstructions retires warm process
  await client.request("thread/resume", { threadId: thread.id, cwd: root, developerInstructions: "SYS_V2", sandbox: "danger-full-access" });
  await client.request("turn/start", {
    threadId: thread.id,
    model: "gemini:gemini-4-neon",
    effort: "medium",
    input: [{ type: "text", text: "第二轮失败立即结束" }],
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(spawned.length, 2, "changing developerInstructions must spawn fresh agy process");

  // 7. Non-SUCCESS result immediately finishes turn as failed without waiting for child close
  const prevFailed = events.filter((e) => e.method === "turn/completed" && e.params.turn?.status === "failed").length;
  spawned[1].child.stdout.write(JSON.stringify({ event: "result", result: { status: "ERROR", error: "quota exceeded" } }) + "\n");
  await new Promise((r) => setTimeout(r, 20));
  const afterFailed = events.filter((e) => e.method === "turn/completed" && e.params.turn?.status === "failed");
  assert.equal(afterFailed.length, prevFailed + 1, "non-SUCCESS result should finish immediately");
  assert.match(afterFailed.at(-1).params.turn.error.message, /额度/);
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "witt-proto-compat-"));
  try {
    await testCodexProtocolCompat(root);
    await testAntigravityProtocolCompat(root);
    console.log("PASS Codex & Antigravity protocol compatibility suite");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
