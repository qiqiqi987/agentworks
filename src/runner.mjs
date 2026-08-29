import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { lineSplitter } from './util.mjs';
import { runMockAgent } from './mockagent.mjs';
import { DEFAULT_PROMPT_FILE_TPL } from './profiles.mjs';

const IS_WIN = process.platform === 'win32';

export function killTree(pid) {
  if (!pid) return;
  if (IS_WIN) {
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
    } catch { /* ignore */ }
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
  }
}

// 统一入口：mock 走内置执行器，CLI 走子进程
export async function runAgent(opts) {
  if (opts.agent?.kind === 'mock') return runMockAgent(opts);
  return runCliAgent(opts);
}

async function runCliAgent({ agent, profile, spawnCmd, prompt, role, cwd, promptsAbs, taskTimeoutMs, onLine, signal, sessionId }) {
  if (!spawnCmd) return { exitCode: -1, text: '', durationMs: 0, killed: false, spawnError: '无可执行文件' };

  // 提示交付：>6000 字符转文件模式，规避 Windows argv 长度/换行截断
  let promptText = prompt;
  if (prompt.length > 6000) {
    fs.mkdirSync(promptsAbs, { recursive: true });
    const file = path.join(promptsAbs, `${Date.now()}-${agent.id}-${role}.md`);
    fs.writeFileSync(file, prompt, 'utf8');
    promptText = (profile.promptFileTpl || DEFAULT_PROMPT_FILE_TPL).split('<file>').join(file);
  }

  const sess = profile.session;
  const sessionMode = sess && (sess.mode === 'stream-json' || sess.mode === 'json');
  let args;
  if (sessionMode) {
    if (!(sess.args || []).some((a) => a.includes('@PROMPT@'))) {
      return { exitCode: -1, text: '', durationMs: 0, killed: false, spawnError: 'profile.session.args 缺少 @PROMPT@ 占位符' };
    }
    const base = (sess.args || []).map((a) => a.split('@PROMPT@').join(promptText));
    // 续接会话：resumeArgs 前置（如 claude --resume <id>）
    args = sessionId && sess.resumeArgs
      ? [...sess.resumeArgs.map((a) => a.split('{SESSION_ID}').join(sessionId)), ...base]
      : base;
  } else {
    const runArgs = profile.runArgs || [];
    if (!runArgs.some((a) => a.includes('@PROMPT@'))) {
      return { exitCode: -1, text: '', durationMs: 0, killed: false, spawnError: 'profile.runArgs 缺少 @PROMPT@ 占位符，提示词无法投递' };
    }
    args = runArgs.map((a) => a.split('@PROMPT@').join(promptText));
  }

  let child;
  try {
    child = spawn(spawnCmd[0], [...spawnCmd.slice(1), ...args], {
      cwd, shell: false, windowsHide: true, detached: !IS_WIN, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, AGENTWORKS_AGENT: agent.id, AGENTWORKS_ROLE: role },
    });
  } catch (err) {
    return { exitCode: -1, text: '', durationMs: 0, killed: false, spawnError: String(err) };
  }

  let killed = false;
  const started = Date.now();
  const textParts = [];
  const errParts = [];      // stderr 单独缓冲，避免混入产物文本
  let sessResult = null;   // stream-json/result 或 json 模式解析出的最终对象
  let sessText = [];       // assistant 事件文本（result 缺失时的退化）

  const handleLine = (line, isErr) => {
    if (sessionMode && !isErr) {
      let obj = null;
      try { obj = JSON.parse(line); } catch { obj = null; }
      if (obj && typeof obj === 'object') {
        if (obj.type === 'result') { sessResult = obj; return; }
        if (obj.type === 'assistant') {
          const t = extractAssistantText(obj);
          if (t) { sessText.push(t); onLine?.(t); }
          return;
        }
        return; // 其余系统事件不进气泡
      }
    }
    (isErr ? errParts : textParts).push(line);
    if (textParts.length > 500) textParts.shift();
    if (errParts.length > 200) errParts.shift();
    onLine?.(line); // stderr 也进气泡（用户看得到报错），但不进产物文本
  };

  const splitter = lineSplitter(handleLine);
  child.stdout?.on('data', (d) => splitter.push(d, false));
  child.stderr?.on('data', (d) => splitter.push(d, true));

  const kill = () => { killed = true; killTree(child.pid); };
  const timer = setTimeout(kill, taskTimeoutMs || 20 * 60 * 1000);
  const onAbort = () => kill();
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const exit = await new Promise((resolve) => {
    child.on('error', (err) => resolve({ code: -1, err: String(err) }));
    child.on('close', (code) => resolve({ code, err: null }));
  });
  clearTimeout(timer);
  if (signal) signal.removeEventListener('abort', onAbort);
  splitter.end();

  let text = textParts.join('\n');
  let outSessionId = null;
  let usage = null;
  if (sessionMode) {
    let obj = sessResult;
    if (!obj && sess.mode === 'json') { try { obj = JSON.parse(text); } catch { obj = null; } }
    if (obj && typeof obj === 'object') {
      if (typeof obj.result === 'string' && obj.result) text = obj.result;
      else if (sessText.length) text = sessText.join('\n');
      outSessionId = typeof obj.session_id === 'string' ? obj.session_id : null;
      const u = obj.usage || {};
      usage = {
        inTok: Number(u.input_tokens) || 0,
        outTok: Number(u.output_tokens) || 0,
        cost: Number(obj.total_cost_usd) || 0,
      };
    } else if (sessText.length) {
      text = sessText.join('\n'); // 无 result 事件：退化为已收集文本，无会话
    } else if (exit.code !== 0 && errParts.length) {
      text = errParts.join('\n').slice(-4000); // 让上层看到真实报错而不是空串
    }
  }

  return {
    exitCode: exit.code,
    text,
    errorText: errParts.join('\n').slice(-4000) || null,
    sessionId: outSessionId,
    usage,
    durationMs: Date.now() - started,
    killed,
    spawnError: exit.err || null,
  };
}

// claude stream-json 的 assistant 事件：message.content 兼容数组块与字符串两种形态
function extractAssistantText(obj) {
  const content = obj?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content.filter((b) => b && b.type === 'text' && b.text).map((b) => b.text).join(' ').trim();
  }
  return '';
}
