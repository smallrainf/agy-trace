import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  analyzeConversationTrace,
  distributeConservative,
} from "../src/core/attribution.mjs";
import { generateMarkdownReport, redactText } from "../src/core/exporter.mjs";
import { SettingsStore } from "../src/core/settings.mjs";
import { clearDbCache } from "../src/core/sqlite-reader.mjs";
import {
  clearParserCaches,
  getStepDetail,
  listSessions,
} from "../src/core/trace-parser.mjs";
import { TraceMcpServer } from "../src/mcp/mcp-server.mjs";

function makeTempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-trace-test-"));
}

function writeConversation(rootDir, convId, steps, spillFiles = {}) {
  const logsDir = path.join(rootDir, "brain", convId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const lines = steps.map((s) => JSON.stringify(s)).join("\n") + "\n";
  fs.writeFileSync(path.join(logsDir, "transcript.jsonl"), lines, "utf8");

  for (const [stepIdx, content] of Object.entries(spillFiles)) {
    const stepDir = path.join(rootDir, "brain", convId, ".system_generated", "steps", String(stepIdx));
    fs.mkdirSync(stepDir, { recursive: true });
    fs.writeFileSync(path.join(stepDir, "output.txt"), content, "utf8");
  }
}

test("distributeConservative sums strictly to targetTotal with largest-remainder rounding", () => {
  const shares = distributeConservative(10001, [1, 1, 1]);
  assert.equal(shares.reduce((a, b) => a + b, 0), 10001);
  assert.deepEqual(shares, [3334, 3334, 3333]);

  const weighted = distributeConservative(12345, [900, 100, 50]);
  assert.equal(weighted.reduce((a, b) => a + b, 0), 12345);
  assert.ok(weighted[0] > weighted[1] && weighted[1] > weighted[2]);
});

test("conservative parallel attribution, context bomb, duplicate read, compaction, and cache miss", () => {
  clearParserCaches();
  clearDbCache();
  const root = makeTempRoot();
  try {
    const bigText = "A".repeat(40000); // ~10,500 est tokens
    const smallText = "small ok output";

    const steps = [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-12T10:00:00Z",
        content: "<USER_REQUEST>\nAnalyze big logs\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T10:00:01Z",
        model: "gemini-4-neon-high",
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 300,
        content: "Reading files...",
        tool_calls: [
          { name: "read_file", args: { Path: "C:/repo/huge.log", StartLine: "1", EndLine: "500" } },
          { name: "run_command", args: { CommandLine: "git status", toolSummary: "Git status" } },
        ],
      },
      {
        step_index: 2,
        type: "GENERIC",
        created_at: "2026-12-12T10:00:02Z",
        content: `Created At: 2026-12-12T10:00:02Z\nCompleted At: 2026-12-12T10:00:03Z\n${bigText}`,
        truncated_fields: ["content"],
      },
      {
        step_index: 3,
        type: "GENERIC",
        created_at: "2026-12-12T10:00:02Z",
        content: `Created At: 2026-12-12T10:00:02Z\nCompleted At: 2026-12-12T10:00:02.5Z\n${smallText}`,
      },
      // Step 4: Next model step shows exact +12,000 context growth (20,000 -> 32,000)
      {
        step_index: 4,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T10:00:10Z",
        model: "gemini-4-neon-high",
        input_tokens: 12000,
        cache_read_tokens: 20000,
        output_tokens: 200,
        content: "Reading overlapping range...",
        tool_calls: [
          { name: "read_file", args: { Path: "C:/repo/huge.log", StartLine: "1", EndLine: "450" } },
        ],
      },
      {
        step_index: 5,
        type: "GENERIC",
        created_at: "2026-12-12T10:00:11Z",
        content: `Created At: 2026-12-12T10:00:11Z\nCompleted At: 2026-12-12T10:00:12Z\n${"B".repeat(8000)}`,
      },
      // Step 6: Short gap (20s) + Cache Miss Spike (cache drops from 20000 to 2000, uncached input = 33000)
      {
        step_index: 6,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T10:00:30Z",
        model: "gemini-4-neon-high",
        input_tokens: 33000,
        cache_read_tokens: 2000,
        output_tokens: 150,
        content: "Editing file...",
        tool_calls: [
          { name: "edit_file", args: { Path: "C:/repo/huge.log" } },
        ],
      },
      {
        step_index: 7,
        type: "GENERIC",
        created_at: "2026-12-12T10:00:31Z",
        content: "Created At: 2026-12-12T10:00:31Z\nCompleted At: 2026-12-12T10:00:31.2Z\nOK",
      },
      // Step 8: Compaction cliff (35,000 -> 14,000, drop 60%)
      {
        step_index: 8,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T10:00:45Z",
        model: "gemini-4-neon-high",
        input_tokens: 14000,
        cache_read_tokens: 0,
        output_tokens: 250,
        content: "Post compaction read after edit (should NOT be duplicate read).",
        tool_calls: [
          { name: "read_file", args: { Path: "C:/repo/huge.log", StartLine: "1", EndLine: "450" } },
        ],
      },
      {
        step_index: 9,
        type: "GENERIC",
        created_at: "2026-12-12T10:00:46Z",
        content: "Created At: 2026-12-12T10:00:46Z\nCompleted At: 2026-12-12T10:00:46.5Z\nsmall post-edit",
      },
    ];

    writeConversation(root, "conv-main-001", steps, {
      2: "FULL DISK OUTPUT: " + "X".repeat(90000),
    });

    const trace = analyzeConversationTrace("conv-main-001", { roots: [root] });
    assert.ok(trace);

    // 1. Check conservative sum on parallel step 1
    const step1 = trace.turns[0].modelSteps[0];
    assert.equal(step1.contextDelta, 12000);
    const sumTools = step1.toolCalls.reduce((s, t) => s + t.attributedTokens, 0);
    assert.equal(sumTools, step1.toolsDeltaTotal);
    assert.ok(step1.toolCalls[0].attributedTokens > 10000);
    assert.equal(step1.toolCalls[0].attributionMethod, "conservative_parallel");
    // Step 1's tools survive until step 8 compaction (indices 1 -> 4, 6 = 2 subsequent requests before index 3 compaction)
    assert.equal(step1.toolCalls[0].retainedTurns, 2);
    assert.equal(
      step1.toolCalls[0].amplifiedTokens,
      step1.toolCalls[0].attributedTokens * 2,
    );

    // 2. Check anomaly counts
    assert.equal(trace.summary.anomalyBreakdown.contextBombs, 1);
    assert.equal(trace.summary.anomalyBreakdown.cacheMissSpikes, 1);
    assert.equal(trace.summary.anomalyBreakdown.compactions, 1);
    // Only step 4 read is duplicate; step 8 read came after edit_file so must NOT be duplicate!
    assert.equal(trace.summary.anomalyBreakdown.duplicateReads, 1);

    // 3. Check lazy step detail spill comparison
    const detail = getStepDetail("conv-main-001", 1, 0, { roots: [root] });
    assert.equal(detail.kind, "tool_call");
    assert.equal(detail.truncated, true);
    assert.ok(detail.diskOutputTotalBytes > 90000);
    assert.ok(detail.diskOutput.startsWith("FULL DISK OUTPUT:"));

    // 4. Check session listing
    const listed = listSessions({ roots: [root] });
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0].conversationId, "conv-main-001");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("subagent recursive linking separates main context from inclusive totals and guards cycles", () => {
  clearParserCaches();
  const root = makeTempRoot();
  try {
    writeConversation(root, "conv-parent-01", [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-12T11:00:00Z",
        content: "<USER_REQUEST>\nDelegate research\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T11:00:01Z",
        model: "gemini-4-neon-high",
        input_tokens: 10000,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [{ name: "invoke_subagent", args: { Role: "Code Researcher" } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        created_at: "2026-12-12T11:00:02Z",
        content: '{"conversationId":"conv-child-02","status":"launched"}',
      },
    ]);

    writeConversation(root, "conv-child-02", [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-12T11:00:03Z",
        content: "<USER_REQUEST>\nSubagent task\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T11:00:04Z",
        model: "gemini-4-flash",
        input_tokens: 50000,
        cache_read_tokens: 10000,
        output_tokens: 1000,
        tool_calls: [{ name: "invoke_subagent", args: { Role: "Cycle test" } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        created_at: "2026-12-12T11:00:05Z",
        content: '{"conversationId":"conv-parent-01"}',
      },
    ]);

    const trace = analyzeConversationTrace("conv-parent-01", { roots: [root] });
    assert.equal(trace.summary.mainTotalTokens, 10200);
    assert.equal(trace.summary.subagentCount, 1);
    assert.equal(trace.summary.subagentTotalTokens, 61000);
    assert.equal(trace.summary.inclusiveTotalTokens, 71200);
    assert.equal(trace.summary.peakContextTokens, 10000); // Main context unaffected by child!
    const subCall = trace.turns[0].modelSteps[0].toolCalls[0];
    assert.equal(subCall.childTrace.conversationId, "conv-child-02");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("redactor and markdown exporter sanitize paths, tokens, and secrets", () => {
  const sample = [
    "Path: C:\\Users\\alice\\Documents\\secret-proj\\app.ts",
    "Mac: /Users/bob/work/key.pem",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
    "GOOGLE_API_KEY=AIzaSyD1234567890abcdefghijklmno",
    "OPENAI=sk-proj-1234567890abcdef123456",
  ].join("\n");

  const redacted = redactText(sample, { homeDir: "C:\\Users\\alice" });
  assert.ok(!redacted.includes("alice"));
  assert.ok(!redacted.includes("bob"));
  assert.ok(!redacted.includes("eyJhbGci"));
  assert.ok(!redacted.includes("AIzaSyD"));
  assert.ok(!redacted.includes("sk-proj-"));
  assert.ok(redacted.includes("<HOME>"));
  assert.ok(redacted.includes("[REDACTED_"));

  // Check SettingsStore persistence
  const dir = makeTempRoot();
  try {
    const store = new SettingsStore(dir);
    assert.equal(store.get().thresholds.contextBombTokens, 8000);
    store.update({ thresholds: { contextBombTokens: 12000 } });
    const reloaded = new SettingsStore(dir);
    assert.equal(reloaded.get().thresholds.contextBombTokens, 12000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("markdown report renders summary and culprit table", () => {
  clearParserCaches();
  const root = makeTempRoot();
  try {
    writeConversation(root, "conv-md-01", [
      { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\nTest report\n</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 15000,
        cache_read_tokens: 5000,
        output_tokens: 400,
        tool_calls: [{ name: "read_file", args: { Path: "C:/Users/alice/repo/index.ts" } }],
      },
      { step_index: 2, type: "GENERIC", content: "Created At: 2026-12-12T10:00:00Z\nCompleted At: 2026-12-12T10:00:01Z\nhello" },
    ]);
    const trace = analyzeConversationTrace("conv-md-01", { roots: [root] });
    const md = generateMarkdownReport(trace, { redact: true, homeDir: "C:/Users/alice" });
    assert.ok(md.includes("# Agy Trace 复盘报告"));
    assert.ok(md.includes("Top 10 单次 Token 吞吐元凶"));
    assert.ok(!md.includes("alice"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("TraceMcpServer handles MCP initialize, tools/list, resources, and app-only calls", () => {
  clearParserCaches();
  const root = makeTempRoot();
  const dataDir = makeTempRoot();
  try {
    writeConversation(root, "conv-rpc-01", [
      { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\nRPC test session\n</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 18000,
        cache_read_tokens: 0,
        output_tokens: 300,
        tool_calls: [{ name: "read_file", args: { Path: "C:/repo/main.ts" } }],
      },
      { step_index: 2, type: "GENERIC", content: "Created At: 2026-12-12T10:00:00Z\nCompleted At: 2026-12-12T10:00:01Z\n" + "Z".repeat(4000) },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 1200,
        cache_read_tokens: 18000,
        output_tokens: 100,
        content: "Done.",
      },
    ]);

    const server = new TraceMcpServer({ roots: [root], dataDir });

    const init = server.handleRpcRequest({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(init.result.serverInfo.name, "agy-trace");
    assert.ok(init.result.capabilities.resources);

    const toolsRes = server.handleRpcRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const openTool = toolsRes.result.tools.find((t) => t.name === "open_trace_waterfall");
    assert.equal(openTool._meta.ui.resourceUri, "ui://trace/app.html");
    assert.equal(openTool._meta["com.google.antigravity/ui"].entrypoints.length, 2);

    const openCall = server.handleRpcRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "open_trace_waterfall", arguments: {} },
    });
    assert.equal(openCall.result.structuredContent.initialConversationId, "conv-rpc-01");

    const traceCall = server.handleRpcRequest({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "trace_ui_get_trace", arguments: { conversationId: "conv-rpc-01" } },
    });
    assert.equal(traceCall.result.structuredContent.found, true);
    assert.equal(traceCall.result.structuredContent.trace.summary.toolCallCount, 1);

    const detailCall = server.handleRpcRequest({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "trace_ui_get_step_detail",
        arguments: { conversationId: "conv-rpc-01", stepIndex: 1, callIndex: 0 },
      },
    });
    assert.equal(detailCall.result.structuredContent.found, true);
    assert.equal(detailCall.result.structuredContent.detail.toolName, "read_file");

    const resRead = server.handleRpcRequest({
      jsonrpc: "2.0",
      id: 6,
      method: "resources/read",
      params: { uri: "ui://trace/app.html" },
    });
    assert.equal(resRead.result.contents[0].mimeType, "text/html;profile=mcp-app");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("classifies CACHE_MISS_SPIKE into server_routing_miss, model_switch, plan_mode_switch, media_injection, and prefix_mutation", () => {
  clearParserCaches();
  clearDbCache();
  const root = makeTempRoot();
  try {
    writeConversation(root, "conv-cache-causes", [
      {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-12T12:00:00Z",
        content: "<USER_REQUEST>\nCheck cache causes\n</USER_REQUEST>",
      },
      // Step 1: Warmup
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T12:00:01Z",
        model: "gemini-4-neon-high",
        input_tokens: 28000,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [{ name: "read_file", args: { Path: "C:/repo/a.css" } }],
      },
      { step_index: 2, type: "GENERIC", created_at: "2026-12-12T12:00:02Z", content: "css content" },
      // Step 3: High cache hit (78%)
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T12:00:08Z",
        model: "gemini-4-neon-high",
        input_tokens: 8000,
        cache_read_tokens: 28000,
        output_tokens: 200,
        tool_calls: [{ name: "read_file", args: { Path: "C:/repo/b.css" } }],
      },
      { step_index: 4, type: "GENERIC", created_at: "2026-12-12T12:00:09Z", content: "more css" },
      // Step 5: Same model, 8s gap, no media, cache=0, next step recovers -> server_routing_miss
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T12:00:16Z",
        model: "gemini-4-neon-high",
        input_tokens: 55000,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [{ name: "read_file", args: { Path: "C:/repo/c.css" } }],
      },
      { step_index: 6, type: "GENERIC", created_at: "2026-12-12T12:00:17Z", content: "c css" },
      // Step 7: Recovers to 82%, then calls enter_plan_mode (same model next)
      {
        step_index: 7,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T12:00:24Z",
        model: "gemini-4-neon-high",
        input_tokens: 12000,
        cache_read_tokens: 55000,
        output_tokens: 200,
        tool_calls: [{ name: "enter_plan_mode", args: {} }],
      },
      { step_index: 8, type: "GENERIC", created_at: "2026-12-12T12:00:25Z", content: "OK" },
      // Step 9: Same model, cache drops to 0 right after enter_plan_mode -> plan_mode_switch
      {
        step_index: 9,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T12:00:32Z",
        model: "gemini-4-neon-high",
        input_tokens: 68000,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [{ name: "exit_plan_mode", args: {} }],
      },
      { step_index: 10, type: "GENERIC", created_at: "2026-12-12T12:00:33Z", content: "OK" },
      // Step 11: Recovers high cache, then switches model on next step
      {
        step_index: 11,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T12:00:40Z",
        model: "gemini-4-neon-high",
        input_tokens: 2000,
        cache_read_tokens: 68000,
        output_tokens: 200,
        tool_calls: [{ name: "exit_plan_mode", args: {} }],
      },
      { step_index: 12, type: "GENERIC", created_at: "2026-12-12T12:00:41Z", content: "OK" },
      // Step 13: Model switched -> model_switch
      {
        step_index: 13,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T12:00:50Z",
        model: "gemini-4-hydrogen-medium",
        input_tokens: 72000,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [{ name: "read_file", args: { Path: "C:/repo/ui.png" } }],
      },
      {
        step_index: 14,
        type: "GENERIC",
        created_at: "2026-12-12T12:00:51Z",
        content: "image read",
        media: [{ mime_type: "image/png", uri: "C:/repo/ui.png" }],
      },
      // Step 15: Recovers on new model, then loads image on step 16
      {
        step_index: 15,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T12:00:58Z",
        model: "gemini-4-hydrogen-medium",
        input_tokens: 4000,
        cache_read_tokens: 72000,
        output_tokens: 200,
        tool_calls: [{ name: "read_file", args: { Path: "C:/repo/shot2.png" } }],
      },
      {
        step_index: 16,
        type: "GENERIC",
        created_at: "2026-12-12T12:00:59Z",
        content: "image 2 read",
        media: [{ mime_type: "image/png", uri: "C:/repo/shot2.png" }],
      },
      // Step 17: Cache drops right after image tool -> media_injection
      {
        step_index: 17,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T12:01:08Z",
        model: "gemini-4-hydrogen-medium",
        input_tokens: 80000,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [{ name: "read_file", args: { Path: "C:/repo/d.ts" } }],
      },
      { step_index: 18, type: "GENERIC", created_at: "2026-12-12T12:01:09Z", content: "d.ts" },
      // Step 19: Recovers high cache
      {
        step_index: 19,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T12:01:15Z",
        model: "gemini-4-hydrogen-medium",
        input_tokens: 3000,
        cache_read_tokens: 80000,
        output_tokens: 200,
        tool_calls: [{ name: "read_file", args: { Path: "C:/repo/e.ts" } }],
      },
      { step_index: 20, type: "GENERIC", created_at: "2026-12-12T12:01:16Z", content: "e.ts" },
      // Step 21: Partial cache hit (22k static prefix hit, middle mutated) -> prefix_mutation
      {
        step_index: 21,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T12:01:25Z",
        model: "gemini-4-hydrogen-medium",
        input_tokens: 62000,
        cache_read_tokens: 22000,
        output_tokens: 200,
        content: "done",
      },
    ]);

    const trace = analyzeConversationTrace("conv-cache-causes", { roots: [root] });
    assert.ok(trace);
    const cacheMisses = trace.anomalies.filter((a) => a.type === "CACHE_MISS_SPIKE");
    assert.equal(cacheMisses.length, 5);

    const byStep = new Map(cacheMisses.map((a) => [a.stepIndex, a]));
    assert.equal(byStep.get(5).cause, "server_routing_miss");
    assert.equal(byStep.get(5).severity, "medium");
    assert.equal(byStep.get(5).causeLabel, "路由未命中");

    assert.equal(byStep.get(9).cause, "plan_mode_switch");
    assert.equal(byStep.get(9).causeLabel, "模式切换");

    assert.equal(byStep.get(13).cause, "model_switch");
    assert.equal(byStep.get(13).causeLabel, "切换模型");

    assert.equal(byStep.get(17).cause, "media_injection");
    assert.equal(byStep.get(17).causeLabel, "图片触发");

    assert.equal(byStep.get(21).cause, "prefix_mutation");
    assert.equal(byStep.get(21).causeLabel, "前缀变更");

    const md = generateMarkdownReport(trace);
    assert.ok(md.includes("[CACHE_MISS_SPIKE · 路由未命中]"));
    assert.ok(md.includes("[CACHE_MISS_SPIKE · 切换模型]"));
    assert.ok(md.includes("[CACHE_MISS_SPIKE · 图片触发]"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
