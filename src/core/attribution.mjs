import { DEFAULT_SETTINGS, estimateTextTokens, mergeSettings } from "./constants.mjs";
import { parseRawConversation } from "./trace-parser.mjs";

/**
 * Largest-remainder rounding so integer shares sum EXACTLY to targetTotal.
 */
export function distributeConservative(targetTotal, weights) {
  const total = Math.max(0, Math.round(Number(targetTotal) || 0));
  const n = weights.length;
  if (n === 0) return [];
  if (total === 0) return new Array(n).fill(0);

  const safeWeights = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 1));
  const sumW = safeWeights.reduce((a, b) => a + b, 0);
  if (sumW <= 0) {
    const even = Math.floor(total / n);
    const out = new Array(n).fill(even);
    for (let i = 0; i < total - even * n; i++) out[i]++;
    return out;
  }

  const exact = safeWeights.map((w) => (total * w) / sumW);
  const floors = exact.map((v) => Math.floor(v));
  let remainder = total - floors.reduce((a, b) => a + b, 0);
  const order = exact
    .map((v, idx) => ({ idx, frac: v - floors[idx], weight: safeWeights[idx] }))
    .sort((a, b) => b.frac - a.frac || b.weight - a.weight || a.idx - b.idx);

  for (let i = 0; i < remainder && i < order.length; i++) {
    floors[order[i].idx]++;
  }
  return floors;
}

function lineRangeOverlapRatio(aStart, aEnd, bStart, bEnd) {
  // If both omit ranges (full file reads), treat as 100% overlap
  if (aStart === null && aEnd === null && bStart === null && bEnd === null) return 1;
  const s1 = aStart ?? 1;
  const e1 = aEnd ?? s1 + 800;
  const s2 = bStart ?? 1;
  const e2 = bEnd ?? s2 + 800;
  const overlap = Math.max(0, Math.min(e1, e2) - Math.max(s1, s2) + 1);
  const minLen = Math.max(1, Math.min(e1 - s1 + 1, e2 - s2 + 1));
  return overlap / minLen;
}

function formatGapShort(gapMs) {
  if (gapMs === null || !Number.isFinite(gapMs)) return "";
  const sec = Math.max(0, gapMs / 1000);
  if (sec < 60) return `${sec.toFixed(1)}s`;
  return `${Math.round(sec)}s`;
}

