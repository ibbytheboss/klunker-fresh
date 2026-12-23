// WebAudio-synthesized sound: no assets. Gunshots are shaped noise bursts +
// low thump; hits/kills/jumps/landings/ui are tiny oscillator/noise voices.
export class Sfx {
  constructor() {
    this.ctx = null; this.master = null; this.noiseBuf = null;
    this.vol = 0.8; this.lastShot = {};
  }
  ensure() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') {
        const n = performance.now();
        if (!this._rt || n - this._rt > 3000) { this._rt = n; this.ctx.resume().catch(() => {}); }
      }
      return true;
    }
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      this.ctx = new AC();
      const comp = this.ctx.createDynamicsCompressor();
      comp.threshold.value = -18; comp.ratio.value = 8;
      this.master = this.ctx.createGain(); this.master.gain.value = this.vol;
      this.master.connect(comp); comp.connect(this.ctx.destination);
      const len = this.ctx.sampleRate * 0.5;
      this.noiseBuf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const d = this.noiseBuf.getChannelData(0);
      let lp = 0;
      for (let i = 0; i < len; i++) { const w = Math.random() * 2 - 1; lp = lp * 0.72 + w * 0.28; d[i] = (w * 0.55 + lp * 0.75); }
      return true;
    } catch (e) { return false; }
  }
  setVol(v) { this.vol = v; if (this.master) this.master.gain.value = v; }
  _noise(t0, dur, vol, freq, q, pan) {
    const c = this.ctx; if (!c) return;
    const src = c.createBufferSource(); src.buffer = this.noiseBuf;
    src.playbackRate.value = 0.9 + Math.random() * 0.25;
    const f = c.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = freq; f.Q.value = q;
    const g = c.createGain();
    g.gain.setValueAtTime(vol, t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    let out = g;
    if (pan !== undefined && c.createStereoPanner) { const p = c.createStereoPanner(); p.pan.value = Math.max(-0.9, Math.min(0.9, pan)); g.connect(p); out = p; }
    src.connect(f); f.connect(g); out.connect(this.master);
    src.start(t0); src.stop(t0 + dur + 0.05);
  }
  _tone(t0, dur, vol, type, f0, f1, pan) {
    const c = this.ctx; if (!c) return;
    const o = c.createOscillator(); o.type = type;
    o.frequency.setValueAtTime(f0, t0);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
    const g = c.createGain();
    g.gain.setValueAtTime(vol, t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    let out = g;
    if (pan !== undefined && c.createStereoPanner) { const p = c.createStereoPanner(); p.pan.value = Math.max(-0.9, Math.min(0.9, pan)); g.connect(p); out = p; }
    o.connect(g); out.connect(this.master);
    o.start(t0); o.stop(t0 + dur + 0.05);
  }
  shot(kind, dist = 0, pan = 0) {
    if (!this.ctx) return;
    const nowKey = kind + ':' + (dist > 18 ? 'far' : 'near');
    const t = this.ctx.currentTime;
    if (this.lastShot[nowKey] && t - this.lastShot[nowKey] < 0.03) return;
    this.lastShot[nowKey] = t;
    const att = 1 / (1 + dist * 0.09);
    if (kind === 'smg') { this._noise(t, 0.09, 0.32 * att, 1800, 0.7, pan); this._tone(t, 0.06, 0.16 * att, 'triangle', 220, 70, pan); }
    else if (kind === 'shotgun') { this._noise(t, 0.22, 0.55 * att, 900, 0.5, pan); this._tone(t, 0.16, 0.3 * att, 'sine', 150, 45, pan); }
    else if (kind === 'sniper') { this._noise(t, 0.3, 0.6 * att, 1200, 0.45, pan); this._tone(t, 0.22, 0.35 * att, 'sine', 120, 38, pan); this._noise(t + 0.02, 0.06, 0.12 * att, 3200, 1, pan); }
    else { this._noise(t, 0.13, 0.42 * att, 1400, 0.6, pan); this._tone(t, 0.09, 0.22 * att, 'triangle', 180, 55, pan); }
  }
  hit(head) { if (!this.ctx) return; const t = this.ctx.currentTime; this._tone(t, 0.07, 0.22, 'square', head ? 2400 : 1700, head ? 1800 : 1200); }
  kill() { if (!this.ctx) return; const t = this.ctx.currentTime; this._tone(t, 0.09, 0.2, 'square', 900, 620); this._tone(t + 0.07, 0.16, 0.22, 'square', 1350, 900); }
  hurt() { if (!this.ctx) return; const t = this.ctx.currentTime; this._noise(t, 0.1, 0.2, 500, 0.8); this._tone(t, 0.1, 0.14, 'sawtooth', 160, 90); }
  jump() { if (!this.ctx) return; const t = this.ctx.currentTime; this._noise(t, 0.09, 0.1, 700, 0.7); }
  land(hard) { if (!this.ctx) return; const t = this.ctx.currentTime; this._noise(t, hard ? 0.16 : 0.09, hard ? 0.3 : 0.15, 380, 0.7); if (hard) this._tone(t, 0.12, 0.18, 'sine', 110, 45); }
  slide() { if (!this.ctx) return; this._noise(this.ctx.currentTime, 0.28, 0.1, 2400, 0.4); }
  reload() { if (!this.ctx) return; const t = this.ctx.currentTime; this._noise(t, 0.05, 0.14, 2000, 1.2); this._noise(t + 0.18, 0.05, 0.14, 1500, 1.2); this._noise(t + 0.42, 0.07, 0.18, 2600, 1.2); }
  dry() { if (!this.ctx) return; this._tone(this.ctx.currentTime, 0.04, 0.1, 'square', 1200, 900); }
  ui() { if (!this.ctx) return; this._tone(this.ctx.currentTime, 0.05, 0.07, 'sine', 660, 880); }
  spawn() { if (!this.ctx) return; const t = this.ctx.currentTime; this._tone(t, 0.12, 0.1, 'sine', 520, 780); }
  death() { if (!this.ctx) return; const t = this.ctx.currentTime; this._tone(t, 0.35, 0.2, 'sawtooth', 320, 60); this._noise(t, 0.25, 0.15, 600, 0.6); }
}
