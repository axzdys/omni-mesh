/**
 * AgentSession — WebSocket Hibernation API version.
 * Connection persists at Cloudflare's edge; DO evicted between messages.
 * Duration only accrues during message processing wake-ups.
 */
import { AgentMsg, BinaryKind, envelope, type ExecResultPayload, type ExecStreamPayload, type FileDirection, type FileTransferAckPayload, type MetricsPayload, type PtyClosedPayload } from '@omni/shared';
import type { Env } from '../env';
import { id as newId, json, logHubStub, schedulerStub, terminalStub, utf8, xferKey } from '../util';
import { archiveLog, finishTask, insertMetrics, logKey, markTaskRunning, setNodeStatus, tasksForNodeNeedingFail, touchNode, audit, getNode } from '../db';
import { verifyNodeToken } from '../crypto';
import { pushEvent } from '../events';
import { raiseAlert } from '../webhook';

const HEARTBEAT_STALE_MS = 180_000;
const LOG_ARCHIVE_THRESHOLD = 64_000;
const INLINE_TAIL = 8_000;
const enc = new TextEncoder();
const dec = new TextDecoder();

/** Transfer keeps this long after completion before the meta row is dropped. */
const XFER_META_TTL_MS = 60 * 60_000;
/** A pending transfer with no progress for this long is considered dead. */
const XFER_STALE_MS = 120_000;
/** Hard cap on a single transferred file (matches the API guard). */
const XFER_MAX_BYTES = 8 * 1024 * 1024;
/** Agent-side chunk size; also the size used for upload frames. */
const XFER_CHUNK_BYTES = 256 * 1024;

/**
 * File transfer state. Held in DO storage, never in instance memory: the
 * object is evicted between websocket messages, so an in-memory buffer (the
 * pre-hibernation design) cannot survive a transfer. Chunk payloads go
 * straight to R2, so a transfer is rebuildable from storage at any point.
 */
interface XferMeta {
  transferId: string;
  nodeId: string;
  direction: FileDirection;
  path: string;
  status: 'pending' | 'ready' | 'failed';
  /** download: bytes received so far; upload: declared total size. */
  size: number;
  /** next chunk index — only meaningful for downloads. */
  seq: number;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

function xferMetaKey(transferId: string): string {
  return `xfer:${transferId}`;
}

interface PtyBridge {
  ptyId: string;
  cols: number;
  rows: number;
  shell?: string;
}

export class AgentSession {
  /**
   * Serialises file-transfer state changes. Hibernation API callbacks are NOT
   * guaranteed to run one at a time: concurrent webSocketMessage invocations
   * each read the same chunk counter and overwrite each other's R2 object.
   */
  private xferLock: Promise<unknown> = Promise.resolve();

  constructor(private state: DurableObjectState, private env: Env) {}

  private withXferLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.xferLock.then(fn, fn);
    this.xferLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ─── Hibernation entry points ──────────────────────────────────────────

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const nodeId = await this.state.storage.get<string>("nodeId") ?? "";
    if (typeof message === 'string') {
      let msg: { t: string; d?: unknown };
      try { msg = JSON.parse(message); } catch { return; }
      await this.handleAgentMessage(ws, nodeId, msg);
    } else if (message instanceof ArrayBuffer) {
      await this.handleAgentBinary(nodeId, new Uint8Array(message));
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    // A newer connection supersedes this one: its AgentSession already adopted
    // the node, so don't flip the node back to offline from the stale socket.
    const stillOpen = this.state.getWebSockets('agent').filter((s) => s !== ws);
    if (stillOpen.length > 0) return;
    await this.onAgentDisconnected(reason || 'closed', code === 4002);
  }

  // ─── Internal API (called by Worker / other DOs) ───────────────────────

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/ws') return this.handleAgentWs(request);

    if (path === '/dispatch' && request.method === 'POST') {
      const { message } = (await request.json()) as { message: { t: string; d: unknown } };
      return this.dispatchMessage(message);
    }

    if (path === '/cancel' && request.method === 'POST') {
      const { taskId } = (await request.json()) as { taskId: string };
      this.sendToAgent(envelope(AgentMsg.EXEC_CANCEL, { taskId }));
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
    }

