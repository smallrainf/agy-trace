import fs from "node:fs";
import path from "node:path";
import { estimateTextTokens, sliceUtf8Bytes } from "./constants.mjs";
import {
  discoverDataRoots,
  getConversationPaths,
  isValidConversationId,
  locateConversation,
} from "./paths.mjs";
import { readConversationDb } from "./sqlite-reader.mjs";

const SESSION_META_CACHE = new Map();
const RAW_PARSE_CACHE = new Map();
const MAX_RAW_CACHE = 16;

function parseArgValue(value) {
  if (typeof value === "string" && value.length >= 2) {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return value;
      }
    }
  }
  return value;
}

export function normalizeToolArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    out[k] = parseArgValue(v);
  }
  return out;
}

export function classifyToolCall(call) {
  const name = String(call?.name || "tool");
  const args = normalizeToolArgs(call?.args);
  const rawPath =
    args.Path ||
    args.AbsolutePath ||
    args.DirectoryPath ||
    args.TargetFile ||
    args.ScriptPath ||
    args.path ||
    "";
  const filePath = typeof rawPath === "string" ? rawPath.replace(/\\/g, "/") : "";
  const fileName = filePath ? path.posix.basename(filePath) : "";

  const startLine = Number.isFinite(Number(args.StartLine)) ? Number(args.StartLine) : null;
  const endLine = Number.isFinite(Number(args.EndLine)) ? Number(args.EndLine) : null;

  let category = "other";
  let label = name;
  let targetKey = name;

  if (/^(invoke_subagent|send_message|swarm|run_workflow)$/.test(name)) {
    category = "subagent";
    label = args.Role || args.TypeName || args.Description || args.name || name;
    targetKey = `${name}:${label}`;
  } else if (/run_command|command_status|run_checks/.test(name)) {
    category = "command";
    const cmd = args.toolSummary || args.CommandLine || args.command || name;
    label = String(cmd).slice(0, 90);
    targetKey = `cmd:${String(args.CommandLine || args.toolSummary || name).trim().slice(0, 140)}`;
  } else if (/read_file|view_file|read_slices|quick_outline|list_dir|read_resource/.test(name)) {
    category = "read";
    const rangeStr =
      startLine !== null && endLine !== null ? `:${startLine}-${endLine}` : "";
    label = fileName ? `${fileName}${rangeStr}` : args.toolSummary || name;
    targetKey = filePath
      ? `file:${filePath.toLowerCase()}`
      : Array.isArray(args.paths)
        ? `files:${args.paths.join(",")}`
        : `read:${name}`;
  } else if (/write_file|edit_file|replace_file|apply_edits/.test(name)) {
    category = "edit";
    label = fileName || args.toolSummary || name;
    targetKey = filePath ? `file:${filePath.toLowerCase()}` : `edit:${name}`;
  } else if (/search_web/.test(name)) {
    category = "web";
    label = String(args.query || name).slice(0, 90);
    targetKey = `web:${String(args.query || name).trim().toLowerCase().slice(0, 100)}`;
  } else if (/search|grep|find_by_name|glob/.test(name)) {
    category = "search";
    label = String(
      args.toolSummary || args.query || args.Query || args.Pattern || name,
    ).slice(0, 90);
    targetKey = `search:${String(args.Pattern || args.query || args.toolSummary || name).slice(0, 120)}`;
  } else if (name.startsWith("mcp_")) {
    category = "mcp";
    label = String(args.toolSummary || name).slice(0, 90);
    targetKey = `mcp:${name}`;
  }

  return {
    toolName: name,
    category,
    label: String(label || name),
    filePath,
    startLine,
    endLine,
    targetKey,
    args,
  };
}

export function extractUserPrompt(content = "") {
  const raw = typeof content === "string" ? content : "";
  const match = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  const extracted = (match ? match[1] : raw).trim();
  return extracted || "会话";
}

function parseGenericTimestamps(content = "") {
  if (!content || typeof content !== "string") return { startMs: null, endMs: null };
  const head = content.slice(0, 220);
  const created = head.match(/Created At:\s*([^\r\n]+)/);
  const completed = head.match(/Completed At:\s*([^\r\n]+)/);
  const startMs = created ? Date.parse(created[1].trim()) : NaN;
  const endMs = completed ? Date.parse(completed[1].trim()) : NaN;
  return {
    startMs: Number.isFinite(startMs) ? startMs : null,
    endMs: Number.isFinite(endMs) ? endMs : null,
  };
}

