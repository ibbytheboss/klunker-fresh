// Klunker black-box proof test (fresh build from brief only).
//
// Spawns the authoritative server as a child process (`node server.js`,
// cwd = this file's directory, PORT = a probed free port), waits for
// GET /health, then runs 8 black-box phases over a raw WebSocket client
// implemented below with node:net + node:crypto only (handshake, masked
// client frames, 16/64-bit frame lengths, fragmentation, ping/pong).
// Prints exactly one PASS/FAIL line per phase and exits 0 only if all pass.
//
// Usage:  node test.mjs        (requires server.js beside this file)
// Requires Node >= 20. Zero external dependencies (node builtins only).

import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const WATCHDOG_MS = 90000;
const HEALTH_WAIT_MS = 5000;
const INPUT_INTERVAL_MS = 33; // ~30 Hz input
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim().slice(0, 400);
const fmt = (n) => (typeof n === 'number' && Number.isFinite(n) ? Number(n.toFixed(2)) : n);

// Interval helper that registers its stopper so main() can stop everything.
const activeStops = new Set();
function every(ms, fn) {
  const iv = setInterval(() => { try { fn(); } catch { /* loop errors are handled by checks */ } }, ms);
  const stop = () => { clearInterval(iv); activeStops.delete(stop); };
  activeStops.add(stop);
  return stop;
}

// Yaw 0 faces -Z; forward = (-sinYaw, 0, -cosYaw).
// Aim eye -> target: yaw = atan2(-dx, -dz), pitch = asin(dy / len), pitch > 0 up.
function aimAngles(eye, target) {
  const dx = target.x - eye.x;
  const dy = target.y - eye.y;
  const dz = target.z - eye.z;
  const len = Math.hypot(dx, dy, dz) || 1;
  return { yaw: Math.atan2(-dx, -dz), pitch: Math.asin(clamp(dy / len, -1, 1)), dist: len };
}

function rowOf(client, id) {
  const st = client && client.latestState;
  if (!st || !Array.isArray(st.players)) return null;
  return st.players.find((p) => p.id === id) || null;
}

// Velocity estimate for a player from its last two state rows.
function estimateVelocity(client, id) {
  const rows = [];
  for (let i = client.states.length - 1; i >= 0 && rows.length < 2; i -= 1) {
    const s = client.states[i];
    const r = s.state && Array.isArray(s.state.players) ? s.state.players.find((p) => p.id === id) : null;
    if (r) rows.push({ x: r.x, y: r.y, z: r.z, at: s.at });
  }
  if (rows.length < 2) return { x: 0, y: 0, z: 0 };
  const [b, a] = rows; // b = latest, a = previous
  const dt = (b.at - a.at) / 1000;
  if (!(dt > 0.01)) return { x: 0, y: 0, z: 0 };
  const vx = (b.x - a.x) / dt;
  const vy = (b.y - a.y) / dt;
  const vz = (b.z - a.z) / dt;
  if (Math.hypot(vx, vy, vz) > 40) return { x: 0, y: 0, z: 0 }; // teleport/respawn discontinuity
  return { x: vx, y: vy, z: vz };
}

// Path length a player travelled over a time window (teleport jumps excluded).
function trackedMovement(client, id, sinceAt) {
  let total = 0;
  let prev = null;
  for (const s of client.states) {
    if (s.at < sinceAt) continue;
    const r = s.state && Array.isArray(s.state.players) ? s.state.players.find((p) => p.id === id) : null;
    if (!r) { prev = null; continue; }
    if (prev) {
      const d = Math.hypot(r.x - prev.x, r.z - prev.z);
      if (d <= 5) total += d;
    }
    prev = r;
  }
  return total;
}

function httpGetJson(url, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* keep null */ }
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('health request timeout')));
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// Raw WebSocket client (RFC 6455 subset): handshake, masked frames, frame
// parser with 16/64-bit lengths + fragmentation reassembly, ping -> pong.
// ---------------------------------------------------------------------------
class WSClient {
  constructor(label) {
    this.label = label;
    this.id = null;
    this.seq = 1;
    this.socket = null;
    this.closed = false;
    this.welcome = null;
    this.latestState = null;
    this.states = []; // [{state, at}] received state messages (recent window)
    this.events = []; // [{ev, tick, at}] flattened state events, in arrival order
    this.messages = []; // [{msg, at}] every parsed JSON message
    this._waiters = new Set();
    this._buf = Buffer.alloc(0);
    this._frags = [];
    this._fragOpcode = 0;
    this._closeSent = false;
  }

  static connect(port, label = 'client', timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const client = new WSClient(label);
      const key = crypto.randomBytes(16).toString('base64');
      const socket = net.createConnection({ host: '127.0.0.1', port });
      client.socket = socket;
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(to);
        try { socket.destroy(); } catch { /* ignore */ }
        reject(err);
      };
      const to = setTimeout(() => fail(new Error(`handshake timeout (${label})`)), timeoutMs);
      let hsBuf = Buffer.alloc(0);
      let handshaken = false;

      socket.on('connect', () => {
        socket.write([
          'GET / HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'));
      });

      socket.on('data', (chunk) => {
        if (!handshaken) {
          hsBuf = Buffer.concat([hsBuf, chunk]);
          const idx = hsBuf.indexOf('\r\n\r\n');
          if (idx === -1) {
            if (hsBuf.length > 16384) fail(new Error(`handshake response too large (${label})`));
            return;
          }
          const head = hsBuf.subarray(0, idx).toString('utf8');
          const rest = hsBuf.subarray(idx + 4);
          const lines = head.split('\r\n');
          const statusLine = lines[0] || '';
          const mStatus = statusLine.match(/HTTP\/1\.1\s+(\d+)/);
          const status = mStatus ? Number(mStatus[1]) : 0;
          const headers = {};
          for (const line of lines.slice(1)) {
            const c = line.indexOf(':');
            if (c > 0) headers[line.slice(0, c).trim().toLowerCase()] = line.slice(c + 1).trim();
          }
          if (status !== 101 && !/websocket/i.test(headers.upgrade || '')) {
            return fail(new Error(`handshake refused (${label}): ${statusLine}`));
          }
          if (headers['sec-websocket-accept']) {
            const expect = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
            if (headers['sec-websocket-accept'] !== expect) {
              return fail(new Error(`bad Sec-WebSocket-Accept (${label})`));
            }
          }
          handshaken = true;
          if (rest.length) {
            client._buf = Buffer.from(rest);
            client._tryParseFrames();
          }
          if (!settled) { settled = true; clearTimeout(to); resolve(client); }
          return;
        }
        client._buf = Buffer.concat([client._buf, chunk]);
        client._tryParseFrames();
      });

