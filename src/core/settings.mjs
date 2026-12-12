import fs from "node:fs";
import path from "node:path";
import { DEFAULT_SETTINGS, mergeSettings } from "./constants.mjs";

export class SettingsStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, "settings.json");
    this.current = this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
        return mergeSettings(DEFAULT_SETTINGS, raw);
      }
    } catch {
      // Fallback to defaults if corrupted
    }
    return structuredClone(DEFAULT_SETTINGS);
  }

  get() {
    return structuredClone(this.current);
  }

  update(patch) {
    this.current = mergeSettings(this.current, patch);
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.current, null, 2), "utf8");
    } catch {
      // Keep in-memory settings even if disk write fails
    }
    return this.get();
  }

  reset() {
    this.current = structuredClone(DEFAULT_SETTINGS);
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.current, null, 2), "utf8");
    } catch {
      // ignore
    }
    return this.get();
  }
}