function classifyCacheMissCause({
  prev,
  cur,
  next,
  nextIsCompaction,
  gapMs,
  curTurnMediaCount,
}) {
  const prevHitPct = Math.round(prev.cacheHitRatio * 100);
  const curHitPct = Math.round(cur.cacheHitRatio * 100);
  const uncachedFmt = cur.inputTokens.toLocaleString();
  const gapText = formatGapShort(gapMs);
  const gapClause = gapText ? `（间隔 ${gapText}）` : "";

  const planTool = prev.toolCalls.find(
    (tc) => tc.toolName === "enter_plan_mode" || tc.toolName === "exit_plan_mode",
  );
  const prevToolMediaCount = prev.toolCalls.reduce((s, tc) => s + (tc.mediaCount || 0), 0);
  const isNewTurn = cur.turnNumber !== prev.turnNumber;

  // 1. Model switch (e.g. manual model change or Plan Mode switching model)
  if (prev.model && cur.model && prev.model !== cur.model) {
    const planNote = planTool ? `（伴随 ${planTool.toolName}）` : "";
    return {
      cause: "model_switch",
      causeLabel: "切换模型",
      severity: "high",
      label: `切换模型 (+${uncachedFmt} uncached)`,
      detail: `模型由 ${prev.model} 切换为 ${cur.model}${planNote}，触发缓存前缀重建；命中从 ${prevHitPct}% 降至 ${curHitPct}%，新增未命中输入 ${uncachedFmt} tokens`,
    };
  }

  // 2. Plan mode switch without changing model
  if (planTool) {
    return {
      cause: "plan_mode_switch",
      causeLabel: "模式切换",
      severity: "high",
      label: `模式切换 (+${uncachedFmt} uncached)`,
      detail: `前一步触发 ${planTool.toolName} 导致系统提示或工具声明变化，缓存命中从 ${prevHitPct}% 骤降至 ${curHitPct}%，新增未命中输入 ${uncachedFmt} tokens`,
    };
  }

  // 3. Image / media injection (via tool output or new turn user upload)
  if (prevToolMediaCount > 0 || (isNewTurn && curTurnMediaCount > 0)) {
    const mediaSrc =
      prevToolMediaCount > 0
        ? `前一步工具加载了 ${prevToolMediaCount} 项媒体/图片`
        : `本轮用户输入附带了 ${curTurnMediaCount} 张图片`;
    return {
      cause: "media_injection",
      causeLabel: "图片触发",
      severity: "high",
      label: `图片掉缓存 (+${uncachedFmt} uncached)`,
      detail: `${mediaSrc}${gapClause}，触发多模态前缀变化或缓存失效；命中从 ${prevHitPct}% 骤降至 ${curHitPct}%，新增未命中输入 ${uncachedFmt} tokens`,
    };
  }

  // 4. Suspected server-side implicit cache routing / replica miss:
  //    Same model, no mode switch, no media, short gap, literally 0 cache hit (not even static system prompt),
  //    and next step recovers high cache hit (or tail step within same turn & <=30s gap).
  const nextRecovered =
    Boolean(next) &&
    !nextIsCompaction &&
    next.cacheHitRatio >= 0.6 &&
    next.cacheReadTokens >= Math.min(cur.contextTokens * 0.5, 10000);
  const shortEnoughForRouting =
    gapMs === null || (nextRecovered ? gapMs <= 60000 : gapMs <= 30000 && !isNewTurn);

  if (cur.cacheReadTokens === 0 && shortEnoughForRouting && (nextRecovered || !next)) {
    const recoverNote = nextRecovered
      ? `，下一步即恢复至 ${Math.round(next.cacheHitRatio * 100)}%`
      : "";
    return {
      cause: "server_routing_miss",
      causeLabel: "路由未命中",
      severity: "medium",
      label: `路由未命中 (+${uncachedFmt} uncached)`,
      detail: `同模型短间隔${gapClause}且无图片/模式变更，连静态前缀也归零（${prevHitPct}% → 0%）${recoverNote}；高度疑似服务端隐式缓存路由漂移/冷副本未命中（非客户端操作所致），新增未命中输入 ${uncachedFmt} tokens`,
    };
  }

  // 5. Fallback: prefix mutation or cache expiration
  const ttlHint = gapMs !== null && gapMs > 60000 ? `（间隔 ${gapText}，可能涉及缓存过期或前缀变化）` : gapClause;
  return {
    cause: "prefix_mutation",
    causeLabel: "前缀变更",
    severity: "high",
    label: `缓存雪崩 (+${uncachedFmt} uncached)`,
    detail: `短间隔内缓存命中从 ${prevHitPct}% 骤降至 ${curHitPct}%${ttlHint}，新增未命中输入 ${uncachedFmt} tokens`,
  };
}

/**
 * Runs conservative delta attribution, retained/amplified context calculation,
 * 4 anomaly detectors, culprit rankings, and recursive subagent linking.
 */
