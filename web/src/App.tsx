import {
  App as McpApp,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { CulpritRankings } from "./components/CulpritRankings";
import { PillSelect } from "./components/PillSelect";
import { SettingsModal } from "./components/SettingsModal";
import { StepInspector } from "./components/StepInspector";
import { TraceWaterfall } from "./components/TraceWaterfall";
import { WatermarkChart } from "./components/WatermarkChart";
import type {
  AppSettings,
  InspectorSelection,
  SessionListItem,
  StepDetailData,
  TraceData,
} from "./types";

const DEFAULT_UI_SETTINGS: AppSettings = {
  thresholds: {
    contextBombTokens: 8000,
    contextBombRatio: 0.15,
    cacheMissMaxGapSec: 180,
    cacheMissMinPrevCache: 4000,
    cacheMissMinPrevHitRatio: 0.5,
    cacheMissMinNewInput: 16000,
    duplicateOverlapRatio: 0.6,
    compactionDropRatio: 0.2,
    imageTokenWeight: 1290,
  },
  export: { redactByDefault: true, minimalByDefault: false },
  ui: { pollIntervalMs: 3000, defaultRankingTab: "delta", maxSubagentDepth: 5 },
};

function fmtTok(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString();
}

function toFileUri(filePath: string): string {
  const norm = filePath.replace(/\\/g, "/");
  if (/^[A-Za-z]:\//.test(norm)) return `file:///${norm}`;
  if (norm.startsWith("/")) return `file://${norm}`;
  return `file:///${norm}`;
}

interface HostStylePayload {
  theme?: "light" | "dark";
  styles?: {
    css?: { fonts?: string };
    variables?: Record<string, string | undefined>;
  };
}

function applyAntigravityHostContext(ctx: HostStylePayload | undefined | null): void {
  if (!ctx) return;
  const root = document.documentElement;
  if (ctx.theme === "light" || ctx.theme === "dark") {
    applyDocumentTheme(ctx.theme);
    root.dataset.theme = ctx.theme;
  }

  const fontCss = ctx.styles?.css?.fonts;
  if (typeof fontCss === "string" && fontCss.trim()) {
    const styleEl = document.getElementById("hostFonts");
    if (styleEl) styleEl.textContent = fontCss;
  }

  const vars = ctx.styles?.variables;
  if (vars && typeof vars === "object") {
    applyHostStyleVariables(vars as Parameters<typeof applyHostStyleVariables>[0]);
    const hostFontSans = vars["--font-sans"];
    if (typeof hostFontSans === "string" && hostFontSans.trim()) {
      const cleanedFont = hostFontSans
        .replace(/(?:,\s*(?:ui-sans-serif|system-ui|sans-serif)\s*)+$/i, "")
        .trim();
      if (cleanedFont) {
        root.style.setProperty("--host-font-sans", cleanedFont);
      }
    }
    const map: Record<string, string> = {
      "--color-background-primary": "--host-bg-primary",
      "--color-background-secondary": "--host-bg-secondary",
      "--color-background-tertiary": "--host-bg-tertiary",
      "--color-text-primary": "--host-text-primary",
      "--color-text-secondary": "--host-text-secondary",
      "--color-border-primary": "--host-border-primary",
    };
    for (const [srcKey, dstKey] of Object.entries(map)) {
      const val = vars[srcKey];
      if (typeof val === "string" && val.trim()) {
        root.style.setProperty(dstKey, val);
      }
    }
  }
}

export default function App() {
  const appRef = useRef<McpApp | null>(null);
  const headerWrapRef = useRef<HTMLDivElement | null>(null);
  const pageRef = useRef<HTMLDivElement | null>(null);

  const [connected, setConnected] = useState(false);
  const [canMessage, setCanMessage] = useState(false);
  const [canUpdateContext, setCanUpdateContext] = useState(false);
  const [scrolled, setScrolled] = useState(false);

  const [sessions, setSessions] = useState<SessionListItem[]>([]);
  const [sourceFilter, setSourceFilter] = useState<"all" | "desktop" | "cli">("all");
  const [sortBy, setSortBy] = useState<"updated" | "tokens" | "peak">("updated");
  const [selectedId, setSelectedId] = useState<string>("");
  const [trace, setTrace] = useState<TraceData | null>(null);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_UI_SETTINGS);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>("");

  const [activeTab, setActiveTab] = useState<"waterfall" | "rankings" | "anomalies">("waterfall");
  const [focusedStep, setFocusedStep] = useState<number | null>(null);
  const [selection, setSelection] = useState<InspectorSelection | null>(null);
  const [livePoll, setLivePoll] = useState<boolean>(false);

  const [showSettings, setShowSettings] = useState<boolean>(false);
  const [exportModal, setExportModal] = useState<{
    open: boolean;
    markdown: string;
    redact: boolean;
    minimal: boolean;
    copied: boolean;
  }>({ open: false, markdown: "", redact: true, minimal: false, copied: false });
  const [toast, setToast] = useState<string>("");

  const flashToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? "" : cur)), 2600);
  }, []);

  // Track sticky header border & height for sticky inspector alignment
  useEffect(() => {
    const syncHeader = () => {
      setScrolled(window.scrollY > 4);
      if (headerWrapRef.current && pageRef.current) {
        const h = Math.ceil(headerWrapRef.current.getBoundingClientRect().height);
        pageRef.current.style.setProperty("--pt-header-h", `${h}px`);
      }
    };
    syncHeader();
    window.addEventListener("scroll", syncHeader, { passive: true });
    window.addEventListener("resize", syncHeader, { passive: true });
    return () => {
      window.removeEventListener("scroll", syncHeader);
      window.removeEventListener("resize", syncHeader);
    };
  }, []);

  const callServer = useCallback(async (name: string, args: Record<string, unknown> = {}) => {
    const app = appRef.current;
    if (!app) return null;
    const res = await app.callServerTool({ name, arguments: args });
    return (res as { structuredContent?: Record<string, unknown> })?.structuredContent || null;
  }, []);

  const loadSessions = useCallback(
    async (src = sourceFilter, sort = sortBy) => {
      const data = await callServer("trace_ui_list_sessions", {
        source: src,
        sortBy: sort,
        limit: 60,
      });
      if (data && Array.isArray(data.sessions)) {
        setSessions(data.sessions as SessionListItem[]);
        return data.sessions as SessionListItem[];
      }
      return [];
    },
    [callServer, sourceFilter, sortBy],
  );

  const loadTrace = useCallback(
    async (convId: string, silent = false) => {
      if (!convId) return;
      if (!silent) setLoading(true);
      setErrorMsg("");
      try {
        const data = await callServer("trace_ui_get_trace", { conversationId: convId });
        if (data?.found && data.trace) {
          setTrace(data.trace as TraceData);
        } else if (!silent) {
          setErrorMsg("未能读取该会话的本地轨迹日志。");
        }
      } catch (err) {
        if (!silent) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [callServer],
  );

  // Connect to Antigravity MCP App host — register handlers BEFORE connect()
  useEffect(() => {
    const app = new McpApp({ name: "Agy Trace", version: "0.1.0" }, {});
    appRef.current = app;

    app.ontoolinput = ({ arguments: args }) => {
      const a = args as Record<string, unknown> | undefined;
      if (a?.tab === "waterfall" || a?.tab === "rankings" || a?.tab === "anomalies") {
        setActiveTab(a.tab);
      }
      setLoading(true);
    };

    app.ontoolresult = (result) => {
      const sc = (result as { structuredContent?: Record<string, unknown> })?.structuredContent;
      if (!sc) return;
      if (Array.isArray(sc.sessions)) {
        setSessions(sc.sessions as SessionListItem[]);
      }
      if (sc.settings) {
        setSettings(sc.settings as AppSettings);
      }
      if (
        sc.initialTab === "waterfall" ||
        sc.initialTab === "rankings" ||
        sc.initialTab === "anomalies"
      ) {
        setActiveTab(sc.initialTab);
      }
      const initId = String(sc.initialConversationId || "");
      if (initId) {
        setSelectedId(initId);
        void loadTrace(initId);
      } else {
        setLoading(false);
      }
    };

    app.onhostcontextchanged = (ctx) => {
      applyAntigravityHostContext(ctx as HostStylePayload);
    };

    let active = true;
    app
      .connect()
      .then(async () => {
        if (!active) return;
        setConnected(true);
        applyAntigravityHostContext(app.getHostContext() as HostStylePayload);

        const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
        setCanMessage(Boolean(caps?.message));
        setCanUpdateContext(Boolean(caps?.updateModelContext));

        // Fallback bootstrap if opened without an immediate toolresult payload
        setTimeout(() => {
          if (!active) return;
          setSelectedId((cur) => {
            if (!cur) {
              void loadSessions("all", "updated").then((list) => {
                if (list.length > 0) {
                  setSelectedId(list[0].conversationId);
                  void loadTrace(list[0].conversationId);
                } else {
                  setLoading(false);
                }
              });
            }
            return cur;
          });
        }, 350);
      })
      .catch((err) => {
        if (!active) return;
        setErrorMsg(
          `无法连接 Antigravity MCP Host: ${err instanceof Error ? err.message : String(err)}`,
        );
        setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [loadSessions, loadTrace]);

  // Live polling for active session
  useEffect(() => {
    if (!livePoll || !selectedId || !connected) return;
    const timer = setInterval(() => {
      void loadTrace(selectedId, true);
    }, Math.max(1500, settings.ui.pollIntervalMs || 3000));
    return () => clearInterval(timer);
  }, [livePoll, selectedId, connected, settings.ui.pollIntervalMs, loadTrace]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await loadSessions();
      if (selectedId) await loadTrace(selectedId);
    } finally {
      setRefreshing(false);
    }
  }, [loadSessions, loadTrace, selectedId]);

  const handleLoadStepDetail = useCallback(
    async (convId: string, stepIndex: number, callIndex: number | null) => {
      const data = await callServer("trace_ui_get_step_detail", {
        conversationId: convId,
        stepIndex,
        ...(callIndex !== null ? { callIndex } : {}),
      });
      return data?.found ? (data.detail as StepDetailData) : null;
    },
    [callServer],
  );

  const handleOpenFile = useCallback(
    async (filePath: string) => {
      const app = appRef.current;
      if (!app || !filePath) return;
      try {
        await (app.request as (req: unknown, schema: unknown) => Promise<unknown>)(
          {
            method: "com.google.antigravity/toggle-aux-pane",
            params: { tabType: "fileView", uri: toFileUri(filePath) },
          },
          z.object({ isError: z.boolean().optional() }).passthrough(),
        );
      } catch {
        flashToast("当前视图不支持直接打开侧栏文件，路径已可在详情中查看");
      }
    },
    [flashToast],
  );

  const handleSendToAgent = useCallback(
    async (text: string) => {
      const app = appRef.current;
      if (!app || !canMessage) return;
      try {
        await app.sendMessage({
          role: "user",
          content: [{ type: "text", text }],
        });
        flashToast("已发送诊断请求到当前对话");
      } catch {
        flashToast("发送失败：当前页面不支持对话联动");
      }
    },
    [canMessage, flashToast],
  );

  const handleAttachContext = useCallback(
    async (label: string, text: string) => {
      const app = appRef.current;
      if (!app || !canUpdateContext) return;
      try {
        await app.updateModelContext({
          content: [
            {
              type: "text",
              text,
              _meta: { "com.google.antigravity/ui": { label } },
            } as unknown as { type: "text"; text: string },
          ],
        });
        flashToast(`已附加「${label}」到下条消息上下文`);
      } catch {
        flashToast("附加上下文失败");
      }
    },
    [canUpdateContext, flashToast],
  );

  const openExport = useCallback(
    async (redact = settings.export.redactByDefault, minimal = settings.export.minimalByDefault) => {
      if (!selectedId) return;
      const data = await callServer("trace_ui_export_report", {
        conversationId: selectedId,
        redact,
        minimal,
      });
      setExportModal({
        open: true,
        markdown: String(data?.markdown || ""),
        redact,
        minimal,
        copied: false,
      });
    },
    [selectedId, settings.export.redactByDefault, settings.export.minimalByDefault, callServer],
  );

  const handleJumpToStep = useCallback(
    (stepIndex: number, callIndex: number) => {
      if (!trace) return;
      setActiveTab("waterfall");
      setFocusedStep(stepIndex);
      for (const t of trace.turns) {
        for (const ms of t.modelSteps) {
          if (ms.stepIndex === stepIndex) {
            const tc = ms.toolCalls.find((c) => c.callIndex === callIndex);
            setSelection({
              conversationId: trace.conversationId,
              stepIndex,
              callIndex: tc ? tc.callIndex : null,
              toolNode: tc,
              modelNode: ms,
            });
            return;
          }
        }
      }
    },
    [trace],
  );

  const sessionOptions = useMemo(
    () =>
      sessions.map((s) => ({
        value: s.conversationId,
        label: `[${s.source === "cli" ? "CLI" : "桌面"}] ${s.title}`,
        meta: `${fmtTok(s.totalTokens)} tok`,
      })),
    [sessions],
  );

  const sourceOptions = useMemo(
    () => [
      { value: "all", label: "全部来源" },
      { value: "desktop", label: "桌面端" },
      { value: "cli", label: "agy CLI" },
    ],
    [],
  );

  const sortOptions = useMemo(
    () => [
      { value: "updated", label: "最近更新" },
      { value: "tokens", label: "总消耗最高" },
      { value: "peak", label: "峰值上下文" },
    ],
    [],
  );

  const summary = trace?.summary;

  return (
    <div className="pt-page" ref={pageRef}>
      {/* Antigravity / Powertools Sticky Translucent Header */}
      <div
        className="pt-header-wrap"
        ref={headerWrapRef}
        data-scrolled={scrolled ? "true" : "false"}
      >
        <header className="pt-header">
          <div className="pt-header-title">
            <h1>Agy Trace</h1>
            {summary && (
              <span className="pt-muted tabular-nums" style={{ display: "inline-flex", gap: 6 }}>
                <span>{summary.dbAvailable ? "SQLite + JSONL" : "JSONL"}</span>
              </span>
            )}
          </div>

          <div className="pt-toolbar">
            <nav className="pt-tabs" aria-label="视图切换">
              <button
                type="button"
                className={`pt-tab ${activeTab === "waterfall" ? "active" : ""}`}
                aria-current={activeTab === "waterfall" ? "page" : undefined}
                onClick={() => setActiveTab("waterfall")}
              >
                调用瀑布流
                {summary ? (
                  <span className="pt-muted tabular-nums" style={{ fontSize: "var(--fs-mini)" }}>
                    {summary.toolCallCount}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                className={`pt-tab ${activeTab === "rankings" ? "active" : ""}`}
                aria-current={activeTab === "rankings" ? "page" : undefined}
                onClick={() => setActiveTab("rankings")}
              >
                Top 元凶榜
              </button>
              <button
                type="button"
                className={`pt-tab ${activeTab === "anomalies" ? "active" : ""}`}
                aria-current={activeTab === "anomalies" ? "page" : undefined}
                onClick={() => setActiveTab("anomalies")}
              >
                异常诊断
                {summary && summary.anomalyCount > 0 && (
                  <span className="pt-tag" data-tone="danger" style={{ height: 19, padding: "0 6px" }}>
                    {summary.anomalyCount}
                  </span>
                )}
              </button>
            </nav>

            <button
              type="button"
              className={`pt-icon-btn ${refreshing ? "spinning" : ""}`}
              onClick={() => void handleRefresh()}
              title="重新扫描并刷新轨迹"
              aria-label="刷新轨迹"
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <polyline points="21 3 21 9 15 9" />
              </svg>
            </button>

            <button
              type="button"
              className="pt-icon-btn"
              onClick={() => setShowSettings(true)}
              title="诊断阈值与偏好设置"
              aria-label="诊断阈值设置"
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </button>
          </div>
        </header>
      </div>

      {/* Main Naturally Scrolling Content */}
      <div className="pt-content">
        <div className="pt-body">
          {/* Session Selection & Actions Filter Toolbar */}
          <div className="pt-row">
            <div className="pt-toolbar" style={{ flex: 1 }}>
              <PillSelect
                className="session-picker"
                value={selectedId}
                options={sessionOptions}
                placeholder="未发现本地会话"
                ariaLabel="选择会话"
                minPopoverWidth={320}
                maxPopoverWidth={560}
                onChange={(id) => {
                  setSelectedId(id);
                  setSelection(null);
                  setFocusedStep(null);
                  void loadTrace(id);
                }}
              />

              <PillSelect
                value={sourceFilter}
                options={sourceOptions}
                ariaLabel="会话来源"
                onChange={(val) => {
                  const v = val as "all" | "desktop" | "cli";
                  setSourceFilter(v);
                  void loadSessions(v, sortBy);
                }}
              />

              <PillSelect
                value={sortBy}
                options={sortOptions}
                ariaLabel="会话排序"
                onChange={(val) => {
                  const v = val as "updated" | "tokens" | "peak";
                  setSortBy(v);
                  void loadSessions(sourceFilter, v);
                }}
              />
            </div>

            <div className="pt-toolbar">
              <button
                type="button"
                className={`agy-btn agy-btn-pill ${livePoll ? "agy-btn-active" : ""}`}
                onClick={() => setLivePoll((v) => !v)}
                title="每 3 秒自动增量刷新当前会话"
              >
                <span className="pt-status" data-state={livePoll ? "success" : undefined}>
                  <span className="pt-status-dot" />
                  <span>{livePoll ? "轮询中" : "实时轮询"}</span>
                </span>
              </button>

              {canMessage && trace && (
                <button
                  type="button"
                  className="agy-btn agy-btn-pill"
                  onClick={() =>
                    void handleSendToAgent(
                      `请调用 analyze_session_trace 分析会话 \`${trace.conversationId}\` 的 Token 消耗瓶颈，重点复盘 Top 元凶与异常项，并给出可落地的提示词/工具调用优化建议。`,
                    )
                  }
                >
                  让 Agent 复盘
                </button>
              )}

              <button
                type="button"
                className="agy-btn agy-btn-pill agy-btn-primary"
                disabled={!selectedId}
                onClick={() => void openExport()}
              >
                导出复盘报告
              </button>
            </div>
          </div>

          {errorMsg && (
            <div
              className="pt-card"
              style={{
                padding: "14px 16px",
                borderColor: "color-mix(in srgb, var(--error) 35%, var(--border))",
                color: "var(--pt-error-text)",
              }}
            >
              {errorMsg}
            </div>
          )}

          {loading && !trace && (
            <div className="pt-card" style={{ padding: 28, textAlign: "center", color: "var(--muted-foreground)" }}>
              正在解析本地轨迹与 SQLite 元数据…
            </div>
          )}

          {summary && trace && (
            <>
              {/* 5 Native KPI Metric Cards */}
              <section className="pt-metrics">
                <div className="pt-card pt-metric">
                  <div className="pt-metric-label">
                    <span>主会话总消耗</span>
                  </div>
                  <div className="pt-value">{fmtTok(summary.mainTotalTokens)}</div>
                  <div className="pt-metric-sub" title={summary.primaryModel}>
                    {summary.subagentCount > 0
                      ? `含 ${summary.subagentCount} 子会话 · ${fmtTok(summary.inclusiveTotalTokens)}`
                      : `输出 ${fmtTok(summary.totalOutputTokens)} · ${summary.primaryModel}`}
                  </div>
                </div>

                <div className="pt-card pt-metric">
                  <div className="pt-metric-label">
                    <span>峰值上下文窗口</span>
                  </div>
                  <div className="pt-value">{fmtTok(summary.peakContextTokens)}</div>
                  <div className="pt-metric-sub">
                    冷启动 {fmtTok(summary.baselineContextTokens)} · 压缩 {summary.compactionCount} 次
                  </div>
                </div>

                <div className="pt-card pt-metric">
                  <div className="pt-metric-label">
                    <span>Prompt 缓存命中率</span>
                  </div>
                  <div
                    className={`pt-value ${
                      summary.overallCacheHitRatio >= 0.7
                        ? "tone-success"
                        : summary.overallCacheHitRatio >= 0.4
                          ? "tone-warning"
                          : "tone-danger"
                    }`}
                  >
                    {Math.round(summary.overallCacheHitRatio * 100)}%
                  </div>
                  <div className="pt-metric-sub">
                    Cache {fmtTok(summary.totalCacheReadTokens)} / In {fmtTok(summary.totalInputTokens)}
                  </div>
                </div>

                <div className="pt-card pt-metric">
                  <div className="pt-metric-label">
                    <span>工具调用</span>
                  </div>
                  <div className="pt-value">{summary.toolCallCount} 次</div>
                  <div className="pt-metric-sub">
                    {summary.turnCount} 轮对话 · {summary.modelStepCount} 模型步
                  </div>
                </div>

                <div className="pt-card pt-metric">
                  <div className="pt-metric-label">
                    <span>自动诊断异常</span>
                  </div>
                  <div
                    className={`pt-value ${summary.anomalyCount > 0 ? "tone-danger" : "tone-success"}`}
                  >
                    {summary.anomalyCount} 项
                  </div>
                  <div className="pt-metric-sub">
                    暴涨 {summary.anomalyBreakdown.contextBombs} · 掉缓存{" "}
                    {summary.anomalyBreakdown.cacheMissSpikes} · 重复{" "}
                    {summary.anomalyBreakdown.duplicateReads}
                  </div>
                </div>
              </section>

              {/* Context Watermark SVG Chart */}
              <WatermarkChart
                timeline={trace.timeline}
                selectedStepIndex={focusedStep}
                onSelectStep={(stepIdx) => {
                  setFocusedStep(stepIdx);
                  setActiveTab("waterfall");
                  const ms = trace.turns
                    .flatMap((t) => t.modelSteps)
                    .find((m) => m.stepIndex === stepIdx);
                  if (ms) {
                    setSelection({
                      conversationId: trace.conversationId,
                      stepIndex: stepIdx,
                      callIndex: null,
                      modelNode: ms,
                    });
                  }
                }}
              />

              {/* Split Main Workbench + Sticky Step Inspector */}
              <div className={`trace-split ${selection ? "has-inspector" : ""}`}>
                <div className="trace-primary-col">
                  {activeTab === "waterfall" && (
                    <TraceWaterfall
                      trace={trace}
                      selection={selection}
                      focusedStepIndex={focusedStep}
                      onSelect={(sel) => {
                        setSelection(sel);
                        setFocusedStep(sel.stepIndex);
                      }}
                    />
                  )}

                  {activeTab === "rankings" && (
                    <CulpritRankings
                      trace={trace}
                      defaultTab={settings.ui.defaultRankingTab}
                      onJumpToStep={handleJumpToStep}
                    />
                  )}

                  {activeTab === "anomalies" && (
                    <section className="pt-card">
                      <div className="pt-card-head">
                        <h2>自动异常诊断列表</h2>
                        <span className="pt-muted tabular-nums">共 {trace.anomalies.length} 项</span>
                      </div>
                      {trace.anomalies.length === 0 ? (
                        <div style={{ padding: "20px 16px", color: "var(--muted-foreground)" }}>
                          当前阈值下未检测到明显 Token 暴涨、缓存雪崩或重复读取异常。
                        </div>
                      ) : (
                        <div className="pt-table-wrap">
                          <table className="pt-table">
                            <thead>
                              <tr>
                                <th>类型</th>
                                <th>位置</th>
                                <th>说明</th>
                                <th style={{ textAlign: "right" }}>涉及 Token</th>
                              </tr>
                            </thead>
                            <tbody>
                              {trace.anomalies.map((a, idx) => (
                                <tr
                                  key={idx}
                                  onClick={() => {
                                    setFocusedStep(a.stepIndex);
                                    setActiveTab("waterfall");
                                  }}
                                >
                                  <td>
                                    <span
                                      className="pt-tag"
                                      data-tone={
                                        a.type === "CONTEXT_BOMB"
                                          ? "danger"
                                          : a.type === "CACHE_MISS_SPIKE"
                                            ? a.cause === "server_routing_miss"
                                              ? "warning"
                                              : "danger"
                                            : a.type === "DUPLICATE_READ"
                                              ? "warning"
                                              : "purple"
                                      }
                                    >
                                      {a.label || a.type}
                                    </span>
                                  </td>
                                  <td
                                    className="tabular-nums"
                                    style={{ fontFamily: "var(--font-mono-stack)", whiteSpace: "nowrap" }}
                                  >
                                    Step #{a.stepIndex} (T{a.turnNumber})
                                  </td>
                                  <td>{a.detail}</td>
                                  <td
                                    className="num-cell"
                                    style={{ fontWeight: 600, color: "var(--foreground)" }}
                                  >
                                    {a.tokens.toLocaleString()}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </section>
                  )}
                </div>

                {/* Sticky / Responsive Step Inspector */}
                {selection && (
                  <div
                    className="inspector-overlay-backdrop"
                    onClick={(e) => {
                      if (e.target === e.currentTarget) setSelection(null);
                    }}
                  >
                    <StepInspector
                      selection={selection}
                      canSendMessage={canMessage}
                      canUpdateContext={canUpdateContext}
                      loadDetail={handleLoadStepDetail}
                      onOpenFile={handleOpenFile}
                      onSendToAgent={handleSendToAgent}
                      onAttachContext={handleAttachContext}
                      onClose={() => setSelection(null)}
                    />
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Export Markdown Modal */}
      {exportModal.open && (
        <div
          className="pt-modal-backdrop"
          onClick={() => setExportModal((m) => ({ ...m, open: false }))}
        >
          <div className="pt-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="pt-row">
              <strong style={{ fontSize: "var(--fs-card-title)", fontWeight: "var(--agy-fw-semibold)" }}>
                导出 Markdown 复盘报告
              </strong>
              <button
                type="button"
                className="agy-btn agy-btn-ghost"
                style={{ width: 30, padding: 0 }}
                aria-label="关闭"
                onClick={() => setExportModal((m) => ({ ...m, open: false }))}
              >
                ✕
              </button>
            </div>

            <div className="pt-divide-list">
              <div className="pt-setting-row">
                <div>
                  <div className="pt-setting-title">一键脱敏</div>
                  <div className="pt-setting-desc">隐藏用户主目录、工作区路径、API Key 与 Bearer Token</div>
                </div>
                <label className="switch">
                  <input
                    type="checkbox"
                    checked={exportModal.redact}
                    onChange={(e) => void openExport(e.target.checked, exportModal.minimal)}
                  />
                  <span className="switch-track" />
                </label>
              </div>
              <div className="pt-setting-row">
                <div>
                  <div className="pt-setting-title">极简模式</div>
                  <div className="pt-setting-desc">仅保留统计指标与类型汇总，隐藏具体文件名与命令详情</div>
                </div>
                <label className="switch">
                  <input
                    type="checkbox"
                    checked={exportModal.minimal}
                    onChange={(e) => void openExport(exportModal.redact, e.target.checked)}
                  />
                  <span className="switch-track" />
                </label>
              </div>
            </div>

            <pre className="code-box" style={{ maxHeight: 320 }}>
              {exportModal.markdown}
            </pre>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              {canMessage && (
                <button
                  type="button"
                  className="agy-btn"
                  onClick={() => {
                    void handleSendToAgent(
                      `以下是本会话的 Agy Trace 复盘报告，请帮我分析主要浪费点并给出可执行优化建议：\n\n${exportModal.markdown}`,
                    );
                    setExportModal((m) => ({ ...m, open: false }));
                  }}
                >
                  发送给 Agent 复盘
                </button>
              )}
              <button
                type="button"
                className="agy-btn agy-btn-primary"
                onClick={() => {
                  navigator.clipboard?.writeText(exportModal.markdown);
                  setExportModal((m) => ({ ...m, copied: true }));
                  flashToast("已复制 Markdown 复盘报告到剪贴板");
                }}
              >
                {exportModal.copied ? "✓ 已复制" : "复制 Markdown"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Threshold Settings Modal */}
      {showSettings && (
        <SettingsModal
          settings={settings}
          onSave={async (patch) => {
            const data = await callServer("trace_ui_settings", {
              action: "update",
              patch,
            });
            if (data?.settings) {
              setSettings(data.settings as AppSettings);
              if (selectedId) await loadTrace(selectedId);
              flashToast("阈值已保存并重新完成归因分析");
            }
          }}
          onReset={async () => {
            const data = await callServer("trace_ui_settings", { action: "reset" });
            if (data?.settings) {
              setSettings(data.settings as AppSettings);
              if (selectedId) await loadTrace(selectedId);
              flashToast("已恢复推荐默认阈值");
            }
          }}
          onClose={() => setShowSettings(false)}
        />
      )}

      {toast && <div className="pt-toast">{toast}</div>}
    </div>
  );
}
