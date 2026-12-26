const state = {
  activeTab: "mcp", // "mcp" | "sessions"
  statusFilter: "all",
  sourceFilter: "all",
  search: "",
  tasks: [],
  sessions: [],
  selectedKey: null, // "task:<id>" | "session:<source>:<id>"
  detail: null,
  autoScrollEnabled: true,
  autoScrollPaused: false,
  expandedDetails: new Set(),
  expandedLongOutputs: new Set(),
  eventSource: null
};

const OUTPUT_PREVIEW_LIMIT = 1200;

const els = {
  sseIndicator: document.getElementById("sse-indicator"),
  btnRefresh: document.getElementById("btn-refresh"),
  btnTheme: document.getElementById("btn-theme"),
  tabMcp: document.getElementById("tab-mcp"),
  tabSessions: document.getElementById("tab-sessions"),
  countMcp: document.getElementById("count-mcp"),
  countSessions: document.getElementById("count-sessions"),
  searchInput: document.getElementById("search-input"),
  filterBar: document.getElementById("filter-bar"),
  sessionSourceBar: document.getElementById("session-source-bar"),
  taskList: document.getElementById("task-list"),
  detailEmpty: document.getElementById("detail-empty"),
  detailView: document.getElementById("detail-view"),
  summaryBar: document.getElementById("summary-bar"),
  timelineScroll: document.getElementById("timeline-scroll"),
  timeline: document.getElementById("timeline"),
  btnScrollBottom: document.getElementById("btn-scroll-bottom"),
  toast: document.getElementById("toast")
};

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatNumber(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "0";
  return n.toLocaleString("en-US");
}

function formatDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

function formatRelativeTime(iso) {
  if (!iso) return "-";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "-";
  const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (diffSec < 10) return "刚刚";
  if (diffSec < 60) return `${diffSec}秒前`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  return new Date(ms).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function formatClock(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false });
}

function statusLabel(status, hasPending) {
  if (hasPending) return "待审批";
  switch (status) {
    case "running": return "运行中";
    case "created": return "初始化";
    case "awaiting_review": return "待验收";
    case "changes_requested": return "返工中";
    case "completed": return "已完成";
    case "failed": return "失败";
    case "cancelled": return "已取消";
    case "uncertain": return "状态存疑";
    case "readonly_session": return "本地会话";
    default: return status || "未知";
  }
}

function statusClass(status, hasPending) {
  if (hasPending) return "pending";
  return status || "created";
}

function permissionPillClass(mode) {
  if (mode === "plan") return "pill-perm-plan";
  if (mode === "acceptEdits") return "pill-perm-acceptEdits";
  if (mode === "bypassPermissions" || mode === "fullAccess") return "pill-perm-danger";
  return "pill-perm-default";
}

function toolBadgeClass(toolName) {
  const lower = String(toolName || "").toLowerCase();
  if (lower.includes("bash") || lower.includes("shell") || lower.includes("command")) return "tool-bash";
  if (lower.includes("write") || lower.includes("edit") || lower.includes("patch")) return "tool-write";
  if (lower.includes("read") || lower.includes("glob") || lower.includes("grep")) return "tool-read";
  if (lower.includes("web") || lower.includes("fetch") || lower.includes("search")) return "tool-web";
  return "tool-other";
}

let toastTimer = null;
function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add("hidden"), 1800);
}

async function copyText(text, label = "已复制") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label);
  } catch {
    showToast("复制失败，请手动选中复制");
  }
}

