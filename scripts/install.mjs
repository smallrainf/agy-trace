#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PLUGIN_NAME = "agy-trace";
const MCP_SERVER_NAME = "agy-trace_trace";

const RUNTIME_FILES = [
  "plugin.json",
  "mcp_config.json",
  "assets/logo.svg",
  "dist/mcp-server.mjs",
  "dist/trace-app.html",
  "README.md",
  "LICENSE",
];

function getHomeDir() {
  if (process.platform === "win32") {
    const driveHome =
      process.env.HOMEDRIVE && process.env.HOMEPATH
        ? `${process.env.HOMEDRIVE}${process.env.HOMEPATH}`
        : "";
    return process.env.USERPROFILE || driveHome || process.env.HOME || os.homedir();
  }
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

function getGlobalPluginDir() {
  const geminiHome = process.env.GEMINI_HOME?.trim()
    ? path.resolve(process.env.GEMINI_HOME.trim())
    : path.join(getHomeDir(), ".gemini");
  return path.join(geminiHome, "config", "plugins", PLUGIN_NAME);
}

async function refreshAntigravityMcpServer() {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS || "localhost:5387";
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
  if (!csrf) return { refreshed: false, reason: "no_csrf_env" };
  try {
    const res = await fetch(
      `http://${lsAddr}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-codeium-csrf-token": csrf,
        },
        body: JSON.stringify({ serverName: MCP_SERVER_NAME }),
      },
    );
    return { refreshed: res.ok, status: res.status };
  } catch (err) {
    return {
      refreshed: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

async function queryLanguageServerPlugin() {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS || "localhost:5387";
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
  if (!csrf) return null;
  try {
    const res = await fetch(
      `http://${lsAddr}/exa.language_server_pb.LanguageServerService/GetAllPlugins`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-codeium-csrf-token": csrf,
        },
        body: JSON.stringify({}),
      },
    );
    if (!res.ok) return null;
    const data = await res.json();
    const plugins = Array.isArray(data?.plugins) ? data.plugins : [];
    const hit = plugins.find(
      (p) =>
        p?.name === PLUGIN_NAME ||
        String(p?.path || "")
          .replace(/\\/g, "/")
          .endsWith(`/${PLUGIN_NAME}`),
    );
    if (!hit) return { found: false, totalPlugins: plugins.length };
    return {
      found: true,
      name: hit.name,
      disabled: Boolean(hit.disabled),
      mcpServers: (hit.mcpServers || []).map((m) => m.name),
    };
  } catch {
    return null;
  }
}

async function installPlugin() {
  const targetDir = getGlobalPluginDir();
  fs.mkdirSync(targetDir, { recursive: true });

  const missing = RUNTIME_FILES.filter(
    (rel) => !fs.existsSync(path.join(REPO_ROOT, rel)),
  );
  if (missing.length > 0) {
    console.error(`[install] Missing build artifacts: ${missing.join(", ")}. Run npm run build first.`);
    process.exit(1);
  }

  for (const rel of RUNTIME_FILES) {
    const src = path.join(REPO_ROOT, rel);
    const dst = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  console.log(`[install] Installed ${PLUGIN_NAME} to ${targetDir}`);

  const refresh = await refreshAntigravityMcpServer();
  console.log("[install] RefreshMcpServers:", JSON.stringify(refresh));

  const status = await queryLanguageServerPlugin();
  if (status) {
    console.log("[install] Antigravity plugin discovery:", JSON.stringify(status));
  }
}

async function verifyPlugin() {
  const targetDir = getGlobalPluginDir();
  const checks = RUNTIME_FILES.map((rel) => ({
    file: rel,
    exists: fs.existsSync(path.join(targetDir, rel)),
  }));
  const allOk = checks.every((c) => c.exists);
  console.log("[verify] Target:", targetDir);
  console.log("[verify] Files:", JSON.stringify(checks, null, 2));
  const status = await queryLanguageServerPlugin();
  console.log("[verify] LanguageServer:", JSON.stringify(status));
  if (!allOk) process.exit(1);
}

const cmd = process.argv[2] || "install";
if (cmd === "verify") {
  await verifyPlugin();
} else {
  await installPlugin();
}
