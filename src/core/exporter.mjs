import { getHomeDir } from "./paths.mjs";

const SECRET_PATTERNS = [
  // PEM private key blocks
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  // Bearer / Authorization headers
  [/(Authorization\s*[:=]\s*["']?(?:Bearer|Basic|Token)\s+)[^\s"'\r\n]+/gi, "$1[REDACTED_SECRET]"],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/g, "$1[REDACTED_SECRET]"],
  // Cookie headers
  [/(Cookie\s*[:=]\s*)[^\r\n]+/gi, "$1[REDACTED_COOKIE]"],
  // Well-known API key prefixes (OpenAI, Google, GitHub, Anthropic, Slack, AWS)
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED_API_KEY]"],
  // Generic env/json secret assignments
  [/((?:api[_-]?key|secret|token|password|passwd|csrf[_-]?token)\s*["']?\s*[:=]\s*["']?)([^\s"',}\r\n]{8,})/gi, "$1[REDACTED_SECRET]"],
];

export function redactText(text = "", options = {}) {
  if (!text || typeof text !== "string") return "";
  let out = text;

  const home = (options.homeDir || getHomeDir()).replace(/\\/g, "/");
  if (home && home.length > 3) {
    const escapedFwd = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const escapedBack = home.replace(/\//g, "\\\\").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(escapedFwd, "gi"), "<HOME>");
    out = out.replace(new RegExp(escapedBack, "gi"), "<HOME>");
  }

  // Generic Windows/macOS/Linux user home path anonymization
  out = out.replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`]+/gi, "<HOME>");
  out = out.replace(/\/Users\/[^/\s"'`]+/g, "<HOME>");
  out = out.replace(/\/home\/[^/\s"'`]+/g, "<HOME>");

  if (options.workspaceDir) {
    const ws = options.workspaceDir.replace(/\\/g, "/");
    const escaped = ws.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(escaped, "gi"), "<WORKSPACE>");
  }

  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function fmtPct(ratio) {
  return `${Math.round((Number(ratio) || 0) * 100)}%`;
}

function fmtMs(ms) {
  if (!Number.isFinite(ms) || ms === null) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function generateMarkdownReport(trace, options = {}) {
  if (!trace) return "# Trace Not Found";
  const redact = options.redact !== false;
  const minimal = Boolean(options.minimal);
  const clean = (s) => (redact ? redactText(String(s || ""), options) : String(s || ""));
  const s = trace.summary;

  const lines = [
    `# Agy Trace 复盘报告: ${clean(s.title)}`,
    "",
    `- **会话 ID**: \`${s.conversationId}\` (${s.source}${s.dbAvailable ? " · SQLite+JSONL" : " · JSONL"})`,
    `- **主模型**: \`${s.primaryModel}\` | **更新时间**: ${s.updatedAtIso}`,
    `- **总消耗（主会话）**: **${fmtNum(s.mainTotalTokens)}** tokens（Input: ${fmtNum(s.totalInputTokens)} · Cache Read: ${fmtNum(s.totalCacheReadTokens)} · Output: ${fmtNum(s.totalOutputTokens)}）`,
    `- **缓存命中率**: **${fmtPct(s.overallCacheHitRatio)}** | **峰值上下文**: **${fmtNum(s.peakContextTokens)}** | **压缩次数**: ${s.compactionCount}`,
  ];

  if (s.subagentCount > 0) {
    lines.push(
      `- **子智能体 / Swarm**: ${s.subagentCount} 个子会话，合计 **${fmtNum(s.subagentTotalTokens)}** tokens（含子智能体总计 **${fmtNum(s.inclusiveTotalTokens)}** tokens）`,
    );
  }

  lines.push(
    `- **异常统计**: 💣单次暴涨 ${s.anomalyBreakdown.contextBombs} · ❄️缓存雪崩 ${s.anomalyBreakdown.cacheMissSpikes} · ♻️重复读取 ${s.anomalyBreakdown.duplicateReads} · 📉压缩断崖 ${s.anomalyBreakdown.compactions}`,
    "",
    "## 1. Top 10 单次 Token 吞吐元凶",
    "",
    "| # | Step | 工具 | 目标 | 归因增量 (tok) | 留存轮数 | 累计拖累 (tok) | 耗时 | 方式 |",
    "| :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: | :--- |",
  );

  for (let i = 0; i < Math.min(10, trace.rankings.delta.length); i++) {
    const r = trace.rankings.delta[i];
    const target = minimal ? r.category : clean(r.label).replace(/\|/g, "\\|");
    lines.push(
      `| ${i + 1} | #${r.stepIndex} | \`${r.toolName}\` | ${target} | **+${fmtNum(r.attributedTokens)}** | ${r.retainedTurns} | ${fmtNum(r.amplifiedTokens)} | ${fmtMs(r.durationMs)} | ${r.attributionMethod} |`,
    );
  }

  lines.push(
    "",
    "## 2. 按工具类别聚合",
    "",
    "| 工具名 | 调用次数 | 归因增量合计 | 累计留存拖累 | 单次峰值 | 累计耗时 |",
    "| :--- | ---: | ---: | ---: | ---: | ---: |",
  );

  for (const t of trace.rankings.byTool.slice(0, 10)) {
    lines.push(
      `| \`${t.key}\` | ${t.calls} | ${fmtNum(t.attributedTokens)} | ${fmtNum(t.amplifiedTokens)} | ${fmtNum(t.maxSingleTokens)} | ${fmtMs(t.totalDurationMs)} |`,
    );
  }

  if (trace.anomalies.length > 0) {
    lines.push("", "## 3. 异常诊断明细", "");
    for (const a of trace.anomalies.slice(0, 25)) {
      const tag = a.causeLabel ? `${a.type} · ${a.causeLabel}` : a.type;
      lines.push(`- **[${tag}] Step #${a.stepIndex} (Turn ${a.turnNumber})**: ${clean(a.detail)}`);
    }
  }

  if (!minimal && trace.subagents.length > 0) {
    lines.push("", "## 4. 关联子智能体消耗", "");
    for (const sub of trace.subagents) {
      lines.push(
        `- \`${sub.conversationId}\` (${clean(sub.title)}): **${fmtNum(sub.totalTokens)}** tokens, 峰值上下文 ${fmtNum(sub.peakContextTokens)}, ${sub.toolCallCount} 次工具调用`,
      );
    }
  }

  return lines.join("\n");
}