export function analyzeConversationTrace(conversationId, options = {}) {
  const settings = mergeSettings(DEFAULT_SETTINGS, options.settings);
  const maxDepth = Math.max(0, Math.min(8, Number(options.maxDepth ?? settings.ui.maxSubagentDepth)));
  const visited = options._visited || new Set();
  const depth = options._depth || 0;

  if (visited.has(conversationId)) return null;
  visited.add(conversationId);

  const raw = parseRawConversation(conversationId, options);
  if (!raw) return null;

  const th = settings.thresholds;
  const modelSteps = raw.modelSteps;
  const dbCheckpointIndices = new Set(raw.checkpointSteps.map((c) => c.stepIndex));
  const turnMediaByNumber = new Map(raw.turns.map((t) => [t.turnNumber, t.mediaCount || 0]));

  const timeline = [];
  const anomalies = [];
  const allTools = [];
  const compactionIndices = []; // indices into modelSteps where compaction happened right BEFORE that modelStep

  // Step 1: Identify compaction boundaries and compute exact context deltas
  for (let k = 0; k < modelSteps.length; k++) {
    const cur = modelSteps[k];
    const prev = k > 0 ? modelSteps[k - 1] : null;
    const prevCtx = prev ? prev.contextTokens : 0;
    const curCtx = cur.contextTokens;

    let isCompaction = false;
    if (prev && prevCtx > 0) {
      const hasDbCheckpoint = [...dbCheckpointIndices].some(
        (cpIdx) => cpIdx > prev.stepIndex && cpIdx < cur.stepIndex,
      );
      const dropRatio = (prevCtx - curCtx) / prevCtx;
      if (hasDbCheckpoint || dropRatio >= th.compactionDropRatio) {
        isCompaction = true;
        compactionIndices.push(k);
        const freedTokens = Math.max(0, prevCtx - curCtx);
        const anomaly = {
          type: "COMPACTION_CLIFF",
          severity: "info",
          stepIndex: cur.stepIndex,
          turnNumber: cur.turnNumber,
          label: `上下文压缩 (-${freedTokens.toLocaleString()} tok)`,
          tokens: freedTokens,
          detail: hasDbCheckpoint
            ? `检测到 checkpoint 压缩：${prevCtx.toLocaleString()} → ${curCtx.toLocaleString()} tokens`
            : `上下文断崖回落 ${Math.round(dropRatio * 100)}%：${prevCtx.toLocaleString()} → ${curCtx.toLocaleString()} tokens`,
        };
        cur.anomalies.push(anomaly);
        anomalies.push(anomaly);
      }
    }

    const next = k + 1 < modelSteps.length ? modelSteps[k + 1] : null;
    const nextHasDbCp =
      next !== null &&
      [...dbCheckpointIndices].some((cpIdx) => cpIdx > cur.stepIndex && cpIdx < next.stepIndex);
    const nextIsCompaction =
      next !== null &&
      (nextHasDbCp ||
        (cur.contextTokens > 0 &&
          (cur.contextTokens - next.contextTokens) / cur.contextTokens >= th.compactionDropRatio));

    // Step 2: Detect Cache Miss Spike (short gap, high prior cache, sudden uncached spike; exclude cold start & post-compaction)
    if (prev && !isCompaction) {
      const gapMs =
        cur.createdAtMs !== null && prev.createdAtMs !== null
          ? cur.createdAtMs - prev.createdAtMs
          : null;
      const withinGap =
        gapMs === null || (gapMs >= 0 && gapMs <= th.cacheMissMaxGapSec * 1000);
      const prevHighCache =
        prev.cacheReadTokens >= th.cacheMissMinPrevCache &&
        prev.cacheHitRatio >= th.cacheMissMinPrevHitRatio;
      const cacheDropped =
        cur.cacheReadTokens < prev.cacheReadTokens * 0.6 &&
        cur.inputTokens >= th.cacheMissMinNewInput;

      if (withinGap && prevHighCache && cacheDropped) {
        const classified = classifyCacheMissCause({
          prev,
          cur,
          next,
          nextIsCompaction,
          gapMs,
          curTurnMediaCount: turnMediaByNumber.get(cur.turnNumber) || 0,
        });
        const anomaly = {
          type: "CACHE_MISS_SPIKE",
          cause: classified.cause,
          causeLabel: classified.causeLabel,
          severity: classified.severity,
          stepIndex: cur.stepIndex,
          turnNumber: cur.turnNumber,
          label: classified.label,
          tokens: cur.inputTokens,
          detail: classified.detail,
        };
        cur.anomalies.push(anomaly);
        anomalies.push(anomaly);
      }
    }

    // Step 3: Attribute delta from model step k -> k+1 to step k's tool calls
    if (next) {
      const rawDelta = next.contextTokens - cur.contextTokens;

      if (!nextIsCompaction && rawDelta > 0) {
        cur.contextDelta = rawDelta;
        // Estimate model's own content + tool_calls serialized into next prompt history
        const estSelfHistory =
          (cur.responseTokens > 0
            ? cur.responseTokens
            : estimateTextTokens(cur.contentPreview)) +
          cur.toolCalls.reduce((s, t) => s + Math.max(12, Math.ceil(t.argsPreview.length / 4)), 0);
        const boundedOverhead =
          cur.toolCalls.length === 0
            ? rawDelta
            : Math.min(rawDelta, Math.min(cur.outputTokens || estSelfHistory, estSelfHistory));

        cur.modelHistoryOverhead = boundedOverhead;
        cur.toolsDeltaTotal = Math.max(0, rawDelta - boundedOverhead);

        if (cur.toolCalls.length === 1) {
          const tc = cur.toolCalls[0];
          tc.attributedTokens = cur.toolsDeltaTotal;
          tc.attributionMethod = "exact_serial";
          tc.attributionShare = 1;
        } else if (cur.toolCalls.length > 1) {
          const weights = cur.toolCalls.map(
            (tc) =>
              Math.max(10, tc.estimatedTokens) + tc.mediaCount * th.imageTokenWeight,
          );
          const shares = distributeConservative(cur.toolsDeltaTotal, weights);
          const sumW = weights.reduce((a, b) => a + b, 0);
          for (let c = 0; c < cur.toolCalls.length; c++) {
            const tc = cur.toolCalls[c];
            tc.attributedTokens = shares[c];
            tc.attributionMethod = "conservative_parallel";
            tc.attributionShare = sumW > 0 ? weights[c] / sumW : 1 / cur.toolCalls.length;
          }
        }
      } else {
        cur.contextDelta = rawDelta;
        cur.toolsDeltaTotal = 0;
        // Still provide non-billable estimate if last step before compaction
        for (const tc of cur.toolCalls) {
          tc.attributedTokens = 0;
          tc.attributionMethod = nextIsCompaction ? "pre_compaction" : "zero_delta";
          tc.attributionShare = 0;
        }
      }
    } else {
      // Final model step in conversation: no subsequent model step to measure exact delta yet
      cur.contextDelta = 0;
      for (const tc of cur.toolCalls) {
        tc.attributedTokens = tc.estimatedTokens + tc.mediaCount * th.imageTokenWeight;
        tc.attributionMethod = "tail_estimate";
        tc.attributionShare = 1;
      }
      cur.toolsDeltaTotal = cur.toolCalls.reduce((s, t) => s + t.attributedTokens, 0);
    }

    timeline.push({
      index: k,
      stepIndex: cur.stepIndex,
      turnNumber: cur.turnNumber,
      createdAtMs: cur.createdAtMs,
      model: cur.model,
      inputTokens: cur.inputTokens,
      cacheReadTokens: cur.cacheReadTokens,
      contextTokens: cur.contextTokens,
      outputTokens: cur.outputTokens,
      cacheHitRatio: cur.cacheHitRatio,
      contextDelta: cur.contextDelta,
      toolsDeltaTotal: cur.toolsDeltaTotal,
      toolCount: cur.toolCalls.length,
      isCompaction,
      hasCacheMiss: cur.anomalies.some((a) => a.type === "CACHE_MISS_SPIKE"),
      hasBomb: false,
    });
  }

  // Step 4: Retained / Amplified Context Impact & Duplicate Read / Context Bomb detection
  const seenReadsByFile = new Map(); // filePath -> [{ startLine, endLine, stepIndex, toolId }]
  const seenCommands = new Map(); // targetKey -> [{ stepIndex, toolId }]

  for (let k = 0; k < modelSteps.length; k++) {
    const cur = modelSteps[k];
    // How many subsequent model requests read this step's payload before the next compaction?
    const nextCompactionK = compactionIndices.find((ci) => ci > k);
    const endK = nextCompactionK !== undefined ? nextCompactionK : modelSteps.length;
    const retainedTurns = Math.max(0, endK - (k + 1));

    for (const tc of cur.toolCalls) {
      tc.retainedTurns = retainedTurns;
      tc.amplifiedTokens = tc.attributedTokens * Math.max(1, retainedTurns);

      // Context Bomb check
      const ctxBase = Math.max(1, cur.contextTokens + cur.contextDelta);
      const stepShare = tc.attributedTokens / ctxBase;
      if (
        tc.attributedTokens >= th.contextBombTokens ||
        (tc.attributedTokens >= 2000 && stepShare >= th.contextBombRatio)
      ) {
        const bomb = {
          type: "CONTEXT_BOMB",
          severity: tc.attributedTokens >= th.contextBombTokens * 2 ? "critical" : "high",
          stepIndex: cur.stepIndex,
          turnNumber: cur.turnNumber,
          toolId: tc.id,
          toolName: tc.toolName,
          label: `单次暴涨 (+${tc.attributedTokens.toLocaleString()} tok)`,
          tokens: tc.attributedTokens,
          detail: `${tc.toolName}(${tc.label}) 引入 ${tc.attributedTokens.toLocaleString()} tokens（占上下文 ${Math.round(stepShare * 100)}%），后续被重读 ${retainedTurns} 轮`,
        };
        tc.anomalies.push(bomb);
        anomalies.push(bomb);
        timeline[k].hasBomb = true;
      }

      // Duplicate Read / Command check
      if (tc.category === "read" && tc.filePath) {
        const key = tc.filePath.toLowerCase();
        const prevReads = seenReadsByFile.get(key) || [];
        const dup = prevReads.find(
          (pr) =>
            lineRangeOverlapRatio(pr.startLine, pr.endLine, tc.startLine, tc.endLine) >=
            th.duplicateOverlapRatio,
        );
        if (dup) {
          const dupAnom = {
            type: "DUPLICATE_READ",
            severity: "medium",
            stepIndex: cur.stepIndex,
            turnNumber: cur.turnNumber,
            toolId: tc.id,
            toolName: tc.toolName,
            label: `重复读取 (${tc.label})`,
            tokens: tc.attributedTokens,
            detail: `与 Step #${dup.stepIndex} 读取的 ${tc.filePath} 区间高度重叠，重复引入约 ${tc.attributedTokens.toLocaleString()} tokens`,
          };
          tc.anomalies.push(dupAnom);
          anomalies.push(dupAnom);
        }
        prevReads.push({
          startLine: tc.startLine,
          endLine: tc.endLine,
          stepIndex: cur.stepIndex,
          toolId: tc.id,
        });
        seenReadsByFile.set(key, prevReads);
      } else if (tc.category === "edit" && tc.filePath) {
        // File edited -> invalidate prior duplicate-read tracker for this file!
        seenReadsByFile.delete(tc.filePath.toLowerCase());
      } else if (tc.category === "command" || tc.category === "search" || tc.category === "web") {
        const prevRuns = seenCommands.get(tc.targetKey) || [];
        if (prevRuns.length > 0 && tc.attributedTokens >= 500) {
          const dupAnom = {
            type: "DUPLICATE_READ",
            severity: "low",
            stepIndex: cur.stepIndex,
            turnNumber: cur.turnNumber,
            toolId: tc.id,
            toolName: tc.toolName,
            label: `重复调用 (${tc.label})`,
            tokens: tc.attributedTokens,
            detail: `与 Step #${prevRuns[prevRuns.length - 1].stepIndex} 执行了相同查询/命令，新增 ${tc.attributedTokens.toLocaleString()} tokens`,
          };
          tc.anomalies.push(dupAnom);
          anomalies.push(dupAnom);
        }
        prevRuns.push({ stepIndex: cur.stepIndex, toolId: tc.id });
        seenCommands.set(tc.targetKey, prevRuns);
      }

      allTools.push({
        ...tc,
        turnNumber: cur.turnNumber,
        model: cur.model,
      });
    }
  }

  // Step 5: Recursive Subagent / Swarm linking
  const subagents = [];
  let subagentTotalTokens = 0;
  let subagentToolCount = 0;

  if (depth < maxDepth) {
    for (const ms of modelSteps) {
      for (const tc of ms.toolCalls) {
        if (tc.childConversationId) {
          const childTrace = analyzeConversationTrace(tc.childConversationId, {
            ...options,
            settings,
            maxDepth,
            _visited: visited,
            _depth: depth + 1,
          });
          if (childTrace) {
            tc.childSummary = {
              conversationId: childTrace.conversationId,
              title: childTrace.summary.title,
              model: childTrace.summary.primaryModel,
              totalTokens: childTrace.summary.inclusiveTotalTokens,
              peakContextTokens: childTrace.summary.peakContextTokens,
              toolCallCount: childTrace.summary.inclusiveToolCallCount,
              anomalyCount: childTrace.summary.anomalyCount,
            };
            tc.childTrace = childTrace;
            subagents.push(tc.childSummary);
            subagentTotalTokens += childTrace.summary.inclusiveTotalTokens;
            subagentToolCount += childTrace.summary.inclusiveToolCallCount;
          }
        }
      }
    }
  }

  // Step 6: Build 4-dimension Culprit Rankings
  const topByDelta = [...allTools]
    .sort((a, b) => b.attributedTokens - a.attributedTokens)
    .slice(0, 20)
    .map(compactCulpritRow);

  const topByAmplified = [...allTools]
    .sort((a, b) => b.amplifiedTokens - a.amplifiedTokens)
    .slice(0, 20)
    .map(compactCulpritRow);

  const byToolMap = new Map();
  const byTargetMap = new Map();
  for (const tc of allTools) {
    const toolRec = byToolMap.get(tc.toolName) || {
      key: tc.toolName,
      category: tc.category,
      calls: 0,
      attributedTokens: 0,
      amplifiedTokens: 0,
      totalDurationMs: 0,
      maxSingleTokens: 0,
      sampleStepIndex: tc.parentStepIndex,
      sampleCallIndex: tc.callIndex,
    };
    toolRec.calls++;
    toolRec.attributedTokens += tc.attributedTokens;
    toolRec.amplifiedTokens += tc.amplifiedTokens;
    toolRec.totalDurationMs += tc.durationMs || 0;
    if (tc.attributedTokens > toolRec.maxSingleTokens) {
      toolRec.maxSingleTokens = tc.attributedTokens;
      toolRec.sampleStepIndex = tc.parentStepIndex;
      toolRec.sampleCallIndex = tc.callIndex;
    }
    byToolMap.set(tc.toolName, toolRec);

    const tgtRec = byTargetMap.get(tc.targetKey) || {
      key: tc.targetKey,
      label: tc.filePath || tc.label,
      toolName: tc.toolName,
      category: tc.category,
      filePath: tc.filePath,
      calls: 0,
      attributedTokens: 0,
      amplifiedTokens: 0,
      sampleStepIndex: tc.parentStepIndex,
      sampleCallIndex: tc.callIndex,
    };
    tgtRec.calls++;
    tgtRec.attributedTokens += tc.attributedTokens;
    tgtRec.amplifiedTokens += tc.amplifiedTokens;
    byTargetMap.set(tc.targetKey, tgtRec);
  }

  const byTool = [...byToolMap.values()]
    .sort((a, b) => b.attributedTokens - a.attributedTokens)
    .slice(0, 20);
  const byTarget = [...byTargetMap.values()]
    .sort((a, b) => b.attributedTokens - a.attributedTokens)
    .slice(0, 20);

  // Step 7: Session summary
  const totalInputTokens = modelSteps.reduce((s, m) => s + m.inputTokens, 0);
  const totalCacheReadTokens = modelSteps.reduce((s, m) => s + m.cacheReadTokens, 0);
  const totalOutputTokens = modelSteps.reduce((s, m) => s + m.outputTokens, 0);
  const mainTotalTokens = totalInputTokens + totalCacheReadTokens + totalOutputTokens;
  const peakContextTokens = modelSteps.reduce((m, s) => Math.max(m, s.contextTokens), 0);
  const latestContextTokens =
    modelSteps.length > 0 ? modelSteps[modelSteps.length - 1].contextTokens : 0;
  const totalPromptTokens = totalInputTokens + totalCacheReadTokens;
  const overallCacheHitRatio =
    totalPromptTokens > 0 ? totalCacheReadTokens / totalPromptTokens : 0;
  const baselineContextTokens = modelSteps.length > 0 ? modelSteps[0].contextTokens : 0;

  const firstTs = raw.turns[0]?.startedAtMs ?? modelSteps[0]?.createdAtMs ?? null;
  const lastTs =
    raw.turns[raw.turns.length - 1]?.completedAtMs ??
    modelSteps[modelSteps.length - 1]?.completedAtMs ??
    firstTs;

  const summary = {
    conversationId: raw.conversationId,
    source: raw.source,
    title: raw.turns[0]?.promptTitle || raw.conversationId,
    primaryModel: modelSteps[modelSteps.length - 1]?.model || "unknown",
    dbAvailable: raw.dbAvailable,
    updatedAtMs: raw.updatedAtMs,
    updatedAtIso: new Date(raw.updatedAtMs).toISOString(),
    durationMs: firstTs !== null && lastTs !== null && lastTs >= firstTs ? lastTs - firstTs : null,
    turnCount: raw.turns.length,
    modelStepCount: modelSteps.length,
    toolCallCount: allTools.length,
    inclusiveToolCallCount: allTools.length + subagentToolCount,
    lastStepIndex: raw.lastStepIndex,
    baselineContextTokens,
    peakContextTokens,
    latestContextTokens,
    totalInputTokens,
    totalCacheReadTokens,
    totalOutputTokens,
    mainTotalTokens,
    subagentCount: subagents.length,
    subagentTotalTokens,
    inclusiveTotalTokens: mainTotalTokens + subagentTotalTokens,
    overallCacheHitRatio,
    compactionCount: compactionIndices.length,
    anomalyCount: anomalies.length,
    anomalyBreakdown: {
      contextBombs: anomalies.filter((a) => a.type === "CONTEXT_BOMB").length,
      cacheMissSpikes: anomalies.filter((a) => a.type === "CACHE_MISS_SPIKE").length,
      duplicateReads: anomalies.filter((a) => a.type === "DUPLICATE_READ").length,
      compactions: anomalies.filter((a) => a.type === "COMPACTION_CLIFF").length,
    },
  };

  return {
    conversationId: raw.conversationId,
    depth,
    summary,
    timeline,
    turns: raw.turns,
    rankings: {
      delta: topByDelta,
      amplified: topByAmplified,
      byTool,
      byTarget,
    },
    anomalies,
    subagents,
  };
}

function compactCulpritRow(tc) {
  return {
    id: tc.id,
    stepIndex: tc.parentStepIndex,
    callIndex: tc.callIndex,
    turnNumber: tc.turnNumber,
    toolName: tc.toolName,
    category: tc.category,
    label: tc.label,
    filePath: tc.filePath,
    attributedTokens: tc.attributedTokens,
    attributionMethod: tc.attributionMethod,
    retainedTurns: tc.retainedTurns,
    amplifiedTokens: tc.amplifiedTokens,
    durationMs: tc.durationMs,
    truncated: tc.truncated,
    contextBytes: tc.contextBytes,
    diskBytes: tc.diskBytes,
    anomalyTypes: tc.anomalies.map((a) => a.type),
  };
}
