import React, { useState } from "react";
import type { TraceData } from "../types";

interface Props {
  trace: TraceData;
  defaultTab?: string;
  onJumpToStep: (stepIndex: number, callIndex: number) => void;
}

type RankTab = "delta" | "amplified" | "byTool" | "byTarget";

function fmtTok(n: number): string {
  return Number(n || 0).toLocaleString();
}

function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export const CulpritRankings: React.FC<Props> = ({
  trace,
  defaultTab = "delta",
  onJumpToStep,
}) => {
  const [tab, setTab] = useState<RankTab>(
    (["delta", "amplified", "byTool", "byTarget"].includes(defaultTab)
      ? defaultTab
      : "delta") as RankTab,
  );

  return (
    <section className="pt-card">
      <div className="pt-card-head">
        <h2>Top Token 吞吐元凶榜</h2>
        <nav className="pt-tabs pt-tabs-sm" aria-label="排序维度">
          {(
            [
              ["delta", "单步增量"],
              ["amplified", "累计留存拖累"],
              ["byTool", "按工具聚合"],
              ["byTarget", "按文件/命令聚合"],
            ] as Array<[RankTab, string]>
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`pt-tab ${tab === id ? "active" : ""}`}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </nav>
      </div>

      <div className="pt-table-wrap">
        {(tab === "delta" || tab === "amplified") && (
          <table className="pt-table">
            <thead>
              <tr>
                <th>#</th>
                <th>Step</th>
                <th>工具与目标</th>
                <th style={{ textAlign: "right" }}>单步归因 Δ</th>
                <th style={{ textAlign: "right" }}>存活轮数</th>
                <th style={{ textAlign: "right" }}>累计拖累</th>
                <th style={{ textAlign: "right" }}>耗时</th>
              </tr>
            </thead>
            <tbody>
              {(tab === "delta" ? trace.rankings.delta : trace.rankings.amplified).map(
                (row, i) => (
                  <tr
                    key={row.id}
                    onClick={() => onJumpToStep(row.stepIndex, row.callIndex)}
                  >
                    <td style={{ color: "var(--muted-foreground)" }}>{i + 1}</td>
                    <td style={{ fontFamily: "var(--font-mono-stack)" }}>#{row.stepIndex}</td>
                    <td>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                        <span className={`cat-badge cat-${row.category}`}>{row.category}</span>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                          <span style={{ fontWeight: "var(--agy-fw-medium)" }}>{row.toolName}</span>
                          <span style={{ color: "var(--muted-foreground)" }}> · {row.label}</span>
                        </span>
                        {row.truncated && <span className="pt-tag">截断</span>}
                        {row.anomalyTypes.includes("CONTEXT_BOMB") && (
                          <span className="pt-tag" data-tone="danger">
                            暴涨
                          </span>
                        )}
                      </div>
                    </td>
                    <td
                      className="num-cell"
                      style={{
                        fontWeight: 600,
                        color:
                          row.attributedTokens >= 8000
                            ? "var(--pt-error-text)"
                            : "var(--pt-primary-text)",
                      }}
                    >
                      +{fmtTok(row.attributedTokens)}
                    </td>
                    <td className="num-cell">{row.retainedTurns}</td>
                    <td
                      className="num-cell"
                      style={{
                        fontWeight: tab === "amplified" ? 600 : 400,
                        color: tab === "amplified" ? "var(--foreground)" : undefined,
                      }}
                    >
                      {fmtTok(row.amplifiedTokens)}
                    </td>
                    <td className="num-cell">{fmtMs(row.durationMs)}</td>
                  </tr>
                ),
              )}
            </tbody>
          </table>
        )}

        {tab === "byTool" && (
          <table className="pt-table">
            <thead>
              <tr>
                <th>工具名</th>
                <th style={{ textAlign: "right" }}>调用次数</th>
                <th style={{ textAlign: "right" }}>归因增量合计</th>
                <th style={{ textAlign: "right" }}>累计留存拖累</th>
                <th style={{ textAlign: "right" }}>单次峰值</th>
                <th style={{ textAlign: "right" }}>累计耗时</th>
              </tr>
            </thead>
            <tbody>
              {trace.rankings.byTool.map((row) => (
                <tr
                  key={row.key}
                  onClick={() => onJumpToStep(row.sampleStepIndex, row.sampleCallIndex)}
                >
                  <td>
                    <span className={`cat-badge cat-${row.category}`} style={{ marginRight: 8 }}>
                      {row.category}
                    </span>
                    <span style={{ fontWeight: "var(--agy-fw-medium)" }}>{row.key}</span>
                  </td>
                  <td className="num-cell">{row.calls}</td>
                  <td className="num-cell" style={{ fontWeight: 600, color: "var(--foreground)" }}>
                    +{fmtTok(row.attributedTokens)}
                  </td>
                  <td className="num-cell">{fmtTok(row.amplifiedTokens)}</td>
                  <td className="num-cell">{fmtTok(row.maxSingleTokens || 0)}</td>
                  <td className="num-cell">{fmtMs(row.totalDurationMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {tab === "byTarget" && (
          <table className="pt-table">
            <thead>
              <tr>
                <th>文件 / 命令 / 查询目标</th>
                <th style={{ textAlign: "right" }}>次数</th>
                <th style={{ textAlign: "right" }}>归因增量合计</th>
                <th style={{ textAlign: "right" }}>累计留存拖累</th>
              </tr>
            </thead>
            <tbody>
              {trace.rankings.byTarget.map((row) => (
                <tr
                  key={row.key}
                  onClick={() => onJumpToStep(row.sampleStepIndex, row.sampleCallIndex)}
                >
                  <td style={{ wordBreak: "break-all" }}>
                    <span className={`cat-badge cat-${row.category}`} style={{ marginRight: 8 }}>
                      {row.category}
                    </span>
                    {row.label || row.key}
                  </td>
                  <td className="num-cell">{row.calls}</td>
                  <td className="num-cell" style={{ fontWeight: 600, color: "var(--foreground)" }}>
                    +{fmtTok(row.attributedTokens)}
                  </td>
                  <td className="num-cell">{fmtTok(row.amplifiedTokens)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
};