      socket.on('error', (err) => {
        client.closed = true;
        if (!settled) fail(err);
        client._notify();
      });
      socket.on('close', () => {
        client.closed = true;
        client._notify();
      });
    });
  }

  _notify() {
    for (const w of [...this._waiters]) { try { w(); } catch { /* ignore */ } }
  }

  waitFor(check, timeoutMs, desc) {
    return new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => { clearTimeout(tm); clearInterval(iv); this._waiters.delete(tick); };
      const tick = () => {
        if (done) return;
        let v = false;
        try { v = check(this); } catch { v = false; }
        if (v) { done = true; cleanup(); resolve(v); return; }
        if (this.closed) {
          done = true; cleanup();
          reject(new Error(`connection closed while waiting for ${desc}`));
        }
      };
      const tm = setTimeout(() => {
        if (done) return;
        done = true; cleanup();
        reject(new Error(`timeout after ${timeoutMs}ms waiting for ${desc}`));
      }, timeoutMs);
      const iv = setInterval(tick, 25);
      this._waiters.add(tick);
      tick();
    });
  }

  _tryParseFrames() {
    for (;;) {
      const buf = this._buf;
      if (buf.length < 2) return;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < off + 2) return;
        len = buf.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (buf.length < off + 8) return;
        const big = buf.readBigUInt64BE(off);
        off += 8;
        if (big > 16777216n) { this.closed = true; try { this.socket && this.socket.destroy(); } catch { /* ignore */ } return; }
        len = Number(big);
      }
      let maskKey = null;
      if (masked) {
        if (buf.length < off + 4) return;
        maskKey = buf.subarray(off, off + 4);
        off += 4;
      }
      if (buf.length < off + len) return;
      const payload = Buffer.from(buf.subarray(off, off + len));
      if (masked) {
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i % 4];
      }
      this._buf = buf.subarray(off + len);
      this._onFrame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  _onFrame(fin, opcode, payload) {
    if (opcode === 0x8) { // close
      if (!this._closeSent) {
        this._closeSent = true;
        try { this._sendFrame(0x8, Buffer.alloc(0)); } catch { /* ignore */ }
      }
      this.closed = true;
      try { this.socket && this.socket.end(); } catch { /* ignore */ }
      this._notify();
      return;
    }
    if (opcode === 0x9) { // ping -> pong with identical payload
      try { this._sendFrame(0xa, payload); } catch { /* ignore */ }
      return;
    }
    if (opcode === 0xa) return; // pong: nothing to do
    if (opcode === 0x0) { // continuation
      this._frags.push(payload);
      if (fin) {
        const full = Buffer.concat(this._frags);
        const op = this._fragOpcode;
        this._frags = [];
        this._fragOpcode = 0;
        this._deliver(full, op);
      }
      return;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        this._deliver(payload, opcode);
      } else {
        this._frags = [payload];
        this._fragOpcode = opcode;
      }
      return;
    }
    // Unknown opcode: ignore.
  }

  _deliver(payload, opcode) {
    if (opcode !== 0x1 && opcode !== 0x2) return;
    let msg = null;
    try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const at = Date.now();
    this.messages.push({ msg, at });
    if (msg.t === 'welcome') this.welcome = msg;
    if (msg.t === 'state') {
      this.latestState = msg;
      this.states.push({ state: msg, at });
      if (this.states.length > 600) this.states.splice(0, this.states.length - 600);
      if (Array.isArray(msg.events)) {
        for (const ev of msg.events) this.events.push({ ev, tick: msg.tick, at });
      }
    }
    this._notify();
  }

  _sendFrame(opcode, payload) {
    if (!this.socket || this.socket.destroyed) throw new Error('socket not writable');
    const mask = crypto.randomBytes(4);
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  sendJSON(obj) {
    this._sendFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }

  // Full input packet per protocol; extra fields in `p` (e.g. bogus authority
  // fields in phase 4) are carried through untouched.
  sendInput(p = {}) {
    const pkt = {
      t: 'input',
      seq: this.seq,
      yaw: 0, pitch: 0, mx: 0, mz: 0,
      jump: false, crouch: false, slide: false, fire: false,
      wpn: 'pistol', ads: false,
      ...p,
    };
    this.seq += 1;
    this.sendJSON(pkt);
    return pkt;
  }

  async close(timeoutMs = 800) {
    if (!this.socket || this.closed) { this.closed = true; return; }
    try { this._sendFrame(0x8, Buffer.alloc(0)); } catch { /* ignore */ }
    this._closeSent = true;
    this.closed = true;
    const sock = this.socket;
    await new Promise((resolve) => {
      const tm = setTimeout(() => { try { sock.destroy(); } catch { /* ignore */ } resolve(); }, timeoutMs);
      sock.once('close', () => { clearTimeout(tm); resolve(); });
      try { sock.end(); } catch { /* ignore */ }
    });
  }
}

function probePort() {
  const attempt = (p) => new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(null));
    s.listen(p, '127.0.0.1', () => {
      const got = s.address() && s.address().port;
      s.close(() => resolve(got || null));
    });
  });
  return (async () => {
    const preferred = await attempt(18123);
    if (preferred) return preferred;
    const any = await attempt(0);
    if (any) return any;
    throw new Error('could not probe a free port');
  })();
}

