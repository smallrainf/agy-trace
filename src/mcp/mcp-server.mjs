#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeConversationTrace } from "../core/attribution.mjs";
import {
  APP_MIME_TYPE,
  APP_RESOURCE_URI,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  sliceUtf8Bytes,
} from "../core/constants.mjs";
import { generateMarkdownReport } from "../core/exporter.mjs";
import { isValidConversationId, resolvePluginDataDir } from "../core/paths.mjs";
import { SettingsStore } from "../core/settings.mjs";
import { getStepDetail, listSessions } from "../core/trace-parser.mjs";

function isAgyTraceRoot(dir) {
  if (!dir) return false;
  try {
    const pj = path.join(dir, "plugin.json");
    if (!fs.existsSync(pj)) return false;
    const meta = JSON.parse(fs.readFileSync(pj, "utf8"));
    return meta?.name === PLUGIN_NAME;
  } catch {
    return false;
  }
}

function resolvePluginRoot() {
  if (process.env.PLUGIN_ROOT) {
    const envRoot = path.resolve(process.env.PLUGIN_ROOT);
    if (isAgyTraceRoot(envRoot)) return envRoot;
  }
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const parentOne = path.resolve(thisDir, "..");
  if (isAgyTraceRoot(parentOne)) return parentOne;
  const parentTwo = path.resolve(thisDir, "..", "..");
  if (isAgyTraceRoot(parentTwo)) return parentTwo;
  return parentOne;
}

function loadAppHtml(pluginRoot) {
  const customHtmlPath = process.env.AGY_TRACE_APP_HTML?.trim();
  const candidates = [
    customHtmlPath ? path.resolve(customHtmlPath) : "",
    path.join(pluginRoot, "dist", "trace-app.html"),
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return fs.readFileSync(p, "utf8");
    } catch {
      // try next
    }
  }
  return "<!doctype html><html><body><p>Agy Trace UI bundle not found. Run npm run build.</p></body></html>";
}

function resolveTargetConversationId(requestedId, listOptions = {}) {
  if (requestedId && isValidConversationId(requestedId)) return requestedId;
  const envId = process.env.ANTIGRAVITY_CONVERSATION_ID;
  if (envId && isValidConversationId(envId)) {
    const listed = listSessions({ ...listOptions, limit: 100 });
    if (listed.sessions.some((s) => s.conversationId === envId)) return envId;
  }
  const recent = listSessions({ ...listOptions, limit: 1 });
  return recent.sessions[0]?.conversationId || "";
}

export function buildToolDefinitions() {
  return [
    {
      name: "open_trace_waterfall",
      title: "Agy Trace",
      description:
        "Open the interactive Agy Trace workbench UI in Antigravity to inspect per-step token consumption, tool-call waterfall timelines, context watermark curves, subagent trees, cache-miss/context-bomb anomalies, and redacted Markdown reports.",
      inputSchema: {
        type: "object",
        properties: {
          conversationId: {
            type: "string",
            description:
              "Optional conversation ID to inspect. Defaults to the current or most recently updated session.",
          },
          tab: {
            type: "string",
            enum: ["waterfall", "rankings", "anomalies"],
            description: "Initial workbench view tab (default: waterfall).",
          },
          source: {
            type: "string",
            enum: ["all", "desktop", "cli"],
            description: "Optional session source filter (default: all).",
          },
        },
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
          visibility: ["model", "app"],
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Trace 瀑布流" },
            { type: "global", title: "Agy Trace" },
          ],
        },
      },
    },
    {
      name: "analyze_session_trace",
      title: "Analyze Session Trace",
      description:
        "Analyze a local Antigravity Desktop or CLI session's token trajectory and return a structured breakdown of total consumption, cache hit rate, top token-consuming tool calls (conservative delta + retained context impact), subagent totals, and detected anomalies (Context Bomb, Cache Miss Spike, Duplicate Read, Compaction Cliff).",
      inputSchema: {
        type: "object",
        properties: {
          conversationId: {
            type: "string",
            description:
              "Optional conversation ID. Omit to analyze the current or most recently active session.",
          },
          redact: {
            type: "boolean",
            description:
              "Whether to redact home paths and secret-like tokens in the returned Markdown summary (default: false).",
          },
          minimal: {
            type: "boolean",
            description:
              "When true, omit file paths and command details from the summary (default: false).",
          },
        },
      },
    },
    // App-only tools (hidden from model context; keeps trajectory compact and < 1 MiB)
    {
      name: "trace_ui_list_sessions",
      description: "List local Desktop and agy CLI sessions for Agy Trace UI.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          source: { type: "string", enum: ["all", "desktop", "cli"] },
          sortBy: { type: "string", enum: ["updated", "tokens", "peak"] },
          limit: { type: "integer", minimum: 1, maximum: 200 },
        },
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "trace_ui_get_trace",
      description:
        "Fetch full attributed waterfall trace tree, watermark timeline, rankings, and anomalies for a conversation.",
      inputSchema: {
        type: "object",
        properties: {
          conversationId: { type: "string" },
          maxDepth: { type: "integer", minimum: 0, maximum: 8 },
        },
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "trace_ui_get_step_detail",
      description:
        "Lazily load full arguments, thinking, in-context output, and disk/spill comparison for a single step or tool call.",
      inputSchema: {
        type: "object",
        properties: {
          conversationId: { type: "string" },
          stepIndex: { type: "integer" },
          callIndex: { type: "integer" },
          maxChars: { type: "integer" },
        },
        required: ["conversationId", "stepIndex"],
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "trace_ui_export_report",
      description:
        "Generate a Markdown post-mortem report (with optional path & secret redaction) for the Agy Trace UI.",
      inputSchema: {
        type: "object",
        properties: {
          conversationId: { type: "string" },
          redact: { type: "boolean" },
          minimal: { type: "boolean" },
        },
        required: ["conversationId"],
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "trace_ui_settings",
      description: "Read, update, or reset persistent Agy Trace thresholds and preferences.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["get", "update", "reset"] },
          patch: { type: "object" },
        },
      },
      _meta: { ui: { visibility: ["app"] } },
    },
  ];
}

