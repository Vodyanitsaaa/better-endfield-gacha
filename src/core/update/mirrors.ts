import fs from "node:fs";
import path from "node:path";
import { VERSION } from "../../version.js";
import {
  defaultUpdateSettings,
  mergeUpdateSettingsPatch,
  parseUpdateSettingsObject,
} from "./mirrors-pure.js";
import type { UpdateSettings } from "./types.js";

export * from "./mirrors-pure.js";

const SETTINGS_FILE = "update-settings.json";

export function readUpdateSettings(dataDir: string, currentVersion = VERSION): UpdateSettings {
  const defaults = defaultUpdateSettings(currentVersion);
  if (!dataDir || dataDir === ":memory:") return defaults;
  const file = path.join(dataDir, SETTINGS_FILE);
  if (!fs.existsSync(file)) return defaults;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown;
    return parseUpdateSettingsObject(raw, currentVersion);
  } catch {
    return defaults;
  }
}

export function writeUpdateSettings(
  dataDir: string,
  patch: Partial<UpdateSettings>,
  currentVersion = VERSION,
): UpdateSettings {
  const prev = readUpdateSettings(dataDir, currentVersion);
  const next = mergeUpdateSettingsPatch(prev, patch);

  if (dataDir && dataDir !== ":memory:") {
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, SETTINGS_FILE);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
  }
  return next;
}
