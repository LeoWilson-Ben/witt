"use strict";
const stellarbit = require("./stellarbit-models");
const { latestTurn } = require("./history-policy");

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { ConversationStore } = require("./sqlite-store");
const { UserWorkspace } = require("./user-workspace");
const { workspaceOverview } = require("./workspace-overview");
const { executionPolicy } = require("./execution-policy");
const { ConversationSseHub } = require("./chat/sse-hub");
const {
  MediaArtifacts,
  servePublicArtifactPreview,
  servePublicArtifactSource,
  servePublicArtifactDownload,
} = require("./chat/media-artifacts");
const { UsageService } = require("./chat/usage-service");
const {
  ProviderRegistry,
  DEEPSEEK_MODELS,
  ADMIN_MODELS,
  NON_ADMIN_MODELS,
  ALL_MODELS,
  QUOTA_EXHAUSTED_MESSAGE,
  ALLOWED_REASONING,
} = require("./providers/registry");

const ID_PATTERN = /^[a-f0-9-]{36}$/;
const ALLOWED_ACCESS = new Set(["read-only", "workspace-write", "danger-full-access"]);
const DEFAULT_RECOVERY_MAX_AGE_MS = 30 * 60 * 1000;
const DEFAULT_TURN_IDLE_TIMEOUT_MS = 0; // No automatic task interruption by default.

class ChatService {
  constructor(options) {
    this.chatDir = options.chatDir;
    this.dataDir = options.dataDir;
    this.codexBin = options.codexBin;
    this.codexWorkDir = options.codexWorkDir;
    this.serverAdministrator = options.serverAdministrator === true;
    this.userWorkspaceDir = path.join(path.dirname(this.chatDir), "workspace");
    this.projectsDir = path.join(path.dirname(this.chatDir), "projects");
    fs.mkdirSync(this.projectsDir, { recursive: true, mode: 0o700 });
    if (!this.serverAdministrator) fs.mkdirSync(this.userWorkspaceDir, { recursive: true, mode: 0o700 });
    this.deepseekEnabled = false; // Retired direct DeepSeek integration; keep historical conversations.
    this.sendJson = options.sendJson;
    this.readJsonBody = options.readJsonBody;
    this.allowedModels = Object.hasOwn(options, "allowedModels")
      ? options.allowedModels : ADMIN_MODELS;
    this.defaultModel = options.defaultModel || "gpt-6.1-sol";
    this.quotaExhausted = Boolean(options.quotaExhausted);
    this.recoveryMaxAgeMs = Number.isFinite(options.recoveryMaxAgeMs)
      ? Math.max(0, options.recoveryMaxAgeMs)
      : DEFAULT_RECOVERY_MAX_AGE_MS;
    this.turnIdleTimeoutMs = Number.isFinite(options.turnIdleTimeoutMs)
      ? Math.max(0, options.turnIdleTimeoutMs)
      : DEFAULT_TURN_IDLE_TIMEOUT_MS;
    this.providerRuntime = options.providerRuntime || null;
    this.remoteWorkspaceService = options.remoteWorkspaceService || null;
    this.downloadOrigin = String(options.downloadOrigin || "").trim().replace(/\/+$/, "");
    this.codexProfiles = options.codexProfiles || {
      default: {
        id: "default",
        label: "Witt 默认账号",
        codexHome: "/var/lib/witt/.codex",
        workDir: this.codexWorkDir,
      },
    };
    this.allowedCodexProfiles = new Set(
      (options.allowedCodexProfiles || Object.keys(this.codexProfiles))
        .filter((profile) => this.codexProfiles[profile]));
    if (!this.allowedCodexProfiles.size) this.allowedCodexProfiles.add("default");
    this.defaultCodexProfile = [...this.allowedCodexProfiles][0];
    // Keep app-server notifications scoped to this user's ChatService. Multiple users may use
    // the same Codex profile, but their active turns must never share an EventEmitter.
    this.clientScope = options.clientScope || crypto.randomUUID();
    this.imageDir = options.imageDir || path.join(path.dirname(this.chatDir), "chat-images");
    this.previewDir = path.join(this.dataDir, ".witt-previews");
    this.explicitDeliveryRoots = Array.isArray(options.deliveryRoots)
      ? options.deliveryRoots.flatMap((root) => {
          try { return [fs.realpathSync(root)]; } catch { return []; }
        })
      : null;
    this.deliveryRoots = this.deliveryRootsFor();
    this.activeTurns = new Map();
    const concurrency = Number(options.maxConcurrentTurns ?? process.env.WITT_MAX_CONCURRENT_TURNS ?? 3);
    this.maxConcurrentTurns = Number.isFinite(concurrency) ? Math.max(1, Math.min(3, Math.floor(concurrency))) : 3;
    this.lastUsageConversationId = null;
    this.usageCache = new Map();
    this.capabilityCache = new Map();
    this.boundClients = new WeakSet();
    this.availableModels = new Map();
    fs.mkdirSync(this.chatDir, { recursive: true });
    fs.mkdirSync(this.imageDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.previewDir, { recursive: true, mode: 0o700 });
    this.store = new ConversationStore(this.chatDir);
    this.store.importJsonFiles();
    this.jsonCheckpoints = new Map();
    this.sseHub = new ConversationSseHub(this);
    this.eventSubscribers = this.sseHub.subscribers;
    this.eventBroadcasts = this.sseHub.broadcasts;
    this.mediaArtifacts = new MediaArtifacts(this);
    this.usageService = new UsageService(this, { quotaExhaustedMessage: QUOTA_EXHAUSTED_MESSAGE });
    this.providerRegistry = new ProviderRegistry(this);
    this.workspace = new UserWorkspace(this, { start: options.startWorkspace !== false });
    this.recover();
  }

  _sseHub() {
    if (!this.sseHub) {
      this.sseHub = new ConversationSseHub(this);
      if (this.eventSubscribers) this.sseHub.subscribers = this.eventSubscribers;
      if (this.eventBroadcasts) this.sseHub.broadcasts = this.eventBroadcasts;
    }
    return this.sseHub;
  }

  _media() { return this.mediaArtifacts ||= new MediaArtifacts(this); }
  _usage() { return this.usageService ||= new UsageService(this, { quotaExhaustedMessage: QUOTA_EXHAUSTED_MESSAGE }); }
  _providers() { return this.providerRegistry ||= new ProviderRegistry(this); }

  get active() { return this.activeTurns.size === 1 ? this.activeTurns.values().next().value : null; }
  set active(value) {
    if (value) this.activeTurns.set(value.conversationId, value);
    else if (this.activeTurns.size === 1) this.activeTurns.clear();
  }

  activeFor(conversationId) { return this.activeTurns.get(conversationId) || null; }

  activeForEvent(client, params = {}) {
    const candidates = [...this.activeTurns.values()].filter((turn) => turn.client === client && !turn.finished);
    const threadId = params.threadId || params.thread_id || params.thread?.id || params.turn?.threadId;
    const turnId = params.turnId || params.turn_id || params.turn?.id;
    if (threadId) return candidates.find((turn) => turn.threadId === threadId &&
      (!turnId || !turn.turnId || turn.turnId === turnId)) || null;
    if (turnId) return candidates.find((turn) => turn.turnId === turnId) || null;
    // Do not guess a conversation for unscoped events when several threads are running.
    return candidates.length === 1 ? candidates[0] : null;
  }

  activeRemoteRuntimeFor(conversation) {
    if (!this.remoteWorkspaceService || !conversation?.id) return null;
    const binding = this.remoteWorkspaceService.bindingForConversation(conversation.id);
    if (!binding || binding.state !== "active") return null;
    return { binding, runtime: this.remoteWorkspaceService.runtimeFor(binding) };
  }

  clientFor(profile, model = this.defaultModel, conversation = null) {
    return this._providers().clientFor(profile, model, conversation);
  }

  defaultModelFor(profileId) {
    return this._providers().defaultModelFor(profileId);
  }

  reasoningFor(model, profileId, effort) {
    return this._providers().reasoningFor(model, profileId, effort);
  }

  modelAllowed(model, profileId = this.defaultCodexProfile) {
    return this._providers().modelAllowed(model, profileId);
  }

  conversationPath(id) {
    return path.join(this.chatDir, `${id}.json`);
  }

  readConversation(id) {
    if (!ID_PATTERN.test(String(id || ""))) return null;
    const stored = this.store.load(id);
    if (stored) return stored;
    try {
      return JSON.parse(fs.readFileSync(this.conversationPath(id), "utf8"));
    } catch {
      return null;
    }
  }

  writeConversation(conversation) {
    if (this.workspace) this.workspace.queueCache = null;
    this.store.save(conversation);
    this.scheduleConversationEvent(conversation.id);
  }

  scheduleConversationEvent(conversationId) {
    return this._sseHub().scheduleConversationEvent(conversationId);
  }

  writeConversationEvent(res, event, payload) {
    return this._sseHub().writeConversationEvent(res, event, payload);
  }

  broadcastConversationEvent(conversationId, event, payload) {
    return this._sseHub().broadcastConversationEvent(conversationId, event, payload);
  }

  subscribeConversation(req, res, conversationId, limit = null) {
    return this._sseHub().subscribeConversation(req, res, conversationId, limit);
  }

