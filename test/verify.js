<!-- AgentWorks Mock 产出 | 任务: 验证脚本 -->
// 提供最小验证脚本证明功能正确。
export function add(a, b) {
  if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('add 只接受数字');
  return a + b;
}
