import fs from 'node:fs';
import path from 'node:path';
import { safeJoin, sleep } from './util.mjs';

// 内置演示员工：与 CLI agent 走同一 runner 接口，保证零 CLI 环境下全流程可演示
export async function runMockAgent({ agent, role, prompt, cwd, onLine, signal, ctx = {} }) {
  const started = Date.now();
  let text = '';
  const say = async (line, ms = 700) => { onLine?.(line); await sleep(ms, signal); };
  const step = ctx.step || '';

  if (role === 'builder') {
    const task = ctx.task || {};
    await say(`收到任务「${task.title}」，开始规划实现…`);
    const files = Array.isArray(task.files) ? task.files : [];
    for (const rel of files) {
      const abs = safeJoin(cwd, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, renderFile(rel, task), 'utf8');
      await say(`已写入 ${rel}`);
    }
    await say('自检通过，交付。');
    text = `完成 ${files.length} 个文件：${files.join(', ')}`;
  } else if (role === 'reviewer') {
    await say('开始评审…', 500);
    text = mockReview(ctx);
    await say('评审完成。', 300);
  } else { // lead
    if (step === 'spec' || step === 'spec_revise') {
      const { markdown, tasks } = mockSpec(ctx.goal || prompt, step === 'spec_revise');
      try { fs.writeFileSync(safeJoin(cwd, 'SPEC.md'), markdown, 'utf8'); } catch { /* cwd 不可写时跳过 */ }
      await say('需求已分析，任务已拆分。');
      text = `${markdown}\n<tasks-json>\n${JSON.stringify({ tasks }, null, 2)}\n</tasks-json>`;
    } else if (step === 'summary') {
      const summary = mockSummary(ctx);
      try { fs.writeFileSync(safeJoin(cwd, 'SUMMARY.md'), summary, 'utf8'); } catch { /* ignore */ }
      await say('出厂总结已写入 SUMMARY.md。');
      text = summary;
    } else {
      await say('处理中…', 400);
      if (step === 'conflict') text = '冲突已标记，请人工确认合并结果。';
      else text = '<review-json>\n{"verdict":"approve","issues":[]}\n</review-json>';
    }
  }

  // 内置会话支持：伪 sessionId + 按 text 长度合成 usage，保证统计/复用路径可演示
  const sessionId = `sess-${agent.id}-${step || role}-${Date.now().toString(36)}`;
  const usage = {
    inTok: Math.ceil(String(prompt).length / 3),
    outTok: Math.ceil(String(text).length / 3),
    cost: +(Math.ceil(String(text).length / 3) * 0.00002).toFixed(5),
  };
  return { exitCode: 0, text, sessionId, usage, durationMs: Date.now() - started, killed: false, spawnError: null };
}

function mockSpec(goal, revised) {
  const tasks = [
    { id: 't1', title: '脚手架与使用文档', description: `为「${goal}」创建项目说明与运行方式文档。`, files: ['README.md'], acceptance: 'README.md 包含功能说明与运行方式' },
    { id: 't2', title: '核心功能实现', description: `实现「${goal}」的核心代码，包含清晰入口与可复用函数。`, files: ['src/core.js', 'src/main.js'], acceptance: '代码可运行，入口调用核心函数' },
    { id: 't3', title: '验证脚本', description: '提供最小验证脚本证明功能正确。', files: ['test/verify.js'], acceptance: '验证脚本可执行且输出通过' },
  ];
  const markdown = [
    `# SPEC${revised ? '（修订版）' : ''}`,
    '',
    `## 目标`,
    goal,
    '',
    '## 非目标',
    '- 不引入第三方依赖',
    '- 不做部署配置',
    '',
    '## 任务拆分',
    ...tasks.map((t) => `- **${t.id} ${t.title}**：${t.description}（文件：${t.files.join(', ')}；验收：${t.acceptance}）`),
    '',
    '## 运行方式',
    '- node src/main.js',
    '- node test/verify.js',
  ].join('\n');
  return { markdown, tasks };
}

function mockReview(ctx) {
  const task = ctx.task;
  const fixRounds = task?.fixRounds ?? ctx.fixRounds ?? 0;
  const hasOpen = (task?.issues || []).some((i) => i.status === 'open');
  if (ctx.step === 'spec_review') {
    return '<review-json>\n{"verdict":"approve","issues":[]}\n</review-json>';
  }
  if (!hasOpen && fixRounds === 0) {
    return '<review-json>\n{"verdict":"revise","issues":[{"severity":"low","body":"补充使用示例，确保交付物可直接运行验证。"}]}\n</review-json>';
  }
  return '<review-json>\n{"verdict":"approve","issues":[]}\n</review-json>';
}

function mockSummary(ctx) {
  const run = ctx.run || {};
  const tasks = ctx.tasks || [];
  const lines = [
    '# SUMMARY（内置 Mock 团队产出）',
    '',
    `## 目标`,
    run.goal || '',
    '',
    '## 完成情况',
    ...tasks.map((t) => `- ${t.status === 'done' ? '✅' : t.status === 'failed' ? '⚠️' : '⏳'} ${t.title}（${t.status}${t.issues?.length ? `，issues ${t.issues.length}` : ''}）`),
    '',
    '## 如何运行',
    '- 见 README.md 与 test/verify.js',
    '',
    '## 遗留问题',
    '- Mock 团队产出为演示骨架，接入真实 CLI 后由真实 agent 生成正式实现',
  ];
  return lines.join('\n');
}

function renderFile(rel, task) {
  const ext = path.extname(rel).toLowerCase();
  const header = `<!-- AgentWorks Mock 产出 | 任务: ${task.title} -->\n`;
  if (ext === '.md') {
    return `${header}# ${task.title}\n\n${task.description || ''}\n\n## 使用\n\n\`\`\`\nnode src/main.js\n\`\`\`\n\n验收：${task.acceptance || '—'}\n`;
  }
  if (ext === '.js' || ext === '.mjs') {
    const name = path.basename(rel, ext);
    const isMain = /main/.test(name);
    return `${header}// ${task.description || task.title}\n` + (isMain
      ? `import { add } from './core.js';\n\nexport function main(a, b) {\n  return add(a, b);\n}\n\nif (import.meta.url === \`file://\${process.argv[1].replace(/\\\\/g, '/')}\`) {\n  console.log('result =', main(2, 3));\n}\n`
      : `export function add(a, b) {\n  if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('add 只接受数字');\n  return a + b;\n}\n`);
  }
  return `${header}${task.title}\n${task.description || ''}\n`;
}
