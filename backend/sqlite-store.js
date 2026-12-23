"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DAY_MS, latestTurn } = require("./history-policy");
const { DatabaseSync } = require("node:sqlite");

class ConversationStore {
  constructor(directory, options = {}) {
    this.directory = directory;
    this.file = path.join(directory, "conversations.sqlite");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.file);
    try { fs.chmodSync(this.file, 0o600); } catch {}
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      PRAGMA temp_store=MEMORY;
      PRAGMA cache_size=-16384;
      PRAGMA mmap_size=67108864;
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        position INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (conversation_id, id)
      );
      CREATE TABLE IF NOT EXISTS stream_details (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        details_json TEXT NOT NULL,
        PRIMARY KEY (conversation_id, message_id, entry_id)
      );
      CREATE INDEX IF NOT EXISTS conversations_updated_idx
        ON conversations(updated_at DESC);
      CREATE INDEX IF NOT EXISTS messages_position_idx
        ON messages(conversation_id, position);
      CREATE INDEX IF NOT EXISTS messages_id_idx ON messages(id);
      CREATE INDEX IF NOT EXISTS stream_details_msg_idx
        ON stream_details(conversation_id, message_id);
    `);
    this.selectConversation = this.db.prepare(
      "SELECT payload_json FROM conversations WHERE id = ?");
    this.selectMessages = this.db.prepare(
      "SELECT payload_json FROM messages WHERE conversation_id = ? ORDER BY position");
    this.selectIds = this.db.prepare("SELECT id FROM conversations ORDER BY updated_at DESC");
    this.selectMetadata = this.db.prepare(
      "SELECT id, payload_json FROM conversations ORDER BY updated_at DESC");
    this.selectMessagePage = this.db.prepare(`
      SELECT position, payload_json FROM messages
      WHERE conversation_id = ? AND position < ? ORDER BY position DESC LIMIT ?`);
    this.selectTurnStart = this.db.prepare(`
      SELECT position FROM messages WHERE conversation_id = ?
      AND json_extract(payload_json, '$.role') = 'user'
      AND COALESCE(json_extract(payload_json, '$.steeredInto'), '') = ''
      ORDER BY position DESC LIMIT 1`);
    this.selectMessageRange = this.db.prepare(`
      SELECT payload_json FROM messages WHERE conversation_id = ? AND position >= ? AND position < ?
      ORDER BY position`);
    this.selectHistoryStart = this.db.prepare(`
      SELECT MIN(position) AS position FROM messages WHERE conversation_id = ? AND position < ?
      AND (julianday(json_extract(payload_json, '$.createdAt')) >= julianday(?)
        OR julianday(json_extract(payload_json, '$.createdAt')) IS NULL)`);
    this.selectSummary = this.db.prepare(`
      SELECT COUNT(*) AS totalMessages,
        COALESCE(MAX(CASE WHEN json_extract(payload_json, '$.role') = 'assistant'
          AND json_extract(payload_json, '$.status') IN ('queued', 'running') THEN 1 ELSE 0 END), 0) AS busy,
        COALESCE(MAX(CASE WHEN json_array_length(payload_json, '$.attachments') > 0
          OR json_array_length(payload_json, '$.artifacts') > 0 THEN 1 ELSE 0 END), 0) AS hasAttachments
      FROM messages WHERE conversation_id = ?`);
    this.selectLastMessage = this.db.prepare(`
      SELECT json_extract(payload_json, '$.text') AS text FROM messages
      WHERE conversation_id = ? ORDER BY position DESC LIMIT 1`);
    this.selectLastAssistant = this.db.prepare(`
      SELECT json_extract(payload_json, '$.status') AS status,
        EXISTS(SELECT 1 FROM json_each(messages.payload_json, '$.stream') entry
          WHERE json_extract(entry.value, '$.kind') = 'approval'
            AND json_extract(entry.value, '$.status') = 'pending') AS awaitingConfirmation
      FROM messages WHERE conversation_id = ? AND json_extract(payload_json, '$.role') = 'assistant'
      ORDER BY position DESC LIMIT 1`);
    this.searchMessages = this.db.prepare(`
      SELECT conversation_id, id, json_extract(payload_json, '$.text') AS text
      FROM messages WHERE instr(lower(COALESCE(json_extract(payload_json, '$.text'), '')), lower(?)) > 0
      ORDER BY conversation_id, position DESC`);
    this.selectMessageIds = this.db.prepare(
      "SELECT id FROM messages WHERE conversation_id = ?");
    this.selectMessageConversation = this.db.prepare(
      "SELECT conversation_id FROM messages WHERE id = ?");
    this.upsertConversation = this.db.prepare(`
      INSERT INTO conversations (id, updated_at, payload_json) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,
        payload_json=excluded.payload_json
      WHERE conversations.updated_at != excluded.updated_at
        OR conversations.payload_json != excluded.payload_json`);
    this.upsertMessage = this.db.prepare(`
      INSERT INTO messages (conversation_id, id, position, payload_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(conversation_id, id) DO UPDATE SET position=excluded.position,
        payload_json=excluded.payload_json
      WHERE messages.position != excluded.position OR messages.payload_json != excluded.payload_json`);
    this.deleteMessage = this.db.prepare(
      "DELETE FROM messages WHERE conversation_id = ? AND id = ?");
    this.selectMessageById = this.db.prepare(
      "SELECT payload_json FROM messages WHERE conversation_id = ? AND id = ?");
    this.selectStreamDetail = this.db.prepare(
      "SELECT details_json FROM stream_details WHERE conversation_id = ? AND message_id = ? AND entry_id = ?");
    this.upsertStreamDetail = this.db.prepare(`
      INSERT INTO stream_details (conversation_id, message_id, entry_id, details_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(conversation_id, message_id, entry_id) DO UPDATE SET
        details_json=excluded.details_json
      WHERE stream_details.details_json != excluded.details_json`);
    this.deleteMessageDetails = this.db.prepare(
      "DELETE FROM stream_details WHERE conversation_id = ? AND message_id = ?");
    this.selectTurns = this.db.prepare(`
      SELECT position, id,
        json_extract(payload_json, '$.role') AS role,
        json_extract(payload_json, '$.status') AS status,
        substr(COALESCE(json_extract(payload_json, '$.text'), ''), 1, 400) AS text,
        json_extract(payload_json, '$.createdAt') AS createdAt,
        json_extract(payload_json, '$.attachments[0].name') AS firstAttachmentName,
        COALESCE(json_array_length(payload_json, '$.attachments'), 0) AS attachmentCount,
        COALESCE(json_array_length(payload_json, '$.images'), 0) AS imageCount,
        COALESCE(json_array_length(payload_json, '$.artifacts'), 0) AS artifactCount,
        (SELECT substr(COALESCE(json_extract(e.value, '$.text'), ''), 1, 400)
         FROM json_each(messages.payload_json, '$.stream') e
         WHERE json_extract(e.value, '$.kind') = 'message'
           AND json_extract(e.value, '$.phase') = 'final_answer'
           AND length(trim(COALESCE(json_extract(e.value, '$.text'), ''))) > 0
         ORDER BY e.key DESC LIMIT 1) AS finalStreamText,
        (SELECT substr(COALESCE(json_extract(e.value, '$.text'), ''), 1, 400)
         FROM json_each(messages.payload_json, '$.stream') e
         WHERE json_extract(e.value, '$.kind') = 'message'
           AND length(trim(COALESCE(json_extract(e.value, '$.text'), ''))) > 0
         ORDER BY e.key DESC LIMIT 1) AS anyStreamText
      FROM messages WHERE conversation_id = ? ORDER BY position`);
    // Chat updates arrive as a burst of fine-grained app-server notifications. Persisting the
    // complete conversation for every notification makes long threads monopolize Node's event
    // loop. Keep the live object in memory and coalesce disk writes per conversation instead.
    this.cache = new Map();
    this.cacheAccess = new Map();
    this.cacheSizes = new Map();
    this.legacySummaries = new Map();
    this.pendingSaves = new Map();
    this.persistedSnapshots = new WeakMap();
    this.persistedDetails = new WeakMap();
    this.saveDelayMs = 1_000;
    this.maxCachedConversations = options.maxCachedConversations ?? 24;
    this.maxCacheBytes = options.maxCacheBytes ?? 128 * 1024 * 1024;
    this.cacheIdleMs = options.cacheIdleMs ?? 10 * 60 * 1_000;
  }

  load(id) {
    if (this.cache.has(id)) {
      this.cacheAccess.set(id, Date.now());
      this.pruneCache(id);
      return this.cache.get(id);
    }
    const row = this.selectConversation.get(id);
    if (!row) return null;
    try {
      const conversation = JSON.parse(row.payload_json);
      delete conversation._storageSummary;
      const rows = this.selectMessages.all(id);
      const snapshotMessages = new Map();
      conversation.messages = rows.map((message, position) => {
        const parsed = JSON.parse(message.payload_json);
        snapshotMessages.set(parsed.id, { position, payload: message.payload_json });
        return parsed;
      });
      this.persistedSnapshots.set(conversation, {
        updatedAt: conversation.updatedAt || "",
        metadataJson: row.payload_json,
        messages: snapshotMessages,
      });
      this.cache.set(id, conversation);
      this.cacheAccess.set(id, Date.now());
      this.cacheSizes.set(id, Buffer.byteLength(row.payload_json) +
        rows.reduce((size, message) => size + Buffer.byteLength(message.payload_json), 0));
      this.pruneCache(id);
      return conversation;
    } catch {
      return null;
    }
  }

  detailSignatureMatches(cached, conversationId, messageId, entryId, entry, details) {
    if (!cached || cached.conversationId !== conversationId ||
        cached.messageId !== messageId || cached.entryId !== entryId ||
        cached.detailsRef !== details) return false;
    if (typeof details === "string") return true;
    if (!details || typeof details !== "object") return cached.detailsRef === details;
    if (entry.status === "running") return false;
    return cached.status === entry.status &&
      cached.output === details.output &&
      cached.text === details.text &&
      cached.progress === details.progress &&
      cached.exitCode === details.exitCode &&
      cached.summaryLen === (Array.isArray(details.summary) ? details.summary.length : -1) &&
      cached.contentLen === (Array.isArray(details.content) ? details.content.length : -1) &&
      cached.changesLen === (Array.isArray(details.changes) ? details.changes.length : -1);
  }

  recordPersistedDetail(conversationId, messageId, entryId, entry, details) {
    if (!entry || typeof entry !== "object") return;
    this.persistedDetails.set(entry, {
      conversationId,
      messageId,
      entryId,
      status: entry.status,
      detailsRef: details,
      output: details && typeof details === "object" ? details.output : undefined,
      text: details && typeof details === "object" ? details.text : undefined,
      progress: details && typeof details === "object" ? details.progress : undefined,
      exitCode: details && typeof details === "object" ? details.exitCode : undefined,
      summaryLen: details && typeof details === "object" && Array.isArray(details.summary) ? details.summary.length : -1,
      contentLen: details && typeof details === "object" && Array.isArray(details.content) ? details.content.length : -1,
      changesLen: details && typeof details === "object" && Array.isArray(details.changes) ? details.changes.length : -1,
    });
  }

  prepareMessageForStorage(conversationId, message, pendingDetailWrites) {
    if (!Array.isArray(message.stream) || !message.stream.length) return message;
    let hasInlineDetails = false;
    for (let i = 0; i < message.stream.length; i += 1) {
      if (message.stream[i] && message.stream[i].details !== undefined) {
        hasInlineDetails = true;
        break;
      }
    }
    if (!hasInlineDetails) return message;
    const leanStream = message.stream.map((entry) => {
      if (!entry || entry.details === undefined) return entry;
      const { details, ...rest } = entry;
      const hasDetails = Boolean(details);
      if (hasDetails && entry.id) {
        const cached = this.persistedDetails.get(entry);
        if (!this.detailSignatureMatches(cached, conversationId, message.id, entry.id, entry, details)) {
          pendingDetailWrites.push({ messageId: message.id, entryId: entry.id, entry, details });
        }
      }
      return { ...rest, hasDetails };
    });
    return { ...message, stream: leanStream };
  }

  persist(conversation) {
    const messages = Array.isArray(conversation.messages) ? conversation.messages : [];
    const metadata = { ...conversation };
    delete metadata.messages;
    metadata._storageSummary = this.summarize(conversation);
    const metadataJson = JSON.stringify(metadata);
    const prevSnapshot = this.persistedSnapshots.get(conversation);
    const prevMessages = prevSnapshot?.messages || null;
    const currentIds = new Set();
    const pendingMessageWrites = [];
    const pendingDetailWrites = [];
    const nextMessages = new Map();
    let bytes = Buffer.byteLength(metadataJson);

    for (let position = 0; position < messages.length; position += 1) {
      const message = messages[position];
      currentIds.add(message.id);
      const storageMessage = this.prepareMessageForStorage(conversation.id, message, pendingDetailWrites);
      const payload = JSON.stringify(storageMessage);
      bytes += Buffer.byteLength(payload);
      nextMessages.set(message.id, { position, payload });
      const prev = prevMessages?.get(message.id);
      if (!prev || prev.position !== position || prev.payload !== payload) {
        pendingMessageWrites.push({ id: message.id, position, payload });
      }
    }

    const removedIds = [];
    if (prevMessages) {
      for (const oldId of prevMessages.keys()) {
        if (!currentIds.has(oldId)) removedIds.push(oldId);
      }
    } else {
      for (const row of this.selectMessageIds.all(conversation.id)) {
        if (!currentIds.has(row.id)) removedIds.push(row.id);
      }
    }

    const metadataChanged = !prevSnapshot ||
      prevSnapshot.updatedAt !== (conversation.updatedAt || "") ||
      prevSnapshot.metadataJson !== metadataJson;

    if (!metadataChanged && !removedIds.length && !pendingMessageWrites.length && !pendingDetailWrites.length) {
      this.cacheSizes.set(conversation.id, bytes);
      return;
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (metadataChanged) {
        this.upsertConversation.run(conversation.id, conversation.updatedAt || "", metadataJson);
      }
      for (const removedId of removedIds) {
        this.deleteMessage.run(conversation.id, removedId);
        this.deleteMessageDetails.run(conversation.id, removedId);
      }
      for (const item of pendingMessageWrites) {
        this.upsertMessage.run(conversation.id, item.id, item.position, item.payload);
      }
      for (const detail of pendingDetailWrites) {
        this.upsertStreamDetail.run(
          conversation.id, detail.messageId, detail.entryId, JSON.stringify(detail.details));
      }
      this.db.exec("COMMIT");
      for (const detail of pendingDetailWrites) {
        this.recordPersistedDetail(
          conversation.id, detail.messageId, detail.entryId, detail.entry, detail.details);
      }
      this.persistedSnapshots.set(conversation, {
        updatedAt: conversation.updatedAt || "",
        metadataJson,
        messages: nextMessages,
      });
      this.cacheSizes.set(conversation.id, bytes);
      this.legacySummaries.delete(conversation.id);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  save(conversation, { immediate = false } = {}) {
    this.cache.set(conversation.id, conversation);
    this.cacheAccess.set(conversation.id, Date.now());
    const pending = this.pendingSaves.get(conversation.id);
    if (pending) {
      pending.conversation = conversation;
      if (!immediate) return;
      clearTimeout(pending.timer);
      this.pendingSaves.delete(conversation.id);
    }
    if (immediate) {
      this.persist(conversation);
      this.pruneCache(conversation.id);
      return;
    }
    const entry = { conversation, timer: null };
    entry.timer = setTimeout(() => {
      this.pendingSaves.delete(conversation.id);
      try {
        this.persist(entry.conversation);
        this.pruneCache();
      } catch (error) {
        console.error(`Failed to persist conversation ${conversation.id}:`, error);
        this.save(entry.conversation);
      }
    }, this.saveDelayMs);
    entry.timer.unref();
    this.pendingSaves.set(conversation.id, entry);
    this.pruneCache(conversation.id);
  }

  summarize(conversation) {
    const messages = conversation.messages || [];
    const assistant = messages.findLast((message) => message.role === "assistant");
    return {
      totalMessages: messages.length,
      busy: messages.some((message) => message.role === "assistant" &&
        ["queued", "running"].includes(message.status)),
      lastMessage: messages.at(-1)?.text || "",
      hasAttachments: messages.some((message) => message.attachments?.length || message.artifacts?.length),
      lastAssistantStatus: assistant?.status || null,
      awaitingConfirmation: Boolean(assistant?.stream?.some((entry) =>
        entry.kind === "approval" && entry.status === "pending")),
    };
  }

  // Live conversation objects are intentionally mutable. Flush inactive entries before
  // eviction, including edits callers made before save(); pending/active objects stay pinned.
  pruneCache(protectedId = null) {
    let bytes = [...this.cacheSizes.values()].reduce((sum, value) => sum + value, 0);
    const now = Date.now();
    const entries = [...this.cache.keys()].sort((a, b) =>
      (this.cacheAccess.get(a) || 0) - (this.cacheAccess.get(b) || 0));
    for (const id of entries) {
      if (id === protectedId || this.pendingSaves.has(id)) continue;
      if (this.cache.size <= this.maxCachedConversations && bytes <= this.maxCacheBytes &&
          now - (this.cacheAccess.get(id) || now) < this.cacheIdleMs) continue;
      const conversation = this.cache.get(id);
      if (conversation.messages?.some((message) => ["queued", "running"].includes(message.status))) continue;
      const previousBytes = this.cacheSizes.get(id) || 0;
      try { this.persist(conversation); } catch { continue; }
      bytes -= previousBytes;
      this.cache.delete(id);
      this.cacheAccess.delete(id);
      this.cacheSizes.delete(id);
    }
  }

  metadata(conversation) {
    const { messages, _storageSummary, ...metadata } = conversation;
    let summary = messages ? this.summarize(conversation) : _storageSummary;
    if (!summary) {
      summary = this.legacySummaries.get(conversation.id);
      if (!summary) {
        const row = this.selectSummary.get(conversation.id);
        const assistant = this.selectLastAssistant.get(conversation.id);
        summary = { ...row, busy: Boolean(row.busy), hasAttachments: Boolean(row.hasAttachments),
          lastMessage: this.selectLastMessage.get(conversation.id)?.text || "",
          lastAssistantStatus: assistant?.status || null,
          awaitingConfirmation: Boolean(assistant?.awaitingConfirmation) };
        this.legacySummaries.set(conversation.id, summary);
      }
    }
    return { ...metadata, ...summary };
  }

  listMetadata() {
    if (this.closed) return [];
    const values = new Map();
    for (const row of this.selectMetadata.all()) {
      try { values.set(row.id, this.metadata(this.cache.get(row.id) || JSON.parse(row.payload_json))); }
      catch { /* A malformed legacy row should not hide other conversations. */ }
    }
    for (const [id, conversation] of this.cache) values.set(id, this.metadata(conversation));
    this.pruneCache();
    return [...values.values()].sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  }

  loadPage(id, { before, limit = 50 } = {}) {
    const cached = this.cache.get(id);
    const row = cached ? null : this.selectConversation.get(id);
    if (!cached && !row) return null;
    const metadata = this.metadata(cached || JSON.parse(row.payload_json));
    const count = metadata.totalMessages;
    const end = before == null ? count : Math.max(0, Math.min(count, Math.floor(Number(before) || 0)));
    const size = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)));
    const rows = cached ? null : this.selectMessagePage.all(id, end, size).reverse();
    const messages = cached ? cached.messages.slice(Math.max(0, end - size), end)
      : rows.map((item) => JSON.parse(item.payload_json));
    const offset = cached ? Math.max(0, end - size) : (rows[0]?.position ?? end);
    return { ...metadata, messages, messageOffset: offset, totalMessages: count, hasMore: offset > 0 };
  }

  loadLatest(id) {
    const cached = this.cache.get(id);
    if (cached) return latestTurn({ ...cached, ...this.metadata(cached) });
    const row = this.selectConversation.get(id);
    if (!row) return null;
    const metadata = this.metadata(JSON.parse(row.payload_json));
    const count = metadata.totalMessages;
    const offset = this.selectTurnStart.get(id)?.position ?? Math.max(0, count - 1);
    const messages = this.selectMessageRange.all(id, offset, count).map((r) => JSON.parse(r.payload_json));
    return { ...metadata, messages, messageOffset: offset, totalMessages: count, hasMore: offset > 0,
      historyBefore: messages[0]?.createdAt || metadata.createdAt || new Date().toISOString() };
  }

  loadDay(id, { before, until } = {}) {
    const cached = this.cache.get(id);
    const row = cached ? null : this.selectConversation.get(id);
    if (!cached && !row) return null;
    const metadata = this.metadata(cached || JSON.parse(row.payload_json));
    const count = metadata.totalMessages;
    const end = Math.max(0, Math.min(count, Number(before)));
    const edge = until || (cached ? cached.messages[end]?.createdAt
      : JSON.parse(this.selectMessageRange.all(id, end, end + 1)[0]?.payload_json || '{}').createdAt)
      || metadata.createdAt || new Date().toISOString();
    const rangeEnd = new Date(edge).toISOString();
    const rangeStart = new Date(Date.parse(rangeEnd) - DAY_MS).toISOString();
    let offset;
    if (cached) {
      offset = cached.messages.findIndex((m, i) => i < end &&
        (!Number.isFinite(Date.parse(m.createdAt)) || Date.parse(m.createdAt) >= Date.parse(rangeStart)));
      if (offset < 0) offset = end;
    } else offset = this.selectHistoryStart.get(id, end, rangeStart)?.position ?? end;
    const messages = cached ? cached.messages.slice(offset, end)
      : this.selectMessageRange.all(id, offset, end).map((r) => JSON.parse(r.payload_json));
    return { ...metadata, messages, messageOffset: offset, totalMessages: count, hasMore: offset > 0,
      historyBefore: rangeStart, rangeStart, rangeEnd, pageEnd: end };
  }

  search(query, { limit = 50, attachmentsOnly = false } = {}) {
    const needle = String(query || "").trim().slice(0, 500);
    const matches = new Map();
    if (needle) {
      for (const row of this.searchMessages.iterate(needle)) {
        // Cached objects are authoritative while a coalesced save is pending.
        if (!this.cache.has(row.conversation_id) && !matches.has(row.conversation_id)) {
          matches.set(row.conversation_id, { matchingMessageId: row.id, snippet: this.snippet(row.text, needle) });
        }
      }
      for (const [id, conversation] of this.cache) {
        const message = conversation.messages?.findLast((item) => String(item.text || "").toLowerCase().includes(needle.toLowerCase()));
        if (message) matches.set(id, { matchingMessageId: message.id, snippet: this.snippet(message.text, needle) });
      }
    }
    return this.listMetadata().filter((item) => (!attachmentsOnly || item.hasAttachments) &&
      (!needle || String(item.title || "").toLowerCase().includes(needle.toLowerCase()) || matches.has(item.id)))
      .slice(0, Math.max(1, Math.min(200, Number(limit) || 50)))
      .map((item) => ({ ...item, ...(matches.get(item.id) || {}) }));
  }

  snippet(text, query) {
    const value = String(text || "");
    const index = value.toLowerCase().indexOf(query.toLowerCase());
    const start = Math.max(0, index - 60);
    return `${start ? "…" : ""}${value.slice(start, start + 200)}${value.length > start + 200 ? "…" : ""}`;
  }

  loadTurnsData(id) {
    const cached = this.cache.get(id);
    if (cached) {
      return { id, archived: Boolean(cached.archived), cachedConversation: cached };
    }
    const row = this.selectConversation.get(id);
    if (!row) return null;
    try {
      const metadata = JSON.parse(row.payload_json);
      if (metadata.archived) return { id, archived: true, rows: [] };
      const rows = this.selectTurns.all(id);
      return { id, archived: false, rows };
    } catch {
      return null;
    }
  }

  loadStreamDetail(conversationId, messageId, entryId) {
    const cached = this.cache.get(conversationId);
    if (cached) {
      const message = cached.messages?.find((item) => item.id === messageId);
      const entry = message?.stream?.find((item) => item.id === entryId);
      if (!entry) return null;
      if (entry.details !== undefined) return entry;
      if (!entry.hasDetails) return null;
      const detailRow = this.selectStreamDetail.get(conversationId, messageId, entryId);
      if (!detailRow) return null;
      try { return { ...entry, details: JSON.parse(detailRow.details_json) }; }
      catch { return null; }
    }
    const msgRow = this.selectMessageById.get(conversationId, messageId);
    if (!msgRow) return null;
    try {
      const message = JSON.parse(msgRow.payload_json);
      const entry = message?.stream?.find((item) => item.id === entryId);
      if (!entry) return null;
      if (entry.details !== undefined) return entry;
      const detailRow = this.selectStreamDetail.get(conversationId, messageId, entryId);
      if (!detailRow) return null;
      return { ...entry, details: JSON.parse(detailRow.details_json) };
    } catch {
      return null;
    }
  }

  findConversationIdByMessageId(messageId) {
    for (const [id, conversation] of this.cache) {
      if (conversation.messages?.some((message) => message.id === messageId)) return id;
    }
    // Cached conversations may have been rolled back since their last disk write.
    for (const row of this.selectMessageConversation.all(messageId)) {
      if (!this.cache.has(row.conversation_id)) return row.conversation_id;
    }
    return null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pendingSaves.values()) clearTimeout(entry.timer);
    for (const conversation of this.cache.values()) this.persist(conversation);
    this.pendingSaves.clear();
    this.db.close();
    this.cache.clear();
    this.cacheAccess.clear();
    this.cacheSizes.clear();
    this.legacySummaries.clear();
  }

  all() {
    const ids = new Set([
      ...this.selectIds.all().map((row) => row.id),
      ...this.cache.keys(),
    ]);
    return [...ids].map((id) => this.load(id)).filter(Boolean);
  }

  importJsonFiles() {
    if (this.selectIds.all().length) return 0;
    let imported = 0;
    for (const name of fs.readdirSync(this.directory)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
      try {
        this.save(JSON.parse(fs.readFileSync(path.join(this.directory, name), "utf8")),
          { immediate: true });
        imported += 1;
      } catch {}
    }
    return imported;
  }
}

class AuthStore {
  constructor(directory) {
    this.file = path.join(directory, "auth.sqlite");
    this.db = new DatabaseSync(this.file);
    try { fs.chmodSync(this.file, 0o600); } catch {}
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS auth_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
    `);
    this.select = this.db.prepare("SELECT payload_json FROM auth_state WHERE singleton = 1");
    this.upsert = this.db.prepare(`
      INSERT INTO auth_state (singleton, updated_at, payload_json) VALUES (1, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET updated_at=excluded.updated_at,
        payload_json=excluded.payload_json`);
  }

  load() {
    const row = this.select.get();
    if (!row) return null;
    try { return JSON.parse(row.payload_json); } catch { return null; }
  }

  save(value) {
    this.upsert.run(new Date().toISOString(), JSON.stringify(value));
  }
}

module.exports = { AuthStore, ConversationStore };
