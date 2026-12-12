import React, { useState } from "react";
import type { TimelinePoint } from "../types";

interface Props {
  timeline: TimelinePoint[];
  selectedStepIndex: number | null;
  onSelectStep: (stepIndex: number) => void;
}

function fmtK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export const WatermarkChart: React.FC<Props> = ({
  timeline,
  selectedStepIndex,
  onSelectStep,
}) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (!timeline.length) {
    return (
      <section className="pt-card">
        <div className="pt-card-head">
          <h2>上下文水位趋势</h2>
        </div>
        <div style={{ padding: "18px 16px", color: "var(--muted-foreground)", fontSize: "var(--fs-meta)" }}>
          暂无模型步骤数据
        </div>
      </section>
    );
  }

  const W = 760;
  const H = 136;
  const padL = 46;
  const padR = 14;
  const padT = 14;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxCtx = Math.max(1000, ...timeline.map((p) => p.contextTokens));
  const xOf = (i: number) =>
    timeline.length === 1
      ? padL + plotW / 2
      : padL + (i / (timeline.length - 1)) * plotW;
  const yOf = (val: number) => padT + plotH - (val / maxCtx) * plotH;

  const cachePoints = timeline.map((p, i) => `${xOf(i)},${yOf(p.cacheReadTokens)}`).join(" ");
  const totalPoints = timeline.map((p, i) => `${xOf(i)},${yOf(p.contextTokens)}`).join(" ");
  const baseRight = `${xOf(timeline.length - 1)},${padT + plotH}`;
  const baseLeft = `${xOf(0)},${padT + plotH}`;

  const cacheArea = `${baseLeft} ${cachePoints} ${baseRight}`;
  const revCachePoints = [...timeline]
    .reverse()
    .map((p, ri) => {
      const i = timeline.length - 1 - ri;
      return `${xOf(i)},${yOf(p.cacheReadTokens)}`;
    })
    .join(" ");
  const inputBand = `${totalPoints} ${revCachePoints}`;

  const hovered = hoverIdx !== null ? timeline[hoverIdx] : null;
  const ticks = [0, 0.5, 1];

  return (
    <section className="pt-card">
      <div className="pt-card-head">
        <div className="pt-card-title">
          <h2>上下文水位趋势</h2>
          <div className="chart-legend">
            <span className="chart-legend-item">
              <span className="chart-swatch" style={{ background: "var(--primary)" }} />
              缓存复用
            </span>
            <span className="chart-legend-item">
              <span className="chart-swatch" style={{ background: "var(--warning)" }} />
              新增输入
            </span>
            <span className="chart-legend-item">
              <span className="chart-swatch" style={{ background: "var(--error)" }} />
              暴涨 / 掉缓存
            </span>
          </div>
        </div>
        <span className="pt-muted tabular-nums">
          点击节点定位到瀑布流 · 峰值 {fmtK(maxCtx)}
        </span>
      </div>

      <div className="chart-wrap">
        {hovered && (
          <div className="chart-tooltip tabular-nums">
            <div style={{ fontWeight: 600, marginBottom: 3 }}>
              Step #{hovered.stepIndex} (Turn {hovered.turnNumber}) · {hovered.model}
            </div>
            <div>
              上下文总计: <b>{hovered.contextTokens.toLocaleString()}</b>（缓存{" "}
              {hovered.cacheReadTokens.toLocaleString()} · {Math.round(hovered.cacheHitRatio * 100)}%）
            </div>
            <div style={{ color: "var(--muted-foreground)" }}>
              未命中输入 {hovered.inputTokens.toLocaleString()} · 工具增量{" "}
              <b style={{ color: "var(--foreground)" }}>+{hovered.toolsDeltaTotal.toLocaleString()}</b>
            </div>
          </div>
        )}

        <svg
          className="chart-svg"
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          onMouseLeave={() => setHoverIdx(null)}
        >
          {/* Horizontal grid lines */}
          {ticks.map((t) => {
            const y = padT + plotH * (1 - t);
            return (
              <g key={t}>
                <line
                  x1={padL}
                  y1={y}
                  x2={W - padR}
                  y2={y}
                  stroke="var(--border)"
                  strokeDasharray={t === 0 ? undefined : "3 3"}
                />
                <text
                  x={padL - 8}
                  y={y + 4}
                  textAnchor="end"
                  fontSize="11"
                  fill="var(--muted-foreground)"
                >
                  {fmtK(Math.round(maxCtx * t))}
                </text>
              </g>
            );
          })}

          {/* Stacked Areas */}
          <polygon points={cacheArea} fill="var(--primary)" fillOpacity="0.16" />
          <polygon points={inputBand} fill="var(--warning)" fillOpacity="0.24" />
          <polyline
            points={totalPoints}
            fill="none"
            stroke="var(--warning)"
            strokeWidth="1.8"
          />
          <polyline
            points={cachePoints}
            fill="none"
            stroke="var(--primary)"
            strokeWidth="1.6"
          />

          {/* Compaction markers & interactive hit zones */}
          {timeline.map((p, i) => {
            const cx = xOf(i);
            const cy = yOf(p.contextTokens);
            const isSel = selectedStepIndex === p.stepIndex;
            const isHov = hoverIdx === i;
            const hitW =
              timeline.length > 1 ? Math.max(8, plotW / timeline.length) : plotW;

            return (
              <g key={p.stepIndex}>
                {p.isCompaction && (
                  <line
                    x1={cx}
                    y1={padT}
                    x2={cx}
                    y2={padT + plotH}
                    stroke="var(--purple)"
                    strokeWidth="1.5"
                    strokeDasharray="4 2"
                  />
                )}
                {(isHov || isSel) && (
                  <line
                    x1={cx}
                    y1={padT}
                    x2={cx}
                    y2={padT + plotH}
                    stroke="var(--muted-foreground)"
                    strokeOpacity="0.45"
                    strokeWidth="1"
                  />
                )}
                {(p.hasBomb || p.hasCacheMiss || isSel || isHov) && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={p.hasBomb || p.hasCacheMiss ? 4.5 : 3.8}
                    fill={
                      p.hasCacheMiss || p.hasBomb
                        ? "var(--error)"
                        : isSel
                          ? "var(--primary)"
                          : "var(--foreground)"
                    }
                    stroke="var(--card)"
                    strokeWidth="1.5"
                  />
                )}
                <rect
                  x={cx - hitW / 2}
                  y={padT}
                  width={hitW}
                  height={plotH}
                  fill="transparent"
                  style={{ cursor: "pointer" }}
                  onMouseEnter={() => setHoverIdx(i)}
                  onClick={() => onSelectStep(p.stepIndex)}
                />
              </g>
            );
          })}

          {/* X-axis step indices */}
          {timeline.length > 0 && (
            <>
              <text x={padL} y={H - 5} fontSize="11" fill="var(--muted-foreground)">
                Step #{timeline[0].stepIndex}
              </text>
              {timeline.length > 2 && (
                <text
                  x={padL + plotW / 2}
                  y={H - 5}
                  textAnchor="middle"
                  fontSize="11"
                  fill="var(--muted-foreground)"
                >
                  Step #{timeline[Math.floor(timeline.length / 2)].stepIndex}
                </text>
              )}
              <text
                x={W - padR}
                y={H - 5}
                textAnchor="end"
                fontSize="11"
                fill="var(--muted-foreground)"
              >
                Step #{timeline[timeline.length - 1].stepIndex}
              </text>
            </>
          )}
        </svg>
      </div>
    </section>
  );
};
