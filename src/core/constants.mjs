export const PLUGIN_NAME = "agy-trace";
export const PLUGIN_DISPLAY_NAME = "Agy Trace";
export const PLUGIN_VERSION = "0.1.0";
export const MCP_SERVER_NAME = "agy-trace_trace";
export const APP_RESOURCE_URI = "ui://trace/app.html";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";

export const DEFAULT_SETTINGS = {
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
  export: {
    redactByDefault: true,
    minimalByDefault: false,
  },
  ui: {
    pollIntervalMs: 3000,
    defaultRankingTab: "delta",
    maxSubagentDepth: 5,
  },
};

export function mergeSettings(base, patch) {
  if (!patch || typeof patch !== "object") return structuredClone(base);
  const out = structuredClone(base);
  for (const section of ["thresholds", "export", "ui"]) {
    if (patch[section] && typeof patch[section] === "object") {
      for (const [k, v] of Object.entries(patch[section])) {
        if (k in out[section] && typeof v === typeof out[section][k]) {
          if (typeof v === "number" && !Number.isFinite(v)) continue;
          out[section][k] = v;
        }
      }
    }
  }
  return out;
}

export function sliceUtf8Bytes(str, maxBytes) {
  if (!str || Buffer.byteLength(str, "utf8") <= maxBytes) return str || "";
  const buf = Buffer.from(str, "utf8");
  let end = Math.min(buf.length, maxBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

export function estimateTextTokens(text = "") {
  if (!text || typeof text !== "string") return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 1.15 + other / 3.8);
}