export function stripTimingHeader(content = "") {
  if (!content || typeof content !== "string") return "";
  return content.replace(/^(Created At|Completed At):[^\r\n]*[\r\n]+/gm, "");
}

function extractChildConversationId(toolName, content = "") {
  if (!content || !/(invoke_subagent|swarm|run_workflow)/.test(toolName)) return null;
  const patterns = [
    /"conversationId"\s*:\s*"([a-zA-Z0-9_-]{6,128})"/i,
    /conversationId[=:\s]+([a-zA-Z0-9_-]{6,128})/i,
    /conversation:\/\/([a-zA-Z0-9_-]{6,128})/i,
  ];
  for (const re of patterns) {
    const m = content.match(re);
    if (m && isValidConversationId(m[1])) return m[1];
  }
  return null;
}

function extractSpillOutputPath(content = "") {
  if (!content) return null;
  const m =
    content.match(/file:\/\/\/([^\s\r\n)]+steps\/\d+\/output\.txt)/i) ||
    content.match(/Full output saved:\s*([^\s\r\n]+)/i);
  if (!m) return null;
  return m[1].replace(/[.,;)]$/, "");
}

/**
 * Reads transcript.jsonl line-by-line tracking byte offsets so large transcripts
 * support fast incremental tail reads and lazy detail inspection.
 */
export function readTranscriptIncremental(transcriptPath, prevCache = null) {
  const stat = fs.statSync(transcriptPath);
  const size = stat.size;
  const mtimeMs = stat.mtimeMs;

  if (prevCache && prevCache.size === size && prevCache.mtimeMs === mtimeMs) {
    return prevCache;
  }

  let startOffset = 0;
  let steps = [];
  if (prevCache && size > prevCache.size && prevCache.byteOffset <= size) {
    startOffset = prevCache.byteOffset;
    steps = prevCache.steps.slice();
  }

  const fd = fs.openSync(transcriptPath, "r");
  try {
    const bytesToRead = size - startOffset;
    if (bytesToRead > 0) {
      const buf = Buffer.allocUnsafe(bytesToRead);
      let readTotal = 0;
      while (readTotal < bytesToRead) {
        const n = fs.readSync(fd, buf, readTotal, bytesToRead - readTotal, startOffset + readTotal);
        if (n <= 0) break;
        readTotal += n;
      }

      let cursor = 0;
      while (cursor < readTotal) {
        const nl = buf.indexOf(0x0a, cursor);
        const lineEnd = nl === -1 ? readTotal : nl;
        const lineBuf = buf.subarray(cursor, lineEnd);
        const byteOffset = startOffset + cursor;
        const byteLength = lineEnd - cursor;
        cursor = nl === -1 ? readTotal : nl + 1;

        const trimmed = lineBuf.toString("utf8").trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          steps.push({
            ...parsed,
            _byteOffset: byteOffset,
            _byteLength: byteLength,
          });
        } catch {
          // Ignore partial trailing line while Antigravity is still writing
          if (nl === -1) {
            return {
              size: byteOffset,
              mtimeMs,
              byteOffset,
              steps,
            };
          }
        }
      }
      startOffset += readTotal;
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    size,
    mtimeMs,
    byteOffset: startOffset,
    steps,
  };
}

