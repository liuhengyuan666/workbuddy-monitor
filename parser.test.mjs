import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computeCacheHitRate, parseSessionJsonl, redactSensitiveText } from "./parser.mjs";
import { createMonitorServer } from "./server.mjs";

test("parseSessionJsonl pairs tool calls/results, parses reasoning, and computes cache hit rate without double counting", () => {
  const jsonl = [
    JSON.stringify({
      type: "message",
      role: "user",
      id: "u1",
      timestamp: 1700000000000,
      cwd: "T:/work/demo",
      content: [{ type: "input_text", text: "Clean raw.csv into cleaned.json" }]
    }),
    JSON.stringify({
      type: "reasoning",
      id: "r1",
      timestamp: 1700000000500,
      providerData: { stepSeq: 1, requestModelId: "hy4.1-flash" },
      content: [],
      rawContent: [{ type: "reasoning_text", text: "First inspect the files and plan the edit." }]
    }),
    JSON.stringify({
      type: "function_call",
      timestamp: 1700000001000,
      callId: "c-write",
      name: "Write",
      arguments: JSON.stringify({ file_path: "T:/work/demo/clean.py", content: "print('hi')" }),
      providerData: { messageId: "m1", requestModelId: "hy4.1-flash" },
      message: { usage: { input_tokens: 10000, output_tokens: 200, cache_read_input_tokens: 6000 } }
    }),
    JSON.stringify({
      type: "function_call_result",
      timestamp: 1700000001120,
      callId: "c-write",
      name: "Write",
      status: "completed",
      output: { type: "text", text: "Wrote clean.py" }
    }),
    JSON.stringify({
      type: "function_call",
      timestamp: 1700000002000,
      callId: "c-edit",
      name: "Edit",
      arguments: JSON.stringify({ file_path: "T:/work/demo/clean.py", old_string: "hi", new_string: "ok" }),
      // Same messageId m1 -> must not double count usage!
      providerData: { messageId: "m1", requestModelId: "hy4.1-flash" },
      message: { usage: { input_tokens: 10000, output_tokens: 200, cache_read_input_tokens: 6000 } }
    }),
    JSON.stringify({
      type: "function_call_result",
      timestamp: 1700000002050,
      callId: "c-edit",
      name: "Edit",
      status: "completed",
      output: { type: "text", text: "Edited clean.py" }
    }),
    JSON.stringify({
      type: "function_call",
      timestamp: 1700000003000,
      callId: "c-bash-fail",
      name: "Bash",
      arguments: JSON.stringify({ command: "curl -H 'Authorization: Bearer secret_token_abc123' http://example.com" }),
      providerData: { messageId: "m2", requestModelId: "hy4.1-flash" },
      message: { usage: { input_tokens: 20000, output_tokens: 100, cache_read_input_tokens: 18000 } }
    }),
    JSON.stringify({
      type: "function_call_result",
      timestamp: 1700000003450,
      callId: "c-bash-fail",
      name: "Bash",
      status: "completed",
      output: { type: "text", text: "Command failed" },
      providerData: { toolResult: { rawResponse: { exitCode: 2 } } }
    }),
    JSON.stringify({
      type: "function_call",
      timestamp: 1700000004000,
      callId: "c-running",
      name: "Bash",
      arguments: JSON.stringify({ command: "python clean.py" })
    }),
    JSON.stringify({
      type: "message",
      role: "assistant",
      id: "a1",
      timestamp: 1700000005000,
      content: [{ type: "output_text", text: "All done!" }],
      providerData: { messageId: "m3" },
      message: { usage: { input_tokens: 30000, output_tokens: 50, cache_read_input_tokens: 24000 } }
    }),
    JSON.stringify({
      type: "context-usage",
      timestamp: 1700000005100,
      contextTokens: 30000
    }),
    '{"truncated_trailing_line":'
  ].join("\n");

  const parsed = parseSessionJsonl(jsonl);

  // Token accounting: m1 counted once + m2 + m3 = 3 API calls; cache_read is a subset of input_tokens.
  assert.equal(parsed.usage.apiCalls, 3);
  assert.equal(parsed.usage.inputTokens, 60000);
  assert.equal(parsed.usage.outputTokens, 350);
  assert.equal(parsed.usage.cacheReadTokens, 48000);
  assert.equal(parsed.usage.cacheHitRate, 48000 / 60000);
  assert.equal(parsed.usage.contextTokens, 30000);
  assert.equal(computeCacheHitRate(0, 0), 0);

  // Files touched deduplicated.
  assert.deepEqual(parsed.filesTouched, ["T:/work/demo/clean.py"]);

  // Tool pairs.
  const tools = parsed.timeline.filter((i) => i.kind === "tool_pair");
  assert.equal(tools.length, 4);
  assert.equal(tools[0].callId, "c-write");
  assert.equal(tools[0].durationMs, 120);
  assert.equal(tools[0].status, "completed");

  assert.equal(tools[2].callId, "c-bash-fail");
  assert.equal(tools[2].isError, true);
  assert.equal(tools[2].exitCode, 2);
  assert.equal(tools[2].durationMs, 450);
  assert.ok(!tools[2].summary.includes("secret_token_abc123"));
  assert.ok(tools[2].summary.includes("[REDACTED]"));

  // Unpaired call remains running.
  assert.equal(tools[3].callId, "c-running");
  assert.equal(tools[3].status, "running");
  assert.equal(tools[3].outputText, null);

  // Reasoning parsed from rawContent.
  const reasoning = parsed.timeline.find((i) => i.kind === "reasoning");
  assert.ok(reasoning);
  assert.equal(reasoning.text, "First inspect the files and plan the edit.");

  // Last assistant message flagged as final.
  const finalMsg = parsed.timeline.find((i) => i.kind === "assistant_message");
  assert.equal(finalMsg.isFinal, true);
  assert.equal(finalMsg.text, "All done!");

  // Standalone redaction check.
  assert.ok(!redactSensitiveText("CODEBUDDY_AUTH_TOKEN=xyz123456").includes("xyz123456"));
});