export class TraceMcpServer {
  constructor(options = {}) {
    this.pluginRoot = options.pluginRoot || resolvePluginRoot();
    this.dataDir = resolvePluginDataDir(options.dataDir);
    this.roots = options.roots || null;
    this.settingsStore = new SettingsStore(this.dataDir);
    this.tools = buildToolDefinitions();
  }

  _parserOpts() {
    return this.roots ? { roots: this.roots } : {};
  }

  callTool(name, args = {}) {
    const parserOpts = this._parserOpts();
    const settings = this.settingsStore.get();

    if (name === "open_trace_waterfall") {
      const source = args.source || "all";
      const listed = listSessions({ ...parserOpts, source, limit: 30 });
      const targetId = resolveTargetConversationId(args.conversationId, {
        ...parserOpts,
        source,
      });
      const trace = targetId
        ? analyzeConversationTrace(targetId, { ...parserOpts, settings })
        : null;

      const summaryText = trace
        ? [
            `已打开 Agy Trace 瀑布流面板（会话 \`${trace.conversationId}\`：${trace.summary.title}）。`,
            `主会话总消耗 ${trace.summary.mainTotalTokens.toLocaleString()} tokens（缓存命中 ${Math.round(trace.summary.overallCacheHitRatio * 100)}%，峰值上下文 ${trace.summary.peakContextTokens.toLocaleString()}），工具调用 ${trace.summary.toolCallCount} 次，检测到 ${trace.summary.anomalyCount} 项异常。`,
          ].join("\n")
        : "已打开 Agy Trace 面板，当前未发现可解析的本地会话轨迹。";

      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: {
          initialConversationId: targetId,
          initialTab: args.tab || "waterfall",
          initialSource: source,
          currentConversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || "",
          summary: trace?.summary || null,
          sessions: listed.sessions,
          totalFound: listed.totalFound,
          settings,
        },
      };
    }

    if (name === "analyze_session_trace") {
      const targetId = resolveTargetConversationId(args.conversationId, parserOpts);
      if (!targetId) {
        return {
          content: [{ type: "text", text: "未找到本地 Antigravity 会话记录。" }],
          structuredContent: { found: false },
        };
      }
      const trace = analyzeConversationTrace(targetId, { ...parserOpts, settings });
      if (!trace) {
        return {
          content: [{ type: "text", text: `未找到会话 \`${targetId}\` 的轨迹日志。` }],
          structuredContent: { found: false, conversationId: targetId },
        };
      }
      const md = generateMarkdownReport(trace, {
        redact: Boolean(args.redact),
        minimal: Boolean(args.minimal),
      });
      return {
        content: [{ type: "text", text: sliceUtf8Bytes(md, 24000) }],
        structuredContent: {
          found: true,
          summary: trace.summary,
          topDelta: trace.rankings.delta.slice(0, 10),
          topAmplified: trace.rankings.amplified.slice(0, 10),
          byTool: trace.rankings.byTool.slice(0, 10),
          anomalies: trace.anomalies.slice(0, 20),
          subagents: trace.subagents,
        },
      };
    }