export function parseRawConversation(conversationId, options = {}) {
  const located = locateConversation(conversationId, options);
  if (!located) return null;

  const cacheKey = located.transcriptPath;
  const prev = RAW_PARSE_CACHE.get(cacheKey) || null;
  const transcript = readTranscriptIncremental(located.transcriptPath, prev);
  RAW_PARSE_CACHE.set(cacheKey, transcript);
  if (RAW_PARSE_CACHE.size > MAX_RAW_CACHE) {
    RAW_PARSE_CACHE.delete(RAW_PARSE_CACHE.keys().next().value);
  }

  const db = readConversationDb(located.dbPath, located.dbWalPath, options);
  const steps = transcript.steps;

  // Build step lookup + attach timing/db enrichment
  const modelSteps = [];
  const turns = [];
  let currentTurn = null;
  let lastModelName = "";
  const childIds = new Set();

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const stepTiming = db.available ? db.times.get(step.step_index) : null;
    const createdMs =
      stepTiming?.createdMs ?? (step.created_at ? Date.parse(step.created_at) : null);

    if (step.type === "USER_INPUT") {
      if (/^Error: The stream was interrupted/i.test(step.content || "")) continue;
      const modelMatch = (step.content || "").match(
        /changed setting `Model Selection` from .*? to ([^\n]+?)\./,
      );
      if (modelMatch) lastModelName = modelMatch[1].trim();
      const prompt = extractUserPrompt(step.content);
      const mediaCount = Array.isArray(step.media) ? step.media.length : 0;
      currentTurn = {
        turnNumber: turns.length + 1,
        stepIndex: step.step_index,
        promptTitle: prompt.split("\n")[0].slice(0, 100),
        promptPreview: prompt.slice(0, 300),
        promptChars: prompt.length,
        mediaCount,
        startedAtMs: createdMs,
        completedAtMs: createdMs,
        modelSteps: [],
      };
      turns.push(currentTurn);
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      if (!currentTurn) {
        currentTurn = {
          turnNumber: turns.length + 1,
          stepIndex: step.step_index,
          promptTitle: "(System / Continuation)",
          promptPreview: "",
          promptChars: 0,
          mediaCount: 0,
          startedAtMs: createdMs,
          completedAtMs: createdMs,
          modelSteps: [],
        };
        turns.push(currentTurn);
      }

      const gen = db.available ? db.genByStepIndex.get(step.step_index) : null;
      const inputTokens = Math.max(0, Number(step.input_tokens) || 0);
      const cacheReadTokens = Math.max(0, Number(step.cache_read_tokens) || 0);
      const outputTokens = Math.max(0, Number(step.output_tokens) || 0);
      const model = step.model || gen?.modelName || lastModelName || "unknown";
      lastModelName = model;

      const completedMs =
        stepTiming?.finishedMs ?? stepTiming?.completedMs ?? createdMs;
      const ttftMs =
        gen?.ttftMs ??
        (stepTiming?.viewableMs && createdMs
          ? Math.max(0, stepTiming.viewableMs - createdMs)
          : null);
      const streamingMs =
        gen?.streamingMs ??
        (stepTiming?.finishedMs && stepTiming?.viewableMs
          ? Math.max(0, stepTiming.finishedMs - stepTiming.viewableMs)
          : null);
      const durationMs =
        createdMs !== null && completedMs !== null && completedMs >= createdMs
          ? completedMs - createdMs
          : null;

      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      const toolCalls = [];

      // Match following GENERIC steps to this model step's tool calls
      let cursor = i + 1;
      for (let c = 0; c < calls.length; c++) {
        const classified = classifyToolCall(calls[c]);
        let resultStep = null;
        if (cursor < steps.length && steps[cursor]?.type === "GENERIC") {
          resultStep = steps[cursor];
          cursor++;
        }

        const rawContent = resultStep?.content || "";
        const cleanOutput = stripTimingHeader(rawContent);
        const parsedTimes = parseGenericTimestamps(rawContent);
        const resTiming =
          db.available && resultStep ? db.times.get(resultStep.step_index) : null;
        const startMs =
          resTiming?.startedMs ??
          parsedTimes.startMs ??
          resTiming?.createdMs ??
          (resultStep?.created_at ? Date.parse(resultStep.created_at) : createdMs);
        const endMs = resTiming?.completedMs ?? parsedTimes.endMs ?? startMs;
        const toolDurationMs =
          startMs !== null && endMs !== null && endMs >= startMs ? endMs - startMs : null;

        const argsJson = JSON.stringify(calls[c]?.args || {});
        const contextBytes = Buffer.byteLength(cleanOutput, "utf8") + Buffer.byteLength(argsJson, "utf8");
        const outputMediaCount = Array.isArray(resultStep?.media) ? resultStep.media.length : 0;
        const truncated =
          Array.isArray(resultStep?.truncated_fields) &&
          resultStep.truncated_fields.length > 0;
        const spillPath = extractSpillOutputPath(cleanOutput);
        let diskBytes = contextBytes;
        if (spillPath && fs.existsSync(spillPath)) {
          try {
            diskBytes = fs.statSync(spillPath).size;
          } catch {
            // ignore
          }
        } else if (truncated && resultStep) {
          const fallbackSpill = path.join(
            located.stepsDir,
            String(resultStep.step_index),
            "output.txt",
          );
          if (fs.existsSync(fallbackSpill)) {
            try {
              diskBytes = fs.statSync(fallbackSpill).size;
            } catch {
              // ignore
            }
          }
        }

        const childConversationId = extractChildConversationId(
          classified.toolName,
          cleanOutput,
        );
        if (childConversationId && childConversationId !== conversationId) {
          childIds.add(childConversationId);
        }

        const toolEntry = {
          id: `${conversationId}:s${step.step_index}:t${c}`,
          callIndex: c,
          parentStepIndex: step.step_index,
          resultStepIndex: resultStep?.step_index ?? null,
          toolName: classified.toolName,
          category: classified.category,
          label: classified.label,
          filePath: classified.filePath,
          startLine: classified.startLine,
          endLine: classified.endLine,
          targetKey: classified.targetKey,
          argsPreview: sliceUtf8Bytes(argsJson, 260),
          outputPreview: sliceUtf8Bytes(cleanOutput.trim(), 220),
          contextChars: cleanOutput.length + argsJson.length,
          contextBytes,
          diskBytes,
          truncated,
          spillPath,
          estimatedTokens: estimateTextTokens(cleanOutput) + estimateTextTokens(argsJson),
          mediaCount: outputMediaCount,
          startedAtMs: startMs,
          completedAtMs: endMs,
          durationMs: toolDurationMs,
          status: resultStep?.status || "DONE",
          childConversationId,
          // Populated by attribution engine:
          attributedTokens: 0,
          attributionMethod: "pending",
          attributionShare: 0,
          retainedTurns: 0,
          amplifiedTokens: 0,
          anomalies: [],
        };
        toolCalls.push(toolEntry);

        if (endMs && (!currentTurn.completedAtMs || endMs > currentTurn.completedAtMs)) {
          currentTurn.completedAtMs = endMs;
        }
      }

      const contentText = typeof step.content === "string" ? step.content : "";
      const thinkingText = typeof step.thinking === "string" ? step.thinking : "";
      const msEntry = {
        id: `${conversationId}:m${step.step_index}`,
        turnNumber: currentTurn.turnNumber,
        stepIndex: step.step_index,
        model,
        createdAtMs: createdMs,
        completedAtMs: completedMs,
        durationMs,
        ttftMs,
        streamingMs,
        inputTokens,
        cacheReadTokens,
        contextTokens: inputTokens + cacheReadTokens,
        outputTokens,
        thinkingTokens: gen?.thinkingTokens || 0,
        responseTokens: gen?.responseTokens || 0,
        contextBreakdown: gen?.contextBreakdown || null,
        contentPreview: sliceUtf8Bytes(contentText.trim(), 240),
        thinkingPreview: sliceUtf8Bytes(thinkingText.trim(), 200),
        contentChars: contentText.length,
        thinkingChars: thinkingText.length,
        toolCalls,
        // Populated by attribution engine:
        contextDelta: 0,
        modelHistoryOverhead: 0,
        toolsDeltaTotal: 0,
        cacheHitRatio:
          inputTokens + cacheReadTokens > 0
            ? cacheReadTokens / (inputTokens + cacheReadTokens)
            : 0,
        anomalies: [],
      };
      modelSteps.push(msEntry);
      currentTurn.modelSteps.push(msEntry);
      if (completedMs && (!currentTurn.completedAtMs || completedMs > currentTurn.completedAtMs)) {
        currentTurn.completedAtMs = completedMs;
      }
    }
  }

  return {
    conversationId,
    source: located.source,
    paths: located,
    updatedAtMs: transcript.mtimeMs,
    transcriptBytes: transcript.size,
    stepCount: steps.length,
    lastStepIndex: steps.length > 0 ? steps[steps.length - 1].step_index : -1,
    dbAvailable: db.available,
    checkpointSteps: db.available ? [...db.checkpointSteps.values()] : [],
    turns,
    modelSteps,
    childConversationIds: [...childIds],
  };
}

