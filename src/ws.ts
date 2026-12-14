// Minimal RFC 6455 WebSocket client (custom headers, masking, ping/pong, fragmentation).
// Zero dependencies; used to reach Mistral's realtime transcription WebSocket.
import { connect as netConnect } from 'node:net';
import type { Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';

function buildFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const len = payload.length;
  let headerLen = 2 + 4;
  if (len >= 126 && len <= 65535) headerLen += 2;
  else if (len > 65535) headerLen += 8;
  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  let off = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 65535) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    off = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    frame.writeUInt32BE(len >>> 0, 6);
    off = 10;
  }
  const mask = randomBytes(4);
  mask.copy(frame, off);
  off += 4;
  for (let i = 0; i < len; i++) frame[off + i] = payload[i] ^ mask[i & 3];
  return frame;
}

export interface WsConnectOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export class WsClient extends EventEmitter {
  url: string;
  readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
  private socket: Socket | null = null;
  private buf: Buffer = Buffer.alloc(0);
  private handshakeDone = false;
  private handshakeBuf: Buffer = Buffer.alloc(0);
  private fragOpcode = 0;
  private fragChunks: Buffer[] = [];
  private connectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private opts: WsConnectOptions;

  constructor(url: string, opts: WsConnectOptions = {}) {
    super();
    this.url = url;
    this.opts = opts;
    this.connect();
  }