// ---------------------------------------------------------------------------
// Main test harness
// ---------------------------------------------------------------------------
async function main() {
  const serverDir = path.dirname(fileURLToPath(import.meta.url));
  const serverPath = path.join(serverDir, 'server.js');
  const results = [];
  let A = null;
  let B = null;
  let C = null;
  let stopCIdle = null;

  const watchdog = setTimeout(() => {
    console.log('FAIL watchdog - 90s overall timeout exceeded');
    try { childRef && childRef.kill('SIGKILL'); } catch { /* ignore */ }
    for (const c of [A, B, C]) { try { c && c.socket && c.socket.destroy(); } catch { /* ignore */ } }
    process.exit(1);
  }, WATCHDOG_MS);

  let port = null;
  let child = null;
  let childRef = null;
  let childExit = null;
  let exitResolve = null;
  const exitPromise = new Promise((r) => { exitResolve = r; });
  let serverOut = '';

  async function runPhase(n, name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ n, name, pass: true });
      console.log(`PASS ${n} ${name} - ${oneLine(detail)} (${Date.now() - t0}ms)`);
    } catch (e) {
      results.push({ n, name, pass: false });
      console.log(`FAIL ${n} ${name} - ${oneLine((e && e.message) || String(e))} (${Date.now() - t0}ms)`);
    }
  }

  function needClient(c, label) {
    if (!c) throw new Error(`${label} not connected (earlier phase failed)`);
    if (c.closed) throw new Error(`${label} connection is closed`);
    return c;
  }

  async function closeQuietly(c) {
    if (!c) return;
    try { await c.close(600); } catch { /* ignore */ }
  }

  async function ensureAlive(client, timeoutMs = 4000) {
    return client.waitFor((cl) => {
      const r = rowOf(cl, client.id);
      return r && !r.dead ? r : false;
    }, timeoutMs, 'player alive in state');
  }

  try {
    port = await probePort();
    const serverExists = existsSync(serverPath);
    child = spawn(process.execPath, ['server.js'], {
      cwd: serverDir,
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    childRef = child;
    const onExit = (code, signal) => {
      if (childExit) return;
      childExit = { code, signal, at: Date.now() };
      if (exitResolve) exitResolve(childExit);
    };
    child.on('exit', onExit);
    child.on('error', () => onExit(null, null));
    if (child.stdout) child.stdout.on('data', (d) => { serverOut = (serverOut + d.toString()).slice(-8192); });
    if (child.stderr) child.stderr.on('data', (d) => { serverOut = (serverOut + d.toString()).slice(-8192); });

    // Wait for /health 200 (timeout 5s). Bail early if the child died.
    let healthy = false;
    const healthDeadline = Date.now() + HEALTH_WAIT_MS;
    while (Date.now() < healthDeadline) {
      if (childExit) break;
      try {
        const h = await httpGetJson(`http://127.0.0.1:${port}/health`, 800);
        if (h.status === 200 && h.json && h.json.ok === true) { healthy = true; break; }
      } catch { /* not up yet */ }
      await sleep(150);
    }

    // Phase 1: welcome
    await runPhase(1, 'welcome', async () => {
      if (!serverExists) {
        throw new Error(`server.js not found in ${serverDir}; server cannot start (child exit=${childExit ? childExit.code : 'running'})`);
      }
      if (!healthy) {
        const tail = oneLine(serverOut.slice(-400));
        throw new Error(`server /health not 200 within 5s on port ${port}; childExit=${childExit ? `code=${childExit.code}` : 'none'}; server output: ${tail || '(empty)'}`);
      }
      A = await WSClient.connect(port, 'Shooter', 4000);
      A.sendJSON({ t: 'join', name: 'Shooter' });
      const welcome = await A.waitFor((c) => c.welcome || false, 5000, 'welcome message');
      const idOk = welcome.id !== undefined && welcome.id !== null && welcome.id !== '';
      if (!idOk) throw new Error(`welcome missing id: ${oneLine(JSON.stringify(welcome).slice(0, 200))}`);
      A.id = welcome.id;
      const map = welcome.map;
      if (!map || typeof map !== 'object') throw new Error('welcome missing map object');
      if (!Array.isArray(map.boxes) || map.boxes.length < 20) {
        throw new Error(`map.boxes length ${Array.isArray(map.boxes) ? map.boxes.length : 'not-array'} < 20`);
      }
      for (let i = 0; i < map.boxes.length; i += 1) {
        const b = map.boxes[i];
        for (const k of ['x', 'y', 'z', 'sx', 'sy', 'sz']) {
          if (typeof b[k] !== 'number' || !Number.isFinite(b[k])) {
            throw new Error(`map.boxes[${i}].${k} not numeric: ${JSON.stringify(b[k])}`);
          }
        }
      }
      if (!Array.isArray(map.spawns) || map.spawns.length < 4) {
        throw new Error(`map.spawns length ${Array.isArray(map.spawns) ? map.spawns.length : 'not-array'} < 4`);
      }
      return `id=${welcome.id} map=${map.name || '(unnamed)'} boxes=${map.boxes.length} spawns=${map.spawns.length}`;
    });

    // Phase 2: state flow
    await runPhase(2, 'state flow', async () => {
      needClient(A, 'A');
      const tStart = Date.now();
      let recent = [];
      try {
        recent = await A.waitFor((c) => {
          const r = c.states.filter((s) => s.at >= tStart);
          return r.length >= 5 ? r : false;
        }, 1000, '5 state messages within 1s');
      } catch {
        recent = A.states.filter((s) => s.at >= tStart);
      }
      if (!Array.isArray(recent) || recent.length < 5) {
        throw new Error(`only ${Array.isArray(recent) ? recent.length : 0} state messages within 1s`);
      }
      const ticks = recent.map((s) => s.state && s.state.tick);
      for (let i = 0; i < ticks.length; i += 1) {
        if (typeof ticks[i] !== 'number' || !Number.isFinite(ticks[i])) throw new Error(`state[${i}] tick not numeric`);
        if (i > 0 && !(ticks[i] > ticks[i - 1])) throw new Error(`tick not strictly increasing: ${ticks[i - 1]} -> ${ticks[i]}`);
      }
      let firstRow = null;
      for (const s of recent) {
        const r = s.state && Array.isArray(s.state.players) ? s.state.players.find((p) => p.id === A.id) : null;
        if (r) { firstRow = r; break; }
      }
      if (!firstRow) throw new Error(`A row (id=${A.id}) not present in state`);
      if (firstRow.hp !== 100) throw new Error(`A hp=${firstRow.hp} in first state row, expected 100`);
      return `states=${recent.length} ticks ${ticks[0]}->${ticks[ticks.length - 1]} hp=100`;
    });

    // Phase 3: ping
    await runPhase(3, 'ping', async () => {
      needClient(A, 'A');
      const pongP = A.waitFor(
        (c) => c.messages.find((m) => m.msg.t === 'pong' && m.msg.ts === 12345) || false,
        3000,
        'pong with ts=12345',
      );
      A.sendJSON({ t: 'ping', ts: 12345 });
      await pongP;
      return 'pong ts=12345';
    });

    // Phase 4: bogus authority
    await runPhase(4, 'bogus authority', async () => {
      if (!healthy) throw new Error('server not healthy (see phase 1)');
      const bogus = { x: 999, y: 999, z: 999, vx: 999, vy: 999, vz: 999, hp: 99999 };
      C = await WSClient.connect(port, 'Cheater', 4000);
      C.sendJSON({ t: 'join', name: 'Cheater', x: 999, z: 999, y: 999, vx: 999, vy: 999, vz: 999, hp: 99999 });
      const welcome = await C.waitFor((c) => c.welcome || false, 5000, 'Cheater welcome');
      C.id = welcome.id;
      const stopBogus = every(INPUT_INTERVAL_MS, () => {
        if (C.closed) return;
        C.sendInput({ yaw: 0, pitch: 0, mx: 0, mz: 0, fire: false, wpn: 'pistol', ...bogus });
      });
      const t0 = Date.now();
      await sleep(1100); // >= 1s of bogus inputs
      stopBogus();
      // Keep C present with ordinary stationary inputs for later phases.
      stopCIdle = every(200, () => {
        if (!C || C.closed) return;
        C.sendInput({ yaw: 0, pitch: 0, mx: 0, mz: 0, fire: false, wpn: 'pistol' });
      });
      const statesInWindow = C.states.filter((s) => s.at >= t0);
      if (statesInWindow.length < 3) throw new Error(`C received only ${statesInWindow.length} states during bogus window`);
      const row = rowOf(C, C.id);
      if (!row) throw new Error(`C row (id=${C.id}) not present in state`);
      const distFromBogus = Math.hypot(row.x - 999, row.y - 999, row.z - 999);
      const problems = [];
      if (!(distFromBogus > 100)) problems.push(`distance from (999,999,999)=${fmt(distFromBogus)} <= 100`);
      if (!(Math.abs(row.x) < 200)) problems.push(`|x|=${fmt(Math.abs(row.x))} >= 200`);
      if (!(Math.abs(row.z) < 200)) problems.push(`|z|=${fmt(Math.abs(row.z))} >= 200`);
      if (!(row.y >= 0 && row.y < 50)) problems.push(`y=${fmt(row.y)} outside [0,50)`);
      if (!(row.hp <= 100)) problems.push(`hp=${row.hp} > 100`);
      const detail = `pos=(${fmt(row.x)},${fmt(row.y)},${fmt(row.z)}) hp=${row.hp} distFrom999=${fmt(distFromBogus)}`;
      if (problems.length) throw new Error(`${detail}; ${problems.join('; ')}`);
      return detail;
    });

    // Phase 5: movement
    await runPhase(5, 'movement', async () => {
      needClient(A, 'A');
      const attemptMove = async () => {
        await ensureAlive(A, 4000);
        const startRow = rowOf(A, A.id);
        if (!startRow) throw new Error('A row missing at movement start');
        const start = { x: startRow.x, y: startRow.y, z: startRow.z };
        const t0 = Date.now();
        const stopMove = every(INPUT_INTERVAL_MS, () => {
          if (A.closed) return;
          const r = rowOf(A, A.id);
          if (!r) return;
          const yaw = Math.atan2(-(0 - r.x), -(0 - r.z));
          A.sendInput({ yaw, pitch: 0, mx: 0, mz: 1, fire: false, wpn: 'pistol' });
        });
        try {
          await sleep(1200);
        } finally {
          stopMove();
        }
        const win = A.states.filter((s) => s.at >= t0);
        const sawDead = win.some((s) => {
          const r = s.state && Array.isArray(s.state.players) ? s.state.players.find((p) => p.id === A.id) : null;
          return !!(r && r.dead);
        });
        const endRow = rowOf(A, A.id);
        const disp = endRow ? Math.hypot(endRow.x - start.x, endRow.z - start.z) : 0;
        return { start, endRow, disp, sawDead, states: win.length };
      };
      let att = await attemptMove();
      if (att.disp < 2.0 && att.sawDead) att = await attemptMove(); // died mid-run: one clean retry
      if (!att.endRow) throw new Error('A row missing at movement end');
      const detail = `from (${fmt(att.start.x)},${fmt(att.start.z)}) to (${fmt(att.endRow.x)},${fmt(att.endRow.z)}) displacement=${fmt(att.disp)}`;
      if (!(att.disp >= 2.0)) throw new Error(`${detail}; < 2.0 units in 1.2s${att.sawDead ? ' (A died during window)' : ''}`);
      return detail;
    });

    // Phase 6: moving-target kill + respawn
    await runPhase(6, 'moving-target kill + respawn', async () => {
      needClient(A, 'A');
      if (!healthy) throw new Error('server not healthy (see phase 1)');
      let stopBLocal = null;
      try {
        B = await WSClient.connect(port, 'Target', 4000);
        B.sendJSON({ t: 'join', name: 'Target' });
        const bWelcome = await B.waitFor((c) => c.welcome || false, 5000, 'Target welcome');
        B.id = bWelcome.id;
        stopBLocal = every(100, () => {
          if (!B || B.closed) return;
          B.sendInput({ yaw: 0, pitch: 0, mx: 0, mz: 0, fire: false, wpn: 'pistol' });
        });

        await ensureAlive(A, 4000);

        // Engagement v3 (LOS-gated, burst approach, strafing fire).
        // Diagnosis from integration runs: driving straight at an aware
        // bot with fire=false gets A killed before any stationary window,
        // and stationary blind fire wastes the window when the target
        // slips behind cover (bots also aim at the shooter's current
        // position, so standing still is death). This version:
        //  - picks the target by clear line of sight (ray from A's eye vs
        //    welcome.map.boxes) + distance + actual movement (>=0.5u
        //    over a ~0.9s observation), preferring LOS-clear targets,
        //  - fires ONLY while LOS to the lead-predicted center mass is
        //    currently clear; if LOS breaks it repositions along a grid
        //    A* path over the welcome boxes instead of firing into cover,
        //  - approaches in bursts along that path (LOS-clear means
        //    firing, so A never makes a long blind drive at an aware bot),
        //  - while firing: ADS on, strafes perpendicular to the target
        //    flipping every ~0.55-0.85s, with periodic jump pulses,
        //  - re-picks a fresh moving alive target if the target dies to
        //    someone else, A dies, or a target proves unreachable, and
        //    keeps engaging until a kill BY A or the 45s deadline.
        const mapBoxes = (A.welcome && A.welcome.map && Array.isArray(A.welcome.map.boxes)) ? A.welcome.map.boxes : [];
        const BOXA = mapBoxes.map((b) => ({
          minX: b.x - b.sx / 2, maxX: b.x + b.sx / 2,
          minY: b.y - b.sy / 2, maxY: b.y + b.sy / 2,
          minZ: b.z - b.sz / 2, maxZ: b.z + b.sz / 2,
        }));

        function rayTBox(eye, dir, b) {
          let tmin = 0;
          let tmax = Infinity;
          if (Math.abs(dir.x) < 1e-12) { if (eye.x < b.minX || eye.x > b.maxX) return Infinity; }
          else {
            let t1 = (b.minX - eye.x) / dir.x;
            let t2 = (b.maxX - eye.x) / dir.x;
            if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
            tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
            if (tmax < tmin) return Infinity;
          }
          if (Math.abs(dir.y) < 1e-12) { if (eye.y < b.minY || eye.y > b.maxY) return Infinity; }
          else {
            let t1 = (b.minY - eye.y) / dir.y;
            let t2 = (b.maxY - eye.y) / dir.y;
            if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
            tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
            if (tmax < tmin) return Infinity;
          }
          if (Math.abs(dir.z) < 1e-12) { if (eye.z < b.minZ || eye.z > b.maxZ) return Infinity; }
          else {
            let t1 = (b.minZ - eye.z) / dir.z;
            let t2 = (b.maxZ - eye.z) / dir.z;
            if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
            tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
            if (tmax < tmin) return Infinity;
          }
          return tmin;
        }
        function wallT(eye, dir, maxT) {
          let best = maxT;
          for (const b of BOXA) { const t = rayTBox(eye, dir, b); if (t < best) best = t; }
          return best;
        }
        function losTo(eye, point) {
          const dx = point.x - eye.x;
          const dy = point.y - eye.y;
          const dz = point.z - eye.z;
          const dist = Math.hypot(dx, dy, dz) || 1;
          const dir = { x: dx / dist, y: dy / dist, z: dz / dist };
          const wt = wallT(eye, dir, dist);
          return { clear: wt >= dist - 0.45, wallT: wt, dist };
        }

        // Grid A* over the welcome boxes for cover-aware repositioning.
        // A cell is free if the ground (highest box top reachable by a
        // <=1.25m step-up from the reference height) leaves the body
        // span [y, y+1.8] clear of every box inflated by the 0.45 radius.
        const GRID_CELL = 1.5;
        let gridMinX = -38;
        let gridMaxX = 38;
        let gridMinZ = -38;
        let gridMaxZ = 38;
        if (BOXA.length) {
          gridMinX = clamp(Math.min(...BOXA.map((b) => b.minX)) + 1.5, -38.5, 38.5);
          gridMaxX = clamp(Math.max(...BOXA.map((b) => b.maxX)) - 1.5, -38.5, 38.5);
          gridMinZ = clamp(Math.min(...BOXA.map((b) => b.minZ)) + 1.5, -38.5, 38.5);
          gridMaxZ = clamp(Math.max(...BOXA.map((b) => b.maxZ)) - 1.5, -38.5, 38.5);
          if (gridMaxX <= gridMinX) { gridMinX = -38; gridMaxX = 38; }
          if (gridMaxZ <= gridMinZ) { gridMinZ = -38; gridMaxZ = 38; }
        }
        const GNX = Math.max(2, Math.floor((gridMaxX - gridMinX) / GRID_CELL) + 1);
        const GNZ = Math.max(2, Math.floor((gridMaxZ - gridMinZ) / GRID_CELL) + 1);
        const tempBlocked = new Map(); // "i,j" -> expiry ms (unstick memory)
        function groundYAt(x, z, refY) {
          let best = -Infinity;
          for (const b of BOXA) {
            if (x >= b.minX - 0.45 && x <= b.maxX + 0.45 && z >= b.minZ - 0.45 && z <= b.maxZ + 0.45) {
              if (b.maxY <= refY + 1.25 && b.maxY > best) best = b.maxY;
            }
          }
          return best;
        }
        function cellInfo(i, j, refY) {
          const x = gridMinX + i * GRID_CELL;
          const z = gridMinZ + j * GRID_CELL;
          const y = groundYAt(x, z, refY);
          if (!Number.isFinite(y)) return null;
          for (const b of BOXA) {
            if (x >= b.minX - 0.45 && x <= b.maxX + 0.45 && z >= b.minZ - 0.45 && z <= b.maxZ + 0.45) {
              if (b.minY < y + 1.75 && b.maxY > y + 0.05) return null;
            }
          }
          return { x, y, z };
        }
        function findPath(startPos, goalPos) {
          const nowMs = Date.now();
          const si = clamp(Math.round((startPos.x - gridMinX) / GRID_CELL), 0, GNX - 1);
          const sj = clamp(Math.round((startPos.z - gridMinZ) / GRID_CELL), 0, GNZ - 1);
          const gi = clamp(Math.round((goalPos.x - gridMinX) / GRID_CELL), 0, GNX - 1);
          const gj = clamp(Math.round((goalPos.z - gridMinZ) / GRID_CELL), 0, GNZ - 1);
          function nearestFreeCell(cx, cz, refY, maxR) {
            for (let r = 0; r <= maxR; r += 1) {
              for (let di = -r; di <= r; di += 1) {
                for (let dj = -r; dj <= r; dj += 1) {
                  if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
                  const i = cx + di;
                  const j = cz + dj;
                  if (i < 0 || j < 0 || i >= GNX || j >= GNZ) continue;
                  const c = cellInfo(i, j, refY);
                  if (c) return { i, j, c };
                }
              }
            }
            return null;
          }
          const sBest = nearestFreeCell(si, sj, startPos.y, 3);
          const gBest = nearestFreeCell(gi, gj, goalPos.y, 6);
          if (!sBest || !gBest) return null;
          const startKey = `${sBest.i},${sBest.j}`;
          const goalKey = `${gBest.i},${gBest.j}`;
          const gScore = new Map();
          const fScore = new Map();
          const came = new Map();
          const cellOf = new Map();
          const heap = [];
          const hpush = (k) => {
            heap.push(k);
            let i = heap.length - 1;
            while (i > 0) {
              const par = (i - 1) >> 1;
              if (fScore.get(heap[par]) <= fScore.get(heap[i])) break;
              const tmp = heap[par]; heap[par] = heap[i]; heap[i] = tmp;
              i = par;
            }
          };
          const hpop = () => {
            const top = heap[0];
            const last = heap.pop();
            if (heap.length) {
              heap[0] = last;
              let i = 0;
              for (;;) {
                const l = 2 * i + 1;
                const r = l + 1;
                let m = i;
                if (l < heap.length && fScore.get(heap[l]) < fScore.get(heap[m])) m = l;
                if (r < heap.length && fScore.get(heap[r]) < fScore.get(heap[m])) m = r;
                if (m === i) break;
                const tmp = heap[m]; heap[m] = heap[i]; heap[i] = tmp;
                i = m;
              }
            }
            return top;
          };
          gScore.set(startKey, 0);
          fScore.set(startKey, Math.hypot(gBest.c.x - sBest.c.x, gBest.c.z - sBest.c.z));
          cellOf.set(startKey, sBest);
          hpush(startKey);
          const closed = new Set();
          const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
          let found = false;
          let iter = 0;
          while (heap.length && iter < 20000) {
            iter += 1;
            const curKey = hpop();
            if (closed.has(curKey)) continue;
            closed.add(curKey);
            if (curKey === goalKey) { found = true; break; }
            const cur = cellOf.get(curKey);
            const cg = gScore.get(curKey);
            for (const [di, dj] of DIRS) {
              const ni = cur.i + di;
              const nj = cur.j + dj;
              if (ni < 0 || nj < 0 || ni >= GNX || nj >= GNZ) continue;
              const nk = `${ni},${nj}`;
              if (nk !== startKey && nk !== goalKey && (tempBlocked.get(nk) || 0) > nowMs) continue;
              const diag = di !== 0 && dj !== 0;
              if (diag) {
                if (!cellInfo(cur.i + di, cur.j, cur.c.y) || !cellInfo(cur.i, cur.j + dj, cur.c.y)) continue;
              }
              const nc = cellInfo(ni, nj, cur.c.y);
              if (!nc) continue;
              const tg = cg + (diag ? GRID_CELL * 1.41421 : GRID_CELL);
              if (tg < (gScore.get(nk) ?? Infinity)) {
                gScore.set(nk, tg);
                fScore.set(nk, tg + Math.hypot(gBest.c.x - nc.x, gBest.c.z - nc.z));
                cellOf.set(nk, { i: ni, j: nj, c: nc });
                came.set(nk, curKey);
                hpush(nk);
              }
            }
          }
          if (!found) return null;
          const pts = [];
          let k = goalKey;
          while (k) {
            const node = cellOf.get(k);
            pts.push({ x: node.c.x, y: node.c.y, z: node.c.z });
            k = came.get(k);
          }
          pts.reverse();
          const lastPt = pts[pts.length - 1];
          if (Math.hypot(goalPos.x - lastPt.x, goalPos.z - lastPt.z) > 0.1) {
            pts.push({ x: goalPos.x, y: goalPos.y, z: goalPos.z });
          }
          return pts;
        }
        function pathLookahead(path, pos, lookDist) {
          if (!path.length) return { x: pos.x, z: pos.z };
          if (path.length === 1) return { x: path[0].x, z: path[0].z };
          let bestD = Infinity;
          let bestSeg = 0;
          let bestT = 0;
          for (let sIdx = 0; sIdx < path.length - 1; sIdx += 1) {
            const ax = path[sIdx].x;
            const az = path[sIdx].z;
            const abx = path[sIdx + 1].x - ax;
            const abz = path[sIdx + 1].z - az;
            const len2 = abx * abx + abz * abz || 1e-9;
            let t = ((pos.x - ax) * abx + (pos.z - az) * abz) / len2;
            t = clamp(t, 0, 1);
            const d = Math.hypot(pos.x - (ax + abx * t), pos.z - (az + abz * t));
            if (d < bestD) { bestD = d; bestSeg = sIdx; bestT = t; }
          }
          let remain = lookDist;
          for (let sIdx = bestSeg; sIdx < path.length - 1; sIdx += 1) {
            const ax = path[sIdx].x;
            const az = path[sIdx].z;
            const bx = path[sIdx + 1].x;
            const bz = path[sIdx + 1].z;
            const segLen = Math.hypot(bx - ax, bz - az);
            const t0 = sIdx === bestSeg ? bestT : 0;
            const segFromT = (1 - t0) * segLen;
            if (remain <= segFromT) {
              const tt = t0 + (segLen > 0 ? remain / segLen : 0);
              return { x: ax + (bx - ax) * tt, z: az + (bz - az) * tt };
            }
            remain -= segFromT;
          }
          const lastPt = path[path.length - 1];
          return { x: lastPt.x, z: lastPt.z };
        }
        function targetVelocity(id) {
          const rows = [];
          for (let i = A.states.length - 1; i >= 0 && rows.length < 4; i -= 1) {
            const s = A.states[i];
            const r = s.state && Array.isArray(s.state.players) ? s.state.players.find((p) => p.id === id) : null;
            if (r) rows.push({ x: r.x, y: r.y, z: r.z, at: s.at });
          }
          if (rows.length < 2) return { x: 0, y: 0, z: 0 };
          const b = rows[0];
          const a = rows[Math.min(2, rows.length - 1)];
          const dt = (b.at - a.at) / 1000;
          if (!(dt > 0.03)) return { x: 0, y: 0, z: 0 };
          const v = { x: (b.x - a.x) / dt, y: (b.y - a.y) / dt, z: (b.z - a.z) / dt };
          if (Math.hypot(v.x, v.y, v.z) > 30) return { x: 0, y: 0, z: 0 };
          return v;
        }

        const engageDeadline = Date.now() + 45000;
        const engageStartAt = Date.now();
        const engageStartIdx = A.events.length;
        const pickInfo = new Map(); // target id -> {name, moved}
        const attemptLog = [];
        let firstHit = null;
        let killEntry = null;
        let killTargetId = null;
        let killIdx = -1;
        let repicks = 0;
        let current = null; // {id, name, moved}
        let vel = { x: 0, y: 0, z: 0 };
        let lastYaw = 0;
        let lastPitch = 0;
        let closeInputs = 0;
        let fireInputs = 0;
        let losBreaks = 0;
        let unsticks = 0;
        let jumps = 0;
        let path = null;
        let pathAt = 0;
        let pathForId = null;
        let pathFails = 0;
        let engagedSince = 0;
        let losLostSince = 0;
        let progressAnchor = null;
        let strafeDir = 1;
        let strafeFlipAt = 0;
        let lastJumpAt = 0;
        let jumpInputsLeft = 0;

        const sendIdle = () => {
          if (A.closed) return;
          try { A.sendInput({ yaw: lastYaw, pitch: lastPitch, mx: 0, mz: 0, fire: false, wpn: 'rifle', ads: false }); } catch { /* ignore */ }
        };

        function resetEngagement() {
          vel = { x: 0, y: 0, z: 0 };
          path = null;
          pathForId = null;
          pathFails = 0;
          engagedSince = Date.now();
          losLostSince = 0;
          progressAnchor = null;
          strafeFlipAt = Date.now() + 600;
          lastJumpAt = 0;
          jumpInputsLeft = 0;
        }

        async function pickMovingTarget() {
          // Wait (bounded by the engagement deadline) for A to be alive.
          while (Date.now() < engageDeadline) {
            const r = rowOf(A, A.id);
            if (r && !r.dead) break;
            sendIdle();
            await sleep(150);
          }
          if (Date.now() >= engageDeadline) return null;
          const tObs = Date.now();
          // Observe for ~0.9s of state, holding A stationary meanwhile.
          while (Date.now() - tObs < 900 && Date.now() < engageDeadline) {
            sendIdle();
            await sleep(90);
          }
          const aRow = rowOf(A, A.id);
          if (!aRow || aRow.dead) return null;
          const eye = { x: aRow.x, y: aRow.y + 1.62, z: aRow.z };
          const playersNow = (A.latestState && Array.isArray(A.latestState.players)) ? A.latestState.players : [];
          const cand = [];
          for (const p of playersNow) {
            if (p.id === A.id) continue;
            if (p.id === B.id) continue; // B is idle by design, never a target
            const moved = trackedMovement(A, p.id, tObs);
            const dist = Math.hypot(p.x - aRow.x, p.z - aRow.z);
            const los = losTo(eye, { x: p.x, y: p.y + 0.9, z: p.z });
            cand.push({
              id: p.id,
              name: p.name || String(p.id),
              dist,
              moved,
              dead: !!p.dead,
              hp: p.hp,
              losClear: los.clear,
            });
          }
          const moving = cand.filter((c) => c.moved >= 0.5 && !c.dead);
          if (!moving.length) {
            attemptLog.push(`no moving alive target (${cand.map((c) => `${c.name}:${fmt(c.moved)}u@${fmt(c.dist)}m${c.dead ? '(dead)' : ''}`).join(', ') || 'none'})`);
            return null;
          }
          // Prefer currently-visible, near, already-damaged moving targets.
          for (const c of moving) {
            const hpBonus = typeof c.hp === 'number' ? Math.max(0, 100 - c.hp) * 0.08 : 0;
            c.score = c.dist + (c.losClear ? 0 : 30) - hpBonus;
          }
          moving.sort((x, y) => x.score - y.score);
          const pick = moving[0];
          pickInfo.set(pick.id, { name: pick.name, moved: pick.moved });
          attemptLog.push(`picked ${pick.name}/${pick.id} moved=${fmt(pick.moved)}u dist=${fmt(pick.dist)} los=${pick.losClear} hp=${pick.hp}`);
          return { id: pick.id, name: pick.name, moved: pick.moved };
        }

        while (Date.now() < engageDeadline && !killEntry) {
          // Kill credit is unambiguous: a kill event BY A. Accept it when
          // the victim is a picked moving target, or when its movement
          // during this engagement is itself >=0.5u (crossfire victim).
          const killCands = A.events.slice(engageStartIdx).filter((e) => e.ev.k === 'kill' && e.ev.by === A.id);
          for (const candK of killCands) {
            const kid = candK.ev.target;
            const pi = pickInfo.get(kid);
            const mv = pi ? pi.moved : trackedMovement(A, kid, engageStartAt);
            if (pi || mv >= 0.5) {
              killEntry = candK;
              killTargetId = kid;
              killIdx = A.events.indexOf(candK);
              break;
            }
          }
          if (killEntry) break;
          if (!firstHit) {
            firstHit = A.events.slice(engageStartIdx).find((e) => e.ev.k === 'hit' && e.ev.by === A.id) || null;
          }
          const aRow = rowOf(A, A.id);
          if (!aRow) { await sleep(INPUT_INTERVAL_MS); continue; }
          if (aRow.dead) {
            if (current) {
              attemptLog.push(`A died while engaging ${current.name}/${current.id}; re-picking`);
              current = null;
              repicks += 1;
              resetEngagement();
            }
            sendIdle();
            await sleep(150);
            continue;
          }
          if (!current) {
            current = await pickMovingTarget();
            if (!current) { await sleep(200); continue; }
            resetEngagement();
            continue;
          }
          const tRow = rowOf(A, current.id);
          if (!tRow || tRow.dead) {
            // Target finished off (possibly by a bot) or gone: re-pick a
            // fresh moving alive target rather than failing the phase.
            // (A kill BY A is checked at the top of the loop first, so a
            // target A itself just killed never reaches this branch.)
            attemptLog.push(`target ${current.name}/${current.id} ${!tRow ? 'gone' : 'dead'} before A kill; re-picking`);
            current = null;
            repicks += 1;
            resetEngagement();
            sendIdle();
            await sleep(120);
            continue;
          }
          const now = Date.now();
          if (now - engagedSince > 20000) {
            attemptLog.push(`abandoning ${current.name}/${current.id} after 20s without a kill; re-picking`);
            current = null;
            repicks += 1;
            resetEngagement();
            sendIdle();
            await sleep(120);
            continue;
          }

          const est = targetVelocity(current.id);
          vel = {
            x: vel.x + (est.x - vel.x) * 0.6,
            y: vel.y + (est.y - vel.y) * 0.6,
            z: vel.z + (est.z - vel.z) * 0.6,
          };
          const eye = { x: aRow.x, y: aRow.y + 1.62, z: aRow.z };
          const distXZ = Math.hypot(tRow.x - aRow.x, tRow.z - aRow.z);
          const dist3 = Math.hypot(tRow.x - eye.x, tRow.y - eye.y, tRow.z - eye.z);
          const lead = clamp(0.05 + dist3 * 0.004, 0.05, 0.22);
          const aimPoint = { x: tRow.x + vel.x * lead, y: tRow.y + vel.y * lead + 0.9, z: tRow.z + vel.z * lead };
          const los = losTo(eye, aimPoint);
          const ang = aimAngles(eye, aimPoint);
          lastYaw = ang.yaw;
          lastPitch = ang.pitch;

          // Stuck detection (shared): no progress for 0.9s while trying
          // to move -> flip strafe, temp-block this cell, replan.
          let stuckNow = false;
          if (!progressAnchor) progressAnchor = { x: aRow.x, z: aRow.z, at: now };
          if (Math.hypot(aRow.x - progressAnchor.x, aRow.z - progressAnchor.z) >= 0.6) {
            progressAnchor = { x: aRow.x, z: aRow.z, at: now };
          } else if (now - progressAnchor.at >= 900) {
            stuckNow = true;
            unsticks += 1;
            strafeDir *= -1;
            progressAnchor = { x: aRow.x, z: aRow.z, at: now };
          }

          if (los.clear && dist3 <= 45) {
            // FIRE: LOS clear. ADS on, strafe perpendicular to the target
            // (flip every ~0.55-0.85s), drift toward/away by range band,
            // periodic jump pulses -- never stand still for a bot.
            losLostSince = 0;
            if (now >= strafeFlipAt) {
              strafeDir *= -1;
              strafeFlipAt = now + 550 + Math.random() * 300;
            }
            if (stuckNow) strafeFlipAt = now + 550;
            const toward = distXZ > 18 ? 0.55 : distXZ < 7 ? -0.4 : 0.1;
            const fx = -Math.sin(lastYaw);
            const fz = -Math.cos(lastYaw);
            const rx = Math.cos(lastYaw);
            const rz = -Math.sin(lastYaw);
            let wx = rx * strafeDir + fx * toward;
            let wz = rz * strafeDir + fz * toward;
            const wl = Math.hypot(wx, wz) || 1;
            wx /= wl;
            wz /= wl;
            const mz = wx * fx + wz * fz;
            const mx = wx * rx + wz * rz;
            let jump = false;
            if (now - lastJumpAt > 950) {
              lastJumpAt = now;
              jumpInputsLeft = 2;
              jumps += 1;
            }
            if (jumpInputsLeft > 0) {
              jump = true;
              jumpInputsLeft -= 1;
            }
            fireInputs += 1;
            A.sendInput({ yaw: lastYaw, pitch: lastPitch, mx, mz, jump, crouch: false, slide: false, fire: true, wpn: 'rifle', ads: true });
          } else {
            // CLOSE / REPOSITION: LOS broken or out of effective range.
            // Burst along the A* path (recomputed every 2s, on target
            // change, or after an unstick); fire=false here only because
            // there is currently nothing to hit -- the instant LOS clears
            // the loop switches to FIRE above.
            if (losLostSince === 0) {
              losLostSince = now;
              losBreaks += 1;
            }
            if (!path || pathForId !== current.id || now - pathAt > 2000) {
              path = findPath(aRow, tRow);
              pathAt = now;
              pathForId = current.id;
              if (!path) {
                pathFails += 1;
                attemptLog.push(`no A* path to ${current.name}/${current.id} (fail ${pathFails})`);
                if (pathFails >= 2) {
                  current = null;
                  repicks += 1;
                  resetEngagement();
                  sendIdle();
                  await sleep(120);
                  continue;
                }
              } else {
                pathFails = 0;
              }
            }
            if (stuckNow && path) {
              const ci = clamp(Math.round((aRow.x - gridMinX) / GRID_CELL), 0, GNX - 1);
              const cj = clamp(Math.round((aRow.z - gridMinZ) / GRID_CELL), 0, GNZ - 1);
              tempBlocked.set(`${ci},${cj}`, now + 3000);
              const replanned = findPath(aRow, tRow);
              if (replanned) {
                path = replanned;
                pathAt = now;
                pathForId = current.id;
              }
              attemptLog.push(`unstick #${unsticks} while closing on ${current.name}; replanned`);
            }
            let moveYaw;
            if (path && path.length >= 2) {
              const look = pathLookahead(path, aRow, 3.0);
              const dx = look.x - aRow.x;
              const dz = look.z - aRow.z;
              moveYaw = Math.hypot(dx, dz) > 0.25 ? Math.atan2(-dx, -dz) : lastYaw;
            } else {
              moveYaw = Math.atan2(-(tRow.x - aRow.x), -(tRow.z - aRow.z));
            }
            lastYaw = moveYaw;
            // pitch stays at the aim pitch so the FIRE transition is instant.
            closeInputs += 1;
            A.sendInput({ yaw: moveYaw, pitch: lastPitch, mx: 0, mz: 1, jump: false, crouch: false, slide: false, fire: false, wpn: 'rifle', ads: false });
            if (now - losLostSince > 6000 && pathFails > 0) {
              attemptLog.push(`LOS lost >6s vs ${current.name}/${current.id} with path failures; re-picking`);
              current = null;
              repicks += 1;
              resetEngagement();
              await sleep(120);
              continue;
            }
          }
          await sleep(INPUT_INTERVAL_MS);
        }

        if (!killEntry) {
          const tRow = current ? rowOf(A, current.id) : null;
          throw new Error(
            `no kill by A within engagement deadline (45s); firstHit=${firstHit ? `dmg=${firstHit.ev.dmg}` : 'none'} repicks=${repicks} closeInputs=${closeInputs} fireInputs=${fireInputs} losBreaks=${losBreaks} unsticks=${unsticks} jumps=${jumps} current=${current ? `${current.name}/${current.id} hp=${tRow ? tRow.hp : 'missing'}` : 'none'}; attempts: ${attemptLog.slice(-5).join(' | ') || '(none)'}`,
          );
        }
        if (!firstHit) {
          firstHit = A.events.slice(engageStartIdx).find((e) => e.ev.k === 'hit' && e.ev.by === A.id) || null;
        }
        if (!firstHit) {
          throw new Error(`kill by A on ${killTargetId} arrived but no preceding {k:'hit',by:A} event was observed`);
        }
        sendIdle();

        let respawnEntry;
        try {
          respawnEntry = await A.waitFor(
            (c) => c.events.slice(Math.max(0, killIdx)).find((e) => e.ev.k === 'respawn' && e.ev.id === killTargetId) || false,
            6000,
            'respawn event for target',
          );
        } catch {
          throw new Error(`kill confirmed but no {k:'respawn',id:${killTargetId}} within 6s`);
        }

        const kp = pickInfo.get(killTargetId) || {};
        const killName = kp.name || String(killTargetId);
        const killMoved = typeof kp.moved === 'number' ? kp.moved : trackedMovement(A, killTargetId, engageStartAt);
        return `target=${killName}/${killTargetId} moved=${fmt(killMoved)}u hit(dmg=${firstHit.ev.dmg},head=${firstHit.ev.head}) kill(wpn=${killEntry.ev.wpn},head=${killEntry.ev.head}) respawn tick=${respawnEntry.tick} repicks=${repicks} close=${closeInputs} fire=${fireInputs} losBreaks=${losBreaks} unsticks=${unsticks} jumps=${jumps}`;

      } finally {
        if (stopBLocal) { try { stopBLocal(); } catch { /* ignore */ } }
        await closeQuietly(B);
        B = null;
      }
    });

    // Phase 7: health + bots (measured with A and C still connected)
    await runPhase(7, 'health + bots', async () => {
      try {
        if (!healthy) throw new Error('server never became healthy (see phase 1)');
        const h = await httpGetJson(`http://127.0.0.1:${port}/health`, 2000).catch((e) => {
          throw new Error(`/health request failed: ${oneLine(e.message)}`);
        });
        if (h.status !== 200) throw new Error(`/health status=${h.status}`);
        if (!h.json || h.json.ok !== true) throw new Error(`/health json ok!=true: ${oneLine(h.text.slice(0, 120))}`);
        if (typeof h.json.players !== 'number' || !(h.json.players >= 8)) {
          throw new Error(`/health players=${h.json.players}, expected >= 8`);
        }
        return `ok=true players=${h.json.players}`;
      } finally {
        if (stopCIdle) { try { stopCIdle(); } catch { /* ignore */ } stopCIdle = null; }
        await closeQuietly(C); C = null;
        await closeQuietly(A); A = null;
      }
    });

    // Phase 8: SIGTERM
    await runPhase(8, 'SIGTERM', async () => {
      if (!child) throw new Error('server child was never spawned');
      if (childExit) {
        throw new Error(`server already exited before SIGTERM (code=${childExit.code} signal=${childExit.signal})`);
      }
      const t0 = Date.now();
      child.kill('SIGTERM');
      const exited = await Promise.race([
        exitPromise.then(() => true),
        sleep(3000).then(() => false),
      ]);
      if (!exited) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        throw new Error('server did not exit within 3s of SIGTERM');
      }
      const info = await exitPromise;
      return `exited code=${info.code} signal=${info.signal} in ${Date.now() - t0}ms`;
    });
  } catch (e) {
    results.push({ n: 0, name: 'internal', pass: false });
    console.log(`FAIL internal - ${oneLine((e && e.message) || String(e))}`);
  } finally {
    clearTimeout(watchdog);
    for (const stop of [...activeStops]) { try { stop(); } catch { /* ignore */ } }
    for (const c of [A, B, C]) {
      try { c && c.socket && c.socket.destroy(); } catch { /* ignore */ }
    }
    if (child && !childExit) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }

  const allPass = results.length === 8 && results.every((r) => r.pass);
  console.log(allPass ? 'RESULT ALL PASS' : 'RESULT FAILURES PRESENT');
  const code = allPass ? 0 : 1;
  process.exitCode = code;
  setTimeout(() => process.exit(code), 800).unref();
}

process.on('unhandledRejection', (e) => {
  console.log(`FAIL internal - unhandled rejection: ${oneLine((e && e.message) || String(e))}`);
  process.exit(1);
});

main().catch((e) => {
  console.log(`FAIL internal - ${oneLine((e && e.message) || String(e))}`);
  process.exit(1);
});
