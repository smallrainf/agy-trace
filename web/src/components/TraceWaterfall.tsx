import React, { useMemo, useState } from "react";
import type {
  InspectorSelection,
  ModelStepNode,
  ToolCallNode,
  TraceData,
} from "../types";

interface Props {
  trace: TraceData;
  selection: InspectorSelection | null;
  focusedStepIndex: number | null;
  onSelect: (sel: InspectorSelection) => void;
  isNested?: boolean;
}

const CATEGORIES = [
  { id: "all", label: "全部" },
  { id: "read", label: "读取" },
  { id: "command", label: "命令" },
  { id: "search", label: "搜索" },
  { id: "edit", label: "编辑" },
  { id: "web", label: "联网" },
  { id: "subagent", label: "子智能体" },
  { id: "mcp", label: "MCP" },
];

function fmtTok(n: number): string {
  if (n >= 10000) return `${(n / 1000).toFixed(1)}k`;
  return n.toLocaleString();
}

function fmtMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function heatBarColor(tokens: number, maxTokens: number): string {
  if (tokens >= 8000) return "var(--error)";
  const ratio = maxTokens > 0 ? tokens / maxTokens : 0;
  if (ratio >= 0.5) return "var(--orange)";
  if (ratio >= 0.2) return "var(--warning)";
  return "var(--primary)";
}

function heatTextColor(tokens: number, maxTokens: number): string {
  if (tokens >= 8000) return "var(--pt-error-text)";
  const ratio = maxTokens > 0 ? tokens / maxTokens : 0;
  if (ratio >= 0.2) return "var(--pt-warning-text)";
  return "var(--pt-primary-text)";
}

