import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const MUTATING_FILE_TOOLS = new Set([
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "createfile",
  "writefile",
  "editfile",
  "replacefile",
  "replaceinfile",
  "savefile",
  "patch",
  "applypatch",
  "strreplace",
  "filewrite",
  "fileedit"
]);

const FILE_PATH_KEYS = [
  "file_path",
  "filePath",
  "path",
  "target_file",
  "targetFile",
  "notebook_path",
  "notebookPath"
];

const SPILL_CONFIG_PATTERN = /^acc-product-config-v3(?:-\d+-[0-9a-f-]+)?\.json$/i;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function toTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    if (/^\d+$/.test(value.trim())) {
      const n = Number(value.trim());
      if (Number.isFinite(n)) return n;
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toIso(ms, fallback = null) {
  if (typeof ms === "number" && Number.isFinite(ms)) return new Date(ms).toISOString();
  return fallback;
}

export function computeCacheHitRate(inputTokens, cacheReadTokens) {
  return inputTokens > 0 ? cacheReadTokens / inputTokens : 0;
}

export function redactSensitiveText(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]")
    .replace(
      /\b(CODEBUDDY_AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|API_KEY|SECRET_KEY|PASSWORD|AUTH_TOKEN)\s*([:=])\s*(['"]?)[^\s'",;}{]+(\3)/gi,
      "$1$2[REDACTED]"
    )
    .replace(
      /"(accessToken|refreshToken|apiKey|api_key|password|secret|token)"\s*:\s*"[^"]+"/gi,
      '"$1":"[REDACTED]"'
    );
}

export function truncateText(text, maxLen = 200) {
  const clean = redactSensitiveText(text).replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return maxLen <= 3 ? clean.slice(0, maxLen) : `${clean.slice(0, maxLen - 3)}...`;
}

export function resolveDataPaths(env = process.env) {
  const home = env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
  const localAppData =
    env.LOCALAPPDATA?.trim() ||
    (process.platform === "win32" ? join(home, "AppData", "Local") : join(home, ".local", "share"));
  const workbuddyDataDir = env.WORKBUDDY_DATA_DIR?.trim() || join(home, ".workbuddy");
  return {
    tasksPath: env.WORKBUDDY_MONITOR_TASKS_PATH?.trim() || join(localAppData, "workbuddy-subagent-bridge", "tasks.json"),
    codebuddyProjectsDir: env.WORKBUDDY_MONITOR_CODEBUDDY_PROJECTS?.trim() || join(home, ".codebuddy", "projects"),
    workbuddyProjectsDir: env.WORKBUDDY_MONITOR_WORKBUDDY_PROJECTS?.trim() || join(workbuddyDataDir, "projects"),
    workbuddyCacheDir: env.WORKBUDDY_MONITOR_CACHE_DIR?.trim() || join(workbuddyDataDir, "cache")
  };
}

export function isSafeId(id) {
  return typeof id === "string" && id.trim().length > 0 && !id.includes("/") && !id.includes("\\") && !id.includes("..");
}

function parseArgsObject(rawArgs) {
  if (isRecord(rawArgs)) return rawArgs;
  if (typeof rawArgs === "string" && rawArgs.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (isRecord(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

function extractTouchedFilePath(toolName, rawArgs) {
  if (!toolName) return null;
  const normalized = toolName.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!MUTATING_FILE_TOOLS.has(normalized)) return null;
  const args = parseArgsObject(rawArgs);
  if (!args) return null;
  for (const key of FILE_PATH_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

function summarizeToolArgs(toolName, rawArgs, displayText) {
  const args = parseArgsObject(rawArgs);
  if (args) {
    if (typeof args.command === "string" && args.command.trim()) return truncateText(args.command, 200);
    for (const key of FILE_PATH_KEYS) {
      if (typeof args[key] === "string" && args[key].trim()) {
        if (typeof args.pattern === "string" && args.pattern.trim()) {
          return truncateText(`${args[key].trim()} (${args.pattern.trim()})`, 200);
        }
        return truncateText(args[key].trim(), 200);
      }
    }
    if (typeof args.url === "string" && args.url.trim()) return truncateText(args.url, 200);
    if (typeof args.query === "string" && args.query.trim()) return truncateText(args.query, 200);
    if (typeof args.pattern === "string" && args.pattern.trim()) return truncateText(args.pattern, 200);
  }
  if (typeof displayText === "string" && displayText.trim()) return truncateText(displayText, 200);
  if (typeof rawArgs === "string" && rawArgs.trim()) return truncateText(rawArgs, 200);
  return toolName || "";
}

function formatToolInputPretty(rawArgs) {
  const args = parseArgsObject(rawArgs);
  if (args) {
    return redactSensitiveText(JSON.stringify(args, null, 2));
  }
  if (typeof rawArgs === "string") return redactSensitiveText(rawArgs);
  if (rawArgs === undefined || rawArgs === null) return "";
  return redactSensitiveText(JSON.stringify(rawArgs, null, 2));
}

function extractToolOutputText(entry) {
  const providerData = isRecord(entry.providerData) ? entry.providerData : null;
  const toolResult = isRecord(providerData?.toolResult) ? providerData.toolResult : null;
  const candidate = entry.output ?? toolResult?.content ?? entry.content;

  if (typeof candidate === "string") return redactSensitiveText(candidate);
  if (isRecord(candidate)) {
    if (typeof candidate.text === "string") return redactSensitiveText(candidate.text);
    if (typeof candidate.content === "string") return redactSensitiveText(candidate.content);
    if (typeof candidate.error === "string") return redactSensitiveText(candidate.error);
  }
  if (Array.isArray(candidate)) {
    return redactSensitiveText(
      candidate
        .map((item) => {
          if (typeof item === "string") return item;
          if (!isRecord(item)) return "";
          if (typeof item.text === "string") return item.text;
          if (isRecord(item.content) && typeof item.content.text === "string") return item.content.text;
          return "";
        })
        .filter(Boolean)
        .join("\n")
    );
  }
  return "";
}

function extractMessageText(content, allowedTypes) {
  if (typeof content === "string") return redactSensitiveText(content.trim());
  if (!Array.isArray(content)) return "";
  return redactSensitiveText(
    content
      .map((block) => {
        if (typeof block === "string") return block;
        if (!isRecord(block)) return "";
        const blockType = typeof block.type === "string" ? block.type : "";
        if (allowedTypes && !allowedTypes.has(blockType)) return "";
        return typeof block.text === "string" ? block.text : "";
      })
      .filter(Boolean)
      .join("\n")
      .trim()
  );
}

function extractReasoningText(entry) {
  const fromRaw = extractMessageText(entry.rawContent, new Set(["reasoning_text", "thinking", "text"]));
  if (fromRaw) return fromRaw;
  const fromContent = extractMessageText(entry.content, new Set(["reasoning_text", "thinking", "text"]));
  if (fromContent) return fromContent;
  const providerData = isRecord(entry.providerData) ? entry.providerData : null;
  if (typeof providerData?.reasoning === "string" && providerData.reasoning.trim()) {
    return redactSensitiveText(providerData.reasoning.trim());
  }
  return "";
}

function extractUsageNumbers(entry) {
  const providerData = isRecord(entry.providerData) ? entry.providerData : null;
  const message = isRecord(entry.message) ? entry.message : null;
  const primary = isRecord(message?.usage) ? message.usage : isRecord(entry.usage) ? entry.usage : null;
  const rawUsage = isRecord(providerData?.rawUsage) ? providerData.rawUsage : null;
  const providerUsage = isRecord(providerData?.usage) ? providerData.usage : null;
  const source = primary ?? rawUsage ?? providerUsage;
  if (!source) return null;

  const inputTokens = toNumber(source.input_tokens) ?? toNumber(source.prompt_tokens) ?? toNumber(source.inputTokens) ?? 0;
  const outputTokens = toNumber(source.output_tokens) ?? toNumber(source.completion_tokens) ?? toNumber(source.outputTokens) ?? 0;
  let cacheReadTokens = toNumber(source.cache_read_input_tokens);
  if (cacheReadTokens === undefined || (cacheReadTokens === 0 && source === rawUsage)) {
    const promptDetails = isRecord(source.prompt_tokens_details) ? source.prompt_tokens_details : null;
    cacheReadTokens =
      toNumber(source.prompt_cache_hit_tokens) ??
      toNumber(promptDetails?.cached_tokens) ??
      toNumber(source.cacheReadTokens) ??
      cacheReadTokens ??
      0;
  }

  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0) return null;
  return { inputTokens, outputTokens, cacheReadTokens };
}

function usageDedupKey(entry) {
  const providerData = isRecord(entry.providerData) ? entry.providerData : null;
  if (typeof providerData?.messageId === "string" && providerData.messageId) return `mid:${providerData.messageId}`;
  const message = isRecord(entry.message) ? entry.message : null;
  if (typeof message?.id === "string" && message.id) return `msg:${message.id}`;
  return null;
}

function resolveResultStatus(entry) {
  const providerData = isRecord(entry.providerData) ? entry.providerData : null;
  const toolResult = isRecord(providerData?.toolResult) ? providerData.toolResult : null;
  const rawResponse = isRecord(toolResult?.rawResponse) ? toolResult.rawResponse : null;
  const exitCode = typeof rawResponse?.exitCode === "number" ? rawResponse.exitCode : null;

  const rawStatus = typeof entry.status === "string" ? entry.status.toLowerCase() : "";
  const isError =
    entry.is_error === true ||
    entry.isError === true ||
    rawStatus === "failed" ||
    rawStatus === "error" ||
    rawStatus === "cancelled" ||
    rawStatus === "canceled" ||
    (exitCode !== null && exitCode !== 0) ||
    rawResponse?.sandboxDenied === true ||
    rawResponse?.interrupted === true;

  const status = isError
    ? rawStatus === "cancelled" || rawStatus === "canceled"
      ? "cancelled"
      : "failed"
    : rawStatus || "completed";

  return { status, exitCode, isError };
}

export function emptyUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheHitRate: 0,
    apiCalls: 0,
    contextTokens: null,
    usageByCategory: null
  };
}

export function parseSessionJsonl(content) {
  const timeline = [];
  const toolPairByCallId = new Map();
  const filesTouched = new Set();
  const seenUsageKeys = new Set();

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let apiCalls = 0;
  let contextTokens = null;
  let usageByCategory = null;
  let title = null;
  let cwd = null;
  let modelId = null;
  let startedAtMs = null;
  let lastActivityMs = null;
  let toolCallCount = 0;
  let lineCount = 0;
  let firstUserPrompt = null;

  const recordUsage = (entry) => {
    const nums = extractUsageNumbers(entry);
    if (!nums) return;
    const key = usageDedupKey(entry);
    if (key) {
      if (seenUsageKeys.has(key)) return;
      seenUsageKeys.add(key);
    }
    inputTokens += nums.inputTokens;
    outputTokens += nums.outputTokens;
    cacheReadTokens += nums.cacheReadTokens;
    apiCalls += 1;
  };

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    lineCount += 1;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;

    const tsMs = toTimestampMs(entry.timestamp) ?? toTimestampMs(entry.ts) ?? toTimestampMs(entry.createdAt);
    if (tsMs !== null) {
      if (startedAtMs === null || tsMs < startedAtMs) startedAtMs = tsMs;
      if (lastActivityMs === null || tsMs > lastActivityMs) lastActivityMs = tsMs;
    }
    const timestamp = toIso(tsMs);

    if (!cwd && typeof entry.cwd === "string" && entry.cwd.trim()) cwd = entry.cwd.trim();

    const providerData = isRecord(entry.providerData) ? entry.providerData : null;
    if (providerData) {
      const candidateModel =
        (typeof providerData.requestModelId === "string" && providerData.requestModelId) ||
        (typeof providerData.model === "string" && providerData.model) ||
        null;
      if (candidateModel) modelId = candidateModel;
    }

    const type = typeof entry.type === "string" ? entry.type : "";

    if (type === "ai-title" && typeof entry.title === "string" && entry.title.trim()) {
      title = entry.title.trim();
      continue;
    }

    if (type === "context-usage") {
      const ctx = toNumber(entry.contextTokens);
      if (ctx !== undefined) contextTokens = ctx;
      if (isRecord(entry.usageByCategory)) usageByCategory = entry.usageByCategory;
      continue;
    }

    recordUsage(entry);

    if (type === "reasoning") {
      const text = extractReasoningText(entry);
      if (text) {
        timeline.push({
          kind: "reasoning",
          id: typeof entry.id === "string" ? entry.id : `reasoning-${lineCount}`,
          timestamp,
          stepSeq: typeof providerData?.stepSeq === "number" ? providerData.stepSeq : null,
          text,
          charCount: text.length
        });
      }
      continue;
    }

    if (type === "function_call") {
      const callId =
        (typeof entry.callId === "string" && entry.callId) ||
        (typeof entry.call_id === "string" && entry.call_id) ||
        (typeof entry.id === "string" && entry.id) ||
        `call-${lineCount}`;
      const toolName = typeof entry.name === "string" ? entry.name : "Tool";
      const rawArgs = entry.arguments ?? entry.input;
      const displayText = typeof providerData?.argumentsDisplayText === "string" ? providerData.argumentsDisplayText : undefined;
      const filePath = extractTouchedFilePath(toolName, rawArgs);
      if (filePath) filesTouched.add(filePath);

      const pair = {
        kind: "tool_pair",
        id: callId,
        callId,
        toolName,
        timestamp,
        startedAtMs: tsMs,
        completedAt: null,
        durationMs: null,
        summary: summarizeToolArgs(toolName, rawArgs, displayText),
        inputText: formatToolInputPretty(rawArgs),
        outputText: null,
        status: "running",
        exitCode: null,
        isError: false,
        filePath
      };
      toolCallCount += 1;
      toolPairByCallId.set(callId, pair);
      timeline.push(pair);
      continue;
    }

    if (type === "function_call_result" || type === "function_call_output") {
      const callId =
        (typeof entry.callId === "string" && entry.callId) ||
        (typeof entry.call_id === "string" && entry.call_id) ||
        null;
      const { status, exitCode, isError } = resolveResultStatus(entry);
      const outputText = extractToolOutputText(entry);
      const existing = callId ? toolPairByCallId.get(callId) : null;
      if (existing) {
        existing.completedAt = timestamp;
        existing.status = status;
        existing.exitCode = exitCode;
        existing.isError = isError;
        existing.outputText = outputText;
        if (existing.startedAtMs !== null && tsMs !== null) {
          existing.durationMs = Math.max(0, tsMs - existing.startedAtMs);
        }
      } else {
        timeline.push({
          kind: "tool_pair",
          id: callId || `result-${lineCount}`,
          callId,
          toolName: typeof entry.name === "string" ? entry.name : "Tool",
          timestamp,
          startedAtMs: tsMs,
          completedAt: timestamp,
          durationMs: null,
          summary: truncateText(outputText || status, 200),
          inputText: "",
          outputText,
          status,
          exitCode,
          isError,
          filePath: null
        });
      }
      continue;
    }

    if (type === "error") {
      const errText =
        (typeof entry.message === "string" && entry.message) ||
        (typeof entry.error === "string" && entry.error) ||
        (isRecord(entry.error) && typeof entry.error.message === "string" && entry.error.message) ||
        "Unknown error";
      timeline.push({
        kind: "error",
        id: typeof entry.id === "string" ? entry.id : `error-${lineCount}`,
        timestamp,
        text: redactSensitiveText(errText)
      });
      continue;
    }

    if (type === "message") {
      const role =
        (typeof entry.role === "string" && entry.role) ||
        (isRecord(entry.message) && typeof entry.message.role === "string" && entry.message.role) ||
        "";
      const contentField = entry.content ?? (isRecord(entry.message) ? entry.message.content : undefined);

      // Compatibility with Anthropic-style content blocks if present.
      if (Array.isArray(contentField)) {
        for (let idx = 0; idx < contentField.length; idx += 1) {
          const block = contentField[idx];
          if (!isRecord(block)) continue;
          if (block.type === "thinking" && typeof block.text === "string" && block.text.trim()) {
            const text = redactSensitiveText(block.text.trim());
            timeline.push({
              kind: "reasoning",
              id: `thinking-${lineCount}-${idx}`,
              timestamp,
              stepSeq: null,
              text,
              charCount: text.length
            });
          } else if (block.type === "tool_use") {
            const callId = typeof block.id === "string" ? block.id : `tu-${lineCount}-${idx}`;
            const toolName = typeof block.name === "string" ? block.name : "Tool";
            const filePath = extractTouchedFilePath(toolName, block.input);
            if (filePath) filesTouched.add(filePath);
            const pair = {
              kind: "tool_pair",
              id: callId,
              callId,
              toolName,
              timestamp,
              startedAtMs: tsMs,
              completedAt: null,
              durationMs: null,
              summary: summarizeToolArgs(toolName, block.input),
              inputText: formatToolInputPretty(block.input),
              outputText: null,
              status: "running",
              exitCode: null,
              isError: false,
              filePath
            };
            toolCallCount += 1;
            toolPairByCallId.set(callId, pair);
            timeline.push(pair);
          } else if (block.type === "tool_result") {
            const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : null;
            const isError = block.is_error === true;
            const outputText = extractToolOutputText({ output: block.content });
            const existing = callId ? toolPairByCallId.get(callId) : null;
            if (existing) {
              existing.completedAt = timestamp;
              existing.status = isError ? "failed" : "completed";
              existing.isError = isError;
              existing.outputText = outputText;
              if (existing.startedAtMs !== null && tsMs !== null) {
                existing.durationMs = Math.max(0, tsMs - existing.startedAtMs);
              }
            }
          }
        }
      }

      if (role === "user") {
        const text = extractMessageText(contentField, new Set(["input_text", "text"]));
        if (text) {
          if (!firstUserPrompt) firstUserPrompt = text;
          timeline.push({
            kind: "user_prompt",
            id: typeof entry.id === "string" ? entry.id : `user-${lineCount}`,
            timestamp,
            text
          });
        }
      } else if (role === "assistant") {
        const text = extractMessageText(contentField, new Set(["output_text", "text"]));
        if (text) {
          timeline.push({
            kind: "assistant_message",
            id: typeof entry.id === "string" ? entry.id : `assistant-${lineCount}`,
            timestamp,
            text
          });
        }
      }
    }
  }

  // Strip internal startedAtMs helper field from tool pairs.
  const cleanedTimeline = timeline.map((item) => {
    if (item.kind !== "tool_pair") return item;
    const { startedAtMs: _ignored, ...rest } = item;
    return rest;
  });

  // Mark the last assistant_message as final for UI emphasis.
  for (let i = cleanedTimeline.length - 1; i >= 0; i -= 1) {
    if (cleanedTimeline[i].kind === "assistant_message") {
      cleanedTimeline[i].isFinal = true;
      break;
    }
  }

  const usage = {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheHitRate: computeCacheHitRate(inputTokens, cacheReadTokens),
    apiCalls,
    contextTokens,
    usageByCategory
  };

  return {
    title: title || (firstUserPrompt ? truncateText(firstUserPrompt, 80) : null),
    promptPreview: firstUserPrompt ? truncateText(firstUserPrompt, 140) : null,
    cwd,
    modelId,
    filesTouched: [...filesTouched],
    toolCallCount,
    usage,
    timeline: cleanedTimeline,
    startedAt: toIso(startedAtMs),
    lastActivityAt: toIso(lastActivityMs),
    lineCount
  };
}

export class ReadOnlyMonitorStore {
  constructor(paths = resolveDataPaths()) {
    this.paths = paths;
    this.sessionCache = new Map();
    this.catalogCache = { fingerprint: "", models: new Map() };
  }

  async readModelCatalogMap() {
    let entries;
    try {
      entries = await readdir(this.paths.workbuddyCacheDir);
    } catch {
      return new Map();
    }

    const candidates = [];
    for (const name of entries) {
      if (!SPILL_CONFIG_PATTERN.test(name)) continue;
      const fullPath = join(this.paths.workbuddyCacheDir, name);
      try {
        const info = await stat(fullPath);
        if (info.isFile()) candidates.push({ path: fullPath, mtimeMs: info.mtimeMs, size: info.size });
      } catch {
        // Ignore transient cache rotation.
      }
    }
    if (!candidates.length) return new Map();

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const fingerprint = candidates.map((c) => `${c.path}:${c.mtimeMs}:${c.size}`).join("|");
    if (fingerprint === this.catalogCache.fingerprint) return this.catalogCache.models;

    // Merge richest catalog first, then newest on top; ONLY read model metadata (never authentication fields).
    const merged = new Map();
    for (const candidate of [...candidates].reverse()) {
      try {
        const raw = await readFile(candidate.path, "utf8");
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
        if (!isRecord(parsed) || !Array.isArray(parsed.models)) continue;
        for (const item of parsed.models) {
          if (!isRecord(item)) continue;
          const id = typeof item.id === "string" ? item.id : typeof item.modelId === "string" ? item.modelId : null;
          if (!id) continue;
          merged.set(id, {
            modelId: id,
            name: typeof item.name === "string" && item.name ? item.name : id,
            creditsMultiplier: typeof item.credits === "string" && item.credits ? item.credits : null,
            maxInputTokens: typeof item.maxInputTokens === "number" ? item.maxInputTokens : null
          });
        }
      } catch {
        // Ignore unreadable/mid-write cache file.
      }
    }

    this.catalogCache = { fingerprint, models: merged };
    return merged;
  }

  async readTasksFile() {
    try {
      const raw = await readFile(this.paths.tasksPath, "utf8");
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
      if (!isRecord(parsed) || !isRecord(parsed.tasks)) return [];
      return Object.values(parsed.tasks)
        .filter((t) => isRecord(t) && typeof t.taskId === "string")
        .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    } catch {
      return [];
    }
  }

  async parseJsonlCached(filePath) {
    try {
      const info = await stat(filePath);
      if (!info.isFile()) return null;
      const key = `${info.mtimeMs}:${info.size}`;
      const hit = this.sessionCache.get(filePath);
      if (hit && hit.key === key) return hit.data;
      const content = await readFile(filePath, "utf8");
      const parsed = parseSessionJsonl(content);
      const data = { ...parsed, filePath, mtimeMs: info.mtimeMs, sizeBytes: info.size };
      this.sessionCache.set(filePath, { key, data });
      return data;
    } catch {
      return null;
    }
  }

  async findSessionFile(sessionId, preferredSource = null) {
    if (!isSafeId(sessionId)) return null;
    const targetName = `${sessionId.trim()}.jsonl`;
    const roots =
      preferredSource === "workbuddy-desktop"
        ? [{ source: "workbuddy-desktop", dir: this.paths.workbuddyProjectsDir }]
        : preferredSource === "codebuddy-cli"
          ? [{ source: "codebuddy-cli", dir: this.paths.codebuddyProjectsDir }]
          : [
              { source: "codebuddy-cli", dir: this.paths.codebuddyProjectsDir },
              { source: "workbuddy-desktop", dir: this.paths.workbuddyProjectsDir }
            ];

    for (const root of roots) {
      let best = null;
      let entries;
      try {
        entries = await readdir(root.dir, { withFileTypes: true });
      } catch {
        continue;
      }

      const direct = join(root.dir, targetName);
      try {
        const info = await stat(direct);
        if (info.isFile()) best = { path: direct, mtimeMs: info.mtimeMs, source: root.source, projectDir: "" };
      } catch {
        // Not directly in root.
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const candidate = join(root.dir, entry.name, targetName);
        try {
          const info = await stat(candidate);
          if (info.isFile() && (!best || info.mtimeMs > best.mtimeMs)) {
            best = { path: candidate, mtimeMs: info.mtimeMs, source: root.source, projectDir: entry.name };
          }
        } catch {
          // Missing in this project dir.
        }
      }
      if (best) return best;
    }
    return null;
  }

  computeElapsedMs(task, nowMs = Date.now()) {
    const startMs = Date.parse(task.createdAt);
    if (!Number.isFinite(startMs)) return 0;
    const endMs = task.status === "running" || task.status === "created" ? nowMs : Date.parse(task.updatedAt);
    if (!Number.isFinite(endMs)) return 0;
    return Math.max(0, endMs - startMs);
  }

  sanitizePendingPermissions(list) {
    if (!Array.isArray(list)) return [];
    return list.filter(isRecord).map((item) => {
      const params = isRecord(item.params) ? item.params : null;
      const toolCall = isRecord(params?.toolCall) ? params.toolCall : null;
      const meta = isRecord(toolCall?._meta) ? toolCall._meta : null;
      const toolName =
        (typeof meta?.["codebuddy.ai/toolName"] === "string" && meta["codebuddy.ai/toolName"]) ||
        (typeof params?.tool === "string" && params.tool) ||
        "Tool";
      const rawInput = toolCall?.rawInput ?? toolCall?.input ?? params?.command;
      return {
        requestId: String(item.requestId ?? ""),
        method: String(item.method ?? "session/request_permission"),
        toolName,
        summary: summarizeToolArgs(toolName, rawInput),
        createdAt: typeof item.createdAt === "string" ? item.createdAt : null
      };
    });
  }

  async listTasks() {
    const [tasks, catalog] = await Promise.all([this.readTasksFile(), this.readModelCatalogMap()]);
    const nowMs = Date.now();
    const results = [];

    for (const task of tasks) {
      const found = task.sessionId ? await this.findSessionFile(task.sessionId) : null;
      const parsed = found ? await this.parseJsonlCached(found.path) : null;
      const modelId = task.modelId || parsed?.modelId || null;
      const modelMeta = modelId ? catalog.get(modelId) : null;
      const pendingPermissions = this.sanitizePendingPermissions(task.pendingPermissions);
      const cwd = typeof task.cwd === "string" ? task.cwd : parsed?.cwd || "";

      results.push({
        taskId: task.taskId,
        sessionId: task.sessionId || null,
        backend: task.backend || "acp",
        cwd,
        cwdName: cwd ? basename(cwd.replace(/[\\/]+$/, "")) || cwd : "unknown",
        status: task.status || "unknown",
        permissionMode: task.permissionMode || "plan",
        reasoningEffort: task.reasoningEffort || null,
        modelId,
        modelName: modelMeta?.name || modelId || "default",
        creditsMultiplier: modelMeta?.creditsMultiplier || null,
        elapsedMs: this.computeElapsedMs(task, nowMs),
        createdAt: task.createdAt || null,
        updatedAt: task.updatedAt || null,
        lastError: typeof task.lastError === "string" ? redactSensitiveText(task.lastError) : null,
        hasPendingPermissions: pendingPermissions.length > 0,
        pendingPermissionsCount: pendingPermissions.length,
        pendingPermissions,
        toolCallCount: parsed?.toolCallCount ?? 0,
        filesTouchedCount: parsed?.filesTouched.length ?? 0,
        usage: parsed?.usage ?? emptyUsage(),
        title: parsed?.title || task.taskId,
        promptPreview: parsed?.promptPreview || (typeof task.acceptanceCriteria === "string" ? truncateText(task.acceptanceCriteria, 140) : null),
        logFound: Boolean(parsed),
        source: found?.source || "codebuddy-cli"
      });
    }

    return results;
  }

  async getTaskDetail(taskId) {
    if (!isSafeId(taskId)) return null;
    const [tasks, catalog] = await Promise.all([this.readTasksFile(), this.readModelCatalogMap()]);
    const task = tasks.find((t) => t.taskId === taskId);
    if (!task) return null;

    const found = task.sessionId ? await this.findSessionFile(task.sessionId) : null;
    const parsed = found ? await this.parseJsonlCached(found.path) : null;
    const modelId = task.modelId || parsed?.modelId || null;
    const modelMeta = modelId ? catalog.get(modelId) : null;
    const pendingPermissions = this.sanitizePendingPermissions(task.pendingPermissions);
    const cwd = typeof task.cwd === "string" ? task.cwd : parsed?.cwd || "";

    return {
      taskId: task.taskId,
      sessionId: task.sessionId || null,
      backend: task.backend || "acp",
      cwd,
      cwdName: cwd ? basename(cwd.replace(/[\\/]+$/, "")) || cwd : "unknown",
      status: task.status || "unknown",
      permissionMode: task.permissionMode || "plan",
      reasoningEffort: task.reasoningEffort || null,
      acceptanceCriteria: typeof task.acceptanceCriteria === "string" ? task.acceptanceCriteria : null,
      createdAt: task.createdAt || null,
      updatedAt: task.updatedAt || null,
      elapsedMs: this.computeElapsedMs(task),
      lastError: typeof task.lastError === "string" ? redactSensitiveText(task.lastError) : null,
      hasPendingPermissions: pendingPermissions.length > 0,
      pendingPermissions,
      model: {
        modelId,
        name: modelMeta?.name || modelId || "default",
        creditsMultiplier: modelMeta?.creditsMultiplier || null,
        maxInputTokens: modelMeta?.maxInputTokens || null,
        note: modelMeta?.creditsMultiplier
          ? `参考倍率 ${modelMeta.creditsMultiplier}（来自本地模型目录，仅供参考，非官方账户积分余额）`
          : "本地模型目录未配置该模型倍率（仅供参考，非官方账户积分余额）"
      },
      title: parsed?.title || task.taskId,
      filesTouched: parsed?.filesTouched ?? [],
      toolCallCount: parsed?.toolCallCount ?? 0,
      usage: parsed?.usage ?? emptyUsage(),
      timeline: parsed?.timeline ?? [],
      logFound: Boolean(parsed),
      logPath: found?.path || null,
      source: found?.source || "codebuddy-cli",
      lastActivityAt: parsed?.lastActivityAt || task.updatedAt || null
    };
  }

  async listSessions(limit = 40) {
    const [tasks, catalog] = await Promise.all([this.readTasksFile(), this.readModelCatalogMap()]);
    const taskBySessionId = new Map();
    for (const task of tasks) {
      if (task.sessionId) taskBySessionId.set(task.sessionId, task);
    }

    const roots = [
      { source: "codebuddy-cli", label: "CodeBuddy CLI", dir: this.paths.codebuddyProjectsDir },
      { source: "workbuddy-desktop", label: "WorkBuddy Desktop", dir: this.paths.workbuddyProjectsDir }
    ];

    const files = [];
    for (const root of roots) {
      let entries;
      try {
        entries = await readdir(root.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const projPath = join(root.dir, entry.name);
        let children;
        try {
          children = await readdir(projPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const child of children) {
          if (!child.isFile() || !child.name.endsWith(".jsonl")) continue;
          const fullPath = join(projPath, child.name);
          try {
            const info = await stat(fullPath);
            if (!info.isFile() || info.size === 0) continue;
            files.push({
              sessionId: child.name.slice(0, -".jsonl".length),
              source: root.source,
              sourceLabel: root.label,
              projectDir: entry.name,
              fullPath,
              mtimeMs: info.mtimeMs,
              sizeBytes: info.size
            });
          } catch {
            // Ignore transient file access issue.
          }
        }
      }
    }

    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const slice = files.slice(0, Math.min(100, Math.max(1, limit)));
    const sessions = [];

    for (const file of slice) {
      const parsed = await this.parseJsonlCached(file.fullPath);
      const linkedTask = taskBySessionId.get(file.sessionId) || null;
      const modelId = linkedTask?.modelId || parsed?.modelId || null;
      const modelMeta = modelId ? catalog.get(modelId) : null;
      const cwd = linkedTask?.cwd || parsed?.cwd || file.projectDir;
      sessions.push({
        sessionId: file.sessionId,
        source: file.source,
        sourceLabel: file.sourceLabel,
        projectDir: file.projectDir,
        cwd,
        cwdName: cwd ? basename(cwd.replace(/[\\/]+$/, "")) || cwd : file.projectDir,
        title: parsed?.title || file.sessionId,
        modelId,
        modelName: modelMeta?.name || modelId || "unknown",
        creditsMultiplier: modelMeta?.creditsMultiplier || null,
        updatedAt: new Date(file.mtimeMs).toISOString(),
        sizeBytes: file.sizeBytes,
        toolCallCount: parsed?.toolCallCount ?? 0,
        filesTouchedCount: parsed?.filesTouched.length ?? 0,
        usage: parsed?.usage ?? emptyUsage(),
        mcpTaskId: linkedTask?.taskId || null,
        mcpStatus: linkedTask?.status || null
      });
    }

    return sessions;
  }

  async getSessionDetail(source, sessionId) {
    if ((source !== "codebuddy-cli" && source !== "workbuddy-desktop") || !isSafeId(sessionId)) return null;
    const [found, catalog, tasks] = await Promise.all([
      this.findSessionFile(sessionId, source),
      this.readModelCatalogMap(),
      this.readTasksFile()
    ]);
    if (!found) return null;
    const parsed = await this.parseJsonlCached(found.path);
    if (!parsed) return null;

    const linkedTask = tasks.find((t) => t.sessionId === sessionId) || null;
    const modelId = linkedTask?.modelId || parsed.modelId || null;
    const modelMeta = modelId ? catalog.get(modelId) : null;
    const cwd = linkedTask?.cwd || parsed.cwd || found.projectDir || "";

    return {
      taskId: linkedTask?.taskId || null,
      sessionId,
      source,
      sourceLabel: source === "codebuddy-cli" ? "CodeBuddy CLI" : "WorkBuddy Desktop",
      cwd,
      cwdName: cwd ? basename(cwd.replace(/[\\/]+$/, "")) || cwd : sessionId,
      status: linkedTask?.status || "readonly_session",
      permissionMode: linkedTask?.permissionMode || null,
      createdAt: linkedTask?.createdAt || parsed.startedAt,
      updatedAt: linkedTask?.updatedAt || parsed.lastActivityAt || new Date(parsed.mtimeMs).toISOString(),
      elapsedMs: linkedTask
        ? this.computeElapsedMs(linkedTask)
        : parsed.startedAt && parsed.lastActivityAt
          ? Math.max(0, Date.parse(parsed.lastActivityAt) - Date.parse(parsed.startedAt))
          : 0,
      hasPendingPermissions: false,
      pendingPermissions: [],
      model: {
        modelId,
        name: modelMeta?.name || modelId || "unknown",
        creditsMultiplier: modelMeta?.creditsMultiplier || null,
        maxInputTokens: modelMeta?.maxInputTokens || null,
        note: modelMeta?.creditsMultiplier
          ? `参考倍率 ${modelMeta.creditsMultiplier}（来自本地模型目录，仅供参考，非官方账户积分余额）`
          : "本地模型目录未配置该模型倍率（仅供参考，非官方账户积分余额）"
      },
      title: parsed.title || sessionId,
      filesTouched: parsed.filesTouched,
      toolCallCount: parsed.toolCallCount,
      usage: parsed.usage,
      timeline: parsed.timeline,
      logFound: true,
      logPath: found.path
    };
  }
}
