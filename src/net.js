// Klunker wire client. Protocol (exact):
//  C->S {t:'join',name,map?} | {t:'input',seq,yaw,pitch,mx,mz,jump,crouch,slide,fire,wpn,ads} | {t:'ping',ts}
//  S->C {t:'state',tick,players:[{id,name,x,y,z,yaw,pitch,hp,wpn,dead,ads,crouch}],events:[{k:'hit'|'kill'|'spawn'|'despawn',...}]}
//     | {t:'welcome',id,map}
// Own player: prediction locally, server state snaps x/y/z/yaw on reconcile.
// Others: snapshot buffers sampled 100ms behind local arrival time.
// LIVE status is driven by actual state messages (freshness), never socket-open alone.
export class NetClient {
  constructor(url, handlers) {
    this.url = url; this.h = handlers || {};
    this.ws = null; this.open = false;
    this.myId = null; this.welcomeMap = null; this.mapSlug = null; this.modeKey = 'ffa'; this._modeGiven = false; this.dom = null; this.hp = null; this.ctf = null; this.gun = null;
    this.lastStateAt = 0; this.lastStatePlayers = 0; this.lastTick = -1;
    this.stateFresh = false;
    this.pingMs = null; this._pingSent = new Map();
    this.seq = 0; this.dead = false;
    this.buffers = new Map(); // id -> [{t,x,y,z,yaw,pitch,hp,wpn,dead,ads,crouch,name}]
    this.latest = new Map();  // id -> player object (authoritative snapshot fields)
  }
  // map: slug string ('factory9'|'courtyard'|'pit'|'fourcorners') or {map: slug, mode}.
  // mode: 'ffa' | 'teams' (aliases team/tdm) | 'domination' (alias dom) | 'hardpoint' (alias hp) | 'ctf' (alias capture) | 'gungame' (alias gun), as 3rd arg or object field.
  // Omitted/null reuses the last connect() values (reconnect-safe); never given
  // -> no mode field is sent and the server defaults (ffa). Backward compatible.
  connect(name, map, mode) {
    this.name = name;
    let slug, md;
    if (map && typeof map === 'object') { slug = map.map; md = map.mode; } else { slug = map; }
    if (mode !== undefined) md = mode;
    if (typeof slug === 'string' && slug) this.mapSlug = slug;
    if (typeof md === 'string' && md) {
      this._modeGiven = true;
      const n = md.trim().toLowerCase().replace(/[\s_-]+/g, '');
      this.modeKey = (n === 'gungame' || n === 'gun') ? 'gungame' : (n === 'ctf' || n === 'capture') ? 'ctf' : (n === 'hardpoint' || n === 'hp') ? 'hardpoint' : (n === 'domination' || n === 'dom') ? 'domination' : (n === 'teams' || n === 'team' || n === 'tdm') ? 'teams' : 'ffa';
    }
    try { this.ws = new WebSocket(this.url); } catch (e) { this._status(); return; }
    const ws = this.ws;
    ws.onopen = () => {
      this.open = true;
      const join = { t: 'join', name: this.name || 'Player' };
      if (this.mapSlug) join.map = this.mapSlug;
      if (this._modeGiven) join.mode = this.modeKey;
      try { ws.send(JSON.stringify(join)); } catch (e) {}
      this._pingLoop();
      this._status();
    };
    ws.onmessage = (ev) => this._onMsg(ev.data);
    ws.onclose = () => { this.open = false; this.stateFresh = false; this.dom = null; this.hp = null; this.ctf = null; this.gun = null; this._status(); };
    ws.onerror = () => { this.open = false; this.stateFresh = false; this.dom = null; this.hp = null; this.ctf = null; this.gun = null; this._status(); };
  }
  close() { try { this.ws && this.ws.close(); } catch (e) {} this.ws = null; this.open = false; }
  _pingLoop() {
    if (this._pingTimer) clearInterval(this._pingTimer);
    this._pingTimer = setInterval(() => {
      if (!this.open || !this.ws) { clearInterval(this._pingTimer); this._pingTimer = null; return; }
      const ts = Date.now();
      this._pingSent.set(ts, ts);
      if (this._pingSent.size > 8) { const k = this._pingSent.keys().next().value; this._pingSent.delete(k); }
      try { this.ws.send(JSON.stringify({ t: 'ping', ts })); } catch (e) {}
    }, 1000);
  }
  sendInput(inp) {
    if (!this.open || !this.ws || this.ws.readyState !== 1) return;
    this.seq = (this.seq + 1) >>> 0;
    try {
      this.ws.send(JSON.stringify({
        t: 'input', seq: this.seq, yaw: inp.yaw, pitch: inp.pitch, mx: inp.mx, mz: inp.mz,
        jump: !!inp.jump, crouch: !!inp.crouch, slide: !!inp.slide, fire: !!inp.fire, wpn: inp.wpn, ads: !!inp.ads,
      }));
    } catch (e) {}
  }
  _onMsg(data) {
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    if (!m || !m.t) return;
    if (m.t === 'pong' || (m.ts !== undefined && this._pingSent.has(m.ts))) {
      if (m.ts !== undefined) { this.pingMs = Math.max(0, Date.now() - m.ts); this._pingSent.delete(m.ts); }
      this._status();
      return;
    }
    if (m.t === 'welcome') {
      this.myId = m.id; this.welcomeMap = m.map; this.dom = (m.dom && typeof m.dom === 'object') ? m.dom : null; this.hp = (m.hp && typeof m.hp === 'object') ? m.hp : null; this.ctf = (m.ctf && typeof m.ctf === 'object') ? m.ctf : null; this.gun = (m.gun && typeof m.gun === 'object') ? m.gun : null;
      this.buffers.delete(this.myId); this.latest.delete(this.myId); // pre-welcome state may have buffered our own row
      if (this.h.onWelcome) this.h.onWelcome(m);
      this._status();
      return;
    }
    if (m.t === 'state') {
      this.lastStateAt = performance.now(); this.stateFresh = true;
      this.lastTick = m.tick;
      this.dom = ('dom' in m) ? ((m.dom && typeof m.dom === 'object') ? m.dom : null) : this.dom;
      this.hp = ('hp' in m) ? ((m.hp && typeof m.hp === 'object') ? m.hp : null) : this.hp;
      this.ctf = ('ctf' in m) ? ((m.ctf && typeof m.ctf === 'object') ? m.ctf : null) : this.ctf;
      this.gun = ('gun' in m) ? ((m.gun && typeof m.gun === 'object') ? m.gun : null) : this.gun;
      const now = this.lastStateAt;
      const players = Array.isArray(m.players) ? m.players : [];
      this.lastStatePlayers = players.length;
      const seen = new Set();
      for (const p of players) {
        if (this.myId !== null && p.id === this.myId) { this.buffers.delete(p.id); this.latest.delete(p.id); continue; } // own handled by reconcile, never buffered as a remote
        seen.add(p.id);
        this.latest.set(p.id, p);
        let buf = this.buffers.get(p.id);
        if (!buf) { buf = []; this.buffers.set(p.id, buf); }
        buf.push({ t: now, x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch, hp: p.hp, wpn: p.wpn, dead: p.dead, ads: p.ads, crouch: p.crouch, name: p.name, team: Number.isFinite(p.team) ? p.team : -1 });
        while (buf.length > 24) buf.shift();
      }
      for (const [id, buf] of Array.from(this.buffers.entries())) {
        if (!seen.has(id)) { this.buffers.delete(id); this.latest.delete(id); }
      }
      if (this.h.onState) this.h.onState(m);
      this._status();
      return;
    }
  }
  _status() { if (this.h.onStatus) this.h.onStatus(this.getStatus()); }
  // LIVE only with a fresh state message (<2.5s old). Socket-open alone is never LIVE.
  getStatus() {
    const fresh = this.stateFresh && (performance.now() - this.lastStateAt) < 2500;
    if (!fresh && this.stateFresh && (performance.now() - this.lastStateAt) >= 2500) this.stateFresh = false;
    return {
      live: fresh,
      players: fresh ? this.lastStatePlayers : 0,
      pingMs: (fresh && this.pingMs !== null) ? this.pingMs : null,
      socketOpen: this.open,
      myId: this.myId,
      map: this.welcomeMap,
      dom: this.dom,
      hp: this.hp,
      ctf: this.ctf,
      gun: this.gun,
    };
  }
  isLive() { return this.getStatus().live; }
  // Reconcile own player from a state payload: snap x/y/z/yaw per spec.
  ownFromState(state) {
    if (!state || this.myId === null) return null;
    const me = (state.players || []).find(p => p.id === this.myId);
    return me || null;
  }
  // Interpolated pose for a remote id, sampled 100ms behind now. Writes into out.
  sampleRemote(id, out) {
    const buf = this.buffers.get(id);
    if (!buf || !buf.length) return false;
    const target = performance.now() - 100;
    let a = buf[0], b = buf[buf.length - 1];
    if (target <= a.t) { b = a; }
    else if (target >= b.t) { /* hold latest */ }
    else {
      for (let i = 1; i < buf.length; i++) {
        if (buf[i].t >= target) { a = buf[i - 1]; b = buf[i]; break; }
      }
    }
    const span = Math.max(1, b.t - a.t);
    const f = Math.max(0, Math.min(1, (target - a.t) / span));
    out.x = a.x + (b.x - a.x) * f; out.y = a.y + (b.y - a.y) * f; out.z = a.z + (b.z - a.z) * f;
    let dy = b.yaw - a.yaw;
    while (dy > Math.PI) dy -= Math.PI * 2;
    while (dy < -Math.PI) dy += Math.PI * 2;
    out.yaw = a.yaw + dy * f;
    out.pitch = a.pitch + (b.pitch - a.pitch) * f;
    out.hp = b.hp; out.wpn = b.wpn; out.dead = b.dead; out.ads = b.ads; out.crouch = b.crouch; out.name = b.name; out.team = Number.isFinite(b.team) ? b.team : -1;
    return true;
  }
}