/**
 * Lists recent conversations across Desktop and agy CLI roots.
 */
export function listSessions(options = {}) {
  const roots = discoverDataRoots(options);
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 50));
  const query = String(options.query || "").trim().toLowerCase();
  const sourceFilter = options.source || "all";
  const sortBy = options.sortBy || "updated";

  const discovered = [];
  const seenIds = new Set();

  for (const root of roots) {
    if (sourceFilter !== "all" && root.source !== sourceFilter) continue;
    const brainDir = path.join(root.dir, "brain");
    if (!fs.existsSync(brainDir)) continue;

    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const d of entries) {
      if (!d.isDirectory() || !isValidConversationId(d.name) || seenIds.has(d.name)) {
        continue;
      }
      const paths = getConversationPaths(root.dir, d.name);
      let stat;
      try {
        stat = fs.statSync(paths.transcriptPath);
      } catch {
        continue;
      }
      seenIds.add(d.name);
      discovered.push({
        conversationId: d.name,
        source: root.source,
        transcriptPath: paths.transcriptPath,
        hasDb: fs.existsSync(paths.dbPath),
        updatedAtMs: stat.mtimeMs,
        transcriptBytes: stat.size,
      });
    }
  }

  // Sort by mtime before reading previews for the top candidates
  discovered.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const scanCap = query || sortBy === "tokens" ? Math.min(discovered.length, 150) : Math.min(discovered.length, limit * 2);

  const enriched = [];
  for (let i = 0; i < scanCap; i++) {
    const item = discovered[i];
    const cacheKey = item.transcriptPath;
    let meta = SESSION_META_CACHE.get(cacheKey);
    if (!meta || meta.mtimeMs !== item.updatedAtMs || meta.size !== item.transcriptBytes) {
      meta = scanSessionQuickMeta(item.transcriptPath, item.updatedAtMs, item.transcriptBytes);
      SESSION_META_CACHE.set(cacheKey, meta);
      if (SESSION_META_CACHE.size > 300) {
        SESSION_META_CACHE.delete(SESSION_META_CACHE.keys().next().value);
      }
    }
    const row = {
      conversationId: item.conversationId,
      source: item.source,
      hasDb: item.hasDb,
      updatedAtMs: item.updatedAtMs,
      updatedAtIso: new Date(item.updatedAtMs).toISOString(),
      transcriptBytes: item.transcriptBytes,
      title: meta.title,
      model: meta.model,
      stepCount: meta.stepCount,
      turnCount: meta.turnCount,
      toolCallCount: meta.toolCallCount,
      totalInputTokens: meta.totalInputTokens,
      totalCacheReadTokens: meta.totalCacheReadTokens,
      totalOutputTokens: meta.totalOutputTokens,
      peakContextTokens: meta.peakContextTokens,
      totalTokens: meta.totalInputTokens + meta.totalCacheReadTokens + meta.totalOutputTokens,
    };
    if (query) {
      const hay = `${row.conversationId} ${row.title} ${row.model}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }
    enriched.push(row);
  }

  if (sortBy === "tokens") {
    enriched.sort((a, b) => b.totalTokens - a.totalTokens);
  } else if (sortBy === "peak") {
    enriched.sort((a, b) => b.peakContextTokens - a.peakContextTokens);
  } else {
    enriched.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  return {
    totalFound: discovered.length,
    sessions: enriched.slice(0, limit),
  };
}

function scanSessionQuickMeta(transcriptPath, mtimeMs, size) {
  let title = "会话";
  let foundTitle = false;
  let model = "";
  let stepCount = 0;
  let turnCount = 0;
  let toolCallCount = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let peakContextTokens = 0;

  try {
    const raw = fs.readFileSync(transcriptPath, "utf8");
    const lines = raw.split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      stepCount++;
      if (obj.type === "USER_INPUT") {
        turnCount++;
        if (!foundTitle) {
          title = extractUserPrompt(obj.content).split("\n")[0].slice(0, 90);
          foundTitle = true;
        }
      } else if (obj.type === "PLANNER_RESPONSE") {
        if (obj.model) model = obj.model;
        const inp = Number(obj.input_tokens) || 0;
        const cache = Number(obj.cache_read_tokens) || 0;
        const out = Number(obj.output_tokens) || 0;
        totalInputTokens += inp;
        totalCacheReadTokens += cache;
        totalOutputTokens += out;
        const ctx = inp + cache;
        if (ctx > peakContextTokens) peakContextTokens = ctx;
        if (Array.isArray(obj.tool_calls)) toolCallCount += obj.tool_calls.length;
      }
    }
  } catch {
    // ignore read error
  }

  return {
    mtimeMs,
    size,
    title,
    model: model || "unknown",
    stepCount,
    turnCount,
    toolCallCount,
    totalInputTokens,
    totalCacheReadTokens,
    totalOutputTokens,
    peakContextTokens,
  };
}

/**
 * Lazy step detail loader: fetches full input args, thinking, transcript.jsonl payload,
 * and optional transcript_full.jsonl / spill output.txt comparison for a single step.
 */
export function getStepDetail(conversationId, stepIndex, callIndex = null, options = {}) {
  const located = locateConversation(conversationId, options);
  if (!located) return null;

  const maxChars = Math.max(1000, Math.min(200000, Number(options.maxChars) || 40000));
  const rawSteps = readTranscriptIncremental(located.transcriptPath, RAW_PARSE_CACHE.get(located.transcriptPath) || null).steps;
  const idx = rawSteps.findIndex((s) => s.step_index === stepIndex);
  if (idx === -1) return null;

  const step = rawSteps[idx];
  const fullMap = new Map();
  if (fs.existsSync(located.transcriptFullPath)) {
    try {
      const fullLines = fs.readFileSync(located.transcriptFullPath, "utf8").split("\n");
      for (const line of fullLines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.step_index === stepIndex || (callIndex !== null && parsed.step_index === stepIndex + 1 + callIndex)) {
            fullMap.set(parsed.step_index, parsed);
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  if (callIndex !== null && step.type === "PLANNER_RESPONSE") {
    const call = Array.isArray(step.tool_calls) ? step.tool_calls[callIndex] : null;
    if (!call) return null;
    const classified = classifyToolCall(call);
    // Find matching GENERIC result step
    let resultStep = null;
    let seenGeneric = 0;
    for (let j = idx + 1; j < rawSteps.length && rawSteps[j].type === "GENERIC"; j++) {
      if (seenGeneric === callIndex) {
        resultStep = rawSteps[j];
        break;
      }
      seenGeneric++;
    }

    const contextOutput = stripTimingHeader(resultStep?.content || "");
    const fullResultStep = resultStep ? fullMap.get(resultStep.step_index) : null;
    let diskOutput = fullResultStep ? stripTimingHeader(fullResultStep.content || "") : contextOutput;

    const spillPath =
      extractSpillOutputPath(contextOutput) ||
      (resultStep
        ? path.join(located.stepsDir, String(resultStep.step_index), "output.txt")
        : null);
    let spillExists = false;
    let spillBytes = 0;
    if (spillPath && fs.existsSync(spillPath)) {
      try {
        spillExists = true;
        spillBytes = fs.statSync(spillPath).size;
        const fd = fs.openSync(spillPath, "r");
        try {
          const readLen = Math.min(spillBytes, maxChars * 2);
          const buf = Buffer.allocUnsafe(readLen);
          const n = fs.readSync(fd, buf, 0, readLen, 0);
          diskOutput = buf.subarray(0, n).toString("utf8");
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // ignore
      }
    }

    return {
      kind: "tool_call",
      conversationId,
      stepIndex,
      callIndex,
      resultStepIndex: resultStep?.step_index ?? null,
      toolName: classified.toolName,
      category: classified.category,
      filePath: classified.filePath,
      startLine: classified.startLine,
      endLine: classified.endLine,
      args: classified.args,
      truncated:
        (Array.isArray(resultStep?.truncated_fields) && resultStep.truncated_fields.length > 0) ||
        spillExists,
      contextOutput: contextOutput.slice(0, maxChars),
      contextOutputTotalChars: contextOutput.length,
      contextOutputTruncatedByViewer: contextOutput.length > maxChars,
      diskOutput: diskOutput.slice(0, maxChars),
      diskOutputTotalBytes: spillExists ? spillBytes : Buffer.byteLength(diskOutput, "utf8"),
      spillPath: spillExists ? spillPath : null,
    };
  }

  return {
    kind: "model_step",
    conversationId,
    stepIndex,
    type: step.type,
    model: step.model || "",
    createdAt: step.created_at || "",
    inputTokens: Number(step.input_tokens) || 0,
    cacheReadTokens: Number(step.cache_read_tokens) || 0,
    outputTokens: Number(step.output_tokens) || 0,
    content: String(step.content || "").slice(0, maxChars),
    thinking: String(step.thinking || "").slice(0, maxChars),
    toolCalls: Array.isArray(step.tool_calls)
      ? step.tool_calls.map((c, idx2) => ({ callIndex: idx2, ...classifyToolCall(c) }))
      : [],
  };
}

export function clearParserCaches() {
  SESSION_META_CACHE.clear();
  RAW_PARSE_CACHE.clear();
}