// Safe lightweight Markdown renderer (escapes HTML first, supports fenced code blocks, headings, bold, inline code, lists, links).
function renderMarkdown(rawText) {
  const text = String(rawText || "");
  const codeBlocks = [];
  const placeholderText = text.replace(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: lang || "text", code: code.replace(/\r?\n$/, "") });
    return `@@CODEBLOCK_${idx}@@`;
  });

  const renderInline = (line) => {
    let s = escapeHtml(line);
    s = s.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return s;
  };

  const lines = placeholderText.split(/\r?\n/);
  const htmlParts = [];
  let inList = null;

  const closeList = () => {
    if (inList) {
      htmlParts.push(`</${inList}>`);
      inList = null;
    }
  };

  for (const line of lines) {
    const codeMatch = /^@@CODEBLOCK_(\d+)@@$/.exec(line.trim());
    if (codeMatch) {
      closeList();
      const idx = Number(codeMatch[1]);
      const block = codeBlocks[idx];
      htmlParts.push(
        `<div class="md-code-wrap"><div class="md-code-head"><span>${escapeHtml(block.lang)}</span><button type="button" class="mini-copy-btn" data-copy-code="${idx}">复制代码</button></div><pre><code>${escapeHtml(block.code)}</code></pre></div>`
      );
      continue;
    }

    if (!line.trim()) {
      closeList();
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      closeList();
      const level = heading[1].length;
      htmlParts.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      continue;
    }

    const ulItem = /^\s*[-*]\s+(.+)$/.exec(line);
    if (ulItem) {
      if (inList !== "ul") {
        closeList();
        inList = "ul";
        htmlParts.push("<ul>");
      }
      htmlParts.push(`<li>${renderInline(ulItem[1])}</li>`);
      continue;
    }

    const olItem = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (olItem) {
      if (inList !== "ol") {
        closeList();
        inList = "ol";
        htmlParts.push("<ol>");
      }
      htmlParts.push(`<li>${renderInline(olItem[1])}</li>`);
      continue;
    }

    closeList();
    htmlParts.push(`<p>${renderInline(line)}</p>`);
  }
  closeList();

  return { html: htmlParts.join(""), codeBlocks };
}

function initTheme() {
  const saved = localStorage.getItem("wb-monitor-theme") || "dark";
  applyTheme(saved);
}

function applyTheme(theme) {
  const next = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  localStorage.setItem("wb-monitor-theme", next);
  els.btnTheme.textContent = next === "dark" ? "浅色模式" : "暗色模式";
}

function matchesSearch(haystack) {
  const q = state.search.trim().toLowerCase();
  if (!q) return true;
  return haystack.toLowerCase().includes(q);
}

function getFilteredTasks() {
  return state.tasks.filter((t) => {
    if (state.statusFilter === "running" && t.status !== "running") return false;
    if (state.statusFilter === "pending" && !t.hasPendingPermissions) return false;
    if (state.statusFilter === "awaiting_review" && t.status !== "awaiting_review") return false;
    if (state.statusFilter === "completed" && t.status !== "completed") return false;
    if (state.statusFilter === "failed" && t.status !== "failed" && t.status !== "uncertain") return false;
    return matchesSearch([t.taskId, t.sessionId, t.cwd, t.modelId, t.modelName, t.title, t.promptPreview].filter(Boolean).join(" "));
  });
}

function getFilteredSessions() {
  return state.sessions.filter((s) => {
    if (state.sourceFilter !== "all" && s.source !== state.sourceFilter) return false;
    return matchesSearch([s.sessionId, s.cwd, s.projectDir, s.modelId, s.modelName, s.title, s.mcpTaskId].filter(Boolean).join(" "));
  });
}