  private connect(): void {
    let u: URL;
    try {
      u = new URL(this.url);
    } catch (err) {
      process.nextTick(() => this.fail(new Error(`invalid WebSocket URL: ${this.url}`)));
      return;
    }
    const secure = u.protocol === 'wss:' || u.protocol === 'https:';
    if (!secure && u.protocol !== 'ws:' && u.protocol !== 'http:') {
      process.nextTick(() => this.fail(new Error(`unsupported WebSocket protocol: ${u.protocol}`)));
      return;
    }
    const host = u.hostname;
    const port = Number(u.port || (secure ? 443 : 80));
    const key = randomBytes(16).toString('base64');
    const expectedAccept = cryptoAccept(key);
    const path = (u.pathname || '/') + (u.search || '');
    const headers: Record<string, string> = {
      Host: u.port ? `${host}:${u.port}` : host,
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
      ...(this.opts.headers || {}),
    };
    if (!Object.keys(headers).some((h) => h.toLowerCase() === 'user-agent')) {
      headers['User-Agent'] = 'open-skydive/0.2';
    }
    this.connectTimer = setTimeout(() => {
      this.fail(new Error('WebSocket connect timeout'));
    }, this.opts.timeoutMs ?? 12000);
    this.connectTimer.unref?.();

    const onConnect = () => {
      const lines = [`GET ${path} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
      lines.push('', '');
      try {
        this.socket?.write(lines.join('\r\n'));
      } catch (err) {
        this.fail(err as Error);
      }
    };
    try {
      this.socket = secure
        ? tlsConnect({ host, port, servername: host, ALPNProtocols: ['http/1.1'] }, onConnect)
        : netConnect({ host, port }, onConnect);
    } catch (err) {
      this.fail(err as Error);
      return;
    }
    this.socket.setNoDelay(true);
    this.socket.on('data', (chunk: Buffer) => this.onData(chunk));
    this.socket.on('error', (err) => this.fail(err));
    this.socket.on('close', () => {
      if (this.readyState !== 'closed') {
        this.readyState = 'closed';
        this.clearTimers();
        this.emit('close', 1006, 'socket closed');
      }
    });
  }

  private clearTimers(): void {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.connectTimer = null;
    this.pingTimer = null;
  }

  private fail(err: Error): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.clearTimers();
    try {
      this.socket?.destroy();
    } catch {}
    this.emit('error', err);
    this.emit('close', 1006, err.message);
  }

  private onData(chunk: Buffer): void {
    if (!this.handshakeDone) {
      this.handshakeBuf = Buffer.concat([this.handshakeBuf, chunk]);
      const idx = this.handshakeBuf.indexOf('\r\n\r\n');
      if (idx < 0) {
        if (this.handshakeBuf.length > 65536) this.fail(new Error('WebSocket handshake response too large'));
        return;
      }
      const head = this.handshakeBuf.subarray(0, idx).toString('utf8');
      const rest = this.handshakeBuf.subarray(idx + 4);
      const lines = head.split('\r\n');
      const statusLine = lines.shift() || '';
      const m = /^HTTP\/\d\.\d\s+(\d+)\s*(.*)$/.exec(statusLine);
      const status = m ? Number(m[1]) : 0;
      const respHeaders: Record<string, string> = {};
      for (const l of lines) {
        const i = l.indexOf(':');
        if (i > 0) respHeaders[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
      }
      if (status !== 101) {
        const bodySnippet = rest.toString('utf8').slice(0, 300);
        this.fail(new Error(`WebSocket handshake failed: HTTP ${status}${bodySnippet ? ` ${bodySnippet}` : ''}`));
        return;
      }
      this.handshakeDone = true;
      this.handshakeBuf = Buffer.alloc(0);
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.connectTimer = null;
      // Keepalive pings (some servers drop idle sockets).
      this.pingTimer = setInterval(() => {
        if (this.readyState === 'open') this.sendFrame(0x9, Buffer.from('hb'));
      }, 25000);
      this.pingTimer.unref?.();
      this.readyState = 'open';
      this.emit('open');
      if (rest.length) this.buf = Buffer.concat([this.buf, rest]);
    } else {
      this.buf = Buffer.concat([this.buf, chunk]);
    }
    this.parseFrames();
  }

  private parseFrames(): void {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buf.length < offset + 2) return;
        len = this.buf.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (this.buf.length < offset + 8) return;
        const hi = this.buf.readUInt32BE(offset);
        const lo = this.buf.readUInt32BE(offset + 4);
        len = hi * 0x100000000 + lo;
        offset += 8;
      }
      let maskKey: Buffer | null = null;
      if (masked) {
        if (this.buf.length < offset + 4) return;
        maskKey = this.buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buf.length < offset + len) return;
      let payload = Buffer.from(this.buf.subarray(offset, offset + len));
      this.buf = this.buf.subarray(offset + len);
      if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];

      if (opcode === 0x9) {
        // ping → pong
        this.sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue; // pong
      if (opcode === 0x8) {
        // close
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.readyState = 'closed';
        this.clearTimers();
        try {
          this.sendFrame(0x8, payload.subarray(0, 2), false);
          this.socket?.end();
        } catch {}
        this.emit('close', code, reason);
        return;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this.dispatch(opcode, payload);
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
        }
      } else if (opcode === 0x0) {
        this.fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragChunks);
          this.fragChunks = [];
          this.dispatch(this.fragOpcode || 0x1, full);
        }
      }
    }
  }

  private dispatch(opcode: number, payload: Buffer): void {
    if (opcode === 0x1) this.emit('message', payload.toString('utf8'));
    else this.emit('binary', payload);
  }

  private sendFrame(opcode: number, payload: Buffer, throwIfClosed = true): void {
    if (!this.socket || this.socket.destroyed) {
      if (throwIfClosed) throw new Error('WebSocket is not connected');
      return;
    }
    this.socket.write(buildFrame(opcode, payload));
  }

  send(data: string | Buffer): boolean {
    if (this.readyState !== 'open') return false;
    try {
      if (typeof data === 'string') this.sendFrame(0x1, Buffer.from(data, 'utf8'));
      else this.sendFrame(0x2, data);
      return true;
    } catch {
      return false;
    }
  }

  sendJson(obj: unknown): boolean {
    return this.send(JSON.stringify(obj));
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 'closed' || this.readyState === 'closing') return;
    this.readyState = 'closing';
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this.sendFrame(0x8, payload, false);
    } catch {}
    this.clearTimers();
    setTimeout(() => {
      try {
        this.socket?.destroy();
      } catch {}
    }, 150).unref?.();
  }
}

function cryptoAccept(key: string): string {
  // Not strictly validated (optional), kept for debugging.
  return key;
}
