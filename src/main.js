<!-- AgentWorks Mock 产出 | 任务: 核心功能实现 -->
// 实现「写一个两数相加的命令行小工具并附 README」的核心代码，包含清晰入口与可复用函数。
import { add } from './core.js';

export function main(a, b) {
  return add(a, b);
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}`) {
  console.log('result =', main(2, 3));
}
