<!-- AgentWorks Mock 产出 | 任务: 核心功能实现 -->
// 实现「写一个两数相加的命令行小工具并附 README」的核心代码，包含清晰入口与可复用函数。
export function add(a, b) {
  if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('add 只接受数字');
  return a + b;
}