    if (path === '/pty-attach' && request.method === 'POST') {
      const { ptyId, cols, rows, shell } = (await request.json()) as { ptyId: string; cols: number; rows: number; shell?: string };
      if (!this.getAgentSocket()) return new Response(JSON.stringify({ ok: false, error: 'agent offline' }), { status: 409 });
      const bridges = await this.loadBridges();
      bridges.set(ptyId, { ptyId, cols: cols || 80, rows: rows || 24, shell });
      await this.saveBridges(bridges);
      this.sendToAgent(envelope(AgentMsg.PTY_OPEN, { ptyId, cols: cols || 80, rows: rows || 24, shell }));
      return new Response('ok');
    }

    if (path === '/pty-input' && request.method === 'POST') {
      const buf = new Uint8Array(await request.arrayBuffer());
      const ws = this.getAgentSocket();
      if (ws) {
        const idBytes = utf8(request.headers.get('x-omni-pty') ?? '');
        const frame = new Uint8Array(2 + idBytes.length + buf.length);
        frame[0] = BinaryKind.PTY_DATA;
        frame[1] = idBytes.length;
        frame.set(idBytes, 2);
        frame.set(buf, 2 + idBytes.length);
        ws.send(frame);
      }
      return new Response('ok');
    }

    if (path === '/pty-resize' && request.method === 'POST') {
      const { ptyId, cols, rows } = (await request.json()) as { ptyId: string; cols: number; rows: number };
      this.sendToAgent(envelope(AgentMsg.PTY_RESIZE, { ptyId, cols, rows }));
      return new Response('ok');
    }

    if (path === '/pty-close' && request.method === 'POST') {
      const { ptyId } = (await request.json()) as { ptyId: string };
      const bridges = await this.loadBridges();
      bridges.delete(ptyId);
      await this.saveBridges(bridges);
      this.sendToAgent(envelope(AgentMsg.PTY_CLOSED, { ptyId, reason: 'detached' }));
      return new Response('ok');
    }

    if (path === '/file-upload' && request.method === 'POST') {
      const { path: filePath, dataB64 } = (await request.json()) as { path: string; dataB64: string };
      return this.runFileUpload(filePath, dataB64);
    }

    if (path === '/file-download' && request.method === 'POST') {
      const { path: filePath } = (await request.json()) as { path: string };
      return this.runFileDownload(filePath);
    }

    if (path === '/file-xfer' && request.method === 'GET') {
      const tid = url.searchParams.get('id') ?? '';
      const meta = await this.loadXfer(tid);
      if (!meta) return json({ ok: false, error: 'transfer not found' }, 404);
      return json({ ok: true, data: await this.refreshXfer(meta) });
    }

    if (path === '/status' && request.method === 'GET') {
      return new Response(JSON.stringify({ connected: !!this.getAgentSocket() }), { headers: { 'content-type': 'application/json' } });
    }

    return new Response('not found', { status: 404 });
  }

  // ─── WS upgrade ────────────────────────────────────────────────────────

