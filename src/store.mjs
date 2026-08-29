import fs from 'node:fs';
import path from 'node:path';
import { nowIso } from './util.mjs';

const RING_MAX = 1000;   // SSE 重放环形缓冲
const EVENTS_MAX = 400;  // 内存事件上限

// 单一事实源：agent/task/run 状态 + 事件流。
// patch 走浅合并（merge-protect），帧统一编号供客户端断线重放。
export class Store {
  constructor() {
    this.seq = 0;
    this.agents = new Map();
    this.tasks = new Map();
    this.run = null;
    this.events = [];
    this.frames = [];
    this.broadcast = () => {};
    this.eventsStream = null;
  }

  #frame(frame) {
    frame.seq = ++this.seq;
    this.frames.push(frame);
    if (this.frames.length > RING_MAX) this.frames.shift();
    this.broadcast(frame);
    return frame;
  }

  patch(kind, id, partial, opts = {}) {
    const target = kind === 'run' ? this.run : kind === 'agent' ? this.agents.get(id) : this.tasks.get(id);
    if (!target) return null;
    Object.assign(target, partial);
    target.updatedAt = nowIso();
    // 帧内附带 updatedAt，前端「更新于」才有数据
    if (!opts.silent) this.#frame({ entities: [{ kind, id, patch: { ...partial, updatedAt: target.updatedAt } }] });
    return target;
  }

  emit(type, actor, verb, { object = null, summary = '', importance = 2, refs = [] } = {}) {
    const e = { ts: nowIso(), type, actor, verb, object, summary, importance, refs };
    const f = this.#frame({ delta: e });
    e.seq = f.seq;
    this.events.push(e);
    if (this.events.length > EVENTS_MAX) this.events = this.events.slice(-EVENTS_MAX);
    if (this.eventsStream) {
      try { this.eventsStream.write(JSON.stringify(e) + '\n'); } catch { /* 磁盘问题时丢弃 */ }
    }
    return e;
  }

  openRunFile(dir) {
    try {
      this.eventsStream = fs.createWriteStream(path.join(dir, 'events.jsonl'), { flags: 'a' });
      this.eventsStream.on('error', () => { this.eventsStream = null; }); // 磁盘问题时降级为仅内存
    } catch { this.eventsStream = null; }
  }

  closeRunFile() {
    try { this.eventsStream?.end(); } catch { /* ignore */ }
    this.eventsStream = null;
  }

  replay(afterSeq) {
    return this.frames.filter((f) => f.seq > afterSeq);
  }

  snapshot() {
    return {
      serverSeq: this.seq,
      agents: [...this.agents.values()],
      run: this.run,
      // 会话 ID 是内部调度字段，不对外暴露
      tasks: [...this.tasks.values()].map((t) => {
        const { builderSession, reviewerSession, ...rest } = t;
        void builderSession; void reviewerSession;
        return rest;
      }),
      events: this.events.slice(-200),
    };
  }
}
