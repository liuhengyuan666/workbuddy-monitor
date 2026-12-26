import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ReadOnlyMonitorStore, resolveDataPaths } from "./parser.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(__dirname, "public");
const HOST = "127.0.0.1";
const DEFAULT_PORT = 18765;
const MAX_PORT_TRIES = 50;
const POLL_INTERVAL_MS = 1500;
const HEARTBEAT_INTERVAL_MS = 20_000;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon"
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

async function serveStatic(res, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const fullPath = resolve(PUBLIC_DIR, rel);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }
  try {
    const content = await readFile(fullPath);
    const mime = MIME_TYPES[extname(fullPath).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": mime,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff"
    });
    res.end(content);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  }
}

export function createMonitorServer(options = {}) {
  const paths = options.paths || resolveDataPaths(options.env || process.env);
  const store = new ReadOnlyMonitorStore(paths);
  const sseClients = new Set();
  const watchers = [];
  const fileFingerprints = new Map();
  let tasksFingerprint = "";
  let checkInFlight = false;
  let debounceTimer = null;
  let pollTimer = null;
  let heartbeatTimer = null;

  const broadcast = (eventName, data) => {
    if (sseClients.size === 0) return;
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(chunk);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const checkForUpdates = async () => {
    if (checkInFlight || sseClients.size === 0) return;
    checkInFlight = true;
    try {
      let nextTasksFp = "missing";
      try {
        const info = await stat(paths.tasksPath);
        nextTasksFp = `${info.mtimeMs}:${info.size}`;
      } catch {
        // tasks.json not yet present
      }

      const tasksChanged = nextTasksFp !== tasksFingerprint;
      if (tasksChanged) tasksFingerprint = nextTasksFp;

      const tasks = await store.listTasks();
      const changedTaskIds = new Set();

      for (const task of tasks) {
        let fileFp = "missing";
        if (task.sessionId) {
          const found = await store.findSessionFile(task.sessionId);
          if (found) {
            try {
              const info = await stat(found.path);
              fileFp = `${info.mtimeMs}:${info.size}`;
            } catch {
              fileFp = "missing";
            }
          }
        }
        const combinedFp = `${task.status}:${task.updatedAt}:${task.pendingPermissionsCount}:${fileFp}`;
        const prev = fileFingerprints.get(task.taskId);
        if (prev !== combinedFp) {
          fileFingerprints.set(task.taskId, combinedFp);
          if (prev !== undefined) changedTaskIds.add(task.taskId);
        }
      }

      if (tasksChanged || changedTaskIds.size > 0) {
        broadcast("tasks_updated", {
          timestamp: new Date().toISOString(),
          tasks
        });
      }

      for (const taskId of changedTaskIds) {
        const detail = await store.getTaskDetail(taskId);
        if (detail) {
          broadcast("task_updated", {
            timestamp: new Date().toISOString(),
            taskId,
            detail
          });
        }
      }
    } catch {
      // Read-only monitor degrades gracefully on transient FS errors.
    } finally {
      checkInFlight = false;
    }
  };

  const scheduleCheck = () => {
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void checkForUpdates();
    }, 200);
  };

  const setupWatchers = () => {
    const watchTargets = [
      { path: dirname(paths.tasksPath), recursive: false },
      { path: paths.codebuddyProjectsDir, recursive: true }
    ];
    for (const target of watchTargets) {
      try {
        const w = watch(target.path, { recursive: target.recursive }, () => scheduleCheck());
        w.on("error", () => {
          // Polling fallback keeps updates alive even if fs.watch fails.
        });
        watchers.push(w);
      } catch {
        // Directory may not exist yet; 1.5s polling fallback covers it.
      }
    }
    pollTimer = setInterval(() => void checkForUpdates(), options.pollIntervalMs ?? POLL_INTERVAL_MS);
    pollTimer.unref?.();
    heartbeatTimer = setInterval(() => {
      for (const res of sseClients) {
        try {
          res.write(": heartbeat\n\n");
        } catch {
          sseClients.delete(res);
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref?.();
  };

  const server = createServer(async (req, res) => {
    const method = req.method || "GET";
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "Method Not Allowed (read-only monitor)" });
      return;
    }

    const url = new URL(req.url || "/", `http://${HOST}`);
    const pathname = decodeURIComponent(url.pathname);

    try {
      if (pathname === "/api/health") {
        sendJson(res, 200, { ok: true, mode: "read-only", host: HOST });
        return;
      }

      if (pathname === "/api/tasks") {
        const tasks = await store.listTasks();
        sendJson(res, 200, { tasks, updatedAt: new Date().toISOString() });
        return;
      }

      const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
      if (taskMatch) {
        const detail = await store.getTaskDetail(taskMatch[1]);
        if (!detail) {
          sendJson(res, 404, { error: "Task not found" });
          return;
        }
        sendJson(res, 200, detail);
        return;
      }

      if (pathname === "/api/sessions") {
        const limitParam = Number(url.searchParams.get("limit") || "40");
        const limit = Number.isFinite(limitParam) ? limitParam : 40;
        const sessions = await store.listSessions(limit);
        sendJson(res, 200, { sessions, updatedAt: new Date().toISOString() });
        return;
      }

      const sessionMatch = /^\/api\/sessions\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (sessionMatch) {
        const detail = await store.getSessionDetail(sessionMatch[1], sessionMatch[2]);
        if (!detail) {
          sendJson(res, 404, { error: "Session not found" });
          return;
        }
        sendJson(res, 200, detail);
        return;
      }

      if (pathname === "/api/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no"
        });
        sseClients.add(res);
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, timestamp: new Date().toISOString() })}\n\n`);
        // Prime fingerprints on first connection so subsequent updates diff cleanly.
        void checkForUpdates();
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }

      await serveStatic(res, pathname);
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : "Internal Server Error" });
    }
  });

  const listen = async (preferredPort = DEFAULT_PORT) => {
    setupWatchers();
    let port = preferredPort;
    for (let attempt = 0; attempt < MAX_PORT_TRIES; attempt += 1) {
      try {
        await new Promise((resolveListen, rejectListen) => {
          const onError = (err) => {
            server.off("listening", onListening);
            rejectListen(err);
          };
          const onListening = () => {
            server.off("error", onError);
            resolveListen();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(port, HOST);
        });
        const addr = server.address();
        const actualPort = typeof addr === "object" && addr ? addr.port : port;
        return { host: HOST, port: actualPort, url: `http://${HOST}:${actualPort}` };
      } catch (err) {
        if (err && typeof err === "object" && err.code === "EADDRINUSE") {
          port += 1;
          continue;
        }
        throw err;
      }
    }
    throw new Error(`Unable to bind on ${HOST} starting at port ${preferredPort}`);
  };

  const close = async () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (pollTimer) clearInterval(pollTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // Ignore close errors.
      }
    }
    watchers.length = 0;
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // Ignore stream close errors.
      }
    }
    sseClients.clear();
    await new Promise((resolveClose) => server.close(() => resolveClose()));
  };

  return { server, store, listen, close };
}

function openBrowser(url) {
  if (process.platform === "win32") {
    const child = spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
  } else if (process.platform === "darwin") {
    const child = spawn("open", [url], { detached: true, stdio: "ignore" });
    child.unref();
  } else {
    const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    child.unref();
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const preferredPort = Number(process.env.PORT || DEFAULT_PORT);
  const shouldOpen = process.argv.includes("--open");
  const app = createMonitorServer();
  const { url } = await app.listen(Number.isFinite(preferredPort) ? preferredPort : DEFAULT_PORT);
  console.log(`[workbuddy-monitor] Read-only dashboard running at ${url}`);
  console.log(`[workbuddy-monitor] Bound strictly to 127.0.0.1 (press Ctrl+C to stop)`);
  if (shouldOpen) openBrowser(url);

  const shutdown = () => {
    void app.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