  writeJsonCheckpoint(conversation) {
    const destination = this.conversationPath(conversation.id);
    const temporary = `${destination}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(conversation)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, destination);
  }

  allConversations() {
    return this.store.all().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  publicMessage(message) {
    const renderedImageIds = new Set();
    const { senderDeviceId: ignoredSenderDeviceId,
      clientRequestId: ignoredClientRequestId, requestFingerprint: ignoredFingerprint,
      ...publicFields } = message;
    return {
      ...publicFields,
      ...(message.senderDeviceId ? { senderDeviceLabel: this.deviceLabel(message.senderDeviceId) } : {}),
      artifacts: (message.artifacts || []).map((storedArtifact) => {
        const previewToken = this.issueArtifactPreviewToken(message.id, storedArtifact);
        const { sourcePath: ignored, ...artifact } = storedArtifact;
        return previewToken ? { ...artifact, previewToken } : artifact;
      }),
      previewVersions: (message.previewVersions || []).map((storedArtifact) => {
        const previewToken = this.issueArtifactPreviewToken(message.id, storedArtifact);
        const {
          sourcePath: ignored,
          sourceFile: ignoredSource,
          contentHash: ignoredHash,
          ...artifact
        } = storedArtifact;
        return previewToken ? { ...artifact, previewToken } : artifact;
      }),
      livePreview: message.livePreview ? (() => {
        const previewToken = this.issueArtifactPreviewToken(message.id, message.livePreview);
        const {
          sourcePath: ignored,
          sourceFile: ignoredSource,
          contentHash: ignoredHash,
          ...artifact
        } = message.livePreview;
        return previewToken ? { ...artifact, previewToken } : artifact;
      })() : null,
      images: (message.images || []).map(
        ({ sourcePath: ignoredPath, fileName: ignoredFile, ...image }) => image),
      stream: (message.stream || []).filter((entry) => {
        if (entry.kind !== "image" || !entry.imageId) return true;
        if (renderedImageIds.has(entry.imageId)) return false;
        renderedImageIds.add(entry.imageId);
        return true;
      }).map(({ details, ...entry }) => ({
        ...entry,
        hasDetails: Boolean(details || entry.hasDetails),
      })),
    };
  }

  issueArtifactPreviewToken(messageId, artifact) {
    return this._media().issueArtifactPreviewToken(messageId, artifact);
  }

  parsePreviewMarkers(value) {
    return this._media().parsePreviewMarkers(value);
  }

  deliveryRootsFor(conversation = null) {
    if (this.explicitDeliveryRoots) return this.explicitDeliveryRoots;
    const candidates = [
      this.dataDir,
      this.projectsDir,
      this.userWorkspaceDir,
    ];
    if (this.serverAdministrator) {
      candidates.push(
        this.codexWorkDir,
        conversation ? this.effectiveWorkDir(conversation) : null,
        "/var/lib/witt",
        "/srv",
        "/data",
        "/tmp",
        "/var/www",
        "/home/ubuntu",
      );
    }
    const seen = new Set();
    const roots = [];
    for (const root of candidates) {
      if (!root) continue;
      try {
        const resolved = fs.realpathSync(root);
        if (!seen.has(resolved)) {
          seen.add(resolved);
          roots.push(resolved);
        }
      } catch {}
    }
    return roots;
  }

  publishPreviewSnapshot(assistant, requestedPath, conversation = null) {
    return this._media().publishPreviewSnapshot(assistant, requestedPath, conversation);
  }

  publicConversation(conversation, includeMessages = true) {
    if (includeMessages && !Number.isInteger(conversation.messageOffset)) conversation = latestTurn(conversation);
    const profile = this.profileFor(conversation);
    const messages = conversation.messages || [];
    const active = this.activeFor(conversation.id);
    const busy = conversation.busy ?? messages.some((message) =>
      message.role === "assistant" && ["queued", "running"].includes(message.status));
    const lastAssistant = messages.findLast((message) => message.role === "assistant");
    const waiting = Boolean(active?.pendingApprovals?.size) || (conversation.awaitingConfirmation ??
      lastAssistant?.stream?.some((entry) => entry.kind === "approval" && entry.status === "pending"));
    const lastStatus = conversation.lastAssistantStatus ?? lastAssistant?.status;
    const taskState = waiting ? "awaiting_confirmation" : busy ? (active ? "running" : "queued") :
      lastStatus === "failed" ? "failed" : lastStatus === "interrupted" ? "interrupted" :
      messages.length || conversation.totalMessages ? "completed" : "idle";
    const linkedProject = this.workspace?.projectFor(conversation) || null;
    const result = {
      id: conversation.id,
      title: conversation.title,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      archived: Boolean(conversation.archived),
      pinned: Boolean(conversation.pinned),
      project: linkedProject ? linkedProject.name : String(conversation.project || ""),
      workspaceProjectId: linkedProject ? linkedProject.id : null,
      queuePosition: busy && !active ? this.workspace.queuePosition(conversation.id) : null,
      waitingForProject: busy && !active ? this.workspace.conflict(conversation)?.title || null : null,
      hasAttachments: conversation.hasAttachments ?? messages.some((message) =>
        message.attachments?.length || message.artifacts?.length),
      taskStatus: { state: taskState, label: {
        awaiting_confirmation: "等待确认", running: "正在执行", queued: "排队中", failed: "失败",
        completed: "已完成", interrupted: "已暂停", idle: "尚未开始",
      }[taskState] },
      activeDeviceLabel: active?.ownerDeviceId ? this.deviceLabel(active.ownerDeviceId) : null,
      provider: profile.provider || "codex",
      codexProfile: profile.id,
      codexProfileLabel: profile.label,
      codexProfileAllowed: this.profileAllowed(conversation),
      hasCodexContext: Boolean(conversation.codexThreadId),
      model: this.modelAllowed(conversation.model, profile.id)
        ? conversation.model : this.defaultModelFor(profile.id),
      reasoning: this.reasoningFor(conversation.model, profile.id, conversation.reasoning),
      accessMode: executionPolicy(this.serverAdministrator, conversation).sandbox,
      workDir: Object.hasOwn(conversation, "workDir")
        ? (conversation.workDir || "") : this.codexWorkDir,
      contextUsage: this.quotaExhausted ? {
        usedTokens: 1,
        contextWindow: 1,
        updatedAt: null,
      } : (conversation.contextUsage?.source === "last-input" ? {
        usedTokens: Math.max(0, Number(conversation.contextUsage.usedTokens || 0)),
        contextWindow: Math.max(0, Number(conversation.contextUsage.contextWindow || 0)),
        updatedAt: conversation.contextUsage.updatedAt || null,
      } : null),
      busy,
      lastMessage: conversation.lastMessage ?? messages.at(-1)?.text ?? "",
    };
    const remoteBinding = this.remoteWorkspaceService?.bindingForConversation(conversation.id);
    if (remoteBinding) {
      result.remoteWorkspace = {
        workspaceId: remoteBinding.workspace_id,
        state: remoteBinding.state,
        displayPath: remoteBinding.display_path,
        spaceCleaned: remoteBinding.state !== "active",
      };
    }
    if (includeMessages) {
      result.messages = messages.map((message) => this.publicMessage(message));
      result.messageOffset = conversation.messageOffset || 0;
      result.totalMessages = conversation.totalMessages ?? messages.length;
      result.hasMore = result.messageOffset > 0;
      for (const key of ["historyBefore", "rangeStart", "rangeEnd", "pageEnd"]) {
        if (conversation[key] !== undefined) result[key] = conversation[key];
      }
    }
    return result;
  }

  deviceLabel(deviceId) {
    // Account-scoped display fingerprint, never a login/device identifier.
    return `设备 ${crypto.createHash("sha256").update(`${this.chatDir}\0${deviceId}`).digest("hex").slice(0, 6).toUpperCase()}`;
  }

  publicConversationTurns(conversation) {
    const collapse = (text) => String(text || "").replace(/\s+/g, " ").trim();
    const truncate = (text, maxLen) => {
      const clean = collapse(text);
      return clean.length <= maxLen ? clean : clean.slice(0, maxLen).trimEnd() + "…";
    };
    const extractAssistantBrief = (assistants) => {
      if (!assistants.length) return "等待回复";
      for (let i = assistants.length - 1; i >= 0; i -= 1) {
        const msg = assistants[i];
        const stream = Array.isArray(msg.stream) ? msg.stream : [];
        for (let j = stream.length - 1; j >= 0; j -= 1) {
          if (stream[j]?.kind === "message" && stream[j]?.phase === "final_answer") {
            const txt = collapse(stream[j].text);
            if (txt) return truncate(txt, 220);
          }
        }
        const direct = collapse(msg.text);
        if (direct) return truncate(direct, 220);
        for (let j = stream.length - 1; j >= 0; j -= 1) {
          if (stream[j]?.kind === "message") {
            const txt = collapse(stream[j].text);
            if (txt) return truncate(txt, 220);
          }
        }
      }
      const latest = assistants[assistants.length - 1];
      if (latest.status === "running" || latest.status === "queued") return "正在生成回复…";
      if (latest.status === "failed") return "执行未完成";
      if (latest.status === "interrupted") return "执行已暂停";
      if (Array.isArray(latest.images) && latest.images.length) return "[图片回复]";
      if (Array.isArray(latest.artifacts) && latest.artifacts.length) return "[文件回复]";
      return "已完成";
    };

    const messages = Array.isArray(conversation.messages) ? conversation.messages : [];
    const turns = [];
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      if (!msg || msg.role !== "user") continue;
      const assistants = [];
      let j = i + 1;
      while (j < messages.length && messages[j]?.role !== "user") {
        if (messages[j]?.role === "assistant") assistants.push(messages[j]);
        j += 1;
      }
      let userText = truncate(msg.text, 120);
      if (!userText) {
        const firstAtt = Array.isArray(msg.attachments) ? msg.attachments[0] : null;
        if (firstAtt?.name) userText = truncate(`[附件] ${firstAtt.name}`, 120);
        else if (Array.isArray(msg.attachments) && msg.attachments.length) userText = `[${msg.attachments.length} 个附件]`;
        else userText = "[消息]";
      }
      turns.push({
        id: msg.id,
        messageIndex: i,
        userText,
        replyText: extractAssistantBrief(assistants),
        createdAt: msg.createdAt || "",
      });
    }
    return {
      conversationId: conversation.id,
      totalMessages: messages.length,
      turns,
    };
  }

  publicConversationTurnsFromRows(conversationId, rows) {
    const collapse = (text) => String(text || "").replace(/\s+/g, " ").trim();
    const truncate = (text, maxLen) => {
      const clean = collapse(text);
      return clean.length <= maxLen ? clean : clean.slice(0, maxLen).trimEnd() + "…";
    };
    const extractAssistantBrief = (assistants) => {
      if (!assistants.length) return "等待回复";
      for (let i = assistants.length - 1; i >= 0; i -= 1) {
        const msg = assistants[i];
        const finalText = collapse(msg.finalStreamText);
        if (finalText) return truncate(finalText, 220);
        const direct = collapse(msg.text);
        if (direct) return truncate(direct, 220);
        const anyStream = collapse(msg.anyStreamText);
        if (anyStream) return truncate(anyStream, 220);
      }
      const latest = assistants[assistants.length - 1];
      if (latest.status === "running" || latest.status === "queued") return "正在生成回复…";
      if (latest.status === "failed") return "执行未完成";
      if (latest.status === "interrupted") return "执行已暂停";
      if (Number(latest.imageCount) > 0) return "[图片回复]";
      if (Number(latest.artifactCount) > 0) return "[文件回复]";
      return "已完成";
    };
    const list = Array.isArray(rows) ? rows : [];
    const turns = [];
    for (let i = 0; i < list.length; i += 1) {
      const msg = list[i];
      if (!msg || msg.role !== "user") continue;
      const assistants = [];
      let j = i + 1;
      while (j < list.length && list[j]?.role !== "user") {
        if (list[j]?.role === "assistant") assistants.push(list[j]);
        j += 1;
      }
      let userText = truncate(msg.text, 120);
      if (!userText) {
        if (msg.firstAttachmentName) userText = truncate(`[附件] ${msg.firstAttachmentName}`, 120);
        else if (Number(msg.attachmentCount) > 0) userText = `[${Number(msg.attachmentCount)} 个附件]`;
        else userText = "[消息]";
      }
      turns.push({
        id: msg.id,
        messageIndex: i,
        userText,
        replyText: extractAssistantBrief(assistants),
        createdAt: msg.createdAt || "",
      });
    }
    return {
      conversationId,
      totalMessages: list.length,
      turns,
    };
  }

  publicConversationDelta(conversation) {
    const messages = conversation.messages || [];
    const offset = Number.isInteger(conversation.messageOffset) ? conversation.messageOffset : 0;
    const totalMessages = conversation.totalMessages ?? (offset + messages.length);
    const lastAssistantIndex = messages.findLastIndex(
      (message) => message.role === "assistant");
    const localFrom = lastAssistantIndex >= 0
      ? lastAssistantIndex : Math.max(0, messages.length - 2);
    return {
      conversation: this.publicConversation(conversation, false),
      replaceFrom: offset + localFrom,
      totalMessages,
      messages: messages.slice(localFrom)
        .map((message) => this.publicMessage(message)),
    };
  }

  imageType(buffer) { return this._media().imageType(buffer); }
  safeImageSource(requestedPath) { return this._media().safeImageSource(requestedPath); }
  storeImageBuffer(buffer, name, source = "execution", artifactId = null) {
    return this._media().storeImageBuffer(buffer, name, source, artifactId);
  }
  storeImagePath(requestedPath, source = "execution", artifactId = null) {
    return this._media().storeImagePath(requestedPath, source, artifactId);
  }
  storeImageData(value, name = "Witt 生成图片", source = "execution") {
    return this._media().storeImageData(value, name, source);
  }
  attachImage(message, image) { return this._media().attachImage(message, image); }
  captureToolImages(message, item) { return this._media().captureToolImages(message, item); }
  captureGeneratedImage(message, item) { return this._media().captureGeneratedImage(message, item); }
  generatedImageFiles(threadId, codexHome = "/var/lib/witt/.codex") {
    return this._media().generatedImageFiles(threadId, codexHome);
  }
  captureNewGeneratedImages(message, threadId, before = new Set(), codexHome = "/var/lib/witt/.codex") {
    return this._media().captureNewGeneratedImages(message, threadId, before, codexHome);
  }
  handlePublicImage(req, res, url) { return this._media().handlePublicImage(req, res, url); }

  normalizeWorkDir(value) {
    const requested = String(value || "").trim();
    if (!requested) return null;
    if (!path.isAbsolute(requested)) throw new Error("项目路径必须是绝对路径");
    const resolved = path.resolve(requested);
    const allowedRoots = ["/var/lib/witt", "/data/drop-vault", "/data/xuanyu-build-console", path.resolve(this.projectsDir)];
    if (!allowedRoots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`))) {
      throw new Error("该项目路径不在 Witt 允许的工作目录范围内");
    }
    let stats;
    try {
      stats = fs.statSync(resolved);
    } catch {
      throw new Error("项目路径不存在");
    }
    if (!stats.isDirectory()) throw new Error("项目路径不是目录");
    return resolved;
  }

  effectiveWorkDir(conversation) {
    const remote = this.activeRemoteRuntimeFor(conversation);
    if (remote?.runtime?.cwd) return remote.runtime.cwd;
    const linkedProject = this.workspace?.projectFor(conversation);
    if (linkedProject) return this.workspace.ensureProjectDir(linkedProject);
    if (!this.serverAdministrator) return this.userWorkspaceDir;
    if (!Object.hasOwn(conversation, "workDir")) return this.codexWorkDir;
    return conversation.workDir || "/var/lib/witt";
  }

  profileFor(conversation) {
    const requested = String(conversation?.codexProfile || "default");
    const profile=this.codexProfiles[requested] || this.codexProfiles.default;
    if ((String(conversation?.model || "").startsWith("stellarbit:") || String(conversation?.model || "").startsWith("autodl:")) && (profile.provider === "antigravity" || profile.provider === "antigravity2")) return {...profile,codexHome:this.codexProfiles.default.codexHome};
    return profile.provider && this.providerRuntime ? {...profile,codexHome:this.providerRuntime.home(profile.provider)} : profile;
  }

  profileAllowed(conversation) {
    const requested = String(conversation?.codexProfile || "default");
    return Boolean(this.codexProfiles[requested]) && this.allowedCodexProfiles.has(requested);
  }

  createConversation(title = "新对话", model = this.defaultModel, reasoning = "medium",
      accessMode = "danger-full-access", workDir = "", codexProfile = null, workspaceProjectId = null) {
    const requestedProfile = codexProfile == null || codexProfile === ""
      ? this.defaultCodexProfile : String(codexProfile);
    if (!this.allowedCodexProfiles.has(requestedProfile)) {
      throw new Error("该用户不能使用这个 Codex 账号");
    }
    const profile = this.codexProfiles[requestedProfile];
    const selectedModel=this.modelAllowed(model,profile.id)?model:this.defaultModelFor(profile.id);
    if (!selectedModel) throw new Error("请先登录对应账号并刷新模型列表");
    let resolvedProject = null;
    if (workspaceProjectId != null && workspaceProjectId !== "") {
      resolvedProject = this.workspace?.projectById(String(workspaceProjectId)) || null;
      if (!resolvedProject) throw new Error("项目不存在");
    }
    const requestedWorkDir = resolvedProject
      ? this.workspace.ensureProjectDir(resolvedProject)
      : (workDir || (profile.id === "default" || profile.provider ? "" : profile.workDir));
    const now = new Date().toISOString();
    const conversation = {
      id: crypto.randomUUID(),
      title: String(title || "新对话").trim().slice(0, 60) || "新对话",
      createdAt: now,
      updatedAt: now,
      archived: false,
      codexThreadId: null,
      codexProfile: profile.id,
      model: selectedModel,
      reasoning: this.reasoningFor(selectedModel,profile.id,reasoning),
      accessMode: ALLOWED_ACCESS.has(accessMode) ? accessMode : "danger-full-access",
      workDir: resolvedProject ? requestedWorkDir : this.normalizeWorkDir(requestedWorkDir),
      ...(resolvedProject ? { workspaceProjectId: resolvedProject.id, project: resolvedProject.name } : {}),
      messages: [],
    };
    this.writeConversation(conversation);
    return conversation;
  }

  createRemoteWorkspaceConversation({ title = "远程协助", model = this.defaultModel, reasoning = "medium",
      codexProfile = null, harnessSessionId = null } = {}) {
    const requestedProfile = codexProfile && this.allowedCodexProfiles.has(String(codexProfile))
      ? String(codexProfile) : this.defaultCodexProfile;
    let conversation;
    try {
      conversation = this.createConversation(title, model || this.defaultModel, reasoning || "medium",
        "danger-full-access", "", requestedProfile);
    } catch {
      const fallbackProfile = this.allowedCodexProfiles.has("default") ? "default" : this.defaultCodexProfile;
      const fallbackModel = this.defaultModelFor(fallbackProfile) || this.defaultModel;
      conversation = this.createConversation(title, fallbackModel, "medium",
        "danger-full-access", "", fallbackProfile);
    }
    if (harnessSessionId) {
      conversation.harnessSessionId = harnessSessionId;
      this.writeConversation(conversation);
    }
    return conversation;
  }

  readUpload(id) {
    if (!/^[a-zA-Z0-9-]+$/.test(String(id || ""))) return null;
    try {
      const record = JSON.parse(fs.readFileSync(path.join(this.dataDir, `${id}.json`), "utf8"));
      const absolutePath = path.join(this.dataDir, record.storedName);
      if (!absolutePath.startsWith(`${path.resolve(this.dataDir)}${path.sep}`)) return null;
      if (!fs.statSync(absolutePath).isFile()) return null;
      return {
        id: record.id,
        name: record.originalName,
        mimeType: record.mimeType || "application/octet-stream",
        size: Number(record.size || 0),
        path: absolutePath,
      };
    } catch {
      return null;
    }
  }

  async readCapabilities(res, requestedProfile = null, respond = this.sendJson) {
    return this._providers().readCapabilities(res, requestedProfile, respond);
  }

  async resumeOnClient(conversation) {
    if (!conversation.codexThreadId) throw new Error("这个对话还没有可复用的 Codex 上下文");
    const profile = this.profileFor(conversation);
    const remote = this.activeRemoteRuntimeFor(conversation);
    const client = this.clientFor(profile, conversation.model, conversation);
    await client.start();
    await client.request("thread/resume", {
      threadId: conversation.codexThreadId,
      cwd: remote ? remote.runtime.cwd : this.effectiveWorkDir(conversation),
      model: conversation.model,
      sandbox: conversation.accessMode,
      approvalPolicy: "on-request",
      developerInstructions: this.buildDeveloperInstructions(conversation),
      mcpConfigPath: remote?.runtime?.mcpConfigPath || null,
      excludeTurns: true,
    });
    return client;
  }

  handle(req, res, url, principal = {}) {
    if (!url.pathname.startsWith("/chat/")) return false;
    const deviceId = String(principal.deviceId || "legacy");
    // Compatibility for installed Android clients whose workspace bridge only
    // allows the established projects endpoint. GET-only, same permissions as
    // the direct overview route; no project writes or wider execution access.
    if (req.method === "GET" && url.pathname === "/chat/projects" && url.searchParams.get("view") === "service-status") {
      Promise.resolve().then(() => workspaceOverview({ workDir: this.codexWorkDir, dataDir: this.dataDir,
        includeAllServices: Boolean(principal.admin || principal.fullServerAccess) }))
        .then(payload => this.sendJson(res, 200, payload))
        .catch(() => this.sendJson(res, 503, { error: "暂时无法读取服务状态，请重试" }));
      return true;
    }
    if (this.workspace.handle(req, res, url, principal)) return true;

    if (req.method === "GET" && url.pathname === "/chat/conversations") {
      const query = String(url.searchParams.get("q") || "").trim().slice(0, 200);
      const project = url.searchParams.get("project");
      const projectId = url.searchParams.get("projectId");
      const entries = query ? this.store.search(query, { limit: 100 }) : this.store.listMetadata();
      const conversations = entries
        .filter((conversation) => !conversation.archived)
        .filter((conversation) => {
          if (projectId !== null && projectId !== "") {
            if (projectId === "__none__") return !this.workspace?.projectFor(conversation);
            return conversation.workspaceProjectId === projectId;
          }
          if (project === null) return true;
          const linked = this.workspace?.projectFor(conversation);
          if (project === "__none__") return !linked && !conversation.project;
          if (ID_PATTERN.test(project)) return conversation.workspaceProjectId === project;
          const resolvedName = linked ? linked.name : String(conversation.project || "");
          return resolvedName === project;
        })
        .filter((conversation) => url.searchParams.get("attachments") !== "1" || conversation.hasAttachments)
        .map((conversation) => ({ ...this.publicConversation(conversation, false),
          ...(query ? { matchingMessageId: conversation.matchingMessageId,
            searchSnippet: conversation.snippet } : {}) }))
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
      const activeConversationIds = [...this.activeTurns.values()]
        .filter((turn) => !turn.finished).map((turn) => turn.conversationId);
      this.sendJson(res, 200, { activeConversationId: activeConversationIds[0] || null,
        activeConversationIds, maxConcurrentTasks: this.maxConcurrentTurns, conversations,
        currentDeviceLabel: this.deviceLabel(deviceId) });
      return true;
    }

    if (req.method === "GET" && url.pathname === "/chat/workspace-overview") {
      const clusterOnly = url.searchParams.get("scope") === "cluster";
      Promise.resolve().then(() => workspaceOverview({ workDir: this.codexWorkDir, dataDir: this.dataDir, includeAllServices: Boolean(principal.admin || principal.fullServerAccess), clusterOnly }))
        .then((payload) => this.sendJson(res, 200, payload))
        .catch(() => this.sendJson(res, 503, { error: "暂时无法读取项目与服务状态" }));
      return true;
    }

    if (req.method === "GET" && url.pathname === "/chat/capabilities") {
      this.readCapabilities(res, url.searchParams.get("codexProfile"));
      return true;
    }

    if (req.method === "GET" && url.pathname === "/chat/usage") {
      this.readAccountUsage(res, url.searchParams.get("conversationId"));
      return true;
    }

    if (req.method === "GET" && url.pathname === "/chat/usage/all") {
      this.readAllAccountUsages(res, { force: url.searchParams.get("force") === "1" });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/chat/usage/reset") {
      this.consumeRateLimitReset(res, url.searchParams.get("conversationId"));
      return true;
    }

    if (req.method === "POST" && url.pathname === "/chat/conversations") {
      this.readJsonBody(req, 16 * 1024, (error, body) => {
        if (error) {
          this.sendJson(res, 400, { error: error.message });
          return;
        }
        try {
          const rawWorkDir = typeof body?.workDir === "string" ? body.workDir.trim() : "";
          const projectIdFromWorkDir = rawWorkDir.startsWith("project:") ? rawWorkDir.slice("project:".length) : null;
          const conversation = this.createConversation(
            body?.title, body?.model, body?.reasoning, body?.accessMode,
            projectIdFromWorkDir ? "" : rawWorkDir,
            body?.codexProfile,
            body?.workspaceProjectId ?? projectIdFromWorkDir);
          this.sendJson(res, 201, { conversation: this.publicConversation(conversation) });
        } catch (createError) {
          this.sendJson(res, 400, { error: createError.message || "无法创建对话" });
        }
      });
      return true;
    }

    const messageMatch = url.pathname.match(/^\/chat\/conversations\/([a-f0-9-]{36})\/messages$/);
    if (req.method === "GET" && messageMatch) {
      const before = url.searchParams.get("before");
      const limit = url.searchParams.get("limit");
      if ((before !== null && !/^\d+$/.test(before)) ||
          (limit !== null && !/^[1-9]\d*$/.test(limit))) {
        this.sendJson(res, 400, { error: "分页参数无效" });
        return true;
      }
      const dayWindow = url.searchParams.get("window") === "24h";
      const until = url.searchParams.get("until");
      if (dayWindow && (before === null || (until !== null && !Number.isFinite(Date.parse(until))))) {
        this.sendJson(res, 400, { error: "历史时间范围无效" });
        return true;
      }
      const conversation = dayWindow ? this.store.loadDay(messageMatch[1], { before: Number(before), until })
        : this.store.loadPage(messageMatch[1], {
        ...(before !== null ? { before: Number(before) } : {}),
        limit: Math.min(100, Number(limit || 40)),
      });
      if (!conversation || conversation.archived) this.sendJson(res, 404, { error: "对话不存在" });
      else this.sendJson(res, 200, { conversation: this.publicConversation(conversation) });
      return true;
    }
    if (req.method === "POST" && messageMatch) {
      this.createMessage(req, res, messageMatch[1], deviceId);
      return true;
    }

    const turnsMatch = url.pathname.match(/^\/chat\/conversations\/([a-f0-9-]{36})\/turns$/);
    if (req.method === "GET" && turnsMatch) {
      const turnsData = this.store.loadTurnsData(turnsMatch[1]);
      if (turnsData) {
        if (turnsData.archived) {
          this.sendJson(res, 404, { error: "对话不存在" });
          return true;
        }
        const payload = turnsData.cachedConversation
          ? this.publicConversationTurns(turnsData.cachedConversation)
          : this.publicConversationTurnsFromRows(turnsMatch[1], turnsData.rows);
        this.sendJson(res, 200, payload);
        return true;
      }
      const conversation = this.readConversation(turnsMatch[1]);
      if (!conversation || conversation.archived) {
        this.sendJson(res, 404, { error: "对话不存在" });
        return true;
      }
      this.sendJson(res, 200, this.publicConversationTurns(conversation));
      return true;
    }

    const syncMatch = url.pathname.match(/^\/chat\/conversations\/([a-f0-9-]{36})\/sync$/);
    if (req.method === "GET" && syncMatch) {
      const conversation = this.store.loadLatest(syncMatch[1]) || this.readConversation(syncMatch[1]);
      if (!conversation || conversation.archived) {
        this.sendJson(res, 404, { error: "对话不存在" });
        return true;
      }
      this.sendJson(res, 200, this.publicConversationDelta(conversation));
      return true;
    }

    const eventsMatch = url.pathname.match(
      /^\/chat\/conversations\/([a-f0-9-]{36})\/events$/);
    if (req.method === "GET" && eventsMatch) {
      const limit = url.searchParams.get("limit");
      if (limit !== null && !/^[1-9]\d*$/.test(limit)) {
        this.sendJson(res, 400, { error: "分页参数无效" });
        return true;
      }
      this.subscribeConversation(req, res, eventsMatch[1], "latest");
      return true;
    }

    const artifactTicketMatch = url.pathname.match(
      /^\/chat\/conversations\/([a-f0-9-]{36})\/messages\/([a-f0-9-]{36})\/artifacts\/([a-f0-9-]{36})\/download-ticket$/);
    if (req.method === "POST" && artifactTicketMatch) {
      const issued = this.issueArtifactDownloadToken(
        artifactTicketMatch[1], artifactTicketMatch[2], artifactTicketMatch[3]);
      if (issued.errorStatus) {
        this.sendJson(res, issued.errorStatus, { error: issued.error });
        return true;
      }
      const relativeUrl = `/vault-api/chat/artifact-downloads/${issued.token}`;
      this.sendJson(res, 200, {
        url: this.downloadOrigin ? `${this.downloadOrigin}${relativeUrl}` : relativeUrl,
        token: issued.token,
        name: issued.name,
        size: issued.size,
        mimeType: issued.mimeType,
        expiresAt: issued.expiresAt,
      });
      return true;
    }

    const artifactMatch = url.pathname.match(
      /^\/chat\/conversations\/([a-f0-9-]{36})\/messages\/([a-f0-9-]{36})\/artifacts\/([a-f0-9-]{36})(\/preview)?$/);
    if ((req.method === "GET" || req.method === "HEAD") && artifactMatch) {
      if (artifactMatch[4]) {
        if (req.method !== "GET") {
          this.sendJson(res, 405, { error: "不支持此请求方法" });
          return true;
        }
        this.previewArtifact(res, artifactMatch[1], artifactMatch[2], artifactMatch[3]);
      } else {
        this.downloadArtifact(req, res, artifactMatch[1], artifactMatch[2], artifactMatch[3]);
      }
      return true;
    }

    const streamMatch = url.pathname.match(
      /^\/chat\/conversations\/([a-f0-9-]{36})\/messages\/([a-f0-9-]{36})\/stream\/([a-zA-Z0-9_-]{1,160})$/);
    if (req.method === "GET" && streamMatch) {
      this.streamDetails(res, streamMatch[1], streamMatch[2], streamMatch[3]);
      return true;
    }

    const interruptMatch = url.pathname.match(
      /^\/chat\/conversations\/([a-f0-9-]{36})\/interrupt$/);
    if (req.method === "POST" && interruptMatch) {
      this.interruptConversation(res, interruptMatch[1], deviceId);
      return true;
    }

    const forkMatch = url.pathname.match(
      /^\/chat\/conversations\/([a-f0-9-]{36})\/fork$/);
    if (req.method === "POST" && forkMatch) {
      this.forkConversation(req, res, forkMatch[1]);
      return true;
    }

    const compactMatch = url.pathname.match(
      /^\/chat\/conversations\/([a-f0-9-]{36})\/compact$/);
    if (req.method === "POST" && compactMatch) {
      this.compactConversation(res, compactMatch[1]);
      return true;
    }

    const reviewMatch = url.pathname.match(
      /^\/chat\/conversations\/([a-f0-9-]{36})\/review$/);
    if (req.method === "POST" && reviewMatch) {
      this.startReview(req, res, reviewMatch[1], deviceId);
      return true;
    }

    const approvalMatch = url.pathname.match(
      /^\/chat\/conversations\/([a-f0-9-]{36})\/approvals\/([a-f0-9-]{36})$/);
    if (req.method === "POST" && approvalMatch) {
      this.resolveApproval(req, res, approvalMatch[1], approvalMatch[2], deviceId);
      return true;
    }

    const conversationMatch = url.pathname.match(/^\/chat\/conversations\/([a-f0-9-]{36})$/);
    if (req.method === "GET" && conversationMatch) {
      const limit = url.searchParams.get("limit");
      if (limit !== null && !/^[1-9]\d*$/.test(limit)) {
        this.sendJson(res, 400, { error: "分页参数无效" });
        return true;
      }
      const conversation = url.searchParams.get("view") === "page"
        ? this.store.loadPage(conversationMatch[1], { limit: Math.min(100, Number(limit || 40)) })
        : this.store.loadLatest(conversationMatch[1]);
      if (!conversation || conversation.archived) {
        this.sendJson(res, 404, { error: "对话不存在" });
        return true;
      }
      this.sendJson(res, 200, { conversation: this.publicConversation(conversation) });
      return true;
    }
    if (req.method === "PATCH" && conversationMatch) {
      this.updateConversationSettings(req, res, conversationMatch[1]);
      return true;
    }
    if (req.method === "DELETE" && conversationMatch) {
      const conversation = this.readConversation(conversationMatch[1]);
      if (!conversation) {
        this.sendJson(res, 404, { error: "对话不存在" });
        return true;
      }
      if (this.activeFor(conversation.id) || conversation.messages.some((message) =>
          message.role === "assistant" && ["queued", "running"].includes(message.status))) {
        this.sendJson(res, 409, { error: "请先暂停任务或等待完成，再归档对话" });
        return true;
      }
      conversation.archived = true;
      conversation.updatedAt = new Date().toISOString();
      this.writeConversation(conversation);
      this.sendJson(res, 200, { ok: true });
      return true;
    }

    this.sendJson(res, 404, { error: "聊天接口不存在" });
    return true;
  }

  forkConversation(req, res, conversationId) {
    this.readJsonBody(req, 8 * 1024, (error, body) => {
      if (error) { this.sendJson(res, 400, { error: error.message }); return; }
      const source = this.readConversation(conversationId);
      if (!source || source.archived) {
        this.sendJson(res, 404, { error: "对话不存在" });
        return;
      }
      if (this.activeFor(conversationId)) {
        this.sendJson(res, 409, { error: "当前轮次完成后才能创建分支" });
        return;
      }
      void (async () => {
        try {
          const client = await this.resumeOnClient(source);
          const requestedTurnId = String(body?.lastTurnId || "");
          const params = { threadId: source.codexThreadId };
          if (requestedTurnId) params.lastTurnId = requestedTurnId;
          const result = await client.request("thread/fork", params);
          const now = new Date().toISOString();
          const conversation = structuredClone(source);
          conversation.id = crypto.randomUUID();
          conversation.codexThreadId = result.thread.id;
          conversation.forkedFromConversationId = source.id;
          conversation.forkedFromThreadId = source.codexThreadId;
          conversation.title = `${source.title} · 分支`.slice(0, 60);
          conversation.createdAt = now;
          conversation.updatedAt = now;
          conversation.archived = false;
          if (requestedTurnId) {
            const lastIndex = conversation.messages.findIndex(
              (message) => message.codexTurnId === requestedTurnId);
            if (lastIndex >= 0) conversation.messages = conversation.messages.slice(0, lastIndex + 1);
          }
          this.writeConversation(conversation);
          this.sendJson(res, 201, { conversation: this.publicConversation(conversation) });
        } catch (forkError) {
          this.sendJson(res, 500, { error: forkError.message || "无法创建对话分支" });
        }
      })();
    });
  }

  compactConversation(res, conversationId) {
    const conversation = this.readConversation(conversationId);
    if (!conversation || conversation.archived) {
      this.sendJson(res, 404, { error: "对话不存在" });
      return;
    }
    if (this.activeFor(conversationId)) {
      this.sendJson(res, 409, { error: "当前轮次完成后才能压缩上下文" });
      return;
    }
    void (async () => {
      try {
        const client = await this.resumeOnClient(conversation);
        await client.request("thread/compact/start", { threadId: conversation.codexThreadId });
        conversation.contextCompaction = {
          status: "requested", requestedAt: new Date().toISOString(),
        };
        conversation.updatedAt = new Date().toISOString();
        this.writeConversation(conversation);
        this.sendJson(res, 202, { ok: true, conversation: this.publicConversation(conversation) });
      } catch (compactError) {
        this.sendJson(res, 500, { error: compactError.message || "无法压缩上下文" });
      }
    })();
  }

  startReview(req, res, conversationId, deviceId = "legacy") {
    this.readJsonBody(req, 8 * 1024, (error, body) => {
      if (error) { this.sendJson(res, 400, { error: error.message }); return; }
      const conversation = this.readConversation(conversationId);
      if (!conversation || conversation.archived) {
        this.sendJson(res, 404, { error: "对话不存在" });
        return;
      }
      if (this.activeFor(conversationId) || this.activeTurns.size >= this.maxConcurrentTurns || this.workspace.conflict(conversation)) {
        this.sendJson(res, 409, { error: "当前会话正在执行或并发任务已满，请稍后再审查" });
        return;
      }
      let target = { type: "uncommittedChanges" };
      const requestedType = String(body?.type || "uncommittedChanges");
      if (requestedType === "custom") {
        const instructions = String(body?.instructions || "").trim().slice(0, 4000);
        if (!instructions) { this.sendJson(res, 400, { error: "请输入审查要求" }); return; }
        target = { type: "custom", instructions };
      } else if (requestedType === "baseBranch") {
        const branch = String(body?.branch || "").trim().slice(0, 200);
        if (!branch) { this.sendJson(res, 400, { error: "请输入基准分支" }); return; }
        target = { type: "baseBranch", branch };
      } else if (requestedType === "commit") {
        const sha = String(body?.sha || "").trim();
        if (!/^[0-9a-f]{7,40}$/.test(sha)) {
          this.sendJson(res, 400, { error: "提交编号无效" }); return;
        }
        target = { type: "commit", sha, title: String(body?.title || "").slice(0, 200) };
      } else if (requestedType !== "uncommittedChanges") {
        this.sendJson(res, 400, { error: "不支持这个审查目标" }); return;
      }
      this.activeTurns.set(conversationId, { conversationId, finished: false, mode: "starting-review" });
      void (async () => {
        try {
          const client = await this.resumeOnClient(conversation);
          const now = new Date().toISOString();
          const assistant = {
            id: crypto.randomUUID(), role: "assistant", text: "", attachments: [],
            createdAt: now, startedAt: now, status: "running",
            activity: [{ type: "review", label: "正在审查代码", status: "running" }],
            stream: [], review: true,
          };
          conversation.messages.push(assistant);
          conversation.updatedAt = now;
          this.writeConversation(conversation);
          const active = {
            conversationId, messageId: assistant.id, userId: null, client,
            ownerDeviceId: deviceId,
            threadId: conversation.codexThreadId, turnId: null, turnStarted: false,
            finalResponse: "", finished: false, pendingSteers: [],
            pendingApprovals: new Map(), codexHome: this.profileFor(conversation).codexHome,
            mode: "review",
          };
          this.activeTurns.set(conversationId, active);
          this.armActiveIdleTimeout(active);
          const result = await client.request("review/start", {
            threadId: conversation.codexThreadId, delivery: "inline", target,
          });
          if (this.activeFor(conversationId) !== active || active.finished) {
            this.sendJson(res, 202, { conversation: this.publicConversation(this.readConversation(conversationId) || conversation) });
            return;
          }
          active.turnId = result.turn?.id || active.turnId;
          const latest = this.readConversation(conversationId) || conversation;
          const latestAssistant = latest.messages.find((message) => message.id === assistant.id);
          if (latestAssistant) latestAssistant.codexTurnId = active.turnId;
          this.writeConversation(latest);
          this.sendJson(res, 202, { conversation: this.publicConversation(latest) });
        } catch (reviewError) {
          if (this.activeFor(conversationId)) {
            this.failActive(reviewError.message || "无法启动代码审查", conversationId);
          }
          if (!res.headersSent) this.sendJson(res, 500, { error: reviewError.message || "无法启动代码审查" });
        }
      })();
    });
  }

  updateConversationSettings(req, res, conversationId) {
    this.readJsonBody(req, 16 * 1024, (error, body) => {
      if (error) {
        this.sendJson(res, 400, { error: error.message });
        return;
      }
      const conversation = this.readConversation(conversationId);
      if (!conversation || conversation.archived) {
        this.sendJson(res, 404, { error: "对话不存在" });
        return;
      }
      const hasTitle = Object.hasOwn(body || {}, "title");
      if (hasTitle && (typeof body.title !== "string" || !body.title.trim() || body.title.trim().length > 100 || /[\x00-\x1f]/.test(body.title))) {
        this.sendJson(res, 400, { error: "对话名称须为 1–100 个字符" }); return;
      }
      const hasPinned = Object.hasOwn(body || {}, "pinned");
      const hasProject = Object.hasOwn(body || {}, "project");
      const hasWorkspaceProjectId = Object.hasOwn(body || {}, "workspaceProjectId");
      const rawWorkDirValue = Object.hasOwn(body || {}, "workDir") ? body.workDir : undefined;
      const isProjectEncodedWorkDir = rawWorkDirValue === "" || rawWorkDirValue === null ||
        (typeof rawWorkDirValue === "string" && rawWorkDirValue.trim().startsWith("project:"));
      if ((hasPinned && typeof body.pinned !== "boolean") ||
          (hasProject && (typeof body.project !== "string" || body.project.length > 80 || /[\x00-\x1f]/.test(body.project)))) {
        this.sendJson(res, 400, { error: "置顶或项目分组格式无效" });
        return;
      }
      const metadataOnly = (hasPinned || hasProject || hasTitle) && !hasWorkspaceProjectId && Object.keys(body).every((key) =>
        key === "pinned" || key === "project" || key === "title");
      if (metadataOnly) {
        if (hasTitle) conversation.title = body.title.trim();
        if (hasPinned) conversation.pinned = body.pinned;
        if (hasProject) conversation.project = body.project.trim();
        conversation.updatedAt = new Date().toISOString();
        this.writeConversation(conversation);
        this.sendJson(res, 200, { conversation: this.publicConversation(conversation) });
        return;
      }
      const projectBindingOnly = (hasWorkspaceProjectId || (Object.hasOwn(body || {}, "workDir") && isProjectEncodedWorkDir)) &&
        Object.keys(body).every((key) => key === "workspaceProjectId" || key === "workDir" || key === "pinned" || key === "title");
      if (projectBindingOnly) {
        if (this.activeRemoteRuntimeFor(conversation)) {
          this.sendJson(res, 409, { error: "远程协助会话暂不支持切换项目" });
          return;
        }
        if (conversation.messages.some((message) =>
          message.status === "queued" || message.status === "running")) {
          this.sendJson(res, 409, { error: "当前对话正在处理，完成后再切换项目" });
          return;
        }
        const requestedProjectId = hasWorkspaceProjectId
          ? String(body.workspaceProjectId || "").trim()
          : (typeof rawWorkDirValue === "string" && rawWorkDirValue.trim().startsWith("project:")
            ? rawWorkDirValue.trim().slice("project:".length) : "");
        const prevProject = this.workspace?.projectFor(conversation) || null;
        const prevName = prevProject?.name || conversation.project || "";
        let nextProject = null;
        if (requestedProjectId) {
          nextProject = this.workspace?.projectById(requestedProjectId) || null;
          if (!nextProject) {
            this.sendJson(res, 404, { error: "项目不存在" });
            return;
          }
        }
        if (hasTitle) conversation.title = body.title.trim();
        if (hasPinned) conversation.pinned = body.pinned;
        const prevId = prevProject?.id || null;
        const nextId = nextProject?.id || null;
        conversation.workspaceProjectId = nextId;
        conversation.project = nextProject ? nextProject.name : "";
        conversation.workDir = nextProject ? this.workspace.ensureProjectDir(nextProject) : null;
        if (conversation.codexThreadId && prevId !== nextId) {
          conversation.projectSwitchNotice = {
            fromName: prevName,
            toName: nextProject ? nextProject.name : "",
            instructions: nextProject ? String(nextProject.instructions || "") : "",
            workDir: this.effectiveWorkDir(conversation),
          };
        }
        conversation.updatedAt = new Date().toISOString();
        this.writeConversation(conversation);
        this.sendJson(res, 200, { conversation: this.publicConversation(conversation) });
        return;
      }
      const explicitProfile = Object.hasOwn(body || {}, "codexProfile");
      const currentProfile = this.profileFor(conversation);
      // Installed Android bridges only send model, effort and access mode.
      const inferredProfile = !explicitProfile && typeof body?.model === "string" &&
        body.model.startsWith("gemini:") ? "antigravity" : currentProfile.id;
      const targetProfile = this.codexProfiles[explicitProfile ? String(body.codexProfile || "") : inferredProfile];
      if(!targetProfile || !this.allowedCodexProfiles.has(targetProfile.id)) {this.sendJson(res,403,{error:"该账号不可用"});return;}
      const requestedModel = body?.model == null
        ? (this.modelAllowed(conversation.model, targetProfile.id)
          ? conversation.model : this.defaultModelFor(targetProfile.id))
        : body.model;
      let requestedReasoning = body?.reasoning == null
        ? this.reasoningFor(requestedModel,targetProfile.id,conversation.reasoning)
        : body.reasoning;
      // A model switch may carry an effort from the previous model's slider.
      // Only normalize known effort names; model and access checks remain strict.
      if (targetProfile.provider === "antigravity" && ALLOWED_REASONING.has(requestedReasoning)) {
        requestedReasoning = this.reasoningFor(requestedModel, targetProfile.id, requestedReasoning);
      }
      const requestedAccess = body?.accessMode == null
        ? (ALLOWED_ACCESS.has(conversation.accessMode)
          ? conversation.accessMode : "danger-full-access")
        : body.accessMode;
      if (!this.modelAllowed(requestedModel, targetProfile.id) ||
          (!ALLOWED_REASONING.has(requestedReasoning) || this.reasoningFor(requestedModel,targetProfile.id,requestedReasoning)!==requestedReasoning) ||
          !ALLOWED_ACCESS.has(requestedAccess)) {
        this.sendJson(res, 400, { error: "模型、智能程度或访问权限不可用" });
        return;
      }
      if (conversation.messages.some((message) =>
        message.status === "queued" || message.status === "running")) {
        this.sendJson(res, 409, { error: "当前对话正在处理，完成后再切换" });
        return;
      }
      const route = m => String(m).startsWith('stellarbit:') ? 'stellarbit' : String(m).startsWith('autodl:') ? 'autodl' : DEEPSEEK_MODELS.has(m) ? 'deepseek' : 'default';
      const providerChanged = route(requestedModel) !== route(conversation.model);
      if (conversation.codexThreadId && providerChanged) {
        conversation.codexThreadId = null;
        conversation.replayHistoryOnNextTurn = true;
      }
      let requestedWorkDir = Object.hasOwn(conversation, "workDir")
        ? conversation.workDir : this.codexWorkDir;
      if (Object.hasOwn(body || {}, "workDir")) {
        try {
          requestedWorkDir = this.normalizeWorkDir(body.workDir);
        } catch (workDirError) {
          this.sendJson(res, 400, { error: workDirError.message || "项目目录不可用" });
          return;
        }
      }
      let requestedProfile = targetProfile;
      if (explicitProfile || targetProfile.id !== currentProfile.id) {
        requestedProfile = targetProfile;
        if (!requestedProfile) {
          this.sendJson(res, 400, { error: "Codex 账号不可用" });
          return;
        }
        if (!this.allowedCodexProfiles.has(requestedProfile.id)) {
          this.sendJson(res, 403, { error: "该用户不能使用这个 Codex 账号" });
          return;
        }
        const profileChanged = requestedProfile.id !== this.profileFor(conversation).id;
        if (profileChanged && conversation.codexThreadId) {
          conversation.codexThreadId = null;
          conversation.replayHistoryOnNextTurn = true;
        } else if (profileChanged && Array.isArray(conversation.messages) && conversation.messages.length > 0) {
          conversation.replayHistoryOnNextTurn = true;
        }
        if (!conversation.codexThreadId && !(Array.isArray(conversation.messages) && conversation.messages.length > 0) && !Object.hasOwn(body || {}, "workDir")) {
          requestedWorkDir = requestedProfile.id === "default" ? "" : requestedProfile.workDir;
        }
      }
      conversation.model = requestedModel;
      conversation.reasoning = requestedReasoning;
      conversation.accessMode = requestedAccess;
      conversation.workDir = requestedWorkDir;
      conversation.codexProfile = requestedProfile.id;
      if (hasPinned) conversation.pinned = body.pinned;
      if (hasProject) conversation.project = body.project.trim();
      conversation.updatedAt = new Date().toISOString();
      this.writeConversation(conversation);
      this.sendJson(res, 200, { conversation: this.publicConversation(conversation) });
    });
  }

  createMessage(req, res, conversationId, deviceId = "legacy", parsedBody) {
    const readBody = parsedBody === undefined ? this.readJsonBody : (_req, _limit, cb) => cb(null, parsedBody);
    readBody(req, 64 * 1024, (error, body) => {
      if (error) {
        this.sendJson(res, 400, { error: error.message });
        return;
      }
      const conversation = this.readConversation(conversationId);
      if (!conversation || conversation.archived) {
        this.sendJson(res, 404, { error: "对话不存在" });
        return;
      }
      if (!this.profileAllowed(conversation)) {
        this.sendJson(res, 403, { error: "该对话属于未授权的 Codex 账号，请新建玄遇对话" });
        return;
      }
      const text = String(body?.text || "").trim();
      const fastMode = body?.fastMode === true && !this.profileFor(conversation).provider &&
        /^gpt-/.test(conversation.model);
      const rawToolMode = String(body?.toolMode || "").trim();
      const toolMode = ["canvas", "research", "research_run", "image", "search"].includes(rawToolMode) ? rawToolMode : "";
      const attachmentIds = Array.isArray(body?.attachmentIds)
        ? [...new Set(body.attachmentIds.map(String))].slice(0, 8)
        : [];
      const clientRequestId = String(body?.clientRequestId || "");
      if (clientRequestId && !/^[a-zA-Z0-9_-]{8,128}$/.test(clientRequestId)) {
        this.sendJson(res, 400, { error: "消息请求标识无效" });
        return;
      }
      const requestFingerprint = crypto.createHash("sha256")
        .update(JSON.stringify({ text, attachmentIds, toolMode, ...(fastMode ? { fastMode } : {}) })).digest("hex");
      if (clientRequestId) {
        const duplicate = conversation.messages.find((message) => message.role === "user" &&
          message.senderDeviceId === deviceId && message.clientRequestId === clientRequestId);
        if (duplicate) {
          if (duplicate.requestFingerprint !== requestFingerprint) {
            this.sendJson(res, 409, { error: "该发送标识已用于另一条消息，请重新发送" });
          } else {
            this.sendJson(res, 200, { conversation: this.publicConversation(conversation),
              messageId: duplicate.id, duplicate: true, steered: Boolean(duplicate.steeredInto) });
          }
          return;
        }
      }
      if (this.quotaExhausted) {
        this.sendJson(res, 429, { error: QUOTA_EXHAUSTED_MESSAGE });
        return;
      }
      const attachments = attachmentIds.map((id) => this.readUpload(id)).filter(Boolean);
      if (!text && !attachments.length) {
        this.sendJson(res, 400, { error: "请输入消息或添加附件" });
        return;
      }
      if (Buffer.byteLength(text, "utf8") > 48 * 1024) {
        this.sendJson(res, 413, { error: "消息内容过长" });
        return;
      }
      const now = new Date().toISOString();
      const userMessage = {
        id: crypto.randomUUID(),
        role: "user",
        text,
        ...(toolMode ? { toolMode } : {}),
        ...(fastMode ? { fastMode: true } : {}),
        senderDeviceId: deviceId,
        ...(clientRequestId ? { clientRequestId, requestFingerprint } : {}),
        attachments: attachments.map(({ path: ignored, ...attachment }) => attachment),
        createdAt: now,
        status: "queued",
      };
      const active = this.activeFor(conversation.id);
      const activeAssistant = active?.conversationId === conversation.id &&
          active?.ownerDeviceId === deviceId
        ? conversation.messages.find((message) =>
          message.id === active.messageId && message.role === "assistant")
        : null;
      if (activeAssistant) {
        if (active.pendingApprovals?.size) {
          for (const [pendingId, pendingEntry] of [...active.pendingApprovals.entries()]) {
            if (pendingEntry?.method !== "item/tool/requestUserInput") continue;
            active.pendingApprovals.delete(pendingId);
            const streamApproval = (activeAssistant.stream || []).find((item) =>
              item.kind === "approval" && item.approvalId === pendingId && item.status === "pending");
            if (streamApproval) {
              streamApproval.status = "accepted";
              streamApproval.resolutionLabel = "已改用文字回复";
              streamApproval.resolvedAt = now;
            }
          }
        }
        userMessage.status = "running";
        userMessage.steeredInto = activeAssistant.id;
        userMessage.steerAtStreamIndex = Array.isArray(activeAssistant.stream)
          ? activeAssistant.stream.length
          : 0;
        conversation.messages.push(userMessage);
        this.addActivity(activeAssistant, "steer", "已接收补充要求，正在调整处理方向", "completed");
        conversation.updatedAt = now;
        this.writeConversation(conversation);
        if (clientRequestId) this.store.save(conversation, { immediate: true });
        const inputs = this.buildInputs(conversation, userMessage, attachments, false);
        const pending = !active.turnId || !active.turnStarted;
        this.sendJson(res, 202, {
          conversation: this.publicConversation(conversation),
          messageId: userMessage.id,
          steered: true,
          pending,
        });
        if (pending) {
          active.pendingSteers.push({ userMessageId: userMessage.id, inputs });
        } else {
          this.sendSteer(userMessage.id, inputs, active);
        }
        return;
      }
      const assistantMessage = {
        id: crypto.randomUUID(),
        role: "assistant",
        text: "",
        ...(toolMode ? { toolMode } : {}),
        attachments: [],
        createdAt: now,
        status: "queued",
        activity: [{ type: "queue", label: "消息已送达服务器", status: "completed" }],
        replyTo: userMessage.id,
      };
      conversation.messages.push(userMessage, assistantMessage);
      if (conversation.messages.filter((message) => message.role === "user").length === 1) {
        const titleSource = text || attachments[0]?.name || "附件对话";
        conversation.title = titleSource.replace(/\s+/g, " ").slice(0, 28);
      }
      conversation.updatedAt = now;
      this.writeConversation(conversation);
      if (clientRequestId) this.store.save(conversation, { immediate: true });
      this.sendJson(res, 202, {
        conversation: this.publicConversation(conversation),
        messageId: userMessage.id,
      });
      setImmediate(() => this.runNext());
    });
  }

  async readAccountUsage(res, conversationId = null) {
    return this._usage().readAccountUsage(res, conversationId);
  }

  async readAllAccountUsages(res, options = {}) {
    return this._usage().readAllAccountUsages(res, options);
  }

  withConversationUsage(payload, conversationId) {
    return this._usage().withConversationUsage(payload, conversationId);
  }

  async consumeRateLimitReset(res, conversationId = null) {
    return this._usage().consumeRateLimitReset(res, conversationId);
  }

  interruptConversation(res, conversationId, deviceId = "legacy") {
    const conversation = this.readConversation(conversationId);
    if (!conversation || conversation.archived) {
      this.sendJson(res, 404, { error: "对话不存在" });
      return;
    }
    const current = this.activeFor(conversationId);
    if (!current || current.conversationId !== conversationId || current.finished) {
      this.sendJson(res, 409, { error: "当前对话没有正在执行的任务" });
      return;
    }
    current.interruptRequested = true;
    const assistant = conversation.messages.find((message) => message.id === current.messageId);
    if (assistant) {
      this.addActivity(assistant, "pause", "正在暂停当前执行", "running");
      conversation.updatedAt = new Date().toISOString();
      this.writeConversation(conversation);
    }
    this.requestActiveInterrupt(current);
    this.sendJson(res, 202, {
      ok: true,
      conversation: this.publicConversation(conversation),
    });
  }

  requestActiveInterrupt(current = this.active) {
    if (!current?.interruptRequested || !current.threadId || !current.turnId ||
        current.interruptSent || current.finished) return;
    current.interruptSent = true;
    current.client.request("turn/interrupt", {
      threadId: current.threadId,
      turnId: current.turnId,
    }).catch((error) => {
      if (this.activeFor(current.conversationId) !== current) return;
      current.interruptSent = false;
      current.interruptRequested = false;
      const conversation = this.readConversation(current.conversationId);
      const assistant = conversation?.messages.find((message) => message.id === current.messageId);
      if (assistant) {
        this.addActivity(
          assistant, "pause", `暂停失败：${String(error.message || error).slice(0, 100)}`, "failed");
        conversation.updatedAt = new Date().toISOString();
        this.writeConversation(conversation);
      }
    });
  }

  failSteer(conversationId, userMessageId, error) {
    const conversation = this.readConversation(conversationId);
    if (!conversation) return;
    const user = conversation.messages.find((message) => message.id === userMessageId);
    const assistant = conversation.messages.find((message) => message.id === this.activeFor(conversationId)?.messageId);
    const detail = String(error.message || error);
    if (user && /no active turn|not steerable|active turn/i.test(detail) &&
        !conversation.messages.some((message) => message.replyTo === userMessageId)) {
      user.status = "queued";
      delete user.steeredInto;
      conversation.messages.push({
        id: crypto.randomUUID(),
        role: "assistant",
        text: "",
        attachments: [],
        createdAt: new Date().toISOString(),
        status: "queued",
        activity: [{
          type: "queue",
          label: "上一轮刚刚结束，补充要求已自动转为下一轮",
          status: "completed",
        }],
        replyTo: userMessageId,
      });
      if (assistant) this.addActivity(
        assistant, "steer", "补充要求已衔接到下一轮", "completed");
      conversation.updatedAt = new Date().toISOString();
      this.writeConversation(conversation);
      setImmediate(() => this.runNext());
      return;
    }
    if (user) user.status = "failed";
    if (assistant) this.addActivity(
      assistant, "steer", `补充要求未能送达：${detail.slice(0, 100)}`, "failed");
    conversation.updatedAt = new Date().toISOString();
    this.writeConversation(conversation);
  }

  sendSteer(userMessageId, inputs, current = this.active) {
    if (!current?.turnId || !current.threadId || !current.turnStarted) return;
    current.client.request("turn/steer", {
      threadId: current.threadId,
      expectedTurnId: current.turnId,
      input: inputs,
      clientUserMessageId: userMessageId,
    }).catch((error) => this.failSteer(current.conversationId, userMessageId, error));
  }

  flushPendingSteers(current = this.active) {
    if (!current?.turnStarted || !current.turnId) return;
    const pendingSteers = current.pendingSteers.splice(0);
    for (const pendingSteer of pendingSteers) {
      this.sendSteer(pendingSteer.userMessageId, pendingSteer.inputs, current);
    }
  }

  recover() {
    const recoveredAt = Date.now();
    for (const metadata of this.store.listMetadata()) {
      const conversation = this.readConversation(metadata.id);
      if (!conversation) continue;
      let changed = false;
      for (let index = 0; index < conversation.messages.length; index += 1) {
        const message = conversation.messages[index];
        for (const entry of message.stream || []) {
          if (entry.kind === "approval" && entry.status === "pending") {
            entry.status = "expired";
            entry.resolvedAt = new Date().toISOString();
            changed = true;
          }
        }
        if (message.role === "assistant" &&
            (message.status === "queued" || message.status === "running")) {
          const activityTime = Date.parse(message.status === "running"
            ? conversation.updatedAt || message.startedAt || message.createdAt
            : message.startedAt || message.createdAt);
          if (Number.isFinite(activityTime) &&
              recoveredAt - activityTime > this.recoveryMaxAgeMs) {
            message.status = "interrupted";
            message.completedAt = new Date(recoveredAt).toISOString();
            message.text = message.text ||
              "服务恢复时发现该任务已等待过久，已停止自动重试。请重新发送任务。";
            for (const entry of message.stream || []) {
              if (entry.status === "running" || entry.status === "pending") {
                entry.status = "interrupted";
              }
            }
            message.activity = [...(message.activity || []).filter(
              (entry) => entry.status !== "running"), {
              type: "pause", label: "历史任务已停止自动重试", status: "completed",
            }].slice(-12);
            const originalUser = conversation.messages.find(
              (candidate) => candidate.id === message.replyTo && candidate.role === "user");
            if (originalUser && ["queued", "running"].includes(originalUser.status)) {
              originalUser.status = "completed";
            }
            changed = true;
            continue;
          }
        }
        if (message.role === "assistant" && message.status === "running") {
          message.status = "queued";
          changed = true;
          continue;
        }
        if (message.role !== "user" ||
            (message.status !== "queued" && message.status !== "running")) continue;
        if (message.steeredInto) {
          const target = conversation.messages.find((candidate) =>
            candidate.role === "assistant" && candidate.id === message.steeredInto);
          if (target && ["completed", "interrupted", "failed"].includes(target.status)) {
            message.status = target.status === "failed" ? "failed" : "completed";
            changed = true;
            continue;
          }
          if (target && (target.status === "queued" || target.status === "running")) {
            if (message.status !== "running") {
              message.status = "running";
              changed = true;
            }
            continue;
          }
        }
        const ownReply = conversation.messages.find((candidate) =>
          candidate.role === "assistant" && candidate.replyTo === message.id &&
          (candidate.status === "queued" || candidate.status === "running"));
        if (ownReply) {
          if (message.status !== "queued") {
            message.status = "queued";
            changed = true;
          }
          continue;
        }
        const followingAssistant = conversation.messages.slice(index + 1)
          .find((candidate) => candidate.role === "assistant");
        if (followingAssistant &&
            ["completed", "interrupted", "failed"].includes(followingAssistant.status)) {
          message.status = followingAssistant.status === "failed" ? "failed" : "completed";
          changed = true;
        }
      }
      if (changed) {
        conversation.updatedAt = new Date().toISOString();
        this.writeConversation(conversation);
      }
    }
    setImmediate(() => this.runNext());
  }

  nextQueued() {
    for (const { conversation, assistant } of this.workspace.queued()) {
      if (this.workspace.conflict(conversation)) continue;
      const user = conversation.messages.find((message) => message.id === assistant.replyTo);
      if (user) return { conversation, user, assistant };
    }
    return null;
  }

  addActivity(assistant, type, label, status = "running") {
    const last = assistant.activity?.at(-1);
    if (last && last.type === type && last.label === label) {
      last.status = status;
      return;
    }
    assistant.activity = [...(assistant.activity || []), { type, label, status }].slice(-12);
  }

  upsertStream(assistant, id, values) {
    assistant.stream = Array.isArray(assistant.stream) ? assistant.stream : [];
    let entry = assistant.stream.find((item) => item.id === id);
    if (!entry) {
      entry = {
        id,
        kind: values.kind || "activity",
        createdAt: new Date().toISOString(),
        status: "running",
      };
      assistant.stream.push(entry);
    }
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined && value !== null) entry[key] = value;
    }
    return entry;
  }

  approvalChoices(method, params = {}) {
    const makeChoice = (id, label, description, response, outcome = "accepted") => ({
      id, label, description, response, outcome,
    });
    if (method === "item/permissions/requestApproval") {
      const permissions = params.permissions || {};
      return [
        makeChoice(
          "allow-turn", "允许本轮", "只在当前这轮任务中授予请求的权限",
          { permissions, scope: "turn" }),
        makeChoice(
          "allow-session", "在本会话中允许", "本次 Codex 会话内不再重复询问相同权限",
          { permissions, scope: "session" }),
        makeChoice(
          "decline", "拒绝并继续", "不授予权限，让 Codex 尝试其他做法",
          { permissions: {}, scope: "turn" }, "declined"),
      ];
    }
    if (method === "item/tool/requestUserInput") {
      // User questions always use the structured form so the client can add a
      // free-form "Other" answer and render multiple questions consistently.
      return [];
    }
    if (method === "mcpServer/elicitation/request") {
      const properties = params.requestedSchema?.properties;
      const isConfirmation = params.mode === "url" ||
        ((params.mode === "form" || params.mode === "openai/form") &&
          properties && typeof properties === "object" && !Object.keys(properties).length);
      if (!isConfirmation) return [];
      return [
        makeChoice("mcp-accept", params.mode === "url" ? "已完成并继续" : "允许一次",
          params.mode === "url" ? "确认已完成外部授权流程" : "允许这次连接器操作",
          { action: "accept", content: null, _meta: null }),
        makeChoice("mcp-decline", "拒绝", "不授权，继续当前任务",
          { action: "decline", content: null, _meta: null }, "declined"),
        makeChoice("mcp-cancel", "取消本轮", "取消这次连接器操作",
          { action: "cancel", content: null, _meta: null }, "declined"),
      ];
    }

    const hasAvailableDecisions = (method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval") &&
      Array.isArray(params.availableDecisions) && params.availableDecisions.length > 0;
    if (method === "execCommandApproval" || method === "applyPatchApproval") {
      return [
        makeChoice("legacy-approved", "允许一次", "仅批准当前这项操作", { decision: "approved" }),
        makeChoice("legacy-session", "在本会话中允许", "相同操作在本次会话中不再询问", { decision: "approved_for_session" }),
        makeChoice("legacy-denied", "拒绝并继续", "不执行这项操作，让助手尝试其他做法", { decision: "denied" }, "declined"),
        makeChoice("legacy-abort", "拒绝并停止本轮", "不执行操作，并立即停止当前任务", { decision: "abort" }, "declined"),
      ];
    }
    let decisions = hasAvailableDecisions
      ? params.availableDecisions
      : ["accept", "acceptForSession"];
    if (method === "item/commandExecution/requestApproval" &&
        !hasAvailableDecisions) {
      if (Array.isArray(params.proposedExecpolicyAmendment) &&
          params.proposedExecpolicyAmendment.length) {
        decisions.push({
          acceptWithExecpolicyAmendment: {
            execpolicy_amendment: params.proposedExecpolicyAmendment,
          },
        });
      }
      for (const amendment of params.proposedNetworkPolicyAmendments || []) {
        decisions.push({
          applyNetworkPolicyAmendment: { network_policy_amendment: amendment },
        });
      }
      decisions.push("decline", "cancel");
    } else if (method === "item/fileChange/requestApproval" && !hasAvailableDecisions) {
      decisions = ["accept", "acceptForSession", "decline", "cancel"];
    }

    return decisions.map((decision, index) => {
      const id = `choice-${index + 1}`;
      if (decision === "accept") {
        return makeChoice(id, "允许一次", "仅批准当前这项操作", { decision });
      }
      if (decision === "acceptForSession") {
        return makeChoice(
          id, "在本会话中允许", "相同操作在本次 Codex 会话中不再询问", { decision });
      }
      if (decision === "decline") {
        return makeChoice(
          id, "拒绝并继续", "不执行这项操作，让 Codex 尝试其他做法",
          { decision }, "declined");
      }
      if (decision === "cancel") {
        return makeChoice(
          id, "拒绝并停止本轮", "不执行操作，并立即停止当前任务",
          { decision }, "declined");
      }
      const execpolicy = decision?.acceptWithExecpolicyAmendment;
      if (Array.isArray(execpolicy?.execpolicy_amendment)) {
        const prefix = execpolicy.execpolicy_amendment.join(" ");
        return makeChoice(
          id, `允许并记住“${prefix.slice(0, 70)}”`,
          "以后匹配这条命令规则的操作不再询问",
          { decision: { acceptWithExecpolicyAmendment: execpolicy } });
      }
      const network = decision?.applyNetworkPolicyAmendment?.network_policy_amendment;
      if (network?.host && (network.action === "allow" || network.action === "deny")) {
        return makeChoice(
          id,
          `${network.action === "allow" ? "始终允许" : "始终拒绝"} ${network.host}`,
          `保存一条${network.action === "allow" ? "允许" : "拒绝"}访问该主机的网络规则`,
          { decision: { applyNetworkPolicyAmendment: { network_policy_amendment: network } } },
          network.action === "allow" ? "accepted" : "declined");
      }
      return null;
    }).filter(Boolean);
  }

  approvalPresentation(method, params = {}) {
    const compact = (value, limit = 1200) => String(value || "").trim().slice(0, limit);
    const network = params.networkApprovalContext || {};
    const requestedPermissions = params.permissions || params.additionalPermissions || {};
    const fileSystem = requestedPermissions.fileSystem || {};
    const readPaths = Array.isArray(fileSystem.read) ? fileSystem.read : [];
    const writePaths = Array.isArray(fileSystem.write) ? fileSystem.write : [];
    const entries = Array.isArray(fileSystem.entries) ? fileSystem.entries : [];
    const pathLabels = entries.map((entry) => {
      const target = entry?.path || {};
      const value = target.path || target.pattern || target.value?.path ||
        target.value?.kind || target.type || "";
      return `${entry?.access || "访问"} ${value}`.trim();
    });
    const permissionParts = [
      requestedPermissions.network?.enabled ? "访问网络" : "",
      ...readPaths.map((item) => `读取 ${item}`),
      ...writePaths.map((item) => `写入 ${item}`),
      ...pathLabels,
    ].filter(Boolean);
    if (method === "item/tool/requestUserInput") {
      const questions = (Array.isArray(params.questions) ? params.questions : [])
        .slice(0, 6).map((question, index) => ({
          id: String(question?.id || `question-${index + 1}`).slice(0, 120),
          header: compact(question?.header || "", 120),
          question: compact(question?.question || "请选择如何继续", 500),
          allowOther: Array.isArray(question?.options) && question.options.length > 0 && question?.isOther !== false,
          isSecret: Boolean(question?.isSecret),
          isMultiSelect: Boolean(question?.isMultiSelect || question?.is_multi_select),
          options: Array.isArray(question?.options)
            ? question.options.slice(0, 12).map((option) => ({
              label: compact(option?.label, 120),
              description: compact(option?.description, 300),
            })) : null,
        }));
      return {
        approvalType: "user_input",
        title: questions.length === 1 ? questions[0]?.header : "需要你的选择",
        reason: questions.length > 1 ? "回答以下问题后，Witt 会继续当前任务。" : "",
        approvalQuestions: questions,
      };
    }
    if (method === "mcpServer/elicitation/request") {
      const schema = params.requestedSchema && typeof params.requestedSchema === "object"
        ? JSON.parse(JSON.stringify(params.requestedSchema)) : null;
      return {
        approvalType: "mcp",
        title: `${compact(params.serverName || "MCP", 120)} 请求确认`,
        reason: compact(params.message || "连接器需要你的确认才能继续。", 800),
        approvalUrl: params.mode === "url" ? compact(params.url, 1800) : "",
        approvalForm: params.mode === "form" || params.mode === "openai/form" ? schema : null,
        approvalMode: compact(params.mode, 30),
      };
    }
    if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
      const isNetwork = Boolean(network.host);
      const commandText = Array.isArray(params.command) ? params.command.join(" ") : params.command;
      return {
        approvalType: isNetwork ? "network" : "command",
        title: isNetwork ? "允许访问网络？" : "允许执行这条命令？",
        reason: compact(params.reason, 500),
        command: compact(commandText, 4000),
        cwd: compact(params.cwd, 800),
        host: compact(network.host, 300),
        protocol: compact(network.protocol, 30),
        permissionSummary: compact(permissionParts.join("\n"), 1800),
      };
    }
    if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
      return {
        approvalType: "file",
        title: "允许修改这些文件？",
        reason: compact(params.reason, 500),
        grantRoot: compact(params.grantRoot, 800),
      };
    }
    return {
      approvalType: requestedPermissions.network?.enabled ? "network" : "permissions",
      title: requestedPermissions.network?.enabled ? "允许临时访问网络？" : "允许临时扩展权限？",
      reason: compact(params.reason, 500),
      cwd: compact(params.cwd, 800),
      permissionSummary: compact(permissionParts.join("\n") || "需要额外操作权限", 1800),
    };
  }

  handleServerRequest(conversationId, messageId, request) {
    const current = this.activeFor(conversationId);
    if (!current || current.conversationId !== conversationId ||
        current.messageId !== messageId) return;
    const supported = new Set([
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval",
      "item/permissions/requestApproval",
      "item/tool/requestUserInput",
      "mcpServer/elicitation/request",
      "execCommandApproval",
      "applyPatchApproval",
    ]);
    if (!supported.has(request.method)) {
      try { current.client.respond(request.id, { decision: "decline" }); } catch {}
      return;
    }
    if (!this.serverAdministrator && [
      "item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval",
      "execCommandApproval", "applyPatchApproval",
    ].includes(request.method)) {
      try { current.client.respond(request.id, request.method === "item/permissions/requestApproval"
        ? { permissions: {}, scope: "turn" }
        : ["execCommandApproval", "applyPatchApproval"].includes(request.method)
          ? { decision: "denied" } : { decision: "decline" }); } catch {}
      return;
    }
    const conversation = this.readConversation(conversationId);
    const assistant = conversation?.messages.find((message) => message.id === messageId);
    if (!conversation || !assistant) {
      try { current.client.respond(request.id, { decision: "decline" }); } catch {}
      return;
    }
    const approvalId = crypto.randomUUID();
    const choices = this.approvalChoices(request.method, request.params || {});
    const supportsStructuredInput = request.method === "item/tool/requestUserInput" ||
      request.method === "mcpServer/elicitation/request";
    if (!choices.length && !supportsStructuredInput) {
      try { current.client.respond(request.id, { decision: "decline" }); } catch {}
      return;
    }
    current.pendingApprovals.set(approvalId, {
      rpcId: request.id,
      method: request.method,
      params: request.params || {},
      choices: new Map(choices.map((choice) => [choice.id, choice])),
    });
    this.armActiveIdleTimeout(current);
    this.upsertStream(assistant, `approval-${approvalId}`, {
      kind: "approval",
      approvalId,
      status: "pending",
      approvalOptions: choices.map(({ id, label, description, outcome }) => ({
        id, label, description, tone: outcome,
      })),
      ...this.approvalPresentation(request.method, request.params || {}),
    });
    this.addActivity(
      assistant,
      "approval",
      request.method === "item/tool/requestUserInput" ? "等待你的选择" : "等待你确认权限",
      "running",
    );
    conversation.updatedAt = new Date().toISOString();
    this.writeConversation(conversation);
    this.workspace.event(conversation, "awaiting_confirmation");
  }

  resolveApproval(req, res, conversationId, approvalId, deviceId = "legacy") {
    this.readJsonBody(req, 8 * 1024, (error, body) => {
      if (error) {
        this.sendJson(res, 400, { error: error.message });
        return;
      }
      const current = this.activeFor(conversationId);
      const pending = current?.conversationId === conversationId
        ? current.pendingApprovals?.get(approvalId) : null;
      if (!pending) {
        this.sendJson(res, 409, { error: "这项权限请求已失效" });
        return;
      }
      const requestedChoice = String(body?.choiceId || body?.decision || "");
      let choice = pending.choices?.get(requestedChoice);
      if (!choice && (requestedChoice === "accept" || requestedChoice === "decline")) {
        choice = [...(pending.choices?.values() || [])].find((candidate) =>
          candidate.response?.decision === requestedChoice ||
          (requestedChoice === "accept" && candidate.id === "allow-turn") ||
          (requestedChoice === "decline" && candidate.id === "decline"));
      }
      let response = choice?.response;
      let outcome = choice?.outcome;
      let resolutionLabel = choice?.label;
      if (!choice && (pending.method === "item/tool/requestUserInput" ||
          pending.method === "mcpServer/elicitation/request")) {
        let payload;
        if (body?.answers && typeof body.answers === "object") {
          payload = { answers: body.answers };
        } else {
          try { payload = JSON.parse(requestedChoice); } catch {}
        }
        if (pending.method === "item/tool/requestUserInput") {
          const answers = payload?.answers;
          const questions = Array.isArray(pending.params?.questions) ? pending.params.questions : [];
          const valid = answers && typeof answers === "object" && questions.every((question, index) => {
            const value = (answers[String(question?.id || `question-${index + 1}`)] || answers[String(question?.id || "answer")])?.answers;
            return Array.isArray(value) && value.length > 0 && value.every((item) =>
              typeof item === "string" && item.length <= 2000);
          });
          if (valid) {
            response = { answers };
            outcome = "accepted";
            resolutionLabel = "已提交选择";
          }
        } else {
          const action = payload?.action;
          if (["accept", "decline", "cancel"].includes(action)) {
            response = {
              action,
              content: action === "accept" && payload.content && typeof payload.content === "object"
                ? payload.content : null,
              _meta: null,
            };
            outcome = action === "accept" ? "accepted" : "declined";
            resolutionLabel = action === "accept" ? "已提交 MCP 表单" :
              action === "cancel" ? "已取消连接器操作" : "已拒绝连接器操作";
          }
        }
      }
      if (!response) {
        this.sendJson(res, 400, {
          error: pending.method === "item/tool/requestUserInput"
            ? "请完成所有问题" : "请选择当前请求提供的操作",
        });
        return;
      }
      const conversation = this.readConversation(conversationId);
      const assistant = conversation?.messages.find((message) => message.id === current.messageId);
      const entry = assistant?.stream?.find((item) =>
        item.kind === "approval" && item.approvalId === approvalId);
      if (!conversation || !assistant || !entry) {
        this.sendJson(res, 409, { error: "找不到这项权限请求" });
        return;
      }
      try {
        current.client.respond(pending.rpcId, response);
      } catch (respondError) {
        this.sendJson(res, 500, { error: respondError.message || "权限确认发送失败" });
        return;
      }
      current.pendingApprovals.delete(approvalId);
      this.armActiveIdleTimeout(current);
      entry.status = outcome;
      entry.resolutionLabel = resolutionLabel;
      entry.resolvedAt = new Date().toISOString();
      this.addActivity(
        assistant, "approval", outcome === "accepted" ? resolutionLabel : "已拒绝本次操作",
        "completed");
      conversation.updatedAt = new Date().toISOString();
      this.writeConversation(conversation);
      this.sendJson(res, 200, {
        ok: true,
        conversation: this.publicConversation(conversation),
      });
    });
  }

  buildDeveloperInstructions(conversation) {
    const workDir = this.effectiveWorkDir(conversation);
    const remoteBinding = this.remoteWorkspaceService?.bindingForConversation(conversation?.id);
    const remoteGuidance = remoteBinding
      ? (remoteBinding.state === "active"
        ? [
            "当前对话运行在【独立临时远程协作空间】中。",
            `当前工作目录（${workDir}）是服务器为本次协助单独创建的临时空间目录；请通过 MCP 工具 \`witt_remote_workspace\` 操作客户 Windows 电脑（客户授权目录：${remoteBinding.display_path || "当前项目目录"}）。`,
            "如果必须在服务器侧暂存中转文件，只允许写入当前独立临时空间目录内，禁止修改服务器其他目录或已有项目；本次协作结束/撤销后，服务器侧该临时空间下的所有文件将被自动彻底删除，确保服务器干净无残留。",
            "需要在客户电脑安装依赖（npm/pip/winget等）或启动常驻后台服务（FastAPI/Vite/Node等）时，请使用 `workspace_exec_start` 启动并结合 `workspace_exec_poll` 查看实时日志与确认就绪，不再用或结束时调用 `workspace_exec_kill`。",
          ].join("\n")
        : "当前远程协助独立临时空间已结束，服务器侧临时空间文件已清理，请勿再尝试调用客户电脑远程工具。")
      : "";
    const activeProject = this.workspace.projectFor(conversation);
    const projectReferences = activeProject ? this.workspace.projectReferencesFor(activeProject) : [];
    const referenceGuidance = projectReferences.length
      ? [
          "项目常驻参考文件（用户已明确授权本项目内所有对话直接读取）：",
          ...projectReferences.map((file) => `- ${file.name}：${file.path}（${file.mimeType}，${file.size} 字节）`),
        ].join("\n")
      : "";
    return [
      "你是运行在用户私人服务器上的 AI 助手维特（Witt）。",
      activeProject ? `当前项目：${activeProject.name}` : "",
      `固定工作目录：${workDir}`,
      `Witt 附件目录：${this.dataDir}`,
      remoteGuidance,
      "记住用户在本线程中的上下文，回答使用简洁自然的中文。",
      activeProject?.instructions ? `用户为本项目提供的说明：\n${activeProject.instructions}` : "",
      referenceGuidance,
      "只处理用户明确要求的任务，保留现有数据和未提交修改。",
      "禁止展示、记录或回传凭据原文。用户明确授权时，允许认证程序使用指定的本地凭据文件完成认证，不将凭据或生成的 Token 输出到聊天及日志",
      "访问范围由本对话的权限设置决定。删除数据、对外发送消息等不可逆或对外动作仍需先向用户说明。",
      this.serverAdministrator
        ? "Witt 已经获得本机通用 Root 权限；需要完成用户要求时，可以直接使用 `sudo -n`、systemctl 和系统目录。"
        : "这是普通账号的受限工作区。禁止操作服务器电源、重启服务、修改系统设置或申请提权；只在当前用户工作区与文件目录内完成任务。模型和额度权限不代表服务器管理员权限。",
      "修改服务代码后先完成语法或构建校验，再重启对应服务并检查健康状态。",
      "删除大量数据、覆盖数据库、修改防火墙或其他难以恢复的操作，执行前仍需向用户明确说明目标和影响。",
      "兼容备用通道：修改 drop-vault 后端但不适合直接重启时，仍可写入 /data/drop-vault/restart-request 请求延迟校验重启。",
      "用户索取的文件显示在所属回复尾部的文件主题块中，附下载按钮；文本类文件可点击进入预览页，其他文件不显示进入箭头。没有独立交付区。",
      "仅当用户明确要求交付、打包、下载，或要求提供服务器上的某个文件时，才在最终回复末尾逐行输出 [[deliver:/绝对/文件路径]]。普通回答或普通代码修改绝对不要输出该标记。只能交付普通文件，目录需先打包。",
      "用户明确要求制作或展示前端动画、交互网页、网页演示，或要求像 Claude Artifact 一样直接预览时，视为明确要求交付：请创建一个自包含的单文件 .html，且仅在这种情况下在最终回复末尾输出对应 [[deliver:/绝对/文件路径]]。不要使用外部 CDN、远程图片、网络请求或额外本地资源；Witt 会在独立 Artifact 工作区运行页面，桌面端位于聊天右侧、手机端使用单栏工作区。页面只实现作品内容，不要自行重复宿主的标题栏、版本、预览/源码、复制、下载或返回控件。",
      "制作交互网页时使用 Claude Artifact 式增量预览协议：始终维护同一个自包含 .html 文件；完成第一个可独立运行且结构闭合的版本后，在 commentary 中单独输出 [[preview:/绝对/文件路径]]。此控制行不会展示给用户。之后每次完成一轮可独立运行的界面更新，再输出同一控制行。只有在 HTML、BODY 均完整闭合且当前版本可运行时才能发布；不要发布正在写入的半成品。",
      "Artifact 页面必须响应式适配手机宽度和横竖屏，避免固定桌面画布。聊天中直接展示内容本体，不要在 HTML 内再绘制外层设备框、预览卡标题栏、下载按钮或放大按钮。",
      "需要用户做单选、多选或填空确认后再继续时，在回复末尾单独输出一行 [[ask:{\"questions\":[{\"question\":\"问题\",\"options\":[\"选项A\",\"选项B\"],\"isMultiSelect\":false}]}]]（省略 options 表示纯填空），前端会自动弹出交互弹窗并在用户提交后继续执行。",
    ].join("\n");
  }

  toolModeInstruction(toolMode) {
    switch (toolMode) {
      case "canvas":
        return "[系统工具模式：Canvas 交互画布] 请直接制作一个自包含的单文件交互网页（.html），禁止使用外部 CDN、远程图片或网络请求；页面需响应式适配桌面与手机横竖屏，完成后按增量预览协议输出 [[preview:/绝对/文件路径]] 并在最终回复末尾输出 [[deliver:/绝对/文件路径]]。";
      case "research":
        return "[系统工具模式：Deep Research 深度研究 · 第一阶段：研究计划] 请先不要直接输出完整长报告。请先快速梳理一份结构清晰的「研究计划」（包含：研究目标、3–5 个核心检索维度与关键子问题、预计报告大纲），然后提示用户点击下方「开始深度研究」按钮确认，或直接提出修改意见。";
      case "research_run":
        return "[系统工具模式：Deep Research 深度研究 · 第二阶段：执行深度调研] 用户已确认研究计划。请严格围绕上一轮确认的研究计划，开展多轮联网检索与信息交叉核验，最后输出结构完整、数据详实、逻辑严谨且附带关键参考来源链接的深度研究报告。";
      case "image":
        return "[系统工具模式：生成图片] 请调用内置生图能力（image-generator）根据用户描述创作高质量图片，保存到工作目录后在最终回复末尾输出 [[deliver:/绝对/文件路径]] 将图片直接交付给用户。";
      case "search":
        return "[系统工具模式：联网搜索] 请先联网检索最新、权威的公开信息后再作答，并在回答中附上参考来源链接。";
      default:
        return "";
    }
  }

  buildPrompt(conversation, user, attachments) {
    const attachmentText = attachments.length
      ? [
          "",
          "本轮附件（用户已明确授权读取）：",
          ...attachments.map((file) => `- ${file.name}：${file.path}（${file.mimeType}）`),
        ].join("\n")
      : "";
    const toolNote = this.toolModeInstruction(user.toolMode);
    const rawUserText = user.text || "请查看我附上的文件。";
    const userText = toolNote ? `${toolNote}\n\n${rawUserText}` : rawUserText;
    if (conversation.replayHistoryOnNextTurn) {
      const history = conversation.messages
        .filter((message) => message.id !== user.id &&
          ["user", "assistant"].includes(message.role) && message.text)
        .map((message) => `${message.role === "user" ? "用户" : "Witt"}：${message.text}`)
        .join("\n\n")
        .slice(-120_000);
      return [
        this.buildDeveloperInstructions(conversation),
        "",
        "以下是当前 Witt 会话在切换模型提供商前的历史，请继续同一会话：",
        history || "（暂无历史）",
        "",
        `用户：${userText}${attachmentText}`,
      ].join("\n");
    }
    if (conversation.codexThreadId) {
      const notice = conversation.projectSwitchNotice;
      if (notice) {
        const noticeLines = notice.toName
          ? [
              `[系统同步：当前对话已切换至项目「${notice.toName}」，工作目录已更新为 ${notice.workDir}，后续操作请以该项目与目录为准。]`,
              notice.instructions ? `[项目说明：\n${notice.instructions}\n]` : "",
            ].filter(Boolean).join("\n")
          : `[系统同步：当前对话已移出原项目${notice.fromName ? `「${notice.fromName}」` : ""}，恢复为独立对话，工作目录已更新为 ${notice.workDir}。]`;
        return `${noticeLines}\n\n${userText}${attachmentText}`;
      }
      return `${userText}${attachmentText}`;
    }
    return [
      this.buildDeveloperInstructions(conversation),
      "",
      `用户：${userText}${attachmentText}`,
    ].join("\n");
  }

  buildInputs(conversation, user, attachments, firstTurn) {
    const text = firstTurn
      ? this.buildPrompt(conversation, user, attachments)
      : this.buildPrompt(conversation, user, attachments);
    const inputs = [{ type: "text", text }];
    for (const file of attachments) {
      if (/^image\//.test(file.mimeType)) inputs.push({ type: "localImage", path: file.path });
    }
    return inputs;
  }

  async runNext() {
    if (this.activeTurns.size >= this.maxConcurrentTurns) return;
    const queued = this.nextQueued();
    if (!queued) return;
    const { conversation, user, assistant } = queued;
    if (!this.profileAllowed(conversation)) {
      const completedAt = new Date().toISOString();
      user.status = "failed";
      assistant.status = "failed";
      assistant.completedAt = completedAt;
      assistant.text = "该对话属于未授权的 Codex 账号，请新建玄遇对话";
      assistant.activity = [{ type: "error", label: assistant.text, status: "failed" }];
      conversation.updatedAt = new Date().toISOString();
      this.writeConversation(conversation);
      setImmediate(() => this.runNext());
      return;
    }
    if (this.quotaExhausted) {
      const completedAt = new Date().toISOString();
      user.status = "failed";
      assistant.status = "failed";
      assistant.completedAt = completedAt;
      assistant.text = QUOTA_EXHAUSTED_MESSAGE;
      assistant.activity = [{ type: "error", label: QUOTA_EXHAUSTED_MESSAGE, status: "failed" }];
      conversation.updatedAt = new Date().toISOString();
      this.writeConversation(conversation);
      setImmediate(() => this.runNext());
      return;
    }
    const attachments = (user.attachments || []).map((file) => this.readUpload(file.id)).filter(Boolean);
    user.status = "running";
    assistant.status = "running";
    assistant.startedAt = new Date().toISOString();
    assistant.activity = [{ type: "thinking", label: "正在阅读并理解消息", status: "running" }];
    assistant.stream = Array.isArray(assistant.stream) ? assistant.stream : [];
    conversation.updatedAt = new Date().toISOString();
    this.writeConversation(conversation);

    const model = this.modelAllowed(conversation.model, this.profileFor(conversation).id)
      ? conversation.model : this.defaultModelFor(this.profileFor(conversation).id);
    const reasoning = this.reasoningFor(model,this.profileFor(conversation).id,conversation.reasoning);
    const policy = executionPolicy(this.serverAdministrator, conversation);
    const accessMode = policy.sandbox;
    const remote = this.activeRemoteRuntimeFor(conversation);
    const workDir = remote ? remote.runtime.cwd : this.effectiveWorkDir(conversation);
    const profile = this.profileFor(conversation);
    const client = this.clientFor(profile, model, conversation);
    const active = {
      conversationId: conversation.id,
      messageId: assistant.id,
      userId: user.id,
      ownerDeviceId: user.senderDeviceId || null,
      client,
      threadId: conversation.codexThreadId,
      turnId: null,
      turnStarted: false,
      finalResponse: "",
      finished: false,
      pendingSteers: [],
      pendingApprovals: new Map(),
      previewMessageBuffers: new Map(),
      codexHome: profile.codexHome,
    };
    this.activeTurns.set(conversation.id, active);
    this.armActiveIdleTimeout(active);
    setImmediate(() => this.runNext());
    try {
      await client.start();
      if (this.activeFor(conversation.id) !== active) return;
      const threadOptions = {
        cwd: workDir,
        model,
        sandbox: accessMode,
        approvalPolicy: policy.approvalPolicy,
        developerInstructions: this.buildDeveloperInstructions(conversation),
        mcpConfigPath: remote?.runtime?.mcpConfigPath || null,
      };
      if (!client._loadedThreads) {
        client._loadedThreads = new Map();
        client.once?.("close", () => client._loadedThreads?.clear());
      }
      const threadSig = JSON.stringify([
        threadOptions.cwd, threadOptions.model, threadOptions.sandbox,
        threadOptions.approvalPolicy, threadOptions.mcpConfigPath,
        crypto.createHash("sha1").update(String(threadOptions.developerInstructions || "")).digest("hex"),
      ]);
      const canSkipResume = Boolean(
        !profile.provider &&
        conversation.codexThreadId &&
        !client.closed &&
        client._loadedThreads.get(conversation.codexThreadId) === threadSig
      );
      const threadResult = canSkipResume
        ? { thread: { id: conversation.codexThreadId } }
        : conversation.codexThreadId
          ? await client.request("thread/resume", {
              ...threadOptions, threadId: conversation.codexThreadId, excludeTurns: true,
            })
          : await client.request("thread/start", {
              ...threadOptions,
            });
      if (!profile.provider && threadResult?.thread?.id) {
        client._loadedThreads.set(threadResult.thread.id, threadSig);
      }
      if (this.activeFor(conversation.id) !== active || active.finished) return;
      const latestConversation = this.readConversation(conversation.id) || conversation;
      latestConversation.codexThreadId = threadResult.thread.id;
      active.threadId = threadResult.thread.id;
      active.generatedImageFiles = profile.provider ? new Set() :
        this.generatedImageFiles(threadResult.thread.id, profile.codexHome);
      this.writeConversation(latestConversation);
      const startTurnReq = () => client.request("turn/start", {
        threadId: threadResult.thread.id,
        input: this.buildInputs(latestConversation, user, attachments, false),
        model,
        effort: reasoning,
        ...(user.fastMode && !profile.provider && /^gpt-/.test(model) ? { serviceTierForTurn: "priority" } : {}),
        cwd: workDir,
        approvalPolicy: policy.approvalPolicy,
      });
      let turnResult;
      try {
        turnResult = await startTurnReq();
      } catch (startError) {
        if (!canSkipResume) throw startError;
        client._loadedThreads.delete(threadResult.thread.id);
        await client.request("thread/resume", {
          ...threadOptions, threadId: threadResult.thread.id, excludeTurns: true,
        });
        client._loadedThreads.set(threadResult.thread.id, threadSig);
        turnResult = await startTurnReq();
      }
      if (this.activeFor(conversation.id) !== active || active.finished) return;
      if (latestConversation.replayHistoryOnNextTurn || latestConversation.projectSwitchNotice) {
        delete latestConversation.replayHistoryOnNextTurn;
        delete latestConversation.projectSwitchNotice;
        this.writeConversation(latestConversation);
      }
      active.turnId = turnResult.turn.id;
      this.requestActiveInterrupt(active);
      const runningConversation = this.readConversation(conversation.id) || latestConversation;
      const runningAssistant = runningConversation.messages.find(
        (message) => message.id === assistant.id);
      if (runningAssistant) {
        this.addActivity(runningAssistant, "thinking", "正在理解并处理你的要求", "running");
      }
      this.writeConversation(runningConversation);
      this.flushPendingSteers(active);
    } catch (error) {
      if (this.activeFor(conversation.id) === active) {
        this.failActive(`无法启动 ${profile.label || "Codex"}：${error.message}`, conversation.id);
      }
    }
  }

  handleNotification(conversationId, messageId, method, params) {
    const active = this.activeFor(conversationId);
    if (!active || active.conversationId !== conversationId ||
        active.messageId !== messageId) return;
    this.armActiveIdleTimeout(active);
    const conversation = this.readConversation(conversationId);
    if (!conversation) return;
    const assistant = conversation.messages.find((message) => message.id === messageId);
    if (!assistant) return;
    const item = params.item || {};
    if (method === "thread/tokenUsage/updated") {
      const total = params.tokenUsage?.total || {};
      const last = params.tokenUsage?.last || {};
      const contextWindow = Number(params.tokenUsage?.modelContextWindow || 0);
      // `total` is the lifetime sum for this thread, not its live context footprint.
      // The latest turn's input is the closest app-server signal for the prompt currently
      // occupying the model window; using `total.totalTokens` makes every long thread read 0%.
      const liveContextTokens = Number(last.inputTokens || 0);
      conversation.contextUsage = contextWindow > 0 ? {
        usedTokens: liveContextTokens > 0 ? Math.max(0, liveContextTokens) : null,
        contextWindow,
        source: "last-input",
        updatedAt: new Date().toISOString(),
      } : null;
    } else if (method === "turn/started") {
      active.turnId = params.turn?.id || active.turnId;
      assistant.codexTurnId = active.turnId;
      active.turnStarted = true;
      this.addActivity(assistant, "thinking", "正在理解并处理你的要求", "running");
      this.requestActiveInterrupt(active);
      this.flushPendingSteers(active);
    } else if (method === "turn/plan/updated") {
      const steps = (params.plan || []).map((step) => ({
        step: String(step.step || ""),
        status: String(step.status || "pending"),
      })).filter((step) => step.step);
      const completed = steps.filter((step) => step.status === "completed").length;
      this.upsertStream(assistant, `plan-${params.turnId || active.turnId}`, {
        kind: "plan",
        label: steps.length ? `计划进度 ${completed}/${steps.length}` : "正在制定计划",
        status: completed === steps.length && steps.length ? "completed" : "running",
        steps,
        explanation: String(params.explanation || ""),
      });
    } else if (method === "model/rerouted") {
      conversation.model = String(params.toModel || conversation.model);
      this.addActivity(assistant, "model", `模型已切换为 ${conversation.model}`, "completed");
    } else if (method === "model/safetyBuffering/updated") {
      this.addActivity(assistant, "safety", params.showBufferingUi
        ? "正在完成安全校验" : "安全校验完成", params.showBufferingUi ? "running" : "completed");
    } else if (method === "error") {
      const errMsg = String(params.error?.message || "遇到临时错误").trim().slice(0, 200);
      if (params.willRetry) {
        this.addActivity(assistant, "thinking", `遇到临时错误，正在重试：${errMsg}`, "running");
      } else {
        this.addActivity(assistant, "error", errMsg, "failed");
      }
    } else if (method === "warning" || method === "guardianWarning") {
      const warnMsg = String(params.message || params.warning || "").trim().slice(0, 200);
      if (warnMsg) this.addActivity(assistant, "safety", warnMsg, "completed");
    } else if (method === "thread/compacted") {
      conversation.contextCompaction = { status: "completed", updatedAt: new Date().toISOString() };
      this.addActivity(assistant, "compact", "上下文压缩完成", "completed");
    } else if (method === "serverRequest/resolved") {
      const resolvedRpcId = String(params.requestId ?? "");
      for (const [approvalId, pending] of [...(active.pendingApprovals?.entries() || [])]) {
        if (String(pending.rpcId) !== resolvedRpcId) continue;
        active.pendingApprovals.delete(approvalId);
        const entry = (assistant.stream || []).find(
          (candidate) => candidate.kind === "approval" && candidate.approvalId === approvalId);
        if (entry && entry.status === "pending") {
          entry.status = "expired";
          entry.resolutionLabel = "已自动处理";
          entry.resolvedAt = new Date().toISOString();
        }
      }
    } else if (method === "item/autoApprovalReview/started" || method === "item/autoApprovalReview/completed") {
      const done = method === "item/autoApprovalReview/completed";
      this.addActivity(assistant, "safety", done ? "自动安全审查完成" : "正在进行自动安全审查", done ? "completed" : "running");
    } else if (method === "hook/started" || method === "hook/completed") {
      const done = method === "hook/completed";
      const hookName = String(params.run?.eventName || params.run?.name || "").trim();
      this.addActivity(assistant, "tool", done ? `钩子执行完成${hookName ? `：${hookName}` : ""}` : `正在执行钩子${hookName ? `：${hookName}` : ""}`, done ? "completed" : "running");
    } else if (method === "item/commandExecution/outputDelta") {
      const entry = (assistant.stream || []).find((candidate) => candidate.id === params.itemId && candidate.kind === "command");
      if (entry) {
        entry.details = entry.details || { command: entry.label || "", cwd: "", exitCode: null, durationMs: null, output: "" };
        entry.details.output = `${entry.details.output || ""}${String(params.delta || "")}`.slice(-64 * 1024);
      }
    } else if (method === "item/fileChange/patchUpdated") {
      const changes = Array.isArray(params.changes) ? params.changes : [];
      const count = changes.length;
      const entry = this.upsertStream(assistant, params.itemId, {
        kind: "file",
        label: count ? `正在修改 ${count} 个文件` : "正在修改项目文件",
        status: "running",
        count,
        details: {
          changes: changes.slice(0, 100).map((change) => ({
            path: String(change.path || ""),
            kind: String(change.kind?.type || "update"),
            movePath: change.kind?.move_path ? String(change.kind.move_path) : null,
            diff: String(change.diff || "").slice(0, 64 * 1024),
          })),
        },
      });
      if (entry && active.previewSourcePath) {
        this.publishPreviewSnapshot(assistant, active.previewSourcePath);
      }
    } else if (method === "item/mcpToolCall/progress") {
      const progressText = String(params.message || "").trim().slice(0, 160);
      if (progressText) {
        this.addActivity(assistant, "tool", progressText, "running");
        const entry = (assistant.stream || []).find((candidate) => candidate.id === params.itemId && candidate.kind === "tool");
        if (entry) {
          entry.details = entry.details || {};
          entry.details.progress = progressText;
        }
      }
    } else if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta" || method === "item/reasoning/summaryPartAdded") {
      const entry = this.upsertStream(assistant, params.itemId, {
        kind: "reasoning",
        label: "思考过程",
        status: "running",
      });
      entry.details = entry.details || { summary: [], content: [] };
      if (method === "item/reasoning/summaryPartAdded") {
        const idx = Math.max(0, Number(params.summaryIndex || 0));
        if (!entry.details.summary[idx]) entry.details.summary[idx] = "";
      } else if (method === "item/reasoning/summaryTextDelta") {
        const idx = Math.max(0, Number(params.summaryIndex || 0));
        entry.details.summary[idx] = `${entry.details.summary[idx] || ""}${String(params.delta || "")}`.slice(-32 * 1024);
      } else {
        const idx = Math.max(0, Number(params.contentIndex || 0));
        entry.details.content[idx] = `${entry.details.content[idx] || ""}${String(params.delta || "")}`.slice(-32 * 1024);
      }
      const firstLine = (entry.details.summary.find(Boolean) || entry.details.content.find(Boolean) || "")
        .split("\n").map((l) => l.replace(/^[#*\s]+/, "").trim()).find(Boolean) || "";
      if (firstLine) entry.label = `思考：${firstLine.slice(0, 60)}`;
    } else if (method === "item/plan/delta") {
      const entry = this.upsertStream(assistant, params.itemId, {
        kind: "plan",
        label: "正在制定执行计划",
        status: "running",
      });
      entry.details = entry.details || { text: "" };
      entry.details.text = `${entry.details.text || ""}${String(params.delta || "")}`.slice(-64 * 1024);
      entry.explanation = entry.details.text.slice(0, 500);
    } else if (method === "item/agentMessage/delta") {
      const entry = this.upsertStream(assistant, params.itemId, {
        kind: "message",
        phase: "unknown",
        status: "running",
      });
      const buffers = active.previewMessageBuffers || new Map();
      active.previewMessageBuffers = buffers;
      const raw = `${buffers.get(params.itemId) || ""}${String(params.delta || "")}`;
      buffers.set(params.itemId, raw);
      entry.text = this.parsePreviewMarkers(raw).text;
    } else if (method === "item/started" || method === "item/completed") {
      const status = method === "item/completed" ? "completed" : "running";
      if (item.type === "commandExecution") {
        const label = String(item.command || "执行命令").replace(/\s+/g, " ").slice(0, 120);
        this.addActivity(
          assistant, "command", label.slice(0, 90), status);
        this.upsertStream(assistant, item.id, {
          kind: "command", label, status,
          details: {
            command: String(item.command || ""),
            cwd: String(item.cwd || ""),
            exitCode: Number.isInteger(item.exitCode) ? item.exitCode : null,
            durationMs: Number.isInteger(item.durationMs) ? item.durationMs : null,
            output: String(item.aggregatedOutput || "").slice(-64 * 1024),
          },
        });
        if (method === "item/completed" && active.previewSourcePath) {
          this.publishPreviewSnapshot(assistant, active.previewSourcePath);
        }
      } else if (item.type === "fileChange") {
        const count = Array.isArray(item.changes) ? item.changes.length : 0;
        const label = status === "completed"
          ? (count ? `已修改 ${count} 个文件` : "文件修改已完成")
          : "正在修改项目文件";
        this.addActivity(assistant, "file", label, status);
        this.upsertStream(assistant, item.id, {
          kind: "file", label, status, count,
          details: {
            changes: (item.changes || []).slice(0, 100).map((change) => ({
              path: String(change.path || ""),
              kind: String(change.kind?.type || "update"),
              movePath: change.kind?.move_path ? String(change.kind.move_path) : null,
              diff: String(change.diff || "").slice(0, 64 * 1024),
            })),
          },
        });
        if (method === "item/completed" && active.previewSourcePath) {
          this.publishPreviewSnapshot(assistant, active.previewSourcePath);
        }
      } else if (item.type === "mcpToolCall") {
        const label = item.tool ? `调用工具：${item.server ? `${item.server} / ` : ""}${item.tool}` : "正在调用已连接的工具";
        const toolFailed = status === "completed" && Boolean(item.error);
        const itemStatus = toolFailed ? "failed" : status;
        const resultText = Array.isArray(item.result?.content)
          ? item.result.content.filter((c) => c?.type === "text" && c.text).map((c) => c.text).join("\n").slice(0, 16384)
          : "";
        const errMsg = item.error ? String(item.error.message || item.error) : "";
        this.addActivity(assistant, "tool", label, itemStatus);
        this.upsertStream(assistant, item.id, {
          kind: "tool", label, status: itemStatus,
          details: {
            server: String(item.server || ""),
            tool: String(item.tool || ""),
            arguments: item.arguments ?? null,
            output: resultText,
            error: errMsg,
            durationMs: Number.isInteger(item.durationMs) ? item.durationMs : null,
          },
        });
        if (method === "item/completed") {
          this.captureToolImages(assistant, item).forEach((image, index) => {
            this.upsertStream(assistant, `${item.id}-image-${index}`, {
              kind: "image",
              imageId: image.id,
              name: image.name,
              mimeType: image.mimeType,
              status: "completed",
            });
          });
        }
      } else if (item.type === "dynamicToolCall") {
        const label = item.tool ? (String(item.tool).startsWith("读取 ") || String(item.tool).startsWith("搜索 ") || String(item.tool).startsWith("查找 ") || String(item.tool).startsWith("查看") ? String(item.tool) : `调用工具：${item.tool}`) : "正在调用工具";
        const toolFailed = status === "completed" && (item.success === false || Boolean(item.error));
        const itemStatus = toolFailed ? "failed" : status;
        const outputText = Array.isArray(item.contentItems)
          ? item.contentItems.filter((c) => (c?.type === "inputText" || c?.type === "text") && c.text).map((c) => c.text).join("\n").slice(0, 16384)
          : "";
        const hasToolDetails = Boolean(outputText || item.error || (item.arguments && typeof item.arguments === "object" && Object.keys(item.arguments).length));
        this.addActivity(assistant, "tool", label, itemStatus);
        this.upsertStream(assistant, item.id, {
          kind: "tool", label, status: itemStatus,
          ...(hasToolDetails ? {
            details: {
              tool: String(item.tool || ""),
              arguments: item.arguments ?? null,
              output: outputText,
              error: item.error ? String(item.error) : "",
              durationMs: Number.isInteger(item.durationMs) ? item.durationMs : null,
            },
          } : {}),
        });
        if (method === "item/completed") {
          this.captureToolImages(assistant, item).forEach((image, index) => {
            this.upsertStream(assistant, `${item.id}-image-${index}`, {
              kind: "image",
              imageId: image.id,
              name: image.name,
              mimeType: image.mimeType,
              status: "completed",
            });
          });
        }
      } else if (item.type === "collabAgentToolCall" || item.type === "collabToolCall") {
        const toolName = String(item.tool || "");
        const roleLabel = item.role ? `（${String(item.role).slice(0, 30)}）` : "";
        const collabLabels = {
          spawnAgent: `委派子任务${roleLabel}`,
          spawn_agent: `委派子任务${roleLabel}`,
          sendInput: "向子任务发送输入",
          sendMessage: "向子任务发送消息",
          resumeAgent: "恢复子任务",
          wait: "等待并行任务",
          closeAgent: "结束子任务",
          followupTask: "追加子任务",
          interruptAgent: "中断子任务",
          listAgents: "查看子任务状态",
          run_workflow: "运行多智能体工作流",
          swarm: "协调智能体团队",
          define_subagent: "定义子代理",
        };
        const label = collabLabels[toolName] || `协调并行任务${toolName ? `：${toolName}` : ""}`;
        const collabFailed = status === "completed" && (item.status === "failed" || item.agentStatus === "failed" || Boolean(item.error));
        const itemStatus = collabFailed ? "failed" : status;
        const hasCollabDetails = Boolean(item.prompt || item.output || item.error || item.model || item.agentsStates);
        this.addActivity(assistant, "collab", label, itemStatus);
        this.upsertStream(assistant, item.id, {
          kind: "collab", label, status: itemStatus,
          agentStatus: String(item.agentStatus || item.status || ""),
          ...(hasCollabDetails ? {
            details: {
              tool: toolName,
              role: String(item.role || ""),
              model: String(item.model || ""),
              prompt: String(item.prompt || "").slice(0, 4000),
              output: String(item.output || "").slice(0, 16384),
              error: item.error ? String(item.error) : "",
              durationMs: Number.isInteger(item.durationMs) ? item.durationMs : null,
            },
          } : {}),
        });
      } else if (item.type === "subAgentActivity") {
        const kindLabels = { started: "子代理已启动", interacted: "子代理交互中", interrupted: "子代理已中断", completed: "子代理已完成" };
        const base = kindLabels[item.kind] || "子代理活动";
        const suffix = item.agentPath ? `：${String(item.agentPath).slice(0, 40)}` : "";
        const label = `${base}${suffix}`;
        const itemStatus = item.kind === "completed" ? "completed" : item.kind === "interrupted" ? "failed" : status;
        this.addActivity(assistant, "collab", label, itemStatus);
        this.upsertStream(assistant, item.id, {
          kind: "collab", label, status: itemStatus,
        });
      } else if (item.type === "reasoning") {
        const summary = Array.isArray(item.summary) ? item.summary.map(String).filter(Boolean) : [];
        const content = Array.isArray(item.content) ? item.content.map(String).filter(Boolean) : [];
        const firstLine = (summary[0] || content[0] || "").split("\n").map((l) => l.replace(/^[#*\s]+/, "").trim()).find(Boolean) || "";
        const label = firstLine ? `思考：${firstLine.slice(0, 60)}` : (status === "completed" ? "思考完成" : "正在思考");
        if (summary.length || content.length || status === "running") {
          this.upsertStream(assistant, item.id, {
            kind: "reasoning",
            label,
            status,
            ...(summary.length || content.length ? { details: { summary, content } } : {}),
          });
        }
      } else if (item.type === "plan") {
        const text = String(item.text || "").trim();
        this.upsertStream(assistant, item.id, {
          kind: "plan",
          label: status === "completed" ? "执行计划已生成" : "正在制定执行计划",
          status,
          explanation: text.slice(0, 500),
          ...(text ? { details: { text: text.slice(0, 64 * 1024) } } : {}),
        });
      } else if (item.type === "sleep") {
        const label = status === "completed" ? "等待结束" : "正在等待定时任务";
        this.addActivity(assistant, "tool", label, status);
        this.upsertStream(assistant, item.id, { kind: "tool", label, status });
      } else if (item.type === "contextCompaction") {
        this.upsertStream(assistant, item.id, {
          kind: "compact", label: status === "completed" ? "上下文压缩完成" : "正在压缩上下文",
          status,
        });
        conversation.contextCompaction = {
          status, updatedAt: new Date().toISOString(),
        };
      } else if (item.type === "enteredReviewMode") {
        this.upsertStream(assistant, item.id, {
          kind: "review", label: "正在进行代码审查", status,
        });
      } else if (item.type === "exitedReviewMode") {
        const review = String(item.review || "");
        this.upsertStream(assistant, item.id, {
          kind: "message", phase: "final_answer", text: review, status,
        });
        if (review) active.finalResponse = review;
      } else if (item.type === "webSearch") {
        const searchQuery = item.query || item.action?.query || item.action?.url || item.action?.pattern || "";
        const label = searchQuery ? `搜索：${String(searchQuery).slice(0, 100)}` : "正在查找最新资料";
        this.addActivity(assistant, "web", label, status);
        this.upsertStream(assistant, item.id, {
          kind: "web", label, status,
        });
      } else if (item.type === "imageView") {
        if (method === "item/completed") {
          const image = this.attachImage(
            assistant, this.storeImagePath(item.path, "execution"));
          if (image) {
            this.upsertStream(assistant, item.id, {
              kind: "image",
              imageId: image.id,
              name: image.name,
              mimeType: image.mimeType,
              status: "completed",
            });
          }
        }
      } else if (["imageGeneration", "image_generation", "image_generation_end"].includes(item.type)) {
        if (method === "item/started") {
          this.addActivity(assistant, "tool", "正在生成图片", "running");
          this.upsertStream(assistant, `${item.id}-progress`, {
            kind: "tool", label: "正在生成图片", status: "running",
          });
        } else if (method === "item/completed") {
          const progressEntry = (assistant.stream || []).find((e) => e.id === `${item.id}-progress`);
          if (progressEntry) progressEntry.status = item.failure ? "failed" : "completed";
          if (item.failure) {
            const failMsg = String(item.failure?.message || item.failure || "图片生成失败").slice(0, 120);
            this.addActivity(assistant, "error", `图片生成失败：${failMsg}`, "failed");
            if (progressEntry) progressEntry.label = `图片生成失败：${failMsg}`;
          } else {
            const image = this.captureGeneratedImage(assistant, item);
            if (image) {
              this.addActivity(assistant, "tool", "图片生成完成", "completed");
              if (progressEntry) progressEntry.label = "图片生成完成";
              this.upsertStream(assistant, item.id, {
                kind: "image",
                imageId: image.id,
                name: image.name,
                mimeType: image.mimeType,
                status: "completed",
              });
            }
          }
        }
      } else if (item.type === "agentMessage") {
        const entry = this.upsertStream(assistant, item.id, {
          kind: "message",
          phase: item.phase || "unknown",
          status,
        });
        if (item.text) {
          const parsed = this.parsePreviewMarkers(item.text);
          entry.text = parsed.text;
          for (const previewPath of parsed.paths) {
            this.publishPreviewSnapshot(assistant, previewPath);
          }
          active.previewMessageBuffers?.delete(item.id);
        }
        if (item.phase === "final_answer" && entry.text) {
          active.finalResponse = entry.text;
        }
      }
    } else if (method === "turn/completed") {
      const messageEntries = (assistant.stream || []).filter(
        (entry) => entry.kind === "message" && String(entry.text || "").trim());
      const finalEntry = messageEntries.filter((entry) => entry.phase === "final_answer").at(-1)
        || messageEntries.at(-1);
      const response = String(finalEntry?.text || active.finalResponse || "");
      const interrupted = params.turn?.status === "interrupted";
      const success = params.turn?.status === "completed" && Boolean(response.trim());
      const detail = params.turn?.error?.message || `${this.profileFor(conversation)?.label || "Codex"} 未返回有效结果`;
      this.finishActive(success, response, interrupted ? "已暂停" : detail, interrupted, conversationId);
      return;
    } else {
      return;
    }
    conversation.updatedAt = new Date().toISOString();
    this.writeConversation(conversation);
  }

  failActive(error, conversationId = this.active?.conversationId) {
    this.finishActive(false, "", error, false, conversationId);
  }

  armActiveIdleTimeout(current = this.active) {
    if (!current || current.finished) return;
    clearTimeout(current.timeout);
    if (this.turnIdleTimeoutMs === 0) return;
    current.timeout = setTimeout(() => {
      if (this.activeFor(current.conversationId) !== current || current.finished) return;
      if (current.pendingApprovals?.size) {
        this.armActiveIdleTimeout(current);
        return;
      }
      current.interruptRequested = true;
      this.requestActiveInterrupt(current);
      current.timeoutGrace = setTimeout(() => {
        if (this.activeFor(current.conversationId) !== current || current.finished) return;
        if (![...this.activeTurns.values()].some((other) => other !== current && other.client === current.client)) current.client.close();
        this.failActive("执行长时间没有进展，系统已自动结束本轮。请重试任务。", current.conversationId);
      }, 30_000);
      current.timeoutGrace.unref();
    }, this.turnIdleTimeoutMs);
    current.timeout.unref();
  }

  finishActive(success, response, error, interrupted = false, conversationId = this.active?.conversationId) {
    const current = this.activeFor(conversationId);
    if (!current || current.finished) return;
    current.finished = true;
    clearTimeout(current.timeout);
    clearTimeout(current.timeoutGrace);
    const conversation = this.readConversation(current.conversationId);
    if (!conversation) {
      this.activeTurns.delete(conversationId);
      setImmediate(() => this.runNext());
      return;
    }
    const user = conversation.messages.find((message) => message.id === current.userId);
    const assistant = conversation.messages.find((message) => message.id === current.messageId);
    if (!assistant) {
      this.activeTurns.delete(conversationId);
      setImmediate(() => this.runNext());
      return;
    }
    for (const entry of assistant.stream || []) {
      if (entry.kind === "approval" && entry.status === "pending") {
        entry.status = "expired";
        entry.resolvedAt = new Date().toISOString();
      }
    }
    current.pendingApprovals?.clear();
    this.finishRun(conversation, user, assistant, success, response, error, interrupted);
  }

  finishRun(conversation, user, assistant, success, response, error, interrupted = false) {
    const active = this.activeFor(conversation.id);
    if (user) user.status = success || interrupted ? "completed" : "failed";
    const assistantIndex = conversation.messages.findIndex((message) => message.id === assistant.id);
    for (let index = 0; index < conversation.messages.length; index += 1) {
      const message = conversation.messages[index];
      if (message.role === "user" && message.status === "running") {
        message.status = success || interrupted ? "completed" : "failed";
      } else if (message.role === "user" &&
          (message.status === "queued" || message.status === "running") &&
          message.steeredInto === assistant.id) {
        message.status = success || interrupted ? "completed" : "failed";
      } else if (message.role === "user" && message.status === "queued" &&
          index < assistantIndex &&
          !conversation.messages.some((candidate) =>
            candidate.role === "assistant" && candidate.replyTo === message.id)) {
        message.status = success || interrupted ? "completed" : "failed";
      }
    }
    assistant.status = interrupted ? "interrupted" : success ? "completed" : "failed";
    assistant.completedAt = new Date().toISOString();
    const parsedResponse = this.parsePreviewMarkers(response);
    if (success) {
      for (const previewPath of parsedResponse.paths) {
        this.publishPreviewSnapshot(assistant, previewPath, conversation);
      }
    }
    const delivery = success
      ? this.extractDeliveries(parsedResponse.text, conversation)
      : { text: parsedResponse.text, artifacts: [] };
    assistant.text = interrupted
      ? "已暂停本轮执行。已完成的修改和命令结果会保留。"
      : success ? delivery.text : `本轮没有完成：${error}`;
    assistant.artifacts = delivery.artifacts;
    if (assistant.livePreview) assistant.livePreview.live = false;
    for (const artifact of delivery.artifacts) {
      if (!String(artifact.mimeType || "").startsWith("image/")) continue;
      this.attachImage(
        assistant,
        this.storeImagePath(artifact.sourcePath, "delivery", artifact.id),
      );
    }
    if (success && !this.profileFor(conversation).provider && active?.threadId === conversation.codexThreadId) {
      this.captureNewGeneratedImages(assistant, active.threadId,
        active.generatedImageFiles, active.codexHome).forEach((image, index) => {
        this.upsertStream(assistant, `generated-image-${image.id}-${index}`, {
          kind: "image", imageId: image.id, name: image.name,
          mimeType: image.mimeType, status: "completed",
        });
      });
    }
    assistant.stream = Array.isArray(assistant.stream) ? assistant.stream : [];
    for (const entry of assistant.stream) {
      if (entry.status === "running") entry.status = success || interrupted ? "completed" : "failed";
    }
    if (success) {
      const messageEntries = assistant.stream.filter((entry) => entry.kind === "message");
      const finalEntry = messageEntries.filter((entry) => entry.phase === "final_answer").at(-1)
        || messageEntries.at(-1);
      if (finalEntry) {
        finalEntry.text = delivery.text;
        finalEntry.phase = "final_answer";
        finalEntry.status = "completed";
      } else if (delivery.text) {
        assistant.stream.push({
          id: crypto.randomUUID(),
          kind: "message",
          phase: "final_answer",
          text: delivery.text,
          status: "completed",
          createdAt: new Date().toISOString(),
        });
      }
    } else {
      assistant.stream.push({
        id: crypto.randomUUID(),
        kind: "message",
        phase: "final_answer",
        text: assistant.text,
        status: interrupted ? "interrupted" : "failed",
        createdAt: new Date().toISOString(),
      });
    }
    for (const activity of assistant.activity || []) {
      if (activity.status === "running") {
        activity.status = success || interrupted ? "completed" : "failed";
      }
    }
    this.addActivity(
      assistant,
      interrupted ? "pause" : success ? "done" : "error",
      interrupted ? "已暂停" : success ? "处理完成" : "处理未完成",
      interrupted || success ? "completed" : "failed");
    conversation.updatedAt = assistant.completedAt;
    this.writeConversation(conversation);
    this.activeTurns.delete(conversation.id);
    this.workspace.event(conversation, interrupted ? "interrupted" : success ? "completed" : "failed");
    setImmediate(() => this.runNext());
  }

  extractDeliveries(response, conversation = null) {
    return this._media().extractDeliveries(response, conversation);
  }
  deliveryArtifact(requestedPath, conversation = null) {
    return this._media().deliveryArtifact(requestedPath, conversation);
  }
  mimeType(filePath) { return this._media().mimeType(filePath); }
  downloadArtifact(reqOrRes, resOrConvId, conversationIdOrMsgId, messageIdOrArtId, maybeArtifactId) {
    return this._media().downloadArtifact(reqOrRes, resOrConvId, conversationIdOrMsgId, messageIdOrArtId, maybeArtifactId);
  }
  issueArtifactDownloadToken(conversationId, messageId, artifactId) {
    return this._media().issueArtifactDownloadToken(conversationId, messageId, artifactId);
  }
  downloadArtifactForToken(req, res, entry) {
    return this._media().downloadArtifactForToken(req, res, entry);
  }
  previewArtifact(res, conversationId, messageId, artifactId) {
    return this._media().previewArtifact(res, conversationId, messageId, artifactId);
  }
  previewArtifactByIds(res, conversationId, messageId, artifactId) {
    return this._media().previewArtifactByIds(res, conversationId, messageId, artifactId);
  }
  previewArtifactForToken(res, entry) { return this._media().previewArtifactForToken(res, entry); }
  artifactForToken(entry) { return this._media().artifactForToken(entry); }
  sourceArtifactForToken(res, entry) { return this._media().sourceArtifactForToken(res, entry); }
  sendArtifactPreview(res, artifact) { return this._media().sendArtifactPreview(res, artifact); }

  streamDetails(res, conversationId, messageId, entryId) {
    let entry = this.store.loadStreamDetail(conversationId, messageId, entryId);
    if (!entry) {
      const conversation = this.readConversation(conversationId);
      const message = conversation?.messages.find((item) => item.id === messageId);
      entry = message?.stream?.find((item) => item.id === entryId) || null;
    }
    if (!entry?.details || !["command", "file", "tool", "plan", "reasoning", "collab"].includes(entry.kind)) {
      this.sendJson(res, 404, { error: "这条过程记录没有可查看的详情" });
      return;
    }
    const { details, ...summary } = entry;
    this.sendJson(res, 200, { entry: { ...summary, details } });
  }
}

module.exports = {
  ChatService,
  servePublicArtifactPreview,
  servePublicArtifactSource,
  servePublicArtifactDownload,
  ADMIN_MODELS,
  NON_ADMIN_MODELS,
  ALL_MODELS,
  QUOTA_EXHAUSTED_MESSAGE,
};