function renderSidebar() {
  els.countMcp.textContent = String(state.tasks.length);
  els.countSessions.textContent = String(state.sessions.length);

  if (state.activeTab === "mcp") {
    const list = getFilteredTasks();
    if (!list.length) {
      els.taskList.innerHTML = `<div class="list-empty">${state.tasks.length ? "没有匹配的 MCP 任务" : "暂未发现 MCP 派发任务（tasks.json 为空）"}</div>`;
      return;
    }
    els.taskList.innerHTML = list
      .map((t) => {
        const key = `task:${t.taskId}`;
        const selected = state.selectedKey === key ? "selected" : "";
        const pendingCls = t.hasPendingPermissions ? "has-pending" : "";
        const stCls = statusClass(t.status, t.hasPendingPermissions);
        const totalTok = (t.usage?.inputTokens || 0) + (t.usage?.outputTokens || 0);
        const mult = t.creditsMultiplier ? ` · ${t.creditsMultiplier}` : "";
        return `
          <article class="task-card ${selected} ${pendingCls}" data-key="${escapeHtml(key)}">
            <div class="task-card-top">
              <div class="task-title-row">
                <span class="status-dot ${escapeHtml(stCls)}" title="${escapeHtml(statusLabel(t.status, t.hasPendingPermissions))}"></span>
                <span class="task-title" title="${escapeHtml(t.title)}">${escapeHtml(t.title)}</span>
              </div>
              <span class="pill">${escapeHtml(formatDuration(t.elapsedMs))}</span>
            </div>
            ${
              t.hasPendingPermissions
                ? `<div class="pending-banner-mini">⚠ 待主 Agent 审批 (${t.pendingPermissionsCount})</div>`
                : ""
            }
            <div class="task-meta-pills">
              <span class="pill ${permissionPillClass(t.permissionMode)}">${escapeHtml(t.permissionMode)}</span>
              <span class="pill" title="模型与参考倍率">${escapeHtml(t.modelName || t.modelId || "default")}${escapeHtml(mult)}</span>
              <span class="pill">工具 ${t.toolCallCount}</span>
              ${totalTok > 0 ? `<span class="pill">${formatNumber(totalTok)} tok</span>` : ""}
            </div>
            <div class="task-card-footer">
              <span class="task-cwd" title="${escapeHtml(t.cwd)}">📁 ${escapeHtml(t.cwdName)}</span>
              <span>${escapeHtml(formatRelativeTime(t.updatedAt))}</span>
            </div>
          </article>
        `;
      })
      .join("");
  } else {
    const list = getFilteredSessions();
    if (!list.length) {
      els.taskList.innerHTML = `<div class="list-empty">未发现匹配的本地会话日志</div>`;
      return;
    }
    els.taskList.innerHTML = list
      .map((s) => {
        const key = `session:${s.source}:${s.sessionId}`;
        const selected = state.selectedKey === key ? "selected" : "";
        const totalTok = (s.usage?.inputTokens || 0) + (s.usage?.outputTokens || 0);
        const srcClass = s.source === "codebuddy-cli" ? "pill-source-cli" : "pill-source-desktop";
        return `
          <article class="task-card ${selected}" data-key="${escapeHtml(key)}">
            <div class="task-card-top">
              <div class="task-title-row">
                <span class="status-dot ${s.mcpTaskId ? escapeHtml(s.mcpStatus || "completed") : "readonly_session"}"></span>
                <span class="task-title" title="${escapeHtml(s.title)}">${escapeHtml(s.title)}</span>
              </div>
            </div>
            <div class="task-meta-pills">
              <span class="pill ${srcClass}">${escapeHtml(s.sourceLabel)}</span>
              ${s.mcpTaskId ? `<span class="pill pill-source-mcp">MCP 关联</span>` : ""}
              <span class="pill">${escapeHtml(s.modelName || "unknown")}</span>
              <span class="pill">工具 ${s.toolCallCount}</span>
              ${totalTok > 0 ? `<span class="pill">${formatNumber(totalTok)} tok</span>` : ""}
            </div>
            <div class="task-card-footer">
              <span class="task-cwd" title="${escapeHtml(s.cwd)}">📁 ${escapeHtml(s.cwdName)}</span>
              <span>${escapeHtml(formatRelativeTime(s.updatedAt))}</span>
            </div>
          </article>
        `;
      })
      .join("");
  }
}