export const TraceWaterfall: React.FC<Props> = ({
  trace,
  selection,
  focusedStepIndex,
  onSelect,
  isNested = false,
}) => {
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("all");
  const [onlyAnomalies, setOnlyAnomalies] = useState(false);
  const [collapsedTurns, setCollapsedTurns] = useState<Record<number, boolean>>({});
  const [expandedSubagents, setExpandedSubagents] = useState<Record<string, boolean>>({});

  const maxToolTokens = useMemo(() => {
    let m = 100;
    for (const t of trace.turns) {
      for (const ms of t.modelSteps) {
        for (const tc of ms.toolCalls) {
          if (tc.attributedTokens > m) m = tc.attributedTokens;
        }
      }
    }
    return m;
  }, [trace]);

  const query = search.trim().toLowerCase();

  const matchesTool = (tc: ToolCallNode) => {
    if (category !== "all" && tc.category !== category) return false;
    if (onlyAnomalies && tc.anomalies.length === 0) return false;
    if (query) {
      const hay = `${tc.toolName} ${tc.label} ${tc.filePath} ${tc.argsPreview}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  };

  const toggleTurn = (turnNumber: number) =>
    setCollapsedTurns((prev) => ({ ...prev, [turnNumber]: !prev[turnNumber] }));

  const toggleSubagent = (e: React.MouseEvent, toolId: string) => {
    e.stopPropagation();
    setExpandedSubagents((prev) => ({ ...prev, [toolId]: !prev[toolId] }));
  };

  const renderModelStep = (
    ms: ModelStepNode,
    turnStartMs: number | null,
    turnSpanMs: number,
  ) => {
    const visibleTools = ms.toolCalls.filter(matchesTool);
    const modelMatchesAnomaly = !onlyAnomalies || ms.anomalies.length > 0 || visibleTools.length > 0;
    const modelMatchesFilter =
      (!query && category === "all") ||
      visibleTools.length > 0 ||
      (category === "all" &&
        query &&
        `${ms.model} ${ms.contentPreview} step #${ms.stepIndex}`.toLowerCase().includes(query));

    if (!modelMatchesAnomaly || !modelMatchesFilter) return null;

    const isModelSelected =
      selection?.conversationId === trace.conversationId &&
      selection.stepIndex === ms.stepIndex &&
      selection.callIndex === null;
    const isFocused = focusedStepIndex === ms.stepIndex;

    return (
      <React.Fragment key={ms.id}>
        <div
          className={`wf-row model-row ${isModelSelected || isFocused ? "selected" : ""}`}
          onClick={() =>
            onSelect({
              conversationId: trace.conversationId,
              stepIndex: ms.stepIndex,
              callIndex: null,
              modelNode: ms,
            })
          }
        >
          <div className="wf-label-cell">
            <span className="pt-tag tabular-nums" data-tone="primary">
              #{ms.stepIndex}
            </span>
            <span className="wf-label-text" title={ms.contentPreview || ms.model}>
              {ms.model}
              <span className="wf-label-sub">
                {" "}
                · 上下文 {fmtTok(ms.contextTokens)} (命中 {Math.round(ms.cacheHitRatio * 100)}%)
              </span>
            </span>
            {ms.anomalies.map((a, idx) => (
              <span
                key={idx}
                className="pt-tag"
                title={a.detail}
                data-tone={
                  a.type === "CACHE_MISS_SPIKE"
                    ? a.cause === "server_routing_miss"
                      ? "warning"
                      : "danger"
                    : "purple"
                }
              >
                {a.type === "CACHE_MISS_SPIKE" ? a.causeLabel || "掉缓存" : "压缩"}
              </span>
            ))}
          </div>

          <div className="tabular-nums" style={{ fontSize: "var(--fs-meta)", color: "var(--muted-foreground)" }}>
            {ms.contextDelta > 0
              ? `ΔC +${fmtTok(ms.contextDelta)} (工具 +${fmtTok(ms.toolsDeltaTotal)})`
              : ms.contextDelta < 0
                ? `ΔC ${fmtTok(ms.contextDelta)}`
                : `输出 ${fmtTok(ms.outputTokens)}`}
          </div>

          <div className="wf-gantt-col">
            {ms.ttftMs !== null && (
              <span className="pt-muted tabular-nums" style={{ fontSize: "var(--fs-mini)" }}>
                TTFT {fmtMs(ms.ttftMs)}
              </span>
            )}
          </div>

          <div className="num-cell">{fmtMs(ms.durationMs)}</div>
        </div>

        {visibleTools.map((tc) => {
          const isToolSel =
            selection?.conversationId === trace.conversationId &&
            selection.stepIndex === tc.parentStepIndex &&
            selection.callIndex === tc.callIndex;

          const barPct = Math.min(100, (tc.attributedTokens / maxToolTokens) * 100);
          let ganttLeft = 0;
          let ganttWidth = 6;
          if (turnStartMs !== null && turnSpanMs > 0 && tc.startedAtMs !== null) {
            ganttLeft = Math.max(
              0,
              Math.min(96, ((tc.startedAtMs - turnStartMs) / turnSpanMs) * 100),
            );
            const dur = tc.durationMs ?? 50;
            ganttWidth = Math.max(3, Math.min(100 - ganttLeft, (dur / turnSpanMs) * 100));
          }

          const hasChild = Boolean(tc.childTrace);
          const isSubOpen = Boolean(expandedSubagents[tc.id]);

          return (
            <React.Fragment key={tc.id}>
              <div
                className={`wf-row tool-row ${isToolSel ? "selected" : ""}`}
                onClick={() =>
                  onSelect({
                    conversationId: trace.conversationId,
                    stepIndex: tc.parentStepIndex,
                    callIndex: tc.callIndex,
                    toolNode: tc,
                    modelNode: ms,
                  })
                }
              >
                <div className="wf-label-cell">
                  {hasChild && (
                    <button
                      type="button"
                      className="agy-btn agy-btn-ghost"
                      style={{ width: 22, height: 22, padding: 0, flexShrink: 0 }}
                      onClick={(e) => toggleSubagent(e, tc.id)}
                      title="展开/收起子智能体瀑布流"
                    >
                      {isSubOpen ? "▾" : "▸"}
                    </button>
                  )}
                  <span className={`cat-badge cat-${tc.category}`}>{tc.category}</span>
                  <span
                    className="wf-label-text"
                    title={`${tc.toolName}: ${tc.filePath || tc.label}`}
                  >
                    <span style={{ fontWeight: "var(--agy-fw-medium)" }}>{tc.toolName}</span>
                    <span className="wf-label-sub"> · {tc.label}</span>
                  </span>
                  {tc.truncated && (
                    <span className="pt-tag" title="已截断入上下文，点开可对比磁盘全量">
                      截断
                    </span>
                  )}
                  {tc.anomalies.map((a, idx) => (
                    <span
                      key={idx}
                      className="pt-tag"
                      data-tone={a.type === "CONTEXT_BOMB" ? "danger" : "warning"}
                    >
                      {a.type === "CONTEXT_BOMB" ? "暴涨" : "重复"}
                    </span>
                  ))}
                  {tc.childSummary && (
                    <span className="pt-tag" data-tone="purple">
                      子会话 {fmtTok(tc.childSummary.totalTokens)}
                    </span>
                  )}
                </div>

                {/* Token delta bar */}
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <div
                    className="tabular-nums"
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      fontSize: "var(--fs-mini)",
                      lineHeight: 1.2,
                    }}
                  >
                    <span
                      style={{
                        fontWeight: 600,
                        color: heatTextColor(tc.attributedTokens, maxToolTokens),
                      }}
                    >
                      +{fmtTok(tc.attributedTokens)}
                    </span>
                    <span style={{ color: "var(--muted-foreground)" }}>
                      {tc.retainedTurns > 0 ? `×${tc.retainedTurns}轮` : ""}
                    </span>
                  </div>
                  <div className="bar-track">
                    <div
                      className="bar-fill"
                      style={{
                        width: `${barPct}%`,
                        background: heatBarColor(tc.attributedTokens, maxToolTokens),
                      }}
                    />
                  </div>
                </div>

                {/* Duration Gantt bar */}
                <div className="wf-gantt-col">
                  <div className="bar-track">
                    <div
                      className="gantt-fill"
                      style={{ left: `${ganttLeft}%`, width: `${ganttWidth}%` }}
                    />
                  </div>
                </div>

                <div className="num-cell">{fmtMs(tc.durationMs)}</div>
              </div>

              {hasChild && isSubOpen && tc.childTrace && (
                <div className="subagent-nest">
                  <div className="subagent-nest-head tabular-nums">
                    子智能体轨迹 · {tc.childTrace.summary.title} (
                    {tc.childTrace.conversationId.slice(0, 8)}…) · 总消耗{" "}
                    {tc.childTrace.summary.inclusiveTotalTokens.toLocaleString()} tokens
                  </div>
                  <TraceWaterfall
                    trace={tc.childTrace}
                    selection={selection}
                    focusedStepIndex={null}
                    onSelect={onSelect}
                    isNested
                  />
                </div>
              )}
            </React.Fragment>
          );
        })}
      </React.Fragment>
    );
  };

  return (
    <section className={isNested ? "" : "pt-card"}>
      {!isNested && (
        <div className="wf-filter-bar">
          <div className="pt-search">
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
            <input
              type="search"
              placeholder="过滤工具名、文件路径、命令..."
              aria-label="过滤瀑布流"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button
                type="button"
                className="pt-search-clear"
                aria-label="清空过滤"
                onClick={() => setSearch("")}
              >
                ×
              </button>
            )}
          </div>

          <nav className="pt-tabs pt-tabs-sm" aria-label="工具分类筛选">
            {CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`pt-tab ${category === c.id ? "active" : ""}`}
                onClick={() => setCategory(c.id)}
              >
                {c.label}
              </button>
            ))}
          </nav>

          <button
            type="button"
            className={`agy-btn agy-btn-pill agy-btn-sm ${onlyAnomalies ? "agy-btn-active" : ""}`}
            onClick={() => setOnlyAnomalies((v) => !v)}
          >
            仅看异常 ({trace.anomalies.length})
          </button>
        </div>
      )}

      <div className="wf-scroll-x">
        {trace.turns.map((turn) => {
          const collapsed = Boolean(collapsedTurns[turn.turnNumber]);
          const turnStart = turn.startedAtMs;
          const turnSpan =
            turnStart !== null && turn.completedAtMs !== null
              ? Math.max(100, turn.completedAtMs - turnStart)
              : 1000;
          const turnTools = turn.modelSteps.reduce((s, m) => s + m.toolCalls.length, 0);
          const turnToolsDelta = turn.modelSteps.reduce((s, m) => s + m.toolsDeltaTotal, 0);

          const renderedSteps = turn.modelSteps
            .map((ms) => renderModelStep(ms, turnStart, turnSpan))
            .filter(Boolean);
          if ((query || category !== "all" || onlyAnomalies) && renderedSteps.length === 0) {
            return null;
          }

          return (
            <div key={turn.turnNumber} className="turn-block">
              <div className="turn-header" onClick={() => toggleTurn(turn.turnNumber)}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <span style={{ color: "var(--muted-foreground)", fontSize: 12 }}>
                    {collapsed ? "▸" : "▾"}
                  </span>
                  <span className="pt-tag">Turn {turn.turnNumber}</span>
                  <span className="turn-title" title={turn.promptPreview}>
                    {turn.promptTitle}
                  </span>
                </div>
                <div className="turn-stats">
                  <span>{turnTools} 工具</span>
                  <span>工具Δ +{fmtTok(turnToolsDelta)}</span>
                  <span>
                    {fmtMs(
                      turn.startedAtMs !== null && turn.completedAtMs !== null
                        ? turn.completedAtMs - turn.startedAtMs
                        : null,
                    )}
                  </span>
                </div>
              </div>
              {!collapsed && renderedSteps}
            </div>
          );
        })}
      </div>
    </section>
  );
};
