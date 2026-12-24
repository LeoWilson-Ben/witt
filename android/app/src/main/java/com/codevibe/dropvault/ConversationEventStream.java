package com.codevibe.dropvault;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Manages the foreground Server-Sent Events (SSE) subscription for the active conversation,
 * handling heartbeat read timeouts, deduplicated restarts, fast backoff reconnects,
 * and a grace period across brief Activity pause/resume transitions.
 */
final class ConversationEventStream {
    private static final int READ_TIMEOUT_MS = 45_000;
    private static final long STALE_ACTIVITY_MS = 22_000L;
    private static final long PAUSE_GRACE_MS = 30_000L;
    private static final long INITIAL_RETRY_MS = 500L;
    private static final long MAX_RETRY_MS = 8_000L;

    interface ConnectionOpener {
        HttpURLConnection open(String endpoint, String method) throws Exception;
    }

    interface TokenCheck {
        boolean hasToken();
    }

    interface Listener {
        void onSnapshot(String data);
        void onDelta(String data);
    }

    private final ExecutorService executor;
    private final ConnectionOpener connectionOpener;
    private final TokenCheck tokenCheck;
    private final Listener listener;
    private final AtomicInteger generation = new AtomicInteger();
    private final AtomicInteger pauseToken = new AtomicInteger();
    private final Object stateLock = new Object();
    private final ScheduledExecutorService pauseScheduler =
        Executors.newSingleThreadScheduledExecutor(runnable -> {
            Thread thread = new Thread(runnable, "witt-sse-grace");
            thread.setDaemon(true);
            return thread;
        });

    private volatile boolean foreground = true;
    private volatile String conversationId = "";
    private volatile String activeTargetId = "";
    private volatile int activeLoopGen = -1;
    private volatile boolean loopRunning = false;
    private volatile boolean backoffSleeping = false;
    private volatile long lastActivityAtMs = 0L;
    private volatile HttpURLConnection activeConnection;
    private ScheduledFuture<?> pendingDisconnect;

    ConversationEventStream(ExecutorService executor, ConnectionOpener connectionOpener,
                            TokenCheck tokenCheck, Listener listener) {
        this.executor = executor;
        this.connectionOpener = connectionOpener;
        this.tokenCheck = tokenCheck;
        this.listener = listener;
    }

    private boolean isHealthyFor(String id) {
        if (!foreground || !loopRunning || backoffSleeping || id == null ||
                !id.equals(activeTargetId) || activeLoopGen != generation.get()) {
            return false;
        }
        long ageMs = System.currentTimeMillis() - lastActivityAtMs;
        return ageMs >= 0L && ageMs < STALE_ACTIVITY_MS;
    }

    private void cancelPendingDisconnect() {
        pauseToken.incrementAndGet();
        synchronized (stateLock) {
            if (pendingDisconnect != null) {
                pendingDisconnect.cancel(false);
                pendingDisconnect = null;
            }
        }
    }

    void subscribe(String id) {
        if (id == null || !id.matches("[a-f0-9-]{36}")) return;
        conversationId = id;
        if (isHealthyFor(id)) return;
        restart();
    }

    void restart() {
        cancelPendingDisconnect();
        int currentGen = generation.incrementAndGet();
        disconnectActive();
        String targetId = conversationId;
        if (!foreground || targetId.isEmpty() || !tokenCheck.hasToken()) {
            synchronized (stateLock) {
                if (activeLoopGen != currentGen) {
                    activeTargetId = "";
                    loopRunning = false;
                }
            }
            return;
        }
        synchronized (stateLock) {
            activeTargetId = targetId;
            activeLoopGen = currentGen;
            loopRunning = true;
            backoffSleeping = false;
            lastActivityAtMs = System.currentTimeMillis();
        }
        executor.execute(() -> runLoop(targetId, currentGen));
    }

    void unsubscribe() {
        cancelPendingDisconnect();
        conversationId = "";
        generation.incrementAndGet();
        synchronized (stateLock) {
            activeTargetId = "";
            activeLoopGen = -1;
            loopRunning = false;
        }
        disconnectActive(false);
    }

    void onResume() {
        cancelPendingDisconnect();
        foreground = true;
        String targetId = conversationId;
        if (targetId.isEmpty() || isHealthyFor(targetId)) return;
        restart();
    }