function renderSummaryBar(detail) {
  const stCls = statusClass(detail.status, detail.hasPendingPermissions);
  const stText = statusLabel(detail.status, detail.hasPendingPermissions);
  const usage = detail.usage || {};
  const inputTokens = usage.inputTokens || 0;
  const outputTokens = usage.outputTokens || 0;
  const cacheReadTokens = usage.cacheReadTokens || 0;
  const cacheHitPct = inputTokens > 0 ? `${(usage.cacheHitRate * 100).toFixed(1)}%` : "0.0%";
  const modelDisplay = `${detail.model?.modelId || detail.model?.name || "default"}${detail.model?.creditsMultiplier ? ` (${detail.model.creditsMultiplier})` : ""}`;
  const files = detail.filesTouched || [];
  const filesDrawerOpen = state.expandedDetails.has("files-drawer") ? "open" : "";

  const pendingHtml = detail.pendingPermissions?.length
    ? `
      <div class="pending-alert">
        <div class="pending-alert-title">⚠ 存在 ${detail.pendingPermissions.length} 条待主 Agent 审批的权限请求（只读展示）</div>
        ${detail.pendingPermissions
          .map(
            (p) =>
              `<div><strong>[${escapeHtml(p.toolName)}]</strong> <code>${escapeHtml(p.summary)}</code> <span class="tl-time">(requestId=${escapeHtml(p.requestId)})</span></div>`
          )
          .join("")}
      </div>
    `
    : "";

  const errorHtml = detail.lastError
    ? `<div class="pending-alert" style="background: var(--red-soft); border-color: rgba(239,68,68,0.45);"><div class="pending-alert-title" style="color: var(--red);">最近错误</div><code>${escapeHtml(detail.lastError)}</code></div>`
    : "";

  els.summaryBar.innerHTML = `
    <div class="summary-header">
      <div class="summary-title-group">
        <span class="status-badge ${escapeHtml(stCls)}">${escapeHtml(stText)}</span>
        ${detail.permissionMode ? `<span class="pill ${permissionPillClass(detail.permissionMode)}">${escapeHtml(detail.permissionMode)}</span>` : ""}
        ${detail.sourceLabel ? `<span class="pill">${escapeHtml(detail.sourceLabel)}</span>` : ""}
        <h2 class="summary-title" title="${escapeHtml(detail.title)}">${escapeHtml(detail.title)}</h2>
      </div>
      <label class="autoscroll-toggle" title="收到 SSE 新事件时自动平滑滚动到底部">
        <input id="chk-autoscroll" type="checkbox" ${state.autoScrollEnabled ? "checked" : ""} />
        <span>自动吸底${state.autoScrollPaused ? " (已暂停)" : ""}</span>
      </label>
    </div>

    <div class="summary-ids">
      ${
        detail.taskId
          ? `<button type="button" class="copy-chip" data-copy="${escapeHtml(detail.taskId)}"><strong>taskId:</strong> ${escapeHtml(detail.taskId)}</button>`
          : ""
      }
      ${
        detail.sessionId
          ? `<button type="button" class="copy-chip" data-copy="${escapeHtml(detail.sessionId)}"><strong>sessionId:</strong> ${escapeHtml(detail.sessionId)}</button>`
          : ""
      }
      <button type="button" class="copy-chip" data-copy="${escapeHtml(detail.cwd || "")}" title="${escapeHtml(detail.cwd || "")}"><strong>cwd:</strong> ${escapeHtml(detail.cwd || "-")}</button>
      <span class="copy-chip" title="${escapeHtml(detail.model?.note || "")}"><strong>model:</strong> ${escapeHtml(modelDisplay)}</span>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">总耗时</div>
        <div class="kpi-value">${escapeHtml(formatDuration(detail.elapsedMs))}</div>
        <div class="kpi-sub">API 调用 ${formatNumber(usage.apiCalls || 0)} 次</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">总 Token (输入 / 输出)</div>
        <div class="kpi-value">${formatNumber(inputTokens + outputTokens)}</div>
        <div class="kpi-sub">入 ${formatNumber(inputTokens)} · 出 ${formatNumber(outputTokens)}</div>
      </div>
      <div class="kpi-card" title="严格按 cache_read_input_tokens / input_tokens 口径计算">
        <div class="kpi-label">缓存命中率</div>
        <div class="kpi-value">${cacheHitPct}</div>
        <div class="kpi-sub">命中 ${formatNumber(cacheReadTokens)} tok</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">工具调用 / 上下文</div>
        <div class="kpi-value">${formatNumber(detail.toolCallCount || 0)} 次</div>
        <div class="kpi-sub">${usage.contextTokens ? `上下文 ${formatNumber(usage.contextTokens)} tok` : "上下文 -"}</div>
      </div>
    </div>

    <details class="files-drawer" data-detail-id="files-drawer" ${filesDrawerOpen}>
      <summary>已修改文件清单（${files.length} 个）</summary>
      ${
        files.length
          ? `<ul class="files-list">${files.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>`
          : `<div style="margin-top: 6px; color: var(--text-muted);">该会话暂无 Write / Edit 类文件写入记录。</div>`
      }
    </details>

    ${pendingHtml}
    ${errorHtml}
  `;

  const chk = document.getElementById("chk-autoscroll");
  chk?.addEventListener("change", () => {
    state.autoScrollEnabled = chk.checked;
    state.autoScrollPaused = false;
    updateScrollBottomButton();
    if (state.autoScrollEnabled) scrollToBottom(true);
  });
}

function renderTimeline(detail) {
  const items = detail.timeline || [];
  if (!items.length) {
    els.timeline.innerHTML = `<div class="list-empty">${detail.logFound ? "会话日志已建立，等待事件写入..." : "尚未找到该任务的本地 .jsonl 日志文件（可能刚启动或使用一次性 CLI 模式）。"}</div>`;
    return;
  }

  const allCodeBlocks = [];

  els.timeline.innerHTML = items
    .map((item) => {
      if (item.kind === "user_prompt") {
        return `
          <section class="tl-card tl-user">
            <div class="tl-card-head">
              <span class="tl-role">👤 派活提示词</span>
              <span class="tl-time">${escapeHtml(formatClock(item.timestamp))}</span>
            </div>
            <div class="tl-body">
              <pre class="prompt-pre">${escapeHtml(item.text)}</pre>
            </div>
          </section>
        `;
      }

      if (item.kind === "reasoning") {
        const did = `reason:${item.id}`;
        const openAttr = state.expandedDetails.has(did) ? "open" : "";
        const stepLabel = item.stepSeq ? ` · Step ${item.stepSeq}` : "";
        return `
          <details class="tl-collapsible" data-detail-id="${escapeHtml(did)}" ${openAttr}>
            <summary>
              <div class="summary-left">
                <span class="chevron">▶</span>
                <span class="tool-badge tool-other">思考过程</span>
                <span class="tool-summary-text" style="color: var(--text-secondary);">默认折叠${escapeHtml(stepLabel)} · ${formatNumber(item.charCount)} 字</span>
              </div>
              <div class="summary-right">
                <span class="tl-time">${escapeHtml(formatClock(item.timestamp))}</span>
              </div>
            </summary>
            <div class="collapsible-body">
              <pre class="reasoning-text">${escapeHtml(item.text)}</pre>
            </div>
          </details>
        `;
      }

      if (item.kind === "tool_pair") {
        const did = `tool:${item.id}`;
        const openAttr = state.expandedDetails.has(did) ? "open" : "";
        const badgeCls = toolBadgeClass(item.toolName);
        const stCls = item.isError
          ? "tool-status-err"
          : item.status === "running"
            ? "tool-status-running"
            : "tool-status-ok";
        const stText = item.isError
          ? `失败${item.exitCode !== null ? ` (exit ${item.exitCode})` : ""}`
          : item.status === "running"
            ? "运行中..."
            : "完成";
        const dur = item.durationMs !== null && item.durationMs !== undefined ? formatDuration(item.durationMs) : "";

        const outText = item.outputText ?? "";
        const isLongOut = outText.length > OUTPUT_PREVIEW_LIMIT;
        const expandedOut = state.expandedLongOutputs.has(item.id);
        const shownOut = isLongOut && !expandedOut ? `${outText.slice(0, OUTPUT_PREVIEW_LIMIT)}\n...（共 ${outText.length} 字符，点击下方展开）` : outText;

        return `
          <details class="tl-collapsible" data-detail-id="${escapeHtml(did)}" ${openAttr}>
            <summary>
              <div class="summary-left">
                <span class="chevron">▶</span>
                <span class="tool-badge ${badgeCls}">${escapeHtml(item.toolName)}</span>
                <span class="tool-summary-text" title="${escapeHtml(item.summary)}">${escapeHtml(item.summary)}</span>
              </div>
              <div class="summary-right">
                <span class="${stCls}">${escapeHtml(stText)}</span>
                ${dur ? `<span class="tl-time">${escapeHtml(dur)}</span>` : ""}
                <span class="tl-time">${escapeHtml(formatClock(item.timestamp))}</span>
              </div>
            </summary>
            <div class="collapsible-body">
              ${
                item.inputText
                  ? `<div>
                      <div class="io-block-label">
                        <span>输入参数</span>
                        <button type="button" class="mini-copy-btn" data-copy="${escapeHtml(item.inputText)}">复制</button>
                      </div>
                      <pre class="io-pre">${escapeHtml(item.inputText)}</pre>
                    </div>`
                  : ""
              }
              <div>
                <div class="io-block-label">
                  <span>输出结果${item.completedAt ? ` (${escapeHtml(formatClock(item.completedAt))})` : ""}</span>
                  ${outText ? `<button type="button" class="mini-copy-btn" data-copy="${escapeHtml(outText)}">复制</button>` : ""}
                </div>
                ${
                  item.status === "running" && !outText
                    ? `<pre class="io-pre" style="color: var(--text-muted);">工具执行中，等待返回结果...</pre>`
                    : `<pre class="io-pre">${escapeHtml(shownOut || "(无输出)")}</pre>`
                }
                ${
                  isLongOut
                    ? `<div style="margin-top: 6px;"><button type="button" class="expand-btn" data-toggle-out="${escapeHtml(item.id)}">${expandedOut ? "收起长输出" : `展开全部输出 (${formatNumber(outText.length)} 字符)`}</button></div>`
                    : ""
                }
              </div>
            </div>
          </details>
        `;
      }

      if (item.kind === "assistant_message") {
        const rendered = renderMarkdown(item.text);
        const offset = allCodeBlocks.length;
        for (const b of rendered.codeBlocks) allCodeBlocks.push(b);
        const fixedHtml = rendered.html.replace(/data-copy-code="(\d+)"/g, (_m, n) => `data-copy-code="${offset + Number(n)}"`);
        return `
          <section class="tl-card ${item.isFinal ? "tl-assistant-final" : ""}">
            <div class="tl-card-head">
              <span class="tl-role">${item.isFinal ? "✦ 最终回复" : "✦ 助手消息"}</span>
              <span class="tl-time">${escapeHtml(formatClock(item.timestamp))}</span>
            </div>
            <div class="tl-body md-body">${fixedHtml}</div>
          </section>
        `;
      }

      if (item.kind === "error") {
        return `
          <section class="tl-card tl-error">
            <div class="tl-card-head">
              <span class="tl-role" style="color: var(--red);">✕ 错误事件</span>
              <span class="tl-time">${escapeHtml(formatClock(item.timestamp))}</span>
            </div>
            <div class="tl-body"><pre class="io-pre">${escapeHtml(item.text)}</pre></div>
          </section>
        `;
      }

      return "";
    })
    .join("");

  els.timeline.dataset.codeBlockCount = String(allCodeBlocks.length);
  els.timeline._codeBlocks = allCodeBlocks;
}

function renderDetail(detail, { scrollIfAuto = false } = {}) {
  state.detail = detail;
  if (!detail) {
    els.detailEmpty.classList.remove("hidden");
    els.detailView.classList.add("hidden");
    return;
  }
  els.detailEmpty.classList.add("hidden");
  els.detailView.classList.remove("hidden");

  const prevScrollTop = els.timelineScroll.scrollTop;
  renderSummaryBar(detail);
  renderTimeline(detail);

  if (scrollIfAuto && state.autoScrollEnabled && !state.autoScrollPaused) {
    scrollToBottom(true);
  } else {
    els.timelineScroll.scrollTop = prevScrollTop;
  }
  updateScrollBottomButton();
}

function isNearBottom() {
  const el = els.timelineScroll;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 64;
}

function scrollToBottom(smooth = true) {
  els.timelineScroll.scrollTo({
    top: els.timelineScroll.scrollHeight,
    behavior: smooth ? "smooth" : "auto"
  });
}

function updateScrollBottomButton() {
  const show = state.detail && state.autoScrollPaused;
  els.btnScrollBottom.classList.toggle("hidden", !show);
  const labelSpan = els.summaryBar.querySelector(".autoscroll-toggle span");
  if (labelSpan) labelSpan.textContent = `自动吸底${state.autoScrollPaused ? " (已暂停)" : ""}`;
}

async function fetchJson(url) {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function loadInitialData() {
  const [tasksResp, sessionsResp] = await Promise.all([
    fetchJson("/api/tasks").catch(() => ({ tasks: [] })),
    fetchJson("/api/sessions?limit=50").catch(() => ({ sessions: [] }))
  ]);
  state.tasks = tasksResp.tasks || [];
  state.sessions = sessionsResp.sessions || [];
  renderSidebar();

  if (!state.selectedKey) {
    if (state.tasks.length > 0) {
      await selectItem(`task:${state.tasks[0].taskId}`);
    } else if (state.sessions.length > 0) {
      switchTab("sessions");
      await selectItem(`session:${state.sessions[0].source}:${state.sessions[0].sessionId}`);
    }
  } else {
    await refreshSelectedDetail(false);
  }
}

async function selectItem(key) {
  state.selectedKey = key;
  state.autoScrollPaused = false;
  state.expandedLongOutputs.clear();
  els.timelineScroll.scrollTop = 0;
  renderSidebar();
  await refreshSelectedDetail(true);
}

async function refreshSelectedDetail(scrollToEnd) {
  if (!state.selectedKey) return;
  try {
    if (state.selectedKey.startsWith("task:")) {
      const taskId = state.selectedKey.slice("task:".length);
      const detail = await fetchJson(`/api/tasks/${encodeURIComponent(taskId)}`);
      renderDetail(detail, { scrollIfAuto: scrollToEnd });
    } else if (state.selectedKey.startsWith("session:")) {
      const rest = state.selectedKey.slice("session:".length);
      const sep = rest.indexOf(":");
      const source = rest.slice(0, sep);
      const sessionId = rest.slice(sep + 1);
      const detail = await fetchJson(`/api/sessions/${encodeURIComponent(source)}/${encodeURIComponent(sessionId)}`);
      renderDetail(detail, { scrollIfAuto: scrollToEnd });
    }
  } catch (err) {
    showToast(`加载详情失败：${err.message}`);
  }
}

function setSseState(mode, label) {
  els.sseIndicator.className = `sse-pill sse-${mode}`;
  els.sseIndicator.querySelector(".label").textContent = label;
}

function connectSse() {
  if (state.eventSource) state.eventSource.close();
  setSseState("connecting", "连接实时流...");
  const es = new EventSource("/api/stream");
  state.eventSource = es;

  es.addEventListener("connected", () => {
    setSseState("online", "实时推送在线");
  });

  es.addEventListener("tasks_updated", (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (Array.isArray(payload.tasks)) {
        state.tasks = payload.tasks;
        renderSidebar();
      }
    } catch {
      // Ignore malformed payload
    }
  });

  es.addEventListener("task_updated", (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (payload.taskId && state.selectedKey === `task:${payload.taskId}` && payload.detail) {
        renderDetail(payload.detail, { scrollIfAuto: true });
      }
    } catch {
      // Ignore malformed payload
    }
  });

  es.onerror = () => {
    setSseState("offline", "实时流重连中...");
  };
}

