import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

export function getHomeDir() {
  if (process.platform === "win32") {
    const driveHome =
      process.env.HOMEDRIVE && process.env.HOMEPATH
        ? `${process.env.HOMEDRIVE}${process.env.HOMEPATH}`
        : "";
    return process.env.USERPROFILE || driveHome || process.env.HOME || os.homedir();
  }
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

export function getGeminiHome() {
  if (process.env.GEMINI_HOME?.trim()) {
    return path.resolve(process.env.GEMINI_HOME.trim());
  }
  return path.join(getHomeDir(), ".gemini");
}

export function isValidConversationId(id) {
  return typeof id === "string" && VALID_ID_RE.test(id);
}

/**
 * Returns ordered candidate data roots: Desktop Antigravity 2.0 + agy CLI.
 * Custom overrides via options.roots or env AGY_TRACE_DATA_DIRS (path.delimiter separated).
 */
export function discoverDataRoots(options = {}) {
  if (Array.isArray(options.roots) && options.roots.length > 0) {
    return options.roots.map((r, idx) =>
      typeof r === "string"
        ? { source: idx === 0 ? "desktop" : "cli", dir: path.resolve(r) }
        : { source: r.source || "desktop", dir: path.resolve(r.dir) },
    );
  }
  if (process.env.AGY_TRACE_DATA_DIRS?.trim()) {
    return process.env.AGY_TRACE_DATA_DIRS.split(path.delimiter)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((dir, idx) => ({
        source: dir.toLowerCase().includes("cli") ? "cli" : idx === 0 ? "desktop" : "other",
        dir: path.resolve(dir),
      }));
  }

  const geminiHome = getGeminiHome();
  const desktopDir = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim()
    ? path.resolve(process.env.ANTIGRAVITY_APP_DATA_DIR.trim())
    : path.join(geminiHome, "antigravity");
  const cliDir = process.env.ANTIGRAVITY_CLI_DATA_DIR?.trim()
    ? path.resolve(process.env.ANTIGRAVITY_CLI_DATA_DIR.trim())
    : path.join(geminiHome, "antigravity-cli");

  const roots = [{ source: "desktop", dir: desktopDir }];
  if (path.resolve(cliDir) !== path.resolve(desktopDir)) {
    roots.push({ source: "cli", dir: cliDir });
  }
  return roots;
}

export function getConversationPaths(rootDir, conversationId) {
  const brainDir = path.join(rootDir, "brain", conversationId);
  const logsDir = path.join(brainDir, ".system_generated", "logs");
  const stepsDir = path.join(brainDir, ".system_generated", "steps");
  return {
    rootDir,
    conversationId,
    brainDir,
    logsDir,
    stepsDir,
    transcriptPath: path.join(logsDir, "transcript.jsonl"),
    transcriptFullPath: path.join(logsDir, "transcript_full.jsonl"),
    dbPath: path.join(rootDir, "conversations", `${conversationId}.db`),
    dbWalPath: path.join(rootDir, "conversations", `${conversationId}.db-wal`),
  };
}

export function locateConversation(conversationId, options = {}) {
  if (!isValidConversationId(conversationId)) return null;
  const roots = discoverDataRoots(options);
  for (const root of roots) {
    const p = getConversationPaths(root.dir, conversationId);
    if (fs.existsSync(p.transcriptPath)) {
      return { ...p, source: root.source };
    }
  }
  return null;
}

export function resolvePluginDataDir(cliDataDir) {
  if (cliDataDir?.trim()) return path.resolve(cliDataDir.trim());
  if (process.env.PLUGIN_DATA?.trim()) return path.resolve(process.env.PLUGIN_DATA.trim());
  return path.join(getGeminiHome(), "antigravity", "plugin_data", "agy-trace");
}