    void onPause() {
        final int token = pauseToken.incrementAndGet();
        synchronized (stateLock) {
            if (pendingDisconnect != null) {
                pendingDisconnect.cancel(false);
                pendingDisconnect = null;
            }
            if (!foreground) return;
            pendingDisconnect = pauseScheduler.schedule(() -> {
                if (pauseToken.get() != token) return;
                synchronized (stateLock) {
                    if (pauseToken.get() != token) return;
                    pendingDisconnect = null;
                    foreground = false;
                    generation.incrementAndGet();
                    activeTargetId = "";
                    activeLoopGen = -1;
                    loopRunning = false;
                }
                disconnectActive();
            }, PAUSE_GRACE_MS, TimeUnit.MILLISECONDS);
        }
    }

    void shutdown() {
        cancelPendingDisconnect();
        conversationId = "";
        generation.incrementAndGet();
        synchronized (stateLock) {
            activeTargetId = "";
            activeLoopGen = -1;
            loopRunning = false;
        }
        disconnectActive(true);
        pauseScheduler.shutdownNow();
    }

    private void disconnectActive() {
        disconnectActive(false);
    }

    private void disconnectActive(boolean sync) {
        HttpURLConnection current = activeConnection;
        activeConnection = null;
        if (current == null) return;
        if (sync || android.os.Looper.myLooper() != android.os.Looper.getMainLooper()) {
            try { current.disconnect(); } catch (Exception ignored) {}
            return;
        }
        try {
            pauseScheduler.execute(() -> {
                try { current.disconnect(); } catch (Exception ignored) {}
            });
        } catch (Exception ignored) {
            try { current.disconnect(); } catch (Exception disconnectError) {}
        }
    }

    private void runLoop(String targetId, int currentGen) {
        long retryDelayMs = INITIAL_RETRY_MS;
        try {
            while (foreground && currentGen == generation.get() && targetId.equals(conversationId)) {
                HttpURLConnection connection = null;
                try {
                    connection = connectionOpener.open(
                        "chat/conversations/" + targetId + "/events?view=latest", "GET");
                    // Server sends ": keep-alive" every 15s; break out of half-open sockets promptly.
                    connection.setReadTimeout(READ_TIMEOUT_MS);
                    connection.setRequestProperty("Accept", "text/event-stream");
                    connection.setRequestProperty("Cache-Control", "no-cache");
                    activeConnection = connection;
                    if (!foreground || currentGen != generation.get() || !targetId.equals(conversationId)) {
                        return;
                    }
                    int status = connection.getResponseCode();
                    if (status != 200) {
                        if (status == 401 || status == 403 || status == 404) return;
                        throw new IllegalStateException("SSE status " + status);
                    }
                    retryDelayMs = INITIAL_RETRY_MS;
                    lastActivityAtMs = System.currentTimeMillis();
                    readStream(connection.getInputStream(), targetId, currentGen);
                } catch (Exception ignored) {
                    // A foreground reconnect immediately receives a fresh snapshot, so no event is lost.
                } finally {
                    if (activeConnection == connection) activeConnection = null;
                    if (connection != null) connection.disconnect();
                }
                if (!foreground || currentGen != generation.get() || !targetId.equals(conversationId)) {
                    return;
                }
                backoffSleeping = true;
                try {
                    Thread.sleep(retryDelayMs);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                } finally {
                    backoffSleeping = false;
                }
                retryDelayMs = Math.min(MAX_RETRY_MS, retryDelayMs * 2L);
            }
        } finally {
            synchronized (stateLock) {
                if (activeLoopGen == currentGen) {
                    loopRunning = false;
                    activeTargetId = "";
                }
            }
        }
    }

    private void readStream(InputStream stream, String targetId, int currentGen) throws Exception {
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(stream, StandardCharsets.UTF_8), 16384)) {
            String event = "message";
            StringBuilder data = new StringBuilder();
            String line;
            while (foreground && currentGen == generation.get() &&
                    targetId.equals(conversationId) &&
                    (line = reader.readLine()) != null) {
                lastActivityAtMs = System.currentTimeMillis();
                if (line.isEmpty()) {
                    if (data.length() > 0) dispatch(event, data.toString());
                    event = "message";
                    data.setLength(0);
                } else if (line.startsWith("event:")) {
                    event = line.substring(6).trim();
                } else if (line.startsWith("data:")) {
                    if (data.length() > 0) data.append('\n');
                    data.append(line.substring(5).trim());
                }
            }
        }
    }

    private void dispatch(String event, String data) {
        if ("snapshot".equals(event)) {
            listener.onSnapshot(data);
        } else if ("delta".equals(event)) {
            listener.onDelta(data);
        }
    }
}