function switchTab(tab) {
  state.activeTab = tab;
  els.tabMcp.classList.toggle("active", tab === "mcp");
  els.tabMcp.setAttribute("aria-selected", String(tab === "mcp"));
  els.tabSessions.classList.toggle("active", tab === "sessions");
  els.tabSessions.setAttribute("aria-selected", String(tab === "sessions"));
  els.filterBar.classList.toggle("hidden", tab !== "mcp");
  els.sessionSourceBar.classList.toggle("hidden", tab !== "sessions");
  renderSidebar();
}

function bindEvents() {
  els.btnTheme.addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") || "dark";
    applyTheme(cur === "dark" ? "light" : "dark");
  });

  els.btnRefresh.addEventListener("click", async () => {
    await loadInitialData();
    showToast("已刷新本机数据");
  });

  els.tabMcp.addEventListener("click", () => switchTab("mcp"));
  els.tabSessions.addEventListener("click", () => switchTab("sessions"));

  els.searchInput.addEventListener("input", () => {
    state.search = els.searchInput.value;
    renderSidebar();
  });

  els.filterBar.addEventListener("click", (e) => {
    const btn = e.target.closest(".filter-chip");
    if (!btn) return;
    state.statusFilter = btn.dataset.filter || "all";
    for (const c of els.filterBar.querySelectorAll(".filter-chip")) {
      c.classList.toggle("active", c === btn);
    }
    renderSidebar();
  });

  els.sessionSourceBar.addEventListener("click", (e) => {
    const btn = e.target.closest(".filter-chip");
    if (!btn) return;
    state.sourceFilter = btn.dataset.source || "all";
    for (const c of els.sessionSourceBar.querySelectorAll(".filter-chip")) {
      c.classList.toggle("active", c === btn);
    }
    renderSidebar();
  });

  els.taskList.addEventListener("click", (e) => {
    const card = e.target.closest(".task-card");
    if (!card || !card.dataset.key) return;
    void selectItem(card.dataset.key);
  });

  // Preserve open/closed state of collapsible details across live SSE updates.
  document.addEventListener(
    "toggle",
    (e) => {
      const details = e.target;
      if (!(details instanceof HTMLDetailsElement)) return;
      const id = details.dataset.detailId;
      if (!id) return;
      if (details.open) state.expandedDetails.add(id);
      else state.expandedDetails.delete(id);
    },
    true
  );

  // Copy chips, code copy buttons, and long output expand buttons.
  els.detailView.addEventListener("click", (e) => {
    const copyCodeBtn = e.target.closest("[data-copy-code]");
    if (copyCodeBtn) {
      const idx = Number(copyCodeBtn.dataset.copyCode);
      const block = els.timeline._codeBlocks?.[idx];
      if (block) void copyText(block.code, "代码已复制");
      return;
    }

    const copyBtn = e.target.closest("[data-copy]");
    if (copyBtn) {
      void copyText(copyBtn.dataset.copy || "");
      return;
    }

    const expandBtn = e.target.closest("[data-toggle-out]");
    if (expandBtn) {
      const id = expandBtn.dataset.toggleOut;
      if (state.expandedLongOutputs.has(id)) state.expandedLongOutputs.delete(id);
      else state.expandedLongOutputs.add(id);
      if (state.detail) renderTimeline(state.detail);
    }
  });

  // Pause auto-scroll when user manually scrolls up; resume when scrolling back to bottom.
  els.timelineScroll.addEventListener("scroll", () => {
    if (!state.autoScrollEnabled) return;
    if (isNearBottom()) {
      if (state.autoScrollPaused) {
        state.autoScrollPaused = false;
        updateScrollBottomButton();
      }
    } else if (!state.autoScrollPaused) {
      state.autoScrollPaused = true;
      updateScrollBottomButton();
    }
  });

  els.btnScrollBottom.addEventListener("click", () => {
    state.autoScrollPaused = false;
    updateScrollBottomButton();
    scrollToBottom(true);
  });
}

initTheme();
bindEvents();
connectSse();
void loadInitialData();
