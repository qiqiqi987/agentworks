// SSE hub：连接即发全量快照，随后重放 lastSeq 之后的帧，再实时推送。
// 帧两类：patch {seq, entities:[{kind,id,patch}]} / delta {seq, ...event}
export function createSseHub(store) {
  const clients = new Set();
  const heartbeat = setInterval(() => {
    for (const res of clients) {
      if (res.destroyed || res.writableEnded) continue;
      try { res.write(': ping\n\n'); } catch { /* ignore */ }
    }
  }, 15000);
  if (heartbeat.unref) heartbeat.unref();

  function handler(req, res, url) {
    const lastSeq = Number(url.searchParams.get('lastSeq') || 0) || 0;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write('retry: 3000\n\n');
    res.write(`event: state\ndata: ${JSON.stringify(store.snapshot())}\n\n`);
    for (const f of store.replay(lastSeq)) res.write(formatFrame(f));
    clients.add(res);
    res.on('error', () => clients.delete(res)); // 异步写错误（客户端已断开）必须监听，否则崩进程
    req.on('close', () => clients.delete(res));
    req.on('error', () => clients.delete(res));
  }

  function broadcast(frame) {
    const out = formatFrame(frame);
    for (const res of clients) {
      if (res.destroyed || res.writableEnded) continue;
      try { res.write(out); } catch { /* ignore */ }
    }
  }

  function close() {
    clearInterval(heartbeat);
    for (const res of clients) { try { res.end(); } catch { /* ignore */ } }
    clients.clear();
  }

  return { handler, broadcast, close };
}

function formatFrame(f) {
  if (f.entities) return `event: patch\ndata: ${JSON.stringify(f)}\n\n`;
  return `event: delta\ndata: ${JSON.stringify({ seq: f.seq, ...f.delta })}\n\n`;
}
