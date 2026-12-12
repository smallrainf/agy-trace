import fs from "node:fs";
import { createRequire } from "node:module";
import { estimateTextTokens } from "./constants.mjs";
import {
  decodeProtoFields,
  protoFirst,
  protoNested,
  protoString,
  protoTimestampMs,
} from "./protobuf.mjs";

let DatabaseSync = null;
try {
  const mod =
    process.getBuiltinModule?.("node:sqlite") ||
    createRequire(import.meta.url)("node:sqlite");
  DatabaseSync = mod?.DatabaseSync || null;
} catch {
  DatabaseSync = null;
}

const DB_CACHE = new Map();
const MAX_DB_CACHE = 16;

export function decodeGenerationMetadata(bytes) {
  const gen = decodeProtoFields(bytes);
  const chat = protoNested(gen, 1);
  const usage = protoNested(chat, 4);
  const start = protoNested(chat, 9);
  const context = protoNested(start, 10);
  const breakdown = protoNested(context, 3);

  const stepIndices = (gen.get(2) || []).flatMap((val) => {
    if (typeof val === "number") return [val];
    const indices = [];
    let current = 0;
    let shift = 0;
    for (const byte of val) {
      current |= (byte & 127) << shift;
      if (byte & 128) {
        shift += 7;
      } else {
        indices.push(current);
        current = 0;
        shift = 0;
      }
    }
    return indices;
  });

  const maxTokens = protoFirst(context, 4, 0);
  const contextBreakdown =
    maxTokens > 0
      ? {
          usedTokens: protoFirst(context, 1, 0),
          maxTokens,
          categories: (breakdown.get(1) || []).map((raw, idx) => {
            const group = decodeProtoFields(raw);
            const children = (group.get(5) || []).map((childRaw) => {
              const child = decodeProtoFields(childRaw);
              return {
                label: protoString(child, 1),
                tokens: protoFirst(child, 3, 0),
              };
            });
            return {
              key: `group-${idx}`,
              label: protoString(group, 1),
              tokens: protoFirst(group, 4, 0),
              children,
            };
          }),
        }
      : null;

  return {
    executionId: protoString(gen, 4),
    error: protoString(gen, 5),
    stepIndices,
    modelName: protoString(chat, 21) || protoString(chat, 19),
    inputTokens: protoFirst(usage, 2, 0),
    cacheReadTokens: protoFirst(usage, 5, 0),
    outputTokens: protoFirst(usage, 3, 0),
    thinkingTokens: protoFirst(usage, 9, 0),
    responseTokens: protoFirst(usage, 10, 0),
    ttftMs: protoTimestampMs(protoFirst(chat, 11)),
    streamingMs: protoTimestampMs(protoFirst(chat, 12)),
    contextBreakdown,
  };
}

function decodeCheckpointSummaryTokens(stepPayload) {
  if (!stepPayload || !stepPayload.length) return 0;
  try {
    const payload = decodeProtoFields(stepPayload);
    const cp = protoNested(payload, 30);
    if (!cp.size) return 0;
    let tokens = estimateTextTokens(protoString(cp, 5));
    for (const reqBuf of cp.get(30) || []) {
      if (typeof reqBuf === "number") continue;
      tokens += estimateTextTokens(protoString(decodeProtoFields(reqBuf), 1));
    }
    const artifactCount = (cp.get(14) || []).length;
    tokens += Math.min(artifactCount, 200) * 35;
    return tokens > 0 ? Math.max(500, tokens) : 0;
  } catch {
    return 0;
  }
}

export function readConversationDb(dbPath, walPath = `${dbPath}-wal`, options = {}) {
  if (!DatabaseSync || !dbPath || !fs.existsSync(dbPath)) {
    return { available: false, reason: DatabaseSync ? "missing" : "no_sqlite" };
  }

  const stamp = [dbPath, walPath]
    .map((p) => {
      try {
        const st = fs.statSync(p);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return "";
      }
    })
    .join("|");

  const cached = DB_CACHE.get(dbPath);
  if (!options.force && cached && cached.stamp === stamp) {
    return cached.value;
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=1000;");

    const generations = [];
    const genByStepIndex = new Map();
    try {
      for (const row of db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx").all()) {
        try {
          const decoded = { index: row.idx, ...decodeGenerationMetadata(row.data) };
          generations.push(decoded);
          for (const si of decoded.stepIndices) {
            genByStepIndex.set(si, decoded);
          }
        } catch {
          // Skip incomplete/corrupted row gracefully
        }
      }
    } catch {
      // gen_metadata table absent in older/newer schema
    }

    const times = new Map();
    const checkpointSteps = new Map();
    try {
      const cols = db
        .prepare("PRAGMA table_info(steps)")
        .all()
        .map((c) => c.name);
      const hasStepType = cols.includes("step_type");
      const hasStatus = cols.includes("status");
      const hasPayload = cols.includes("step_payload");
      const sql = hasStepType
        ? `SELECT idx, step_type${hasStatus ? ", status" : ""}${hasPayload ? ", step_payload" : ""}, metadata FROM steps ORDER BY idx`
        : "SELECT idx, metadata FROM steps ORDER BY idx";

      for (const row of db.prepare(sql).all()) {
        if (hasStepType && row.step_type === 23) {
          const summaryTokens = hasPayload
            ? decodeCheckpointSummaryTokens(row.step_payload)
            : 0;
          checkpointSteps.set(row.idx, {
            stepIndex: row.idx,
            status: hasStatus ? row.status : null,
            summaryTokens,
          });
        }
        try {
          const f = decodeProtoFields(row.metadata);
          times.set(row.idx, {
            createdMs: protoTimestampMs(protoFirst(f, 1)),
            viewableMs: protoTimestampMs(protoFirst(f, 6)),
            finishedMs: protoTimestampMs(protoFirst(f, 7)),
            completedMs: protoTimestampMs(protoFirst(f, 8)),
            startedMs: protoTimestampMs(protoFirst(f, 32)),
          });
        } catch {
          // Skip unparseable metadata blob
        }
      }
    } catch {
      // steps table unavailable
    }

    const value = {
      available: true,
      generations,
      genByStepIndex,
      times,
      checkpointSteps,
    };
    DB_CACHE.set(dbPath, { stamp, value });
    if (DB_CACHE.size > MAX_DB_CACHE) {
      DB_CACHE.delete(DB_CACHE.keys().next().value);
    }
    return value;
  } catch (err) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function clearDbCache() {
  DB_CACHE.clear();
}