    if (name === "trace_ui_list_sessions") {
      const listed = listSessions({
        ...parserOpts,
        query: args.query || "",
        source: args.source || "all",
        sortBy: args.sortBy || "updated",
        limit: args.limit || 50,
      });
      return {
        content: [{ type: "text", text: `Listed ${listed.sessions.length} sessions.` }],
        structuredContent: listed,
      };
    }

    if (name === "trace_ui_get_trace") {
      const targetId = resolveTargetConversationId(args.conversationId, parserOpts);
      if (!targetId) {
        return {
          content: [{ type: "text", text: "No conversation found." }],
          structuredContent: { found: false },
        };
      }
      const trace = analyzeConversationTrace(targetId, {
        ...parserOpts,
        settings,
        maxDepth: args.maxDepth,
      });
      if (!trace) {
        return {
          content: [{ type: "text", text: `Conversation ${targetId} not found.` }],
          structuredContent: { found: false, conversationId: targetId },
        };
      }
      return {
        content: [{ type: "text", text: `Loaded trace for ${targetId}.` }],
        structuredContent: { found: true, trace },
      };
    }

    if (name === "trace_ui_get_step_detail") {
      const callIndex =
        args.callIndex === undefined || args.callIndex === null
          ? null
          : Number(args.callIndex);
      const detail = getStepDetail(
        String(args.conversationId || ""),
        Number(args.stepIndex),
        callIndex,
        { ...parserOpts, maxChars: args.maxChars },
      );
      if (!detail) {
        return {
          content: [{ type: "text", text: "Step detail not found." }],
          structuredContent: { found: false },
        };
      }
      return {
        content: [{ type: "text", text: `Loaded detail for step #${args.stepIndex}.` }],
        structuredContent: { found: true, detail },
      };
    }

    if (name === "trace_ui_export_report") {
      const targetId = resolveTargetConversationId(args.conversationId, parserOpts);
      const trace = targetId
        ? analyzeConversationTrace(targetId, { ...parserOpts, settings })
        : null;
      if (!trace) {
        return {
          content: [{ type: "text", text: "Conversation not found." }],
          structuredContent: { found: false, markdown: "" },
        };
      }
      const redact =
        args.redact !== undefined ? Boolean(args.redact) : settings.export.redactByDefault;
      const minimal =
        args.minimal !== undefined ? Boolean(args.minimal) : settings.export.minimalByDefault;
      const markdown = generateMarkdownReport(trace, { redact, minimal });
      return {
        content: [{ type: "text", text: "Generated Markdown report." }],
        structuredContent: { found: true, markdown, redact, minimal },
      };
    }