test("HTTP monitor server serves read-only APIs, auto-increments port on collision, and never leaks auth", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-monitor-test-"));
  const tasksPath = join(root, "tasks.json");
  const codebuddyProjectsDir = join(root, ".codebuddy", "projects");
  const workbuddyProjectsDir = join(root, ".workbuddy", "projects");
  const workbuddyCacheDir = join(root, ".workbuddy", "cache");

  await mkdir(join(codebuddyProjectsDir, "t-work-demo"), { recursive: true });
  await mkdir(join(workbuddyProjectsDir, "t-work-desktop"), { recursive: true });
  await mkdir(workbuddyCacheDir, { recursive: true });

  await writeFile(
    tasksPath,
    JSON.stringify({
      version: 1,
      tasks: {
        "wb-test-1": {
          taskId: "wb-test-1",
          sessionId: "sess-1",
          backend: "acp",
          cwd: "T:\\work\\demo",
          modelId: "hy4.1-flash",
          permissionMode: "acceptEdits",
          status: "completed",
          createdAt: "2026-12-26T17:00:00.000Z",
          updatedAt: "2026-12-26T17:01:00.000Z",
          submitted: true
        }
      }
    }),
    "utf8"
  );

  await writeFile(
    join(codebuddyProjectsDir, "t-work-demo", "sess-1.jsonl"),
    [
      JSON.stringify({
        type: "message",
        role: "user",
        timestamp: 1798304400000,
        content: [{ type: "input_text", text: "Hello subagent" }]
      }),
      JSON.stringify({
        type: "message",
        role: "assistant",
        timestamp: 1798304405000,
        content: [{ type: "output_text", text: "Hello back" }],
        providerData: { messageId: "m-1" },
        message: { usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 500 } }
      })
    ].join("\n"),
    "utf8"
  );

  await writeFile(
    join(workbuddyProjectsDir, "t-work-desktop", "desk-1.jsonl"),
    JSON.stringify({
      type: "message",
      role: "user",
      timestamp: 1798304410000,
      content: [{ type: "input_text", text: "Desktop session" }]
    }) + "\n",
    "utf8"
  );

  await writeFile(
    join(workbuddyCacheDir, "acc-product-config-v3-1234-aaaa.json"),
    JSON.stringify({
      authentication: { token: "SUPER_SECRET_NEVER_EXPOSE" },
      models: [{ id: "hy4.1-flash", name: "Hy4.1 flash", credits: "x0.00", maxInputTokens: 960000 }]
    }),
    "utf8"
  );

  const serverA = createMonitorServer({
    paths: { tasksPath, codebuddyProjectsDir, workbuddyProjectsDir, workbuddyCacheDir },
    pollIntervalMs: 60_000
  });
  const serverB = createMonitorServer({
    paths: { tasksPath, codebuddyProjectsDir, workbuddyProjectsDir, workbuddyCacheDir },
    pollIntervalMs: 60_000
  });

  try {
    const infoA = await serverA.listen(0);
    assert.equal(infoA.host, "127.0.0.1");

    // Passing infoA.port to serverB verifies auto +1 port fallback.
    const infoB = await serverB.listen(infoA.port);
    assert.equal(infoB.port, infoA.port + 1);

    const tasksRes = await fetch(`${infoA.url}/api/tasks`);
    assert.equal(tasksRes.status, 200);
    const tasksBody = await tasksRes.json();
    assert.equal(tasksBody.tasks.length, 1);
    assert.equal(tasksBody.tasks[0].taskId, "wb-test-1");
    assert.equal(tasksBody.tasks[0].creditsMultiplier, "x0.00");
    assert.equal(tasksBody.tasks[0].usage.cacheHitRate, 0.5);
    assert.ok(!JSON.stringify(tasksBody).includes("SUPER_SECRET_NEVER_EXPOSE"));

    const detailRes = await fetch(`${infoA.url}/api/tasks/wb-test-1`);
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.model.creditsMultiplier, "x0.00");
    assert.equal(detail.timeline.length, 2);

    const sessionsRes = await fetch(`${infoA.url}/api/sessions`);
    assert.equal(sessionsRes.status, 200);
    const sessionsBody = await sessionsRes.json();
    assert.equal(sessionsBody.sessions.length, 2);

    // Strictly read-only: POST must be rejected with 405.
    const postRes = await fetch(`${infoA.url}/api/tasks`, { method: "POST" });
    assert.equal(postRes.status, 405);
  } finally {
    await serverB.close();
    await serverA.close();
    await rm(root, { recursive: true, force: true });
  }
});