  private async handleAgentWs(request: Request): Promise<Response> {
    const token = new URL(request.url).searchParams.get('token') ?? '';
    const nodeId = await verifyNodeToken(this.env.AUTH_SECRET, token);
    if (!nodeId) {
      return new Response(JSON.stringify({ ok: false, error: 'invalid node token' }), { status: 401 });
    }
    const prev = this.state.getWebSockets('agent');
    for (const old of prev) {
      try { old.close(4002, 'superseded'); } catch { /* already closed */ }
    }
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1], ['agent']);
    await this.state.storage.put('nodeId', nodeId);
    await this.state.storage.put('lastSeen', Date.now());
    // The node is only marked online once AUTH succeeds (see handleAgentMessage);
    // the watchdog is armed here so a socket that never authenticates is reaped.
    await this.state.storage.setAlarm(Date.now() + HEARTBEAT_STALE_MS);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  // ─── Agent message handling ────────────────────────────────────────────

  private async handleAgentConnected(nodeId: string): Promise<void> {
    await setNodeStatus(this.env.DB, nodeId, 'online');
    const info = await getNode(this.env.DB, nodeId);
    pushEvent(this.env, { type: 'node_status', data: { nodeId, name: info?.name ?? nodeId, status: 'online' } });
    await audit(this.env.DB, { actor: 'agent', action: 'node.online', target: info?.name ?? nodeId, nodeId });
    await this.state.storage.setAlarm(Date.now() + HEARTBEAT_STALE_MS);
    const bridges = await this.loadBridges();
    for (const [, b] of bridges) {
      this.sendToAgent(envelope(AgentMsg.PTY_OPEN, { ptyId: b.ptyId, cols: b.cols, rows: b.rows, shell: b.shell }));
    }
  }

  private async handleAgentMessage(ws: WebSocket, nodeId: string, msg: { t: string; d?: unknown }): Promise<void> {
    switch (msg.t) {
      case AgentMsg.AUTH: {
        // First frame after the upgrade. The token was already checked during
        // the upgrade, but re-verify here and reply AUTH_OK — without it the
        // agent blocks in awaitAuth and the edge eventually closes the socket.
        const d = msg.d as { token?: string; version?: string };
        const authed = d?.token ? await verifyNodeToken(this.env.AUTH_SECRET, d.token) : null;
        if (!authed || (nodeId && authed !== nodeId)) {
          try { ws.send(JSON.stringify(envelope(AgentMsg.AUTH_ERR, { error: 'invalid token' }))); } catch { /* closed */ }
          try { ws.close(4001, 'auth failed'); } catch { /* closed */ }
          return;
        }
        if (!nodeId) {
          nodeId = authed;
          await this.state.storage.put('nodeId', authed);
        }
        ws.send(JSON.stringify(envelope(AgentMsg.AUTH_OK, { nodeId: authed, heartbeatSec: 15, metricsSec: 30 })));
        await this.handleAgentConnected(authed);
        break;
      }
      case AgentMsg.HEARTBEAT:
        // Liveness marker for the alarm watchdog. Deliberately storage-only:
        // a hibernated DO is re-instantiated for every message, and a D1 write
        // here dominated the per-heartbeat wake cost. D1's last_seen is kept
        // fresh by METRICS instead, which already writes to D1.
        await this.state.storage.put('lastSeen', Date.now());
        break;
      case AgentMsg.METRICS: {
        const m = msg.d as MetricsPayload;
        await touchNode(this.env.DB, nodeId);
        await insertMetrics(this.env.DB, nodeId, {
          cpuPercent: m.cpuPercent, memUsed: m.memUsed, memTotal: m.memTotal,
          diskTotal: m.diskTotal, diskUsed: m.diskUsed,
          diskReadBps: m.diskReadBps ?? null, diskWriteBps: m.diskWriteBps ?? null,
          netInBps: m.netInBps, netOutBps: m.netOutBps,
          load1: m.load1 ?? null, procs: m.procs ?? null, uptimeSec: m.uptimeSec,
        });
        // Metrics are NOT pushed to EventsHub: a hibernated DO is re-created
        // for every message, and fanning each sample out to a second DO kept
        // this invocation alive for ~10s. The dashboard reads samples from D1
        // over the metrics API instead.
        break;
      }
      case AgentMsg.EXEC_STREAM: {
        const s = msg.d as ExecStreamPayload;
        logHubStub(this.env, s.taskId)
          .fetch('https://loghub.internal/stream', { method: 'POST', body: JSON.stringify({ stream: s.stream, dataB64: s.dataB64 }) })
          .catch(() => {});
        break;
      }
      case AgentMsg.EXEC_RESULT: {
        const r = msg.d as ExecResultPayload;
        await this.onExecResult(nodeId, r);
        break;
      }
      case AgentMsg.FILE_TRANSFER_ACK: {
        const ack = msg.d as FileTransferAckPayload;
        await this.withXferLock(() => this.onFileAck(ack));
        break;
      }
      case AgentMsg.PTY_CLOSED: {
        const p = msg.d as PtyClosedPayload;
        const bridges = await this.loadBridges();
        bridges.delete(p.ptyId);
        await this.saveBridges(bridges);
        terminalStub(this.env, p.ptyId)
          .fetch('https://terminal.internal/agent-closed', { method: 'POST', body: JSON.stringify({ reason: p.reason ?? 'pty closed' }) })
          .catch(() => {});
        break;
      }
    }
  }

  private async handleAgentBinary(nodeId: string, frame: Uint8Array): Promise<void> {
    if (frame.length < 2) return;
    const kind = frame[0];
    const idLen = frame[1];
    if (frame.length < 2 + idLen) return;
    const channelId = new TextDecoder().decode(frame.subarray(2, 2 + idLen));
    const payload = frame.subarray(2 + idLen);
    if (kind === BinaryKind.PTY_DATA) {
      terminalStub(this.env, channelId)
        .fetch('https://terminal.internal/agent-data', {
          method: 'POST',
          body: payload.slice().buffer as ArrayBuffer,
          headers: { 'content-type': 'application/octet-stream' },
        })
        .catch(() => {});
    } else if (kind === BinaryKind.FILE_CHUNK) {
      await this.withXferLock(() => this.onFileChunk(channelId, payload));
    }
  }

  // ─── Sending to agent ──────────────────────────────────────────────────

  private getAgentSocket(): WebSocket | null {
    const sockets = this.state.getWebSockets('agent');
    return sockets.length > 0 ? sockets[0] : null;
  }

  private sendToAgent(env: { t: string; d?: unknown; ts?: number }): void {
    const ws = this.getAgentSocket();
    if (ws) {
      try { ws.send(JSON.stringify({ ...env, ts: Date.now() })); } catch { /* closed */ }
    }
  }

  private async dispatchMessage(message: { t: string; d: unknown }): Promise<Response> {
    const ws = this.getAgentSocket();
    if (!ws) return new Response(JSON.stringify({ ok: false, error: 'agent offline' }), { status: 409 });
    if (message.t === AgentMsg.EXEC_REQ) {
      const p = message.d as { taskId: string };
      try {
        ws.send(JSON.stringify({ ...message, ts: Date.now() }));
        await markTaskRunning(this.env.DB, p.taskId);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      } catch {
        return new Response(JSON.stringify({ ok: false, error: 'send failed' }), { status: 409 });
      }
    }
    if (message.t === AgentMsg.EXEC_CANCEL) {
      ws.send(JSON.stringify({ ...message, ts: Date.now() }));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: false, error: 'unsupported' }), { status: 400 });
  }

  private async cancelTask(taskId: string): Promise<Response> {
    this.sendToAgent(envelope(AgentMsg.EXEC_CANCEL, { taskId }));
    return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
  }

  // ─── Exec result & archiving ───────────────────────────────────────────

  private async onExecResult(nodeId: string, r: ExecResultPayload): Promise<void> {
    const status = r.exitCode === 0 ? 'success' : r.error === 'timeout' ? 'timeout' : 'failed';
    let logPath: string | null = null;
    let logTail: string | null = null;
    let logSize = 0;
    if (r.logB64) {
      const bin = Uint8Array.from(atob(r.logB64), (c) => c.charCodeAt(0));
      logSize = bin.length;
      logTail = new TextDecoder().decode(bin.subarray(-INLINE_TAIL));
      if (logSize > LOG_ARCHIVE_THRESHOLD) {
        logPath = logKey(r.taskId);
        try { await this.env.LOGS.put(logPath, bin); } catch { logPath = null; }
      }
    }
    await finishTask(this.env.DB, r.taskId, { status, exitCode: r.exitCode, error: r.error ?? null, logSize, logTail, logPath });
    logHubStub(this.env, r.taskId)
      .fetch('https://loghub.internal/result', { method: 'POST', body: JSON.stringify({ status, exitCode: r.exitCode, durationMs: r.durationMs, error: r.error }) })
      .catch(() => {});
    schedulerStub(this.env)
      .fetch('https://scheduler.internal/on-task-result', { method: 'POST', body: JSON.stringify({ taskId: r.taskId, status, exitCode: r.exitCode, error: r.error }) })
      .catch(() => {});
    pushEvent(this.env, { type: 'task', data: { taskId: r.taskId, nodeId, status, exitCode: r.exitCode } });
  }

  // ─── File transfer ─────────────────────────────────────────────────────

  private async runFileUpload(filePath: string, dataB64: string): Promise<Response> {
    if (!this.getAgentSocket()) return json({ ok: false, error: 'agent offline' }, 409);
    const bin = Uint8Array.from(atob(dataB64), (c) => c.charCodeAt(0));
    if (bin.length > XFER_MAX_BYTES) return json({ ok: false, error: 'file too large (limit 8MB)' }, 413);
    const meta = await this.beginXfer('upload', filePath, bin.length);
    this.sendToAgent(envelope(AgentMsg.FILE_TRANSFER_REQ, { transferId: meta.transferId, direction: 'upload', path: filePath, size: bin.length }));
    for (let off = 0; off < bin.length; off += XFER_CHUNK_BYTES) {
      const ws = this.getAgentSocket();
      if (!ws) break;
      const idBytes = utf8(meta.transferId);
      const len = Math.min(XFER_CHUNK_BYTES, bin.length - off);
      const frame = new Uint8Array(2 + idBytes.length + len);
      frame[0] = BinaryKind.FILE_CHUNK;
      frame[1] = idBytes.length;
      frame.set(idBytes, 2);
      frame.set(bin.subarray(off, off + len), 2 + idBytes.length);
      ws.send(frame);
    }
    // The agent confirms with FILE_TRANSFER_ACK once the bytes hit disk; the
    // caller polls /file-xfer. Returning immediately keeps the DO from idling
    // on an in-memory wait that hibernation would erase anyway.
    return json({ ok: true, transferId: meta.transferId, received: bin.length }, 202);
  }

  private async runFileDownload(filePath: string): Promise<Response> {
    if (!this.getAgentSocket()) return json({ ok: false, error: 'agent offline' }, 409);
    const meta = await this.beginXfer('download', filePath, 0);
    this.sendToAgent(envelope(AgentMsg.FILE_TRANSFER_REQ, { transferId: meta.transferId, direction: 'download', path: filePath, size: 0 }));
    return json({ ok: true, transferId: meta.transferId }, 202);
  }

  // ─── Transfer state (survives hibernation) ─────────────────────────────

  private async beginXfer(direction: FileDirection, path: string, size: number): Promise<XferMeta> {
    return this.withXferLock(() => this.beginXferLocked(direction, path, size));
  }

  private async beginXferLocked(direction: FileDirection, path: string, size: number): Promise<XferMeta> {
    await this.collectGarbageXfers();
    const nodeId = await this.state.storage.get<string>('nodeId') ?? '';
    const now = Date.now();
    const meta: XferMeta = {
      transferId: newId('ft'),
      nodeId,
      direction,
      path,
      status: 'pending',
      size,
      seq: 0,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    await this.saveXfer(meta);
    return meta;
  }

  private async loadXfer(transferId: string): Promise<XferMeta | null> {
    return (await this.state.storage.get<XferMeta>(xferMetaKey(transferId))) ?? null;
  }

  private async saveXfer(meta: XferMeta): Promise<void> {
    await this.state.storage.put(xferMetaKey(meta.transferId), meta);
  }

  /** Lazily fail a transfer whose agent stopped sending; never blocks a read. */
  private async refreshXfer(meta: XferMeta): Promise<XferMeta> {
    if (meta.status === 'pending' && Date.now() - meta.updatedAt > XFER_STALE_MS) {
      meta.status = 'failed';
      meta.error = 'transfer timed out (no chunks received)';
      meta.updatedAt = Date.now();
      await this.saveXfer(meta);
    }
    return meta;
  }

  /** Drop meta rows (and orphaned R2 objects) left over from finished transfers. */
  private async collectGarbageXfers(): Promise<void> {
    const all = await this.state.storage.list<XferMeta>({ prefix: 'xfer:' });
    const cutoff = Date.now() - XFER_META_TTL_MS;
    for (const [key, meta] of all) {
      if (meta.status !== 'pending' && meta.updatedAt < cutoff) {
        await this.state.storage.delete(key);
        if (meta.direction === 'download') {
          for (let i = 0; i < meta.seq; i++) {
            try { await this.env.LOGS.delete(xferKey(meta.nodeId, meta.transferId, i)); } catch { /* best effort */ }
          }
        }
      }
    }
  }

  private async onFileChunk(transferId: string, payload: Uint8Array): Promise<void> {
    const meta = await this.loadXfer(transferId);
    if (!meta || meta.direction !== 'download' || meta.status !== 'pending') return;
    if (meta.size + payload.length > XFER_MAX_BYTES) {
      meta.status = 'failed';
      meta.error = 'file exceeds the 8MB transfer limit';
      meta.updatedAt = Date.now();
      await this.saveXfer(meta);
      return; // remaining chunks are dropped by the status guard above
    }
    // Chunks are ordered by the websocket itself (one socket, serial dispatch),
    // so a monotonic counter is enough — the wire format carries no sequence.
    await this.env.LOGS.put(xferKey(meta.nodeId, transferId, meta.seq), payload.slice());
    meta.seq += 1;
    meta.size += payload.length;
    meta.updatedAt = Date.now();
    await this.saveXfer(meta);
  }

  private async onFileAck(ack: FileTransferAckPayload): Promise<void> {
    const meta = await this.loadXfer(ack.transferId);
    if (!meta || meta.status !== 'pending') return;
    if (ack.error) {
      meta.status = 'failed';
      meta.error = ack.error;
    } else if (ack.done) {
      meta.status = 'ready';
      if (meta.direction === 'download') meta.size = ack.received;
    } else {
      return;
    }
    meta.updatedAt = Date.now();
    await this.saveXfer(meta);
  }

  /** Fail every in-flight transfer when the agent drops. */
  private async failPendingXfers(reason: string): Promise<void> {
    const all = await this.state.storage.list<XferMeta>({ prefix: 'xfer:' });
    for (const [, meta] of all) {
      if (meta.status !== 'pending') continue;
      meta.status = 'failed';
      meta.error = `agent offline: ${reason}`;
      meta.updatedAt = Date.now();
      await this.saveXfer(meta);
    }
  }

  // ─── Disconnect & self-healing ─────────────────────────────────────────

  private async onAgentDisconnected(reason: string, superseded: boolean): Promise<void> {
    const nodeId = await this.state.storage.get<string>('nodeId') ?? '';
    if (!nodeId) return;
    await this.failPendingXfers(reason);
    const bridges = await this.loadBridges();
    for (const ptyId of bridges.keys()) {
      terminalStub(this.env, ptyId)
        .fetch('https://terminal.internal/agent-closed', { method: 'POST', body: JSON.stringify({ reason: 'agent offline' }) })
        .catch(() => {});
    }
    await setNodeStatus(this.env.DB, nodeId, 'offline');
    const info = await getNode(this.env.DB, nodeId);
    pushEvent(this.env, { type: 'node_status', data: { nodeId, name: info?.name ?? nodeId, status: 'offline' } });
    await audit(this.env.DB, { actor: 'agent', action: 'node.offline', target: info?.name ?? nodeId, nodeId, detail: reason });
    if (!superseded) {
      await raiseAlert(this.env.DB, this.env.AUTH_SECRET, { level: 'warn', title: `节点离线: ${info?.name ?? nodeId}`, message: `Agent 断开连接 (${reason})`, nodeId });
    }
    const active = await tasksForNodeNeedingFail(this.env.DB, nodeId);
    for (const t of active) {
      await finishTask(this.env.DB, t.id, { status: 'failed', exitCode: null, error: `agent offline: ${reason}` });
      schedulerStub(this.env)
        .fetch('https://scheduler.internal/on-task-result', { method: 'POST', body: JSON.stringify({ taskId: t.id, status: 'failed', exitCode: null, error: 'agent offline' }) })
        .catch(() => {});
    }
  }

  async alarm(): Promise<void> {
    const lastSeen = await this.state.storage.get<number>('lastSeen') ?? 0;
    const nodeId = await this.state.storage.get<string>('nodeId');
    if (nodeId && Date.now() - lastSeen > HEARTBEAT_STALE_MS) {
      await this.onAgentDisconnected('heartbeat timeout', false);
    } else if (nodeId) {
      await this.state.storage.setAlarm(Date.now() + HEARTBEAT_STALE_MS);
    }
  }

  // ─── Storage helpers ───────────────────────────────────────────────────

  private async loadBridges(): Promise<Map<string, { ptyId: string; cols: number; rows: number; shell?: string }>> {
    const data = await this.state.storage.get<string>('bridges');
    if (!data) return new Map();
    return new Map(JSON.parse(data) as [string, { ptyId: string; cols: number; rows: number; shell?: string }][]);
  }

  private async saveBridges(bridges: Map<string, { ptyId: string; cols: number; rows: number; shell?: string }>): Promise<void> {
    await this.state.storage.put('bridges', JSON.stringify([...bridges.entries()]));
  }
}
