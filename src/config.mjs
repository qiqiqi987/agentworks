import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deepMerge } from './util.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONFIG_FILE = path.join(ROOT, 'agentworks.config.json');
export const RUNS_DIR = path.join(ROOT, 'runs');

export const VERSION = '1.4.0';

const DEFAULTS = {
  port: 4310,
  maxParallel: 3,
  mockEnabled: true,
  taskTimeoutMs: 20 * 60 * 1000,
  silentWarnMs: 120 * 1000,
  gates: { spec: true, ship: true }, // 人工闸门默认开启（规格评审后 / 出货前）
  profiles: {}, // 用户对 agent profile 的覆盖，见 profiles.mjs
};

export function loadConfig() {
  let user = {};
  try { user = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { /* 无用户配置 */ }
  return deepMerge(structuredClone(DEFAULTS), user);
}

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') out.port = Number(argv[++i]);
    else if (argv[i] === '--mock-off') out.mockEnabled = false;
  }
  return out;
}