    if (name === "trace_ui_settings") {
      const action = args.action || "get";
      let updated;
      if (action === "reset") {
        updated = this.settingsStore.reset();
      } else if (action === "update") {
        updated = this.settingsStore.update(args.patch);
      } else {
        updated = this.settingsStore.get();
      }
      return {
        content: [{ type: "text", text: `Settings ${action} complete.` }],
        structuredContent: { settings: updated },
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  }

  handleRpcRequest(msg) {
    if (!msg || typeof msg !== "object") return null;
    const { id, method, params } = msg;

    // JSON-RPC notifications have no id and expect no reply
    if (id === undefined || id === null) {
      return null;
    }

    try {
      if (method === "initialize") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || "2024-11-05",
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: PLUGIN_NAME,
              title: PLUGIN_DISPLAY_NAME,
              version: PLUGIN_VERSION,
            },
          },
        };
      }

      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }

      if (method === "tools/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: { tools: this.tools },
        };
      }

      if (method === "tools/call") {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        const result = this.callTool(toolName, toolArgs);
        return { jsonrpc: "2.0", id, result };
      }

      if (method === "resources/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            resources: [
              {
                uri: APP_RESOURCE_URI,
                name: "Agy Trace Workbench",
                description:
                  "Interactive token trajectory and tool-call waterfall UI for Antigravity.",
                mimeType: APP_MIME_TYPE,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          },
        };
      }

      if (method === "resources/read") {
        const uri = params?.uri;
        if (uri !== APP_RESOURCE_URI) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: `Resource not found: ${String(uri)}`,
            },
          };
        }
        const html = loadAppHtml(this.pluginRoot);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri: APP_RESOURCE_URI,
                mimeType: APP_MIME_TYPE,
                text: html,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `Method not found: ${String(method)}`,
        },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  listenStdio(stdin = process.stdin, stdout = process.stdout, onClose = null) {
    let buffer = Buffer.alloc(0);
    let useContentLength = false;

    const sendResponse = (resp) => {
      if (!resp) return;
      const json = JSON.stringify(resp);
      if (useContentLength) {
        const byteLen = Buffer.byteLength(json, "utf8");
        stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
      } else {
        stdout.write(`${json}\n`);
      }
    };

    const dispatch = (msg) => {
      if (Array.isArray(msg)) {
        const responses = msg.map((m) => this.handleRpcRequest(m)).filter(Boolean);
        if (responses.length > 0) sendResponse(responses);
      } else {
        sendResponse(this.handleRpcRequest(msg));
      }
    };

    const processBuffer = () => {
      while (buffer.length > 0) {
        const headerPrefix = buffer.subarray(0, Math.min(buffer.length, 32)).toString("ascii");
        if (/^Content-Length:/i.test(headerPrefix)) {
          useContentLength = true;
          const sepIdx = buffer.indexOf("\r\n\r\n");
          if (sepIdx === -1) return;
          const headerStr = buffer.subarray(0, sepIdx).toString("ascii");
          const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
          if (!match) {
            buffer = buffer.subarray(sepIdx + 4);
            continue;
          }
          const bodyLen = Number.parseInt(match[1], 10);
          const totalNeeded = sepIdx + 4 + bodyLen;
          if (buffer.length < totalNeeded) return;
          const bodyStr = buffer.subarray(sepIdx + 4, totalNeeded).toString("utf8");
          buffer = buffer.subarray(totalNeeded);
          try {
            dispatch(JSON.parse(bodyStr));
          } catch {
            // ignore malformed frame
          }
          continue;
        }

        const nlIdx = buffer.indexOf(0x0a);
        if (nlIdx === -1) return;
        const lineStr = buffer.subarray(0, nlIdx).toString("utf8").trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (!lineStr) continue;
        try {
          dispatch(JSON.parse(lineStr));
        } catch {
          // ignore non-JSON line
        }
      }
    };

    stdin.on("data", (chunk) => {
      buffer = Buffer.concat([
        buffer,
        Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"),
      ]);
      processBuffer();
    });

    stdin.on("end", () => {
      if (onClose) onClose();
    });
  }
}

function parseCliArgs(argv) {
  let dataDir = "";
  let cliMode = false;
  const cliArgs = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--cli") {
      cliMode = true;
    } else if (a.startsWith("--data-dir=")) {
      dataDir = a.slice("--data-dir=".length);
    } else if (a === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i];
    } else {
      cliArgs.push(a);
    }
  }
  return { dataDir, cliMode, cliArgs };
}

function runCli(cliArgs, server) {
  const cmd = cliArgs[0] || "help";
  if (cmd === "list") {
    const res = server.callTool("trace_ui_list_sessions", { limit: 20 });
    process.stdout.write(JSON.stringify(res.structuredContent, null, 2) + "\n");
    return;
  }
  if (cmd === "analyze") {
    const id = cliArgs[1] && !cliArgs[1].startsWith("--") ? cliArgs[1] : undefined;
    const redact = cliArgs.includes("--redact");
    const res = server.callTool("analyze_session_trace", {
      conversationId: id,
      redact,
    });
    process.stdout.write(res.content[0].text + "\n");
    return;
  }
  process.stdout.write(
    [
      "agy-trace CLI:",
      "  --cli list                     List recent Desktop & CLI sessions",
      "  --cli analyze [id] [--redact]  Print Markdown token waterfall report",
    ].join("\n") + "\n",
  );
}

// Auto-start when invoked directly (not imported by unit tests)
const isDirectRun = (() => {
  try {
    return (
      process.argv[1] &&
      fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  const { dataDir, cliMode, cliArgs } = parseCliArgs(process.argv.slice(2));
  const server = new TraceMcpServer({ dataDir });
  if (cliMode) {
    runCli(cliArgs, server);
  } else {
    server.listenStdio();
  }
}
