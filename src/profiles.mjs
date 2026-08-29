import { deepMerge } from './util.mjs';

export const DEFAULT_PROMPT_FILE_TPL = '请阅读并完成文件 <file> 中的任务，产出物直接写入当前目录。';

// 声明式 agent profile 矩阵（借鉴 munder-difflin agentProvider + vibe-kanban default_profiles）
// flag 以常见版本为准；不同版本可经 agentworks.config.json 的 profiles 键覆盖
export const DEFAULT_PROFILES = {
  claude: {
    bin: 'claude',
    detect: { configFiles: ['~/.claude.json'], pathLookup: true },
    versionArgs: ['--version'],
    runArgs: ['-p', '@PROMPT@', '--output-format', 'text', '--max-turns', '60', '--permission-mode', 'acceptEdits'],
    // 会话复用：stream-json 逐行事件（assistant 文本/最终 result 含 session_id+usage）
    session: {
      mode: 'stream-json',
      args: ['-p', '@PROMPT@', '--output-format', 'stream-json', '--verbose', '--max-turns', '60', '--permission-mode', 'acceptEdits'],
      resumeArgs: ['--resume', '{SESSION_ID}'],
    },
  },
  codex: {
    bin: 'codex',
    detect: { configFiles: ['~/.codex'], pathLookup: true },
    versionArgs: ['--version'],
    runArgs: ['exec', '--full-auto', '@PROMPT@'],
  },
  gemini: {
    bin: 'gemini',
    detect: { configFiles: ['~/.gemini'], pathLookup: true },
    versionArgs: ['--version'],
    runArgs: ['-y', '-p', '@PROMPT@'],
  },
  qwen: {
    bin: 'qwen',
    detect: { configFiles: ['~/.qwen'], pathLookup: true },
    versionArgs: ['--version'],
    runArgs: ['-y', '-p', '@PROMPT@'],
  },
  opencode: {
    bin: 'opencode',
    detect: { configFiles: ['~/.config/opencode'], pathLookup: true },
    versionArgs: ['--version'],
    runArgs: ['run', '@PROMPT@'],
  },
  'cursor-agent': {
    bin: 'cursor-agent',
    detect: { configFiles: ['~/.cursor'], pathLookup: true },
    versionArgs: ['--version'],
    runArgs: ['-p', '@PROMPT@', '--force'],
  },
  aider: {
    bin: 'aider',
    detect: { configFiles: [], pathLookup: true },
    versionArgs: ['--version'],
    runArgs: ['--yes-always', '--no-auto-commits', '--message', '@PROMPT@'],
  },
  copilot: {
    bin: 'copilot',
    detect: { configFiles: ['~/.copilot'], pathLookup: true },
    versionArgs: ['--version'],
    runArgs: ['--allow-all-tools', '-p', '@PROMPT@'],
  },
};

const BYPASS_RE = /full-auto|--force|bypass|--yolo|dangerously/i;

export function isBypassProfile(profile) {
  return BYPASS_RE.test((profile.runArgs || []).join(' '));
}

export function buildProfiles(userConfig) {
  return deepMerge(structuredClone(DEFAULT_PROFILES), userConfig?.profiles || {});
}
