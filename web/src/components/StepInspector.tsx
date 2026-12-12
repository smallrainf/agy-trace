import React, { useEffect, useState } from "react";
import type { InspectorSelection, StepDetailData } from "../types";

interface Props {
  selection: InspectorSelection;
  canSendMessage: boolean;
  canUpdateContext: boolean;
  loadDetail: (
    conversationId: string,
    stepIndex: number,
    callIndex: number | null,
  ) => Promise<StepDetailData | null>;
  onOpenFile: (filePath: string) => void;
  onSendToAgent: (prompt: string) => void;
  onAttachContext: (label: string, text: string) => void;
  onClose: () => void;
}

function fmtBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export const StepInspector: React.FC<Props> = ({
  selection,
  canSendMessage,
  canUpdateContext,
  loadDetail,
  onOpenFile,
  onSendToAgent,
  onAttachContext,
  onClose,
}) => {
  const [detail, setDetail] = useState<StepDetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [payloadTab, setPayloadTab] = useState<"context" | "disk" | "args">("context");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setPayloadTab("context");
    loadDetail(selection.conversationId, selection.stepIndex, selection.callIndex)
      .then((res) => {
        if (!cancelled) {
          setDetail(res);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selection.conversationId, selection.stepIndex, selection.callIndex, loadDetail]);

  const tc = selection.toolNode;
  const ms = selection.modelNode;
  const filePath = detail?.filePath || tc?.filePath || "";

  const buildDiagnosisPrompt = () => {
    if (tc) {
      return `请分析会话 \`${selection.conversationId}\` 中 Step #${tc.parentStepIndex} 的工具调用 \`${tc.toolName}\`（目标：${tc.filePath || tc.label}），该调用归因引入了 +${tc.attributedTokens.toLocaleString()} tokens（后续留存 ${tc.retainedTurns} 轮，累计拖累 ${tc.amplifiedTokens.toLocaleString()} tokens）。请给出具体的工具调用或规则优化建议，避免再次触发大 Token 消耗。`;
    }
    return `请分析会话 \`${selection.conversationId}\` 中 Step #${selection.stepIndex} 的上下文暴涨/缓存变化原因，并给出优化建议。`;
  };

  return (
    <aside className="pt-card inspector-card">
      <div className="pt-card-head">
        <h2 style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {tc ? `${tc.toolName} · Step #${tc.parentStepIndex}` : `Model Step #${selection.stepIndex}`}
        </h2>
        <button
          type="button"
          className="agy-btn agy-btn-ghost"
          style={{ width: 28, padding: 0 }}
          aria-label="关闭检视面板"
          onClick={onClose}
        >
          ✕
        </button>
      </div>

      <div className="inspector-body">
        {tc && (
          <div className="inspector-metrics">
            <div className="inspector-metric-box">
              <span className="pt-muted" style={{ fontSize: "var(--fs-mini)" }}>
                归因增量 (ΔC)
              </span>
              <span className="inspector-metric-val" style={{ color: "var(--pt-primary-text)" }}>
                +{tc.attributedTokens.toLocaleString()}
              </span>
              <span className="pt-metric-sub">
                {tc.attributionMethod === "exact_serial"
                  ? "串行精确值"
                  : tc.attributionMethod === "conservative_parallel"
                    ? `并行守恒分摊 (${Math.round(tc.attributionShare * 100)}%)`
                    : tc.attributionMethod}
              </span>
            </div>

            <div className="inspector-metric-box">
              <span className="pt-muted" style={{ fontSize: "var(--fs-mini)" }}>
                累计留存拖累
              </span>
              <span className="inspector-metric-val" style={{ color: "var(--pt-warning-text)" }}>
                {tc.amplifiedTokens.toLocaleString()}
              </span>
              <span className="pt-metric-sub">后续存活 {tc.retainedTurns} 轮</span>
            </div>

            <div className="inspector-metric-box">
              <span className="pt-muted" style={{ fontSize: "var(--fs-mini)" }}>
                入上下文 / 磁盘
              </span>
              <span className="inspector-metric-val" style={{ fontSize: 15 }}>
                {fmtBytes(tc.contextBytes)} / {fmtBytes(tc.diskBytes)}
              </span>
              <span className="pt-metric-sub">
                {tc.truncated ? "已触发系统截断保护" : "全量进入上下文"}
              </span>
            </div>

            <div className="inspector-metric-box">
              <span className="pt-muted" style={{ fontSize: "var(--fs-mini)" }}>
                执行耗时
              </span>
              <span className="inspector-metric-val" style={{ fontSize: 15 }}>
                {tc.durationMs !== null ? `${Math.round(tc.durationMs)} ms` : "—"}
              </span>
              <span className="pt-metric-sub">状态: {tc.status}</span>
            </div>
          </div>
        )}

        {!tc && ms && (
          <div className="inspector-metrics">
            <div className="inspector-metric-box">
              <span className="pt-muted" style={{ fontSize: "var(--fs-mini)" }}>
                上下文窗口
              </span>
              <span className="inspector-metric-val">{ms.contextTokens.toLocaleString()}</span>
              <span className="pt-metric-sub">
                缓存 {ms.cacheReadTokens.toLocaleString()} ({Math.round(ms.cacheHitRatio * 100)}%)
              </span>
            </div>
            <div className="inspector-metric-box">
              <span className="pt-muted" style={{ fontSize: "var(--fs-mini)" }}>
                模型输出
              </span>
              <span className="inspector-metric-val">{ms.outputTokens.toLocaleString()}</span>
              <span className="pt-metric-sub">
                {ms.thinkingTokens > 0
                  ? `Think ${ms.thinkingTokens} / Resp ${ms.responseTokens}`
                  : ms.model}
              </span>
            </div>
          </div>
        )}

        {((tc?.anomalies.length || 0) > 0 || (ms?.anomalies.length || 0) > 0) && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {(tc ? tc.anomalies : ms?.anomalies || []).map((a, i) => {
              const tone =
                a.type === "COMPACTION_CLIFF"
                  ? "purple"
                  : a.cause === "server_routing_miss" || a.type === "DUPLICATE_READ"
                    ? "warning"
                    : "danger";
              return (
                <div key={i} className="inspector-alert" data-tone={tone}>
                  <b>{a.label}</b>: {a.detail}
                </div>
              );
            })}
          </div>
        )}

        {/* Action buttons */}
        {(filePath || canSendMessage || canUpdateContext) && (
          <div className="pt-toolbar">
            {filePath && (
              <button
                type="button"
                className="agy-btn agy-btn-sm agy-btn-primary"
                onClick={() => onOpenFile(filePath)}
              >
                打开源文件
              </button>
            )}
            {canSendMessage && (
              <button
                type="button"
                className="agy-btn agy-btn-sm"
                onClick={() => onSendToAgent(buildDiagnosisPrompt())}
              >
                让 Agent 诊断此步
              </button>
            )}
            {canUpdateContext && (
              <button
                type="button"
                className="agy-btn agy-btn-sm"
                onClick={() =>
                  onAttachContext(`Trace Step #${selection.stepIndex}`, buildDiagnosisPrompt())
                }
              >
                附加到下条消息
              </button>
            )}
          </div>
        )}

        {loading && (
          <div className="pt-muted">正在按需加载步骤详情…</div>
        )}

        {!loading && detail?.kind === "tool_call" && (
          <>
            <nav className="pt-tabs pt-tabs-sm" aria-label="步骤详情内容">
              <button
                type="button"
                className={`pt-tab ${payloadTab === "context" ? "active" : ""}`}
                onClick={() => setPayloadTab("context")}
              >
                入上下文 ({fmtBytes(detail.contextOutputTotalChars || 0)})
              </button>
              {detail.truncated && (
                <button
                  type="button"
                  className={`pt-tab ${payloadTab === "disk" ? "active" : ""}`}
                  onClick={() => setPayloadTab("disk")}
                >
                  磁盘全量 ({fmtBytes(detail.diskOutputTotalBytes || 0)})
                </button>
              )}
              <button
                type="button"
                className={`pt-tab ${payloadTab === "args" ? "active" : ""}`}
                onClick={() => setPayloadTab("args")}
              >
                入参 JSON
              </button>
            </nav>

            {payloadTab === "args" && (
              <pre className="code-box">{JSON.stringify(detail.args || {}, null, 2)}</pre>
            )}
            {payloadTab === "context" && (
              <pre className="code-box">{detail.contextOutput || "(empty)"}</pre>
            )}
            {payloadTab === "disk" && (
              <pre className="code-box">{detail.diskOutput || "(same as context)"}</pre>
            )}
          </>
        )}

        {!loading && detail?.kind === "model_step" && (
          <>
            {detail.thinking && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div className="pt-muted">Thinking 推理摘要</div>
                <pre className="code-box">{detail.thinking}</pre>
              </div>
            )}
            {detail.content && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div className="pt-muted">模型回复文本</div>
                <pre className="code-box">{detail.content}</pre>
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
};
