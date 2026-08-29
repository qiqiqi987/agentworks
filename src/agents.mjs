// 团队名册：agent 记录同步、角色指派（边界规则见 SPEC §5）、builder 补位
export class Roster {
  constructor(store) {
    this.store = store;
  }

  // 重扫后同步记录；忙碌中的 agent 只更新元信息，不抢状态
  sync(records) {
    const seen = new Set();
    for (const rec of records) {
      seen.add(rec.id);
      const cur = this.store.agents.get(rec.id);
      if (cur && cur.status === 'busy') {
        this.store.patch('agent', rec.id, { version: rec.version, health: rec.health, score: rec.score, detail: rec.detail });
      } else {
        this.store.agents.set(rec.id, { ...rec, role: 'idle', currentTaskId: null });
        this.store.patch('agent', rec.id, { ...rec, role: 'idle', currentTaskId: null });
      }
    }
    for (const [id, a] of [...this.store.agents]) {
      if (!seen.has(id) && a.status !== 'busy') {
        // 先广播移除再删，否则 patch 找不到实体、帧发不出去，前端会残留
        this.store.patch('agent', id, { status: 'disabled', detail: '已从名册移除' });
        this.store.agents.delete(id);
      }
    }
    const avail = [...this.store.agents.values()].filter((a) => a.status === 'available').length;
    this.store.emit('agent', 'system', 'rescan', { summary: `名册同步完成：${avail} 个 agent 可用`, importance: 3 });
  }

  available() {
    return [...this.store.agents.values()].filter((a) => a.status === 'available');
  }

  // 角色指派：nReal≥3 lead+reviewer+builders；=2 lead+reviewer（lead 兼 builder）；=1 全兼（自审降级）；否则 mock
  assignCast({ preferIds } = {}) {
    let pool = this.available();
    if (preferIds?.length) {
      const filtered = pool.filter((a) => preferIds.includes(a.id));
      if (filtered.length) pool = filtered;
    }
    const real = pool.filter((a) => a.kind === 'cli').sort((x, y) => y.score - x.score);
    const mocks = pool.filter((a) => a.kind === 'mock');
    let cast = null;
    if (real.length >= 3) {
      cast = { leadId: real[0].id, reviewerId: real[1].id, builderIds: real.slice(2).map((a) => a.id), buildersEmpty: false };
    } else if (real.length === 2) {
      cast = { leadId: real[0].id, reviewerId: real[1].id, builderIds: [], buildersEmpty: true };
    } else if (real.length === 1) {
      cast = { leadId: real[0].id, reviewerId: real[0].id, builderIds: [real[0].id], buildersEmpty: false };
    } else if (mocks.length >= 3) {
      cast = { leadId: mocks[0].id, reviewerId: mocks[1].id, builderIds: mocks.slice(2).map((a) => a.id), buildersEmpty: false };
    } else if (mocks.length === 2) {
      cast = { leadId: mocks[0].id, reviewerId: mocks[1].id, builderIds: [], buildersEmpty: true };
    } else if (mocks.length === 1) {
      cast = { leadId: mocks[0].id, reviewerId: mocks[0].id, builderIds: [mocks[0].id], buildersEmpty: false };
    }
    if (!cast) return null;
    this.store.patch('agent', cast.leadId, { role: 'lead' });
    if (cast.reviewerId !== cast.leadId) this.store.patch('agent', cast.reviewerId, { role: 'reviewer' });
    for (const id of cast.builderIds) {
      if (id !== cast.leadId && id !== cast.reviewerId) this.store.patch('agent', id, { role: 'builder' });
    }
    return cast;
  }

  // 空闲 builder：优先正式 builder → 任意空闲 mock 补位 → builders 为空时 lead 兼任
  freeBuilder(cast) {
    const agents = [...this.store.agents.values()];
    for (const id of cast.builderIds) {
      const a = agents.find((x) => x.id === id);
      if (a?.status === 'available') return a;
    }
    for (const a of agents) {
      if (a.kind === 'mock' && a.status === 'available') return a;
    }
    if (!cast.builderIds.length) {
      const lead = agents.find((x) => x.id === cast.leadId);
      if (lead?.status === 'available') return lead;
    }
    return null;
  }
}
