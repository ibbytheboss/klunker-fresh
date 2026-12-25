// Klunker.io client — game logic. Fresh build, zero dependencies.
// Movement constants (must match server exactly):
//   walk 7.2 u/s ground accel, air control 2.2, gravity -22, jumpVel 8.2,
//   slide burst 1.35x decaying (crouch while >5 u/s), ground friction 10/s exp decay,
//   eye 1.6 / crouch 1.1, radius 0.45, height 1.8.
import { Renderer, mat4Compose, mat4Multiply, mulberry32, TILE, DYN_STRIDE } from './kgl.js';
import { MAPS, rayHit, prepareMap } from './maps.js';
import { Sfx } from './audio.js';
import { NetClient } from './net.js';

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const lerp = (a, b, t) => a + (b - a) * t;
const wrapAngle = (a) => { while (a > Math.PI) a -= Math.PI * 2; while (a < -Math.PI) a += Math.PI * 2; return a; };
const params = new URLSearchParams(location.search);
const rng = mulberry32((Date.now() % 2147483647) | 0);

const PHYS = {
  WALK: 7.2, AIR_CONTROL: 2.2, GROUND_ACCEL: 14, GRAVITY: -22, JUMP_VEL: 8.2,
  SLIDE_BURST: 1.35, SLIDE_MIN: 5.0, FRICTION: 10, EYE: 1.6, EYE_CROUCH: 1.1,
  RADIUS: 0.45, HEIGHT: 1.8, HEIGHT_CROUCH: 1.25, SPRINT: 8.8, CROUCH_SPEED: 3.4, ADS_SPEED: 4.2, STEP: 0.55,
};

const WEAPONS = [
  { id: 'rifle', name: 'AUTO RIFLE', short: 'Rifle', desc: 'All-rounder auto. Reliable TTK at any range.', rpm: 600, dmg: 26, headMult: 2.0, mag: 30, reload: 1.5, spread: 0.011, bloom: 0.011, pellets: 1, zoomFov: 55, kick: 0.9, range: 220, falloffFrom: 34, color: [0.55,0.6,0.66], parts: 'rifle' },
  { id: 'smg', name: 'RIPPER SMG', short: 'SMG', desc: 'Bullet hose. Shreds up close, sprays past mid.', rpm: 900, dmg: 15, headMult: 1.8, mag: 40, reload: 1.3, spread: 0.02, bloom: 0.013, pellets: 1, zoomFov: 62, kick: 0.45, range: 160, falloffFrom: 20, color: [0.62,0.48,0.3], parts: 'smg' },
  { id: 'shotgun', name: 'BREACHER', short: 'Shotgun', desc: 'Eight pellets of door-removal. One pump, one funeral.', rpm: 75, dmg: 11, headMult: 1.5, mag: 6, reload: 2.2, spread: 0.045, bloom: 0.02, pellets: 8, zoomFov: 66, kick: 2.6, range: 90, falloffFrom: 9, color: [0.6,0.42,0.25], parts: 'shotgun' },
  { id: 'sniper', name: 'LONGSHOT', short: 'Sniper', desc: 'Bolt-action. 100 damage. Scope in, delete someone.', rpm: 50, dmg: 100, headMult: 2.2, mag: 5, reload: 2.6, spread: 0.0012, bloom: 0.004, pellets: 1, zoomFov: 21, kick: 3.2, range: 400, falloffFrom: 1e9, color: [0.4,0.48,0.58], parts: 'sniper', auto: false },
];

const BOT_NAMES = ['Viper', 'Nova', 'Ghost', 'Pixel', 'Echo', 'Razor', 'Jinx', 'Onyx', 'Flux', 'Bolt'];
const BOT_TINTS = [[0.85,0.4,0.35],[0.35,0.55,0.95],[0.4,0.85,0.45],[0.95,0.75,0.3],[0.7,0.45,0.95],[0.95,0.5,0.8],[0.4,0.9,0.85],[0.9,0.65,0.4]];

// ---------------- entities & physics ----------------
function overlapsPlayer(map, x, y, z, h) {
  const r = PHYS.RADIUS;
  for (const b of map.colliders) {
    if (!Number.isFinite(b.minX) || !Number.isFinite(b.minY) || !Number.isFinite(b.minZ)) continue;
    if (x + r <= b.minX || x - r >= b.maxX || z + r <= b.minZ || z - r >= b.maxZ) continue;
    if (y + h <= b.minY + 0.001 || y >= b.maxY - 0.001) continue;
    return b;
  }
  return null;
}
function makeEntity(id, name, isBot) {
  return {
    id, name, isBot: !!isBot,
    pos: { x: 0, y: 0, z: 0 }, vel: { x: 0, y: 0, z: 0 },
    yaw: 0, pitch: 0, hp: 100, alive: true, kills: 0, deaths: 0,
    wpn: 0, ammo: WEAPONS[0].mag, reloadingUntil: 0, nextShotAt: 0, burstLeft: 0,
    team: -1,
    grounded: false, crouchHeld: false, prevCrouchHeld: false, sliding: false, slideT: 0,
    eyeH: PHYS.EYE, phase: 0, flashT: -9, spawnProtUntil: 0, respawnAt: 0, lastHurtAt: -9, lastFiredAt: -9,
    // bot brain
    thinkAt: 0, path: [], pathI: 0, targetId: null, strafeDir: 1, strafeSwitchAt: 0,
    aimErrYaw: 0, aimErrPitch: 0, burstPauseUntil: 0, stuckAt: 0, stuckTimer: 0, skill: 0.5, jumpCdUntil: 0, wantSlide: false, lastPosX: 0, lastPosZ: 0,
  };
}
function stepEntity(p, input, dt, map, opts) {
  // input: {mx(-1..1 right), mz(-1..1 fwd), jump, sprint, crouch, adsF}
  const steps = Math.max(1, Math.ceil(dt / (1 / 120)));
  const sdt = dt / steps;
  let landed = 0; // fall speed if landed this step
  for (let s = 0; s < steps; s++) {
    const sy = Math.sin(p.yaw), cy = Math.cos(p.yaw);
    const fwdX = -sy, fwdZ = -cy, rightX = cy, rightZ = -sy;
    let wx = rightX * input.mx + fwdX * input.mz;
    let wz = rightZ * input.mx + fwdZ * input.mz;
    const wl = Math.hypot(wx, wz);
    if (wl > 0.001) { wx /= wl; wz /= wl; } else { wx = 0; wz = 0; }
    const hasWish = wl > 0.001;
    const hSpeed = Math.hypot(p.vel.x, p.vel.z);
    const crouchNow = input.crouch || p.sliding;
    const h = crouchNow ? PHYS.HEIGHT_CROUCH : PHYS.HEIGHT;
    p.crouchHeld = !!input.crouch;

    // slide trigger: crouch pressed (edge) while moving fast on ground
    if (input.crouch && !p.prevCrouchHeld && p.grounded && hSpeed > PHYS.SLIDE_MIN && !p.sliding) {
      p.sliding = true; p.slideT = 0;
      p.vel.x *= PHYS.SLIDE_BURST; p.vel.z *= PHYS.SLIDE_BURST;
      if (opts && opts.onSlide) opts.onSlide(p);
    }
    if (p.sliding) {
      p.slideT += sdt;
      if (!p.grounded) p.sliding = false;
      else if (Math.hypot(p.vel.x, p.vel.z) < 3.4) p.sliding = false;
      else if (!input.crouch && p.slideT > 0.3) p.sliding = false;
    }

    const wasGrounded = p.grounded;
    let jumped = false;
    if (p.grounded && input.jump) {
      // bhop: preserve horizontal speed — no friction, no ground accel this step
      p.vel.y = PHYS.JUMP_VEL;
      p.grounded = false;
      jumped = true;
      if (opts && opts.onJump) opts.onJump(p);
    }

    if (p.grounded && !jumped) {
      if (p.sliding) {
        const f = Math.exp(-1.7 * sdt);
        p.vel.x *= f; p.vel.z *= f;
        if (hasWish) { // gentle steering while sliding
          const proj = p.vel.x * wx + p.vel.z * wz;
          const add = Math.min(3 * sdt * 7.2, Math.max(0, 7.2 - proj));
          p.vel.x += wx * add; p.vel.z += wz * add;
        }
      } else {
        const f = Math.exp(-PHYS.FRICTION * sdt);
        p.vel.x *= f; p.vel.z *= f;
        if (hasWish) {
          let wishSpeed = PHYS.WALK;
          if (input.crouch) wishSpeed = PHYS.CROUCH_SPEED;
          else if (input.adsF > 0.5) wishSpeed = PHYS.ADS_SPEED;
          else if (input.sprint && input.mz > 0.3) wishSpeed = PHYS.SPRINT;
          const proj = p.vel.x * wx + p.vel.z * wz;
          const add = Math.min(PHYS.GROUND_ACCEL * sdt * wishSpeed, Math.max(0, wishSpeed - proj));
          p.vel.x += wx * add; p.vel.z += wz * add;
        }
      }
    } else if (!p.grounded) {
      // air control (Quake-style accelerate with coefficient 2.2)
      if (hasWish) {
        const proj = p.vel.x * wx + p.vel.z * wz;
        if (proj < PHYS.WALK) {
          const add = Math.min(PHYS.AIR_CONTROL * sdt * PHYS.WALK, PHYS.WALK - proj);
          p.vel.x += wx * add; p.vel.z += wz * add;
        }
      }
      p.vel.y += PHYS.GRAVITY * sdt;
    }

    const vyBefore = p.vel.y;
    // --- integrate axis by axis with AABB collision ---
    // X
    p.pos.x += p.vel.x * sdt;
    if (p.vel.x !== 0) {
      const hit = overlapsPlayer(map, p.pos.x, p.pos.y, p.pos.z, h);
      if (hit) {
        if (wasGrounded && hit.maxY - p.pos.y <= PHYS.STEP && hit.maxY - p.pos.y > 0.01 && !overlapsPlayer(map, p.pos.x, hit.maxY + 0.001, p.pos.z, h)) {
          p.pos.y = hit.maxY + 0.001; // step up stairs/ledges
        } else {
          p.pos.x = p.vel.x > 0 ? hit.minX - PHYS.RADIUS - 0.001 : hit.maxX + PHYS.RADIUS + 0.001;
          p.vel.x = 0;
        }
      }
    }
    // Z
    p.pos.z += p.vel.z * sdt;
    if (p.vel.z !== 0) {
      const hit = overlapsPlayer(map, p.pos.x, p.pos.y, p.pos.z, h);
      if (hit) {
        if (wasGrounded && hit.maxY - p.pos.y <= PHYS.STEP && hit.maxY - p.pos.y > 0.01 && !overlapsPlayer(map, p.pos.x, hit.maxY + 0.001, p.pos.z, h)) {
          p.pos.y = hit.maxY + 0.001;
        } else {
          p.pos.z = p.vel.z > 0 ? hit.minZ - PHYS.RADIUS - 0.001 : hit.maxZ + PHYS.RADIUS + 0.001;
          p.vel.z = 0;
        }
      }
    }
    // Y
    p.pos.y += p.vel.y * sdt;
    p.grounded = false;
    {
      const hit = overlapsPlayer(map, p.pos.x, p.pos.y, p.pos.z, h);
      if (hit) {
        if (vyBefore <= 0) {
          p.pos.y = hit.maxY; p.grounded = true;
          if (!wasGrounded && vyBefore < -2) landed = Math.max(landed, -vyBefore);
          p.vel.y = 0;
        } else {
          p.pos.y = hit.minY - h - 0.001; p.vel.y = 0;
        }
      }
    }
    if (!p.grounded && vyBefore <= 0) {
      // standing check: support within 0.06 below feet keeps grounded (walking down steps/slopes)
      if (!overlapsPlayer(map, p.pos.x, p.pos.y - 0.08, p.pos.z, h)) {
        // falling
      } else {
        // check exactly touching: probe slightly lower box overlap with feet at surface
        const probe = overlapsPlayer(map, p.pos.x, p.pos.y - 0.05, p.pos.z, h);
        if (probe && Math.abs(probe.maxY - p.pos.y) < 0.09) { p.grounded = true; p.vel.y = 0; p.pos.y = probe.maxY; }
      }
    }
    p.prevCrouchHeld = !!input.crouch;
  }
  // bounds safety
  const b = map.bounds;
  p.pos.x = clamp(p.pos.x, b.minX - 2, b.maxX + 2);
  p.pos.z = clamp(p.pos.z, b.minZ - 2, b.maxZ + 2);
  if (p.pos.y < -5) { p.pos.y = 0.1; p.vel.y = 0; }
  const targetEye = (input.crouch || p.sliding) ? PHYS.EYE_CROUCH : PHYS.EYE;
  p.eyeH += (targetEye - p.eyeH) * Math.min(1, dt * 14);
  const sp = Math.hypot(p.vel.x, p.vel.z);
  if (p.grounded && sp > 0.4) p.phase += dt * sp * 1.35;
  return landed;
}

// ---------------- game ----------------
const canvas = $('gl');
const renderer = new Renderer(canvas, { dprCap: clamp(parseFloat(params.get('dpr') || '1.5') || 1.5, 1, 2), shadowSize: parseInt(params.get('shadow') || '1024', 10) || 1024, minScale: params.has('minres') ? clamp(parseFloat(params.get('minres')) || 0.7, 0.3, 1) : 0.7, fixedScale: params.has('res') ? clamp(parseFloat(params.get('res')) || 1, 0.3, 1.5) : null });
const sfx = new Sfx();
const errors = [];
canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); errors.push('webgl-context-lost'); });
canvas.addEventListener('webglcontextrestored', () => { location.reload(); });
window.addEventListener('error', (e) => { errors.push(String(e.message || e.type || 'error')); });

const G = {
  state: 'lobby', // lobby | playing
  time: 0, mapIdx: clamp(parseInt(params.get('map') || '0', 10) || 0, 0, MAPS.length - 1),
  selMode: (/^(gungame|gun)$/i.test(params.get('mode') || '') ? 5 : /^(ctf|capture)$/i.test(params.get('mode') || '') ? 4 : /^(hardpoint|hp)$/i.test(params.get('mode') || '') ? 3 : /^(domination|dom)$/i.test(params.get('mode') || '') ? 2 : /^(teams|team|tdm)$/i.test(params.get('mode') || '') ? 1 : 0), myTeam: -1, dom: null, hp: null, ctf: null, gun: null,
  map: null, player: makeEntity('me', 'Player', false), bots: [], remotes: new Map(),
  netMode: false, netStaleSince: 0, demo: params.has('auto') || params.has('autostart') || params.has('demo'),
  locked: false, started: false, fpsOn: params.has('fps'), scoreboardOn: false,
  keys: {}, mouseDown: false, adsHeld: false, adsF: 0, pendingWpn: -1, pendingWpnAt: 0,
  yaw: 0, pitch: 0, recoilP: 0, recoilY: 0,
  spreadBloom: 0, lastKillfeedAt: 0,
  vmKickZ: 0, vmKickRot: 0, bobPhase: 0, landDip: 0, landDipVel: 0, strafeTilt: 0,
  frameTimes: new Float32Array(900), ftI: 0, ftN: 0, fpsShown: 0, frameMsShown: 16,
  netSendAt: 0, statsDirtyAt: 0,
  scratchM: new Float32Array(16), scratchM2: new Float32Array(16), scratchM3: new Float32Array(16), scratchM4: new Float32Array(16),
  camM: new Float32Array(16),
};

const serverUrl = params.get('server') || 'wss://klunker-fresh-server.onrender.com';
const net = new NetClient(serverUrl, {
  onWelcome: (m) => { handleWelcome(m); },
  onState: (m) => { handleState(m); },
  onStatus: () => {},
});
let netConnectedOnce = false;

// Map slug sent on join, by lobby index: MAPS[0]=Factory 9, [1]=Courtyard, [2]=The Pit, [3]=Four Corners, [4]=Switchyard, [5]=Skyline.
const MAP_SLUGS = ['factory9', 'courtyard', 'pit', 'fourcorners', 'switchyard', 'skyline'];
function mapSlugForIdx(i) { return MAP_SLUGS[clamp(i, 0, MAPS.length - 1)] || 'factory9'; }
const MODES = [{ key: 'ffa', name: 'FREE FOR ALL' }, { key: 'teams', name: 'TEAMS' }, { key: 'domination', name: 'DOMINATION' }, { key: 'hardpoint', name: 'HARDPOINT' }, { key: 'ctf', name: 'CAPTURE THE FLAG' }, { key: 'gungame', name: 'GUN GAME' }];
const GUN_LADDER = [1, 0, 2, 3]; // numeric weapon ids: SMG, Rifle, Shotgun, Sniper
function modeKeyForIdx(i) { return MODES[clamp(i | 0, 0, MODES.length - 1)].key; }
function normMapName(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
// Welcome/legacy/server map names or slugs -> local MAPS index, or -1.
function matchMapIdx(nameOrSlug) {
  const n = normMapName(nameOrSlug);
  if (!n) return -1;
  const alias = { factory9: 0, factory: 0, courtyard: 1, pit: 2, thepit: 2, arena: 2, fourcorners: 3, fourcorner: 3, corners: 3, switchyard: 4, skyline: 5, sky: 5 };
  if (n in alias) return alias[n];
  const exact = MAPS.findIndex(mp => normMapName(mp.name) === n);
  if (exact >= 0) return exact;
  return MAPS.findIndex(mp => { const mn = normMapName(mp.name); return mn && (n.includes(mn) || mn.includes(n)); });
}

function adoptServerMap(wm) {
  // Server is authoritative for the online map: render its exact boxes.
  const raw = wm.boxes.filter(b => b && Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.z) && Number.isFinite(b.sx) && Number.isFinite(b.sy) && Number.isFinite(b.sz));
  if (!raw.length) return false;
  const boxes = raw.map(b => ({ x: b.x, y: b.y, z: b.z, sx: b.sx, sy: b.sy, sz: b.sz,
    tile: (b.y + b.sy / 2 <= 0.05) ? 1 : (b.sx <= 1 || b.sz <= 1) ? 2 : (b.sx < 2 && b.sy < 2 && b.sz < 2) ? 5 : 0, tint: [1, 1, 1] }));
  let minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9;
  for (const b of boxes) { minX = Math.min(minX, b.x - b.sx / 2); maxX = Math.max(maxX, b.x + b.sx / 2); minZ = Math.min(minZ, b.z - b.sz / 2); maxZ = Math.max(maxZ, b.z + b.sz / 2); }
  // Match the server map to a local MAPS entry by normalized name first, then by
  // unique box count (93/78/110/88/97/98). The matched entry supplies sky/waypoints/name;
  // the server boxes above remain the rendered geometry/collision.
  let mapIdx = matchMapIdx(wm.name);
  if (mapIdx < 0) {
    const byCount = MAPS.map((mp, i) => mp.boxes.length === boxes.length ? i : -1).filter(i => i >= 0);
    if (byCount.length === 1) mapIdx = byCount[0];
  }
  const src = MAPS[mapIdx >= 0 ? mapIdx : 0];
  const spawns = (Array.isArray(wm.spawns) && wm.spawns.length) ? wm.spawns.map(s => ({ x: s.x, y: s.y || 0, z: s.z, yaw: Number.isFinite(s.yaw) ? s.yaw : Math.atan2(-s.x, -s.z) })) : src.spawns;
  const obj = { name: mapIdx >= 0 ? src.name : (wm.name || src.name), boxes, bounds: { minX, maxX, minZ, maxZ }, sky: src.sky, spawns, waypoints: src.waypoints };
  prepareMap(obj);
  G.map = obj; G.mapIdx = mapIdx >= 0 ? mapIdx : 0; G.selMap = G.mapIdx;
  renderer.setStaticBoxes(obj.boxes);
  renderer.setSky(obj.sky);
  buildMinimap();
  $('maptag').textContent = obj.name.toUpperCase();
  try { updateModeBadge(); } catch (e) {}
  if (G.state === 'playing') resetMatch(false);
  return true;
}
function handleWelcome(m) {
  if (m && m.map && typeof m.map === 'object' && Array.isArray(m.map.boxes) && m.map.boxes.length) { adoptServerMap(m.map); netConnectedOnce = true; return; }
  // Server-chosen map: adopt only if it names one of ours (else keep lobby choice).
  if (m && typeof m.map === 'string') {
    const idx = matchMapIdx(m.map);
    if (idx >= 0 && idx !== G.mapIdx && !G.started) loadMap(idx);
    else if (idx >= 0 && idx !== G.mapIdx && G.started && !netConnectedOnce) loadMap(idx);
  } else if (typeof (m && m.map) === 'number' && m.map !== G.mapIdx) loadMap(clamp(m.map, 0, MAPS.length - 1));
  netConnectedOnce = true;
}
function handleState(m) {
  if (!m || !Array.isArray(m.players)) return;
  const st = net.getStatus();
  if (!G.netMode) {
    G.netMode = true;
    // net mode renders exactly server players: local bots stand down
    for (const b of G.bots) b.alive = false;
    if (G.h.onNetMode) G.h.onNetMode();
  }
  G.netStaleSince = 0;
  if ('dom' in m) G.dom = (m.dom && typeof m.dom === 'object') ? m.dom : null; else if (net.dom) G.dom = net.dom;
  if ('hp' in m) G.hp = (m.hp && typeof m.hp === 'object') ? m.hp : null; else if (net.hp) G.hp = net.hp;
  if ('ctf' in m) G.ctf = (m.ctf && typeof m.ctf === 'object') ? m.ctf : null; else if (net.ctf) G.ctf = net.ctf;
  if ('gun' in m) G.gun = (m.gun && typeof m.gun === 'object') ? m.gun : null; else if (net.gun) G.gun = net.gun;
  try { renderDomHud(); } catch (e) {}
  try { renderHpHud(); } catch (e) {}
  try { renderCtfHud(); } catch (e) {}
  try { renderGunHud(); } catch (e) {}
  // own player reconciliation: snap x/y/z/yaw from server
  const me = net.ownFromState(m);
  const pl = G.player;
  if (me) {
    pl.team = Number.isFinite(me.team) ? me.team : -1; G.myTeam = pl.team;
    if (me.dead) { pl.alive = false; pl.hp = 0; }
    else {
      if (!pl.alive) { pl.alive = true; }
      pl.pos.x = me.x; pl.pos.y = me.y; pl.pos.z = me.z;
      pl.yaw = me.yaw; G.yaw = me.yaw;
      pl.hp = clamp(me.hp, 0, 100);
      if (Number.isInteger(me.wpn) && me.wpn >= 0 && me.wpn < WEAPONS.length) {
        if (G.pendingWpn >= 0 && G.time - G.pendingWpnAt > 2) G.pendingWpn = -1; // unanswered local switch expires
        if (me.wpn === pl.wpn) {
          G.pendingWpn = -1; // server echoed our switch: keep local ammo
        } else if (G.pendingWpn === pl.wpn && modeKeyForIdx(G.selMode) !== 'gungame') { // gungame: server ladder is authority, never hold a local switch against it
          // local 1-4 switch awaiting server echo: hold it, do not fight the per-state overwrite
        } else {
          // server-authoritative weapon change: adopt it AND its magazine (never carry rifle ammo onto a shotgun)
          pl.wpn = me.wpn; pl.ammo = WEAPONS[me.wpn].mag; pl.reloadingUntil = 0;
          G.pendingWpn = -1; hudCache.wpn = -1; hudCache.ammo = -1;
        }
        if (Number.isFinite(me.ammo)) pl.ammo = clamp(me.ammo | 0, 0, WEAPONS[pl.wpn].mag);
        else if (pl.ammo > WEAPONS[pl.wpn].mag) pl.ammo = WEAPONS[pl.wpn].mag;
      }
    }
  }
  // events
  const evts = Array.isArray(m.events) ? m.events : [];
  for (const ev of evts) {
    const byId = ev.by !== undefined ? ev.by : (ev.shooter !== undefined ? ev.shooter : ev.attacker);
    const victimId = ev.victim !== undefined ? ev.victim : (ev.target !== undefined ? ev.target : ev.victimId);
    if (ev.k === 'hit') {
      if (byId === net.myId || victimId === net.myId) {
        if (byId === net.myId) { showHitmarker(!!ev.head); if (ev.head) sfx.hit(true); else sfx.hit(false); }
        if (victimId === net.myId) {
          sfx.hurt(); flashDamage(0.5);
          const att = findEntity(byId);
          const attRow = Array.isArray(m.players) ? m.players.find(pp => pp.id === byId) : null;
          const src = attRow ? { pos: attRow } : att; // fresh server row this tick beats the 100ms-behind interpolated remote
          if (src) showDamageDir(src);
          if (att) att.lastFiredAt = G.time;
        }
      }
    } else if (ev.k === 'kill') {
      addKillfeed(ev.killerName || nameOfId(byId) || '???', ev.victimName || nameOfId(victimId) || '???', WEAPONS[(ev.wpn | 0) || 0] ? WEAPONS[ev.wpn | 0].short : '', byId === net.myId);
      if (byId === net.myId) { sfx.kill(); showHitmarker(true); }
      const kn = findEntity(byId); if (kn) kn.kills++;
      const vn = findEntity(victimId); if (vn) vn.deaths++;
    } else if (ev.k === 'spawn') {
      const e = findEntity(victimId || byId); if (e) e.alive = true;
      if ((victimId || byId) === net.myId) sfx.spawn();
    } else if (ev.k === 'despawn') {
      const e = findEntity(victimId || byId); if (e) e.alive = false;
    } else if (ev.k === 'dom_cap') {
      const tn = ev.team === 0 ? 'RED' : ev.team === 1 ? 'BLUE' : '?';
      centerMsg('ZONE ' + (ev.zone || '?') + ' CAPTURED BY ' + tn, 'DOMINATION', 1600);
    } else if (ev.k === 'dom_win') {
      const wTeam = (ev.winner === 0 || ev.team === 0) ? 0 : 1;
      const wn = wTeam === 0 ? 'RED' : 'BLUE';
      const sc = Array.isArray(ev.scores) ? ev.scores : [0, 0];
      centerMsg(wTeam === G.myTeam ? 'VICTORY' : wn + ' WINS', 'RED ' + Math.floor(sc[0] || 0) + ' - ' + Math.floor(sc[1] || 0) + ' BLUE', 4500);
    } else if (ev.k === 'hp_cap') {
      const tn = ev.team === 0 ? 'RED' : ev.team === 1 ? 'BLUE' : '?';
      centerMsg('ZONE ' + (ev.zone || '?') + ' CAPTURED BY ' + tn, 'HARDPOINT', 1600);
    } else if (ev.k === 'hp_win') {
      const wTeam = (ev.winner === 0 || ev.winner === 1) ? ev.winner : (ev.team === 0 || ev.team === 1) ? ev.team : 1;
      const wn = wTeam === 0 ? 'RED' : 'BLUE';
      const sc = Array.isArray(ev.scores) ? ev.scores : [0, 0];
      centerMsg(wTeam === G.myTeam ? 'VICTORY' : wn + ' WINS', 'RED ' + Math.floor(sc[0] || 0) + ' - ' + Math.floor(sc[1] || 0) + ' BLUE', 4500);
    } else if (ev.k === 'ctf_pickup') {
      const flagTeam = (ev.flag === 0 || ev.flag === 1) ? ev.flag : -1;
      const flagName = flagTeam === 0 ? 'RED' : flagTeam === 1 ? 'BLUE' : '?';
      if (byId === net.myId) centerMsg('YOU HAVE THE FLAG', 'CAPTURE THE FLAG', 1800);
      else if (flagTeam === G.myTeam) centerMsg('YOUR FLAG WAS TAKEN', 'CAPTURE THE FLAG', 1800);
      else if (ev.team === G.myTeam) centerMsg(flagName + ' FLAG TAKEN', 'BY YOUR TEAM', 1800);
      else centerMsg(flagName + ' FLAG TAKEN', 'CAPTURE THE FLAG', 1800);
    } else if (ev.k === 'ctf_return') {
      const flagTeam = (ev.flag === 0 || ev.flag === 1) ? ev.flag : -1;
      const flagName = flagTeam === 0 ? 'RED' : flagTeam === 1 ? 'BLUE' : '?';
      if (byId === net.myId) centerMsg('FLAG RETURNED', 'CAPTURE THE FLAG', 1600);
      else if (flagTeam === G.myTeam) centerMsg('YOUR FLAG RETURNED', 'CAPTURE THE FLAG', 1600);
      else centerMsg(flagName + ' FLAG RETURNED', 'CAPTURE THE FLAG', 1600);
    } else if (ev.k === 'ctf_capture') {
      const sc = Array.isArray(ev.scores) ? ev.scores : [0, 0];
      centerMsg('CAPTURE!', 'RED ' + Math.floor(sc[0] || 0) + ' - ' + Math.floor(sc[1] || 0) + ' BLUE', 2000);
    } else if (ev.k === 'ctf_win') {
      const wTeam = (ev.winner === 0 || ev.winner === 1) ? ev.winner : (ev.team === 0 || ev.team === 1) ? ev.team : 1;
      const sc = Array.isArray(ev.scores) ? ev.scores : [0, 0];
      centerMsg(wTeam === G.myTeam ? 'VICTORY' : 'DEFEAT', 'RED ' + Math.floor(sc[0] || 0) + ' - ' + Math.floor(sc[1] || 0) + ' BLUE', 4500);
    } else if (ev.k === 'gun_advance') {
      const wn = WEAPONS[(ev.wpn | 0)] ? WEAPONS[ev.wpn | 0].short.toUpperCase() : '';
      if (byId === net.myId) centerMsg('RANK UP! ' + wn, 'GUN GAME', 1600);
      else { const nn = nameOfId(byId); if (nn) centerMsg(nn + ' RANKED UP', 'GUN GAME', 1600); }
    } else if (ev.k === 'gun_demote') {
      const wn = WEAPONS[(ev.wpn | 0)] ? WEAPONS[ev.wpn | 0].short.toUpperCase() : '';
      if (victimId === net.myId || ev.id === net.myId) centerMsg('DEMOTED TO ' + wn, 'GUN GAME', 1600);
    } else if (ev.k === 'gun_win') {
      if (ev.winner === net.myId) centerMsg('VICTORY!', 'GUN GAME', 4500);
      else { const nn = nameOfId(ev.winner); centerMsg((nn ? nn + ' WINS' : 'VICTORY'), 'GUN GAME', 4500); }
    }
  }
}
function nameOfId(id) {
  if (id === net.myId || id === 'me') return G.player.name;
  const r = G.remotes.get(id); if (r) return r.name;
  const b = G.bots.find(b => b.id === id); return b ? b.name : null;
}
function findEntity(id) {
  if (id === net.myId || id === 'me') return G.player;
  return G.remotes.get(id) || G.bots.find(b => b.id === id) || null;
}

// ---------------- effects pools (zero per-frame allocation) ----------------
const P_MAX = 512;
const pPos = new Float32Array(P_MAX * 3), pVel = new Float32Array(P_MAX * 3);
const pCol = new Float32Array(P_MAX * 4), pLife = new Float32Array(P_MAX), pMaxLife = new Float32Array(P_MAX);
const pSize = new Float32Array(P_MAX), pGrav = new Float32Array(P_MAX);
let pHead = 0;
function spawnParticle(x, y, z, vx, vy, vz, life, size, r, g, b, a, grav) {
  const i = pHead; pHead = (pHead + 1) % P_MAX;
  pPos.set([x, y, z], i * 3); pVel.set([vx, vy, vz], i * 3); pCol.set([r, g, b, a], i * 4);
  pLife[i] = life; pMaxLife[i] = life; pSize[i] = size; pGrav[i] = grav || 0;
}
const T_MAX = 64;
const trData = new Float32Array(T_MAX * 8); // x0 y0 z0 x1 y1 z1 life maxLife(tint packed later)
let trHead = 0, trLive = new Uint8Array(T_MAX);
function spawnTracer(a, b) {
  const i = trHead; trHead = (trHead + 1) % T_MAX;
  trData.set([a.x, a.y, a.z, b.x, b.y, b.z, 0.09, 0.09], i * 8);
  trLive[i] = 1;
}
const SH_MAX = 96;
const shPos = new Float32Array(SH_MAX * 3), shVel = new Float32Array(SH_MAX * 3);
const shRot = new Float32Array(SH_MAX * 2), shLife = new Float32Array(SH_MAX);
let shHead = 0;
function spawnShell(x, y, z, vx, vy, vz) {
  const i = shHead; shHead = (shHead + 1) % SH_MAX;
  shPos.set([x, y, z], i * 3); shVel.set([vx, vy, vz], i * 3);
  shRot.set([rng() * 6.28, rng() * 6.28], i * 2); shLife[i] = 1.15;
}
function burst(x, y, z, n, col, speed, life, size, grav) {
  for (let i = 0; i < n; i++) {
    const th = rng() * Math.PI * 2, ph = Math.acos(2 * rng() - 1), sp = speed * (0.3 + rng() * 0.9);
    spawnParticle(x, y, z,
      Math.sin(ph) * Math.cos(th) * sp, Math.cos(ph) * sp + speed * 0.25, Math.sin(ph) * Math.sin(th) * sp,
      life * (0.5 + rng() * 0.8), size * (0.6 + rng() * 0.8), col[0], col[1], col[2], col[3], grav);
  }
}

// ---------------- ray / combat ----------------
function raycastWorld(ox, oy, oz, dx, dy, dz, maxT) {
  return rayHit(G.map.colliders, ox, oy, oz, dx, dy, dz, maxT);
}
function raycastPlayers(ox, oy, oz, dx, dy, dz, maxT, exclude) {
  let best = null;
  const test = (e, isMe) => {
    if (!e.alive || e === exclude) return;
    const crouchF = e.eyeH < 1.35 ? 1 : 0;
    // torso sphere
    const spheres = [
      { cx: e.pos.x, cy: crouchF ? e.pos.y + 0.85 : e.pos.y + 1.15, cz: e.pos.z, r: 0.58, head: false },
      { cx: e.pos.x, cy: crouchF ? e.pos.y + 1.32 : e.pos.y + 1.66, cz: e.pos.z, r: 0.34, head: true },
    ];
    for (const s of spheres) {
      const lx = s.cx - ox, ly = s.cy - oy, lz = s.cz - oz;
      const tca = lx * dx + ly * dy + lz * dz;
      if (tca < 0 || tca > maxT) continue;
      const d2 = lx * lx + ly * ly + lz * lz - tca * tca;
      const r2 = s.r * s.r;
      if (d2 > r2) continue;
      const t = tca - Math.sqrt(r2 - d2);
      if (t > 0.2 && (!best || t < best.t)) best = { t, entity: e, head: s.head, x: ox + dx * t, y: oy + dy * t, z: oz + dz * t };
    }
  };
  if (G.netMode) { for (const e of G.remotes.values()) test(e, false); }
  else { test(G.player, true); for (const b of G.bots) test(b, false); }
  return best;
}
function losClear(x0, y0, z0, x1, y1, z1) {
  const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
  const dist = Math.hypot(dx, dy, dz);
  if (dist < 0.001) return true;
  const hit = raycastWorld(x0, y0, z0, dx / dist, dy / dist, dz / dist, dist - 0.4);
  return !hit;
}
function damageEntity(victim, dmg, attacker, head, wpnIdx) {
  if (!victim.alive) return false;
  const now = G.time;
  if (now < victim.spawnProtUntil && victim !== attacker) return false;
  victim.hp -= dmg; victim.flashT = now; victim.lastHurtAt = now;
  burst(victim.pos.x, victim.pos.y + (head ? 1.6 : 1.2), victim.pos.z, 7, [0.75, 0.12, 0.1, 0.9], 3.2, 0.4, 0.09, 6);
  if (victim === G.player) { flashDamage(0.55); sfx.hurt(); }
  if (victim.hp <= 0) {
    victim.hp = 0; victim.alive = false; victim.deaths++;
    victim.respawnAt = now + 2.3;
    if (attacker) attacker.kills++;
    burst(victim.pos.x, victim.pos.y + 1.1, victim.pos.z, 26, [0.8, 0.15, 0.12, 1], 5, 0.7, 0.13, 7);
    addKillfeed(attacker ? attacker.name : '???', victim.name, WEAPONS[wpnIdx].short, attacker === G.player);
    if (attacker === G.player) { sfx.kill(); showHitmarker(true); }
    if (victim === G.player) {
      $('deathfx').style.opacity = '0.85';
      const fx = -Math.sin(victim.yaw), fz = -Math.cos(victim.yaw);
      G.deathEye = [victim.pos.x - fx * 2.6, victim.pos.y + victim.eyeH + 1.1, victim.pos.z - fz * 2.6];
    }
    return true;
  }
  return false;
}
function fireHitscan(shooter, origin, dirBase, wpnIdx, spreadRad, isLocalPlayer) {
  const w = WEAPONS[wpnIdx];
  const basis = shooter === G.player ? renderer.basis : null;
  let anyHit = false;
  for (let pel = 0; pel < w.pellets; pel++) {
    // random cone offset
    const a = rng() * Math.PI * 2, rr = Math.sqrt(rng()) * spreadRad;
    const ox = Math.cos(a) * rr, oy = Math.sin(a) * rr;
    let dx, dy, dz;
    const b = basis || (() => {
      const cp = Math.cos(shooter.pitch), sp = Math.sin(shooter.pitch);
      const fwd = [-Math.sin(shooter.yaw) * cp, sp, -Math.cos(shooter.yaw) * cp];
      let rx = -fwd[2], ry = 0, rz = fwd[0];
      const rl = Math.hypot(rx, ry, rz) || 1; rx /= rl; rz /= rl;
      const up = [ry * fwd[2] - rz * fwd[1], rz * fwd[0] - rx * fwd[2], rx * fwd[1] - ry * fwd[0]];
      return { fwd, right: [rx, ry, rz], up };
    })();
    dx = b.fwd[0] + b.right[0] * ox + b.up[0] * oy;
    dy = b.fwd[1] + b.right[1] * ox + b.up[1] * oy;
    dz = b.fwd[2] + b.right[2] * ox + b.up[2] * oy;
    const dl = Math.hypot(dx, dy, dz); dx /= dl; dy /= dl; dz /= dl;
    const wallHit = raycastWorld(origin.x, origin.y, origin.z, dx, dy, dz, w.range);
    const wallT = wallHit ? wallHit.t : w.range;
    const pHit = raycastPlayers(origin.x, origin.y, origin.z, dx, dy, dz, Math.min(wallT, w.range), shooter);
    let endT = wallT, endX = origin.x + dx * wallT, endY = origin.y + dy * wallT, endZ = origin.z + dz * wallT;
    if (pHit && pHit.t < wallT) {
      endT = pHit.t; endX = pHit.x; endY = pHit.y; endZ = pHit.z;
      let dmg = w.dmg * (pHit.head ? w.headMult : 1);
      if (pHit.t > w.falloffFrom) dmg *= Math.max(0.5, 1 - (pHit.t - w.falloffFrom) * 0.01);
      if (!G.netMode || shooter !== G.player) {
        const died = damageEntity(pHit.entity, dmg, shooter, pHit.head, wpnIdx);
        if (shooter === G.player && !died) { showHitmarker(pHit.head); sfx.hit(pHit.head); }
        anyHit = true;
      } else {
        showHitmarker(pHit.head); sfx.hit(pHit.head); anyHit = true;
      }
    } else if (wallHit) {
      burst(endX, endY, endZ, 5, [0.75, 0.7, 0.6, 0.85], 2.4, 0.35, 0.07, 5);
    }
    // tracer starts at the muzzle (viewmodel offset), never at the eye: a box
    // through the near plane looms across the crosshair as a solid wedge
    let ta = origin;
    if (isLocalPlayer) {
      const side = lerp(0.24, 0, G.adsF), down = lerp(-0.2, -0.08, G.adsF);
      ta = { x: origin.x + b.fwd[0] * 0.95 + b.right[0] * side + b.up[0] * down,
             y: origin.y + b.fwd[1] * 0.95 + b.right[1] * side + b.up[1] * down,
             z: origin.z + b.fwd[2] * 0.95 + b.right[2] * side + b.up[2] * down };
    }
    spawnTracer(ta, { x: endX, y: endY, z: endZ });
  }
  return anyHit;
}

// ---------------- weapons viewmodels & characters ----------------
const _e = new Float32Array(16);
const _partM = new Float32Array(16);
function part(pushFn, parent, px, py, pz, yaw, pitch, roll, sx, sy, sz, tile, tint) {
  mat4Compose(_e, px, py, pz, yaw, pitch, roll, sx, sy, sz);
  mat4Multiply(_partM, parent, _e);
  pushFn(_partM, tile, tint);
}
function gunParts(kind) {
  // local parts in gun space: barrel toward -Z, origin at receiver center
  const metal = [0.72, 0.76, 0.82], dark = [0.32, 0.34, 0.38], wood = [0.85, 0.62, 0.38];
  if (kind === 'smg') return [
    [0, 0, 0, 0, 0, 0, 0.09, 0.13, 0.46, TILE.METAL, metal],
    [0, 0.01, -0.36, 0, 0, 0, 0.06, 0.06, 0.24, TILE.DARK_FIX || TILE.DARK, dark],
    [0, -0.02, -0.16, 0, 0, 0, 0.075, 0.09, 0.2, TILE.PANEL, [0.8, 0.8, 0.84]],
    [0, -0.14, -0.02, 0.3, 0, 0, 0.05, 0.2, 0.09, TILE.DARK, dark],
    [0, 0.1, -0.08, 0, 0, 0, 0.035, 0.06, 0.09, TILE.DARK, dark],
    [0, -0.01, 0.3, 0, 0.06, 0, 0.07, 0.1, 0.2, TILE.METAL, dark],
  ];
  if (kind === 'shotgun') return [
    [0, 0, 0.02, 0, 0, 0, 0.1, 0.13, 0.5, TILE.METAL, metal],
    [0, 0.02, -0.42, 0, 0, 0, 0.07, 0.07, 0.5, TILE.DARK, dark],
    [0, -0.03, -0.34, 0, 0, 0, 0.09, 0.08, 0.2, TILE.WOOD, wood],
    [0, -0.13, -0.04, 0.35, 0, 0, 0.055, 0.17, 0.1, TILE.WOOD, wood],
    [0, 0.11, -0.5, 0, 0, 0, 0.03, 0.05, 0.03, TILE.DARK, dark],
    [0, -0.01, 0.36, 0, 0.08, 0, 0.08, 0.11, 0.26, TILE.WOOD, wood],
  ];
  if (kind === 'sniper') return [
    [0, 0, 0.05, 0, 0, 0, 0.09, 0.12, 0.55, TILE.PANEL, [0.7, 0.75, 0.82]],
    [0, 0.01, -0.62, 0, 0, 0, 0.04, 0.045, 0.72, TILE.DARK, dark],
    [0, 0.16, -0.05, 0, 0, 0, 0.055, 0.06, 0.3, TILE.DARK, [0.25, 0.26, 0.3]],
    [0, 0.11, -0.05, 0, 0, 0, 0.03, 0.06, 0.05, TILE.METAL, metal],
    [0, -0.12, 0.02, 0.3, 0, 0, 0.05, 0.16, 0.09, TILE.DARK, dark],
    [0, -0.01, 0.42, 0, 0.1, 0, 0.07, 0.1, 0.24, TILE.PANEL, [0.6, 0.62, 0.66]],
  ];
  return [
    [0, 0, 0, 0, 0, 0, 0.09, 0.13, 0.62, TILE.METAL, metal],
    [0, 0.01, -0.44, 0, 0, 0, 0.05, 0.05, 0.3, TILE.DARK, dark],
    [0, -0.01, -0.28, 0, 0, 0, 0.07, 0.09, 0.28, TILE.WOOD, wood],
    [0, -0.13, -0.02, 0.32, 0, 0, 0.05, 0.17, 0.09, TILE.DARK, dark],
    [0, 0.1, -0.42, 0, 0, 0, 0.025, 0.06, 0.025, TILE.DARK, dark],
    [0, -0.01, 0.4, 0, 0.05, 0, 0.07, 0.1, 0.24, TILE.METAL, dark],
  ];
}
function buildViewmodel() {
  const pl = G.player;
  if (!pl.alive || G.state !== 'playing') return;
  const w = WEAPONS[pl.wpn];
  const b = renderer.basis, eye = estEyePos();
  const r = b.right, u = b.up, f = b.fwd;
  G.camM.set([r[0], r[1], r[2], 0, u[0], u[1], u[2], 0, -f[0], -f[1], -f[2], 0, 0, 0, 0, 1]); // rotation-only camera-to-world: drawn with projection-only VP
  const ads = G.adsF;
  if (w.id === 'sniper' && ads > 0.7) return; // scoped: viewmodel would fill the scope centre at zoomFov 21; the #scopefx reticle is the aim point
  const bobF = pl.grounded ? clamp(Math.hypot(pl.vel.x, pl.vel.z) / 7.2, 0, 1.4) : 0;
  const bobX = Math.cos(G.bobPhase) * 0.012 * bobF * (1 - ads);
  const bobY = -Math.abs(Math.sin(G.bobPhase)) * 0.014 * bobF * (1 - ads);
  const gx = lerp(0.3, 0.0, ads) + bobX;
  const gy = lerp(-0.31, -0.12, ads) + bobY + G.landDip * 0.35;
  const gz = -0.88 + G.vmKickZ;
  mat4Compose(G.scratchM, gx, gy, gz, G.recoilY * 0.6, -G.vmKickRot + G.recoilP * 0.5, G.strafeTilt, 0.8, 0.8, 0.8);
  G.scratchM2.set(G.scratchM); // camera-space viewmodel: drawn with projection-only VP, must NOT be world-rotated
  const push = (m, tile, tint) => renderer.dynPushVM(m, tile, tint);
  for (const p of gunParts(w.parts)) part(push, G.scratchM2, p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8], p[9], p[10]);
  // hands/gloves
  part(push, G.scratchM2, -0.045, -0.09, -0.18, 0.2, 0.4, 0, 0.07, 0.07, 0.16, TILE.DARK, [0.3, 0.28, 0.26]);
  part(push, G.scratchM2, 0.04, -0.12, 0.14, -0.15, 0.5, 0, 0.07, 0.07, 0.15, TILE.DARK, [0.3, 0.28, 0.26]);
}
function estEyePos() {
  const pl = G.player;
  return _eyeArr.set ? trackEye() : trackEye();
}
const _eyeArr = new Float32Array(3);
function trackEye() {
  const pl = G.player;
  _eyeArr[0] = pl.pos.x; _eyeArr[1] = pl.pos.y + pl.eyeH + G.landDip * 0.4; _eyeArr[2] = pl.pos.z;
  return _eyeArr;
}
function buildCharacter(e, tintBody) {
  if (!e.alive) return;
  const push = (m, tile, tint) => renderer.dynPush(m, tile, tint);
  const flash = (G.time - e.flashT) < 0.09;
  const body = flash ? [1.6, 0.5, 0.45] : tintBody;
  const dark = flash ? [1.2, 0.4, 0.38] : [0.32, 0.33, 0.37];
  const skin = flash ? [1.5, 0.6, 0.5] : [0.85, 0.62, 0.48];
  const crouchF = clamp((1.6 - e.eyeH) / 0.5, 0, 1);
  const yaw = e.yaw;
  mat4Compose(G.scratchM, e.pos.x, e.pos.y, e.pos.z, yaw, 0, 0, 1, 1, 1);
  const M = G.scratchM;
  const spd = Math.hypot(e.vel.x, e.vel.z);
  const swing = e.grounded ? Math.sin(e.phase) * clamp(spd / 7, 0, 1) * 0.55 : 0.12;
  const legPitch = lerp(swing, -0.85 * crouchF, crouchF);
  const legPitch2 = lerp(-swing, 0.5 * crouchF, crouchF);
  const hipY = 0.82 - crouchF * 0.3;
  part(push, M, -0.13, hipY / 2, 0, 0, legPitch, 0, 0.21, hipY, 0.23, TILE.DARK, dark);
  part(push, M, 0.13, hipY / 2, 0, 0, legPitch2, 0, 0.21, hipY, 0.23, TILE.DARK, dark);
  const torsoY = hipY + 0.33 - crouchF * 0.04;
  part(push, M, 0, torsoY, crouchF * 0.12, 0, crouchF * 0.38, 0, 0.52, 0.66, 0.3, TILE.PANEL, body);
  part(push, M, 0, torsoY + 0.1, -0.17, 0, crouchF * 0.38, 0, 0.4, 0.34, 0.06, TILE.TRIM, dark);
  const headY = torsoY + 0.52 - crouchF * 0.05;
  part(push, M, 0, headY, -crouchF * 0.03, 0, e.pitch * 0.4, 0, 0.32, 0.34, 0.32, TILE.PANEL, skin);
  part(push, M, 0, headY + 0.1, -0.05, 0, e.pitch * 0.4, 0, 0.38, 0.16, 0.38, TILE.METAL, body);
  part(push, M, 0, headY + 0.02, -0.17, 0, e.pitch * 0.4, 0, 0.26, 0.09, 0.03, TILE.GLASS, [0.4, 0.8, 1.0]);
  // arms holding weapon toward aim
  const aimPitch = -e.pitch;
  part(push, M, -0.3, torsoY + 0.16, -0.22, 0.15, aimPitch + 0.5, 0.12, 0.16, 0.16, 0.5, TILE.PANEL, body);
  part(push, M, 0.3, torsoY + 0.16, -0.2, -0.15, aimPitch + 0.5, -0.12, 0.16, 0.16, 0.46, TILE.PANEL, body);
  // held gun (mini)
  const kick = clamp(1 - (G.time - e.lastFiredAt) * 9, 0, 1) * 0.06;
  mat4Compose(G.scratchM2, 0, torsoY + 0.22, -0.34 + kick * 0.4, 0, -e.pitch + kick * 0.4, 0, 0.62, 0.62, 0.62);
  mat4Multiply(G.scratchM3, M, G.scratchM2);
  for (const p of gunParts(WEAPONS[e.wpn] ? WEAPONS[e.wpn].parts : 'rifle')) part(push, G.scratchM3, p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8], p[9], p[10]);
}

// ---------------- bots ----------------
function botLosTo(bot, e) {
  return losClear(bot.pos.x, bot.pos.y + bot.eyeH, bot.pos.z, e.pos.x, e.pos.y + 1.2, e.pos.z);
}
function pickBotTarget(bot) {
  const cands = G.netMode ? [] : [G.player, ...G.bots].filter(e => e !== bot && e.alive && !(G.time < e.spawnProtUntil));
  let best = null, bd = 1e9;
  for (const e of cands) {
    const d = (e.pos.x - bot.pos.x) ** 2 + (e.pos.z - bot.pos.z) ** 2;
    const vis = d < 3600 && botLosTo(bot, e);
    const score = d - (vis ? 2200 : 0);
    if (score < bd) { bd = score; best = e; }
  }
  return best;
}
function botThink(bot, dt) {
  const map = G.map;
  const input = { mx: 0, mz: 0, jump: false, sprint: false, crouch: false, adsF: 0 };
  bot.resolved = null;
  if (!bot.alive) return input;
  // stuck detection
  const moved = Math.hypot(bot.pos.x - bot.lastPosX, bot.pos.z - bot.lastPosZ);
  if (G.time - bot.stuckAt > 0.15) {
    bot.lastPosX = bot.pos.x; bot.lastPosZ = bot.pos.z;
    if (moved < 0.12 && Math.hypot(bot.vel.x, bot.vel.z) > 0.5 || moved < 0.05) {
      bot.stuckTimer += 0.15;
      if (bot.stuckTimer > 0.8) {
        bot.stuckTimer = 0;
        const near = nearestWp(bot.pos.x, bot.pos.z);
        const nbs = map.graph[near] || [];
        if (nbs.length) bot.path = [nbs[(rng() * nbs.length) | 0]]; else bot.path = [];
        bot.pathI = 0;
        input.jump = true; bot.jumpCdUntil = G.time + 0.5;
      }
    } else bot.stuckTimer = 0;
    bot.stuckAt = G.time;
  }
  if (G.time >= bot.thinkAt) {
    bot.thinkAt = G.time + 0.18;
    bot.targetId = (pickBotTarget(bot) || {}).id || null;
    const tgt = bot.targetId ? findEntity(bot.targetId) : null;
    let goal = null;
    if (tgt && tgt.alive) goal = tgt.pos;
    else {
      if (!bot.path.length || bot.pathI >= bot.path.length) {
        const a = nearestWp(bot.pos.x, bot.pos.z);
        let b = (rng() * map.waypoints.length) | 0;
        bot.path = findPathIds(map, a, b);
        bot.pathI = 1;
      }
      const wp = map.waypoints[bot.path[Math.min(bot.pathI, bot.path.length - 1)]];
      goal = { x: wp[0], y: wp[1], z: wp[2] };
    }
    if (tgt && tgt.alive && botLosTo(bot, tgt)) {
      // combat path null; movement handled below
    } else if (goal && (!tgt || !tgt.alive)) {
      // ensure path to goal waypoint set
    }
    bot.goalX = goal ? goal.x : bot.pos.x; bot.goalZ = goal ? goal.z : bot.pos.z;
    bot.goalY = goal && goal.y !== undefined ? goal.y : 0;
  }
  const tgt = bot.targetId ? findEntity(bot.targetId) : null;
  const seeTgt = tgt && tgt.alive && botLosTo(bot, tgt);
  let desiredYaw = bot.yaw;
  if (seeTgt) {
    // aim with human error: error noise slowly wanders, shrinks when settled on target
    const dx = tgt.pos.x - bot.pos.x, dz = tgt.pos.z - bot.pos.z;
    const dist = Math.hypot(dx, dz);
    const wantYaw = Math.atan2(-dx, -dz);
    bot.aimErrYaw += (rng() - 0.5) * dt * (2.2 - bot.skill * 1.4);
    bot.aimErrPitch += (rng() - 0.5) * dt * (1.6 - bot.skill);
    bot.aimErrYaw *= Math.exp(-dt * 3.2); bot.aimErrPitch *= Math.exp(-dt * 3.2);
    const maxErr = lerp(0.16, 0.045, bot.skill) + clamp(dist / 220, 0, 0.1);
    bot.aimErrYaw = clamp(bot.aimErrYaw, -maxErr, maxErr);
    bot.aimErrPitch = clamp(bot.aimErrPitch, -maxErr * 0.7, maxErr * 0.7);
    desiredYaw = wantYaw + bot.aimErrYaw;
    const dyv = (tgt.pos.y + 1.25) - (bot.pos.y + bot.eyeH);
    bot.pitch = clamp(Math.atan2(dyv, dist) + bot.aimErrPitch, -1.2, 1.2);
    // strafe perpendicular, flip periodically; keep mid range
    if (G.time > bot.strafeSwitchAt) { bot.strafeSwitchAt = G.time + 0.45 + rng() * 0.8; bot.strafeDir *= -1; }
    const rangeDir = dist > 16 ? 1 : dist < 5 ? -0.6 : 0.15;
    // desired world move dir = strafe*right + toward*rangeDir (relative to aim yaw)
    const sy = Math.sin(wantYaw), cyw = Math.cos(wantYaw);
    const fwdX = -sy, fwdZ = -cyw, rightX = cyw, rightZ = -sy;
    let mwx = rightX * bot.strafeDir + fwdX * rangeDir;
    let mwz = rightZ * bot.strafeDir + fwdZ * rangeDir;
    const ml = Math.hypot(mwx, mwz) || 1; mwx /= ml; mwz /= ml;
    input.mz = mwx * fwdX + mwz * fwdZ;
    input.mx = mwx * rightX + mwz * rightZ;
    input.sprint = dist > 18;
    if (rng() < dt * 0.25 && Math.hypot(bot.vel.x, bot.vel.z) > 5) bot.wantSlide = true;
    // firing bursts
    const w = WEAPONS[bot.wpn];
    if (G.time >= bot.nextShotAt && G.time > bot.burstPauseUntil && bot.ammo > 0 && bot.alive) {
      if (bot.burstLeft <= 0) bot.burstLeft = 3 + ((rng() * 5) | 0);
      botFire(bot, tgt);
      bot.burstLeft--;
      bot.nextShotAt = G.time + 60 / w.rpm;
      if (bot.burstLeft <= 0) bot.burstPauseUntil = G.time + 0.35 + rng() * (1.05 - bot.skill * 0.55);
    }
  } else {
    // navigate path
    let mx = bot.goalX - bot.pos.x, mz = bot.goalZ - bot.pos.z;
    const md = Math.hypot(mx, mz);
    if (bot.path.length && bot.pathI < bot.path.length) {
      const wp = map.waypoints[bot.path[bot.pathI]];
      mx = wp[0] - bot.pos.x; mz = wp[2] - bot.pos.z;
      if (Math.hypot(mx, mz) < 1.6) {
        bot.pathI++;
        if (bot.pathI >= bot.path.length) { bot.path = []; bot.pathI = 0; }
      }
    }
    if (md > 0.3) {
      desiredYaw = Math.atan2(-mx, -mz);
      const ml = Math.hypot(mx, mz) || 1;
      const sy = Math.sin(bot.yaw), cyw = Math.cos(bot.yaw);
      const fwdX = -sy, fwdZ = -cyw, rightX = cyw, rightZ = -sy;
      const ddx = mx / ml, ddz = mz / ml;
      input.mz = ddx * fwdX + ddz * fwdZ;
      input.mx = ddx * rightX + ddz * rightZ;
      input.sprint = md > 9;
    }
    if (bot.goalY > bot.pos.y + 1.2 && G.time > bot.jumpCdUntil) { input.jump = true; bot.jumpCdUntil = G.time + 0.9; }
    if (rng() < dt * 0.12) input.jump = true;
  }
  if (bot.wantSlide) { input.crouch = true; if (bot.sliding) bot.wantSlide = false; if (!bot.grounded) input.crouch = false; }
  bot.resolved = input;
  // smooth turn
  bot.yaw += wrapAngle(desiredYaw - bot.yaw) * Math.min(1, dt * (seeTgt ? 9 : 5));
  return input;
}
function nearestWp(x, z) {
  let bi = 0, bd = 1e18;
  const wps = G.map.waypoints;
  for (let i = 0; i < wps.length; i++) { const d = (wps[i][0] - x) ** 2 + (wps[i][2] - z) ** 2; if (d < bd) { bd = d; bi = i; } }
  return bi;
}
function findPathIds(map, from, to) {
  if (from === to) return [to];
  const prev = new Map([[from, -1]]);
  const q = [from];
  while (q.length) {
    const cur = q.shift();
    for (const nb of map.graph[cur]) {
      if (prev.has(nb)) continue;
      prev.set(nb, cur);
      if (nb === to) { const path = [nb]; let c = cur; while (c !== -1) { path.push(c); c = prev.get(c); } return path.reverse(); }
      q.push(nb);
    }
  }
  return [from, to];
}
function botFire(bot, tgt) {
  const w = WEAPONS[bot.wpn];
  bot.ammo--;
  bot.lastFiredAt = G.time;
  const origin = { x: bot.pos.x, y: bot.pos.y + bot.eyeH - 0.12, z: bot.pos.z };
  const spread = w.spread * (bot.grounded ? 1.6 : 3.0) * (inputSpeed(bot) > 6 ? 1.5 : 1);
  fireHitscan(bot, origin, null, bot.wpn, spread, false);
  const distToMe = Math.hypot(G.player.pos.x - bot.pos.x, G.player.pos.z - bot.pos.z);
  sfx.shot(w.id, distToMe, panTo(bot.pos.x, bot.pos.z));
  if (bot.ammo <= 0) { bot.reloadingUntil = G.time + w.reload; setTimeoutNoAlloc(bot); }
}
function setTimeoutNoAlloc(bot) { /* reload handled in update via reloadingUntil */ }
function inputSpeed(e) { return Math.hypot(e.vel.x, e.vel.z); }
function panTo(x, z) {
  const dx = x - G.player.pos.x, dz = z - G.player.pos.z;
  const yawTo = Math.atan2(-dx, -dz);
  return clamp(-Math.sin(wrapAngle(yawTo - G.yaw)), -0.9, 0.9);
}

// ---------------- map / match setup ----------------
function loadMap(index) {
  G.mapIdx = clamp(index, 0, MAPS.length - 1);
  G.map = MAPS[G.mapIdx];
  renderer.setStaticBoxes(G.map.boxes);
  renderer.setSky(G.map.sky); buildMinimap();
  $('maptag').textContent = G.map.name.toUpperCase();
  resetMatch(false);
}
function pickSpawn(forEnt) {
  const spawns = G.map.spawns;
  let best = spawns[0], bs = -1;
  const others = [G.player, ...G.bots].filter(e => e && e !== forEnt && e.alive);
  for (const s of spawns) {
    let mind = 1e9;
    for (const o of others) { const d = (o.pos.x - s.x) ** 2 + (o.pos.z - s.z) ** 2; if (d < mind) mind = d; }
    const jitter = rng() * 30;
    if (mind + jitter > bs) { bs = mind + jitter; best = s; }
  }
  return best;
}
function placeAtSpawn(e) {
  const s = pickSpawn(e);
  e.pos.x = s.x + (rng() - 0.5) * 1.5; e.pos.y = s.y + 0.02; e.pos.z = s.z + (rng() - 0.5) * 1.5;
  e.vel.x = e.vel.y = e.vel.z = 0;
  e.yaw = s.yaw + (rng() - 0.5) * 0.6; e.pitch = 0;
  e.hp = 100; e.alive = true; e.ammo = WEAPONS[e.wpn].mag; e.reloadingUntil = 0;
  e.spawnProtUntil = G.time + 1.2; e.sliding = false; e.eyeH = PHYS.EYE;
  e.flashT = -9;
}
function resetMatch(resetScores) {
  const pl = G.player;
  if (resetScores) { pl.kills = 0; pl.deaths = 0; }
  pl.wpn = G.selWeapon;
  placeAtSpawn(pl);
  G.yaw = pl.yaw; G.pitch = 0; G.recoilP = 0; G.recoilY = 0; G.adsF = 0;
  // bots always: 7
  G.bots = [];
  for (let i = 0; i < 7; i++) {
    const b = makeEntity('bot' + i, BOT_NAMES[i % BOT_NAMES.length], true);
    b.wpn = [0, 0, 1, 0, 1, 2, 3][i % 7];
    b.ammo = WEAPONS[b.wpn].mag;
    b.skill = 0.35 + rng() * 0.55;
    b.tint = BOT_TINTS[i % BOT_TINTS.length];
    placeAtSpawn(b);
    G.bots.push(b);
  }
  if (G.demo) stageDemoFight();
  clearFx();
  $('killfeed').innerHTML = '';
  $('deathfx').style.opacity = '0';
}
function stageDemoFight() {
  // deterministic-ish populated fight near center for evidence screenshots
  const spots = [[-9,0],[9,0],[0,-9],[0,9],[-9,-4],[9,4],[-4,9]];
  G.bots.forEach((b, i) => {
    const s = spots[i % spots.length];
    b.pos.x = s[0]; b.pos.z = s[1]; b.pos.y = 0.02;
    b.vel.x = b.vel.y = b.vel.z = 0;
    b.yaw = Math.atan2(-( -s[0]), -(-s[1]));
    b.thinkAt = G.time + 3; b.nextShotAt = G.time + 3.2;
  });
  const c = G.map.spawns[0];
  G.player.pos.x = c.x; G.player.pos.z = c.z; G.player.pos.y = 0.02;
}
function clearFx() {
  pLife.fill(0); trLive.fill(0); shLife.fill(0);
}

// ---------------- lobby ----------------
G.selMap = G.mapIdx; G.selWeapon = clamp(parseInt(params.get('weapon') || '0', 10) || 0, 0, 3);
G.selMode = (/^(gungame|gun)$/i.test(params.get('mode') || '') ? 5 : /^(ctf|capture)$/i.test(params.get('mode') || '') ? 4 : /^(hardpoint|hp)$/i.test(params.get('mode') || '') ? 3 : /^(domination|dom)$/i.test(params.get('mode') || '') ? 2 : /^(teams|team|tdm)$/i.test(params.get('mode') || '') ? 1 : 0);
function buildLobby() {
  const mapWrap = $('mapcards'); mapWrap.innerHTML = '';
  const arts = [
    'linear-gradient(135deg,#3d4652,#6b7684 45%,#2c333c),repeating-linear-gradient(90deg,transparent 0 14px,rgba(0,0,0,.25) 14px 15px)',
    'linear-gradient(135deg,#8a6a4a,#c8ad7d 50%,#7d5c3c),repeating-linear-gradient(0deg,transparent 0 12px,rgba(0,0,0,.18) 12px 13px)',
    'linear-gradient(135deg,#2b2118,#7a4a30 50%,#241a14),repeating-linear-gradient(90deg,transparent 0 18px,rgba(255,180,100,.12) 18px 19px)',
    'linear-gradient(135deg,#123a3f,#1d6a63 50%,#0d2b33),repeating-linear-gradient(90deg,transparent 0 14px,rgba(0,0,0,.25) 14px 15px)',
    'linear-gradient(135deg,#3a2c1c,#8a6a3d 50%,#2c2114),repeating-linear-gradient(0deg,transparent 0 10px,rgba(0,0,0,.3) 10px 11px)',
    'linear-gradient(135deg,#2e3d55,#6d7f9a 50%,#1d2736),repeating-linear-gradient(90deg,transparent 0 12px,rgba(0,0,0,.28) 12px 13px)',
  ];
  MAPS.forEach((m, i) => {
    const btn = document.createElement('button');
    btn.className = 'selcard' + (i === G.selMap ? ' on' : '');
    btn.innerHTML = `<div class="mapart" style="background:${arts[i]}"></div><h4>${m.name}</h4><p>${['Industrial lanes, catwalks and a central silo yard. Slide under the crane.','Sun-baked plaza with arches, towers and fountain cover.','A pit of pillars and rings at sunset. Pure aim, no hiding.','Cross lanes and corner forts. Hold the centre, watch the flanks.','Freight rows and switch gantries over clear lanes. Centre cross holds the fight.','Rooftop helipad and bridge decks over the court. Hold the pads, watch the lanes.'][i]}</p>`;
    btn.addEventListener('click', () => {
      G.selMap = i; G.mapIdx = i;
      [...mapWrap.children].forEach((c, j) => c.classList.toggle('on', j === i));
      sfx.ensure(); sfx.ui();
      if (G.state === 'lobby') loadMap(i);
    });
    mapWrap.appendChild(btn);
  });
  const modeWrap = document.getElementById('modecards');
  if (modeWrap) {
    modeWrap.innerHTML = '';
    MODES.forEach((m, i) => {
      const btn = document.createElement('button');
      btn.className = 'selcard' + (i === G.selMode ? ' on' : '');
      btn.innerHTML = `<h4>${m.name}</h4><p>${['Everyone for themselves. Four weapons, zero allies.', 'Red vs Blue with bots filling every lobby. Friendly fire off.', 'Hold A, B and C. 1 pt/sec per zone, first to 100.', 'Hold the active zone. It rotates every 45s, first to 100.', 'Carry the enemy flag home to score. First to 3 captures wins.', 'Kill to climb SMG to Sniper. Death demotes you. Final-stage kill wins.'][i]}</p>`;
      btn.addEventListener('click', () => {
        G.selMode = i;
        [...modeWrap.children].forEach((c, j) => c.classList.toggle('on', j === i));
        sfx.ensure(); sfx.ui();
        try { updateModeBadge(); } catch (e) {}
      });
      modeWrap.appendChild(btn);
    });
  }
  const wpnWrap = $('wpncards'); wpnWrap.innerHTML = '';
  WEAPONS.forEach((w, i) => {
    const btn = document.createElement('button');
    btn.className = 'selcard' + (i === G.selWeapon ? ' on' : '');
    const dmgN = clamp(w.dmg * w.pellets / 100, 0.08, 1), rpmN = clamp(w.rpm / 900, 0.08, 1), ctlN = clamp(1 - w.spread * 9, 0.1, 1);
    const bar = (label, v, col) => `<div class="statbar"><span style="width:26px">${label}</span><div class="track"><div class="fill" style="width:${(v * 100) | 0}%;background:${col}"></div></div></div>`;
    btn.innerHTML = `<span class="key">${i + 1}</span><h4>${w.name}</h4><p>${w.desc}</p>${bar('DMG', dmgN, '#ff7a5c')}${bar('RPM', rpmN, '#ffc44d')}${bar('CTL', ctlN, '#26d9c7')}`;
    btn.addEventListener('click', () => {
      G.selWeapon = i;
      [...wpnWrap.children].forEach((c, j) => c.classList.toggle('on', j === i));
      sfx.ensure(); sfx.ui();
      G.player.wpn = i; G.player.ammo = w.mag;
    });
    wpnWrap.appendChild(btn);
  });
  const nameEl = $('nameinput');
  let saved = '';
  try { saved = localStorage.getItem('klunker.name') || ''; } catch (e) {}
  nameEl.value = saved || params.get('name') || ('Player' + (((rng() * 9000) | 0) + 1000));
  nameEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') startGame(); e.stopPropagation(); });
  nameEl.addEventListener('keyup', (e) => e.stopPropagation());
  $('playbtn').addEventListener('click', () => startGame());
  // weapon slot chips
  const slots = $('wpnslots'); slots.innerHTML = '';
  WEAPONS.forEach((w, i) => {
    const d = document.createElement('div');
    d.textContent = `${i + 1} ${w.short.toUpperCase()}`;
    d.id = 'slot' + i;
    slots.appendChild(d);
  });
}
function startGame() {
  const name = ($('nameinput').value || 'Player').trim().slice(0, 18) || 'Player';
  G.player.name = name;
  try { localStorage.setItem('klunker.name', name); } catch (e) {}
  sfx.ensure(); sfx.spawn();
  if (G.mapIdx !== G.selMap) loadMap(G.selMap);
  else resetMatch(true);
  G.player.wpn = G.selWeapon; G.player.ammo = WEAPONS[G.selWeapon].mag;
  G.state = 'playing'; G.started = true;
  $('lobby').classList.add('hidden');
  $('hud').classList.remove('hidden');
  $('pause').classList.add('hidden');
  if (!G.demo) {
    lockPointer();
  }
  // net: connect (silent fallback to bots on any failure — badge tells the truth)
  if (!netConnectedOnce && !params.has('offline')) {
    try { net.connect(name, { map: mapSlugForIdx(G.selMap), mode: modeKeyForIdx(G.selMode) }); } catch (e) {}
  } else if (netConnectedOnce && net.ws && net.ws.readyState !== 1) {
    try { net.connect(name, { map: mapSlugForIdx(G.selMap), mode: modeKeyForIdx(G.selMode) }); } catch (e) {}
  }
}
G.h = { onNetMode: () => {} };

// ---------------- HUD ----------------
const hud = {
  hpnum: $('hpnum'), hpfill: $('hpfill'), ammo: $('ammo'), wpnname: $('wpnname'), reloadhint: $('reloadhint'),
  speedline: $('speedline'), crosshair: $('crosshair'), hitmarker: $('hitmarker'), damagedir: $('damagedir'),
  dmgflash: $('dmgflash'), vignette: $('vignette'), adsfade: $('adsfade'), scopefx: $('scopefx'), speedfx: $('speedfx'), deathfx: $('deathfx'),
  centerMsg: $('center-msg'), scoreboard: $('scoreboard'), scorebody: $('scorebody'), fpscounter: $('fpscounter'),
  hudmode: $('hudmode'), domhud: $('domhud'), hphud: $('hphud'), ctfhud: $('ctfhud'), gunghud: $('gunghud'), modebadge: $('modebadge'), modebadgeText: $('modebadge-text'), killfeed: $('killfeed'),
};
let hudCache = { hp: -1, ammo: -1, wpn: -1 };
let hitmarkUntil = 0, dmgDirUntil = 0, dmgFlashA = 0;
function showHitmarker(kill) {
  hud.hitmarker.classList.toggle('kill', !!kill);
  hud.hitmarker.style.opacity = '1';
  hitmarkUntil = performance.now() + (kill ? 220 : 110);
}
function flashDamage(a) { dmgFlashA = Math.max(dmgFlashA, a); }
function showDamageDir(fromEntity) {
  const dx = fromEntity.pos.x - G.player.pos.x, dz = fromEntity.pos.z - G.player.pos.z;
  const yawTo = Math.atan2(-dx, -dz);
  const rel = wrapAngle(yawTo - G.yaw);
  hud.damagedir.style.transform = `translate(-50%,-50%) rotate(${-rel}rad)`;
  hud.damagedir.style.opacity = '1';
  dmgDirUntil = performance.now() + 900;
}
const feedItems = [];
function addKillfeed(killer, victim, wpnShort, mine) {
  const div = document.createElement('div');
  div.className = 'kf';
  div.innerHTML = `<span class="k">${esc(killer)}</span> <span class="w">[${esc(wpnShort || '')}]</span> <span class="v">${esc(victim)}</span>`;
  hud.killfeed.prepend(div);
  feedItems.push({ el: div, at: performance.now() });
  while (feedItems.length > 5) { const f = feedItems.shift(); f.el.remove(); }
  if (mine && killer !== victim) { /* handled */ }
}
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function updateSlots() {
  WEAPONS.forEach((w, i) => { const el = $('slot' + i); if (el) el.classList.toggle('on', G.player.wpn === i); });
}
function renderDomHud() {
  if (!hud.domhud) return;
  const d = G.dom;
  const show = !!(d && modeKeyForIdx(G.selMode) === 'domination');
  hud.domhud.classList.toggle('hidden', !show);
  if (!show) return;
  const sc = Array.isArray(d.scores) ? d.scores : [0, 0];
  const chips = (Array.isArray(d.zones) ? d.zones : []).map(z => {
    const own = z.owner === 0 ? 'RED' : z.owner === 1 ? 'BLUE' : 'NEUTRAL';
    const cap = (z.capTeam === 0 || z.capTeam === 1) ? ' - ' + (z.capTeam === 0 ? 'RED' : 'BLUE') + ' ' + Math.round((z.capProg || 0) * 100) + '%' : '';
    const cls = z.owner === 0 ? 'z-red' : z.owner === 1 ? 'z-blue' : 'z-neutral';
    return '<span class="dz ' + cls + '">' + esc(z.id || '?') + ' ' + own + cap + '</span>';
  }).join('');
  let extra = '';
  if (d.winner === 0 || d.winner === 1) extra = '<span class="dz dz-win">' + (d.winner === G.myTeam ? 'VICTORY' : (d.winner === 0 ? 'RED' : 'BLUE') + ' WINS') + '</span>';
  hud.domhud.innerHTML = '<span class="dz-score red">' + Math.floor(sc[0] || 0) + '</span>' + chips + '<span class="dz-score blue">' + Math.floor(sc[1] || 0) + '</span>' + extra + '<span class="dz-goal">FIRST TO 100</span>';
}
function renderHpHud() {
  if (!hud.hphud) return;
  const d = G.hp;
  const show = !!(d && modeKeyForIdx(G.selMode) === 'hardpoint');
  hud.hphud.classList.toggle('hidden', !show);
  if (!show) return;
  const sc = Array.isArray(d.scores) ? d.scores : [0, 0];
  const zones = Array.isArray(d.zones) ? d.zones : [];
  const act = Number.isInteger(d.active) ? d.active : 0;
  const chips = zones.map((z, zi) => {
    const isAct = zi === act;
    const own = z.owner === 0 ? 'RED' : z.owner === 1 ? 'BLUE' : 'NEUTRAL';
    const cap = (z.capTeam === 0 || z.capTeam === 1) ? ' - ' + (z.capTeam === 0 ? 'RED' : 'BLUE') + ' ' + Math.round((z.capProg || 0) * 100) + '%' : '';
    const cls = z.owner === 0 ? 'z-red' : z.owner === 1 ? 'z-blue' : 'z-neutral';
    return '<span class="dz ' + cls + (isAct ? ' dz-active' : '') + '">' + esc(z.id || '?') + ' ' + (isAct ? own + cap : own) + '</span>';
  }).join('');
  let extra = '';
  if (d.winner === 0 || d.winner === 1) extra = '<span class="dz dz-win">' + (d.winner === G.myTeam ? 'VICTORY' : (d.winner === 0 ? 'RED' : 'BLUE') + ' WINS') + '</span>';
  else if (Number.isFinite(d.rotIn)) extra = '<span class="dz-goal">NEXT ' + Math.ceil(d.rotIn) + 's</span>';
  hud.hphud.innerHTML = '<span class="dz-score red">' + Math.floor(sc[0] || 0) + '</span>' + chips + '<span class="dz-score blue">' + Math.floor(sc[1] || 0) + '</span>' + extra + '<span class="dz-goal">FIRST TO 100</span>';
}
function renderCtfHud() {
  if (!hud.ctfhud) return;
  const d = G.ctf;
  const show = !!(d && modeKeyForIdx(G.selMode) === 'ctf');
  hud.ctfhud.classList.toggle('hidden', !show);
  if (!show) return;
  const sc = Array.isArray(d.scores) ? d.scores : [0, 0];
  const flags = Array.isArray(d.flags) ? d.flags : [];
  const mt = (G.myTeam === 0 || G.myTeam === 1) ? G.myTeam : 0;
  const myFlag = flags.find(f => f.team === mt) || flags[0] || null;
  const enemyFlag = flags.find(f => f.team === (mt === 1 ? 0 : 1)) || flags[1] || null;
  const stateLabel = (f) => !f ? '?' : (f.state === 'carried' ? 'TAKEN' : f.state === 'dropped' ? 'DOWN' : 'SAFE');
  const chip = (f, prefix) => {
    if (!f) return '';
    const cls = f.team === 0 ? 'z-red' : f.team === 1 ? 'z-blue' : 'z-neutral';
    return '<span class="dz ' + cls + '">' + prefix + ' ' + stateLabel(f) + '</span>';
  };
  const chips = chip(myFlag, 'MY FLAG') + chip(enemyFlag, 'ENEMY FLAG');
  let extra = '';
  if (enemyFlag && enemyFlag.state === 'carried' && enemyFlag.carrierId === net.myId) extra += '<span class="dz dz-win">YOU HAVE THE FLAG</span>';
  if (d.winner === 0 || d.winner === 1) extra += '<span class="dz dz-win">' + (d.winner === G.myTeam ? 'VICTORY' : (d.winner === 0 ? 'RED' : 'BLUE') + ' WINS') + '</span>';
  hud.ctfhud.innerHTML = '<span class="dz-score red">' + Math.floor(sc[0] || 0) + '</span>' + chips + '<span class="dz-score blue">' + Math.floor(sc[1] || 0) + '</span>' + extra + '<span class="dz-goal">FIRST TO 3</span>';
}
function renderGunHud() {
  if (!hud.gunghud) return;
  const d = G.gun;
  const show = !!(d && modeKeyForIdx(G.selMode) === 'gungame');
  hud.gunghud.classList.toggle('hidden', !show);
  if (!show) return;
  const names = ['SMG', 'RIFLE', 'SHOTGUN', 'SNIPER'];
  const ladder = Array.isArray(d.ladder) && d.ladder.length ? d.ladder : GUN_LADDER;
  const myStage = ladder.indexOf(G.player.wpn);
  const chips = ladder.map((w, i) => '<span class="dz' + (i === myStage ? ' gz-on' : '') + '">' + names[i] + '</span>').join('');
  let extra = '';
  if (d.winner !== null && d.winner !== undefined && d.winner >= 0) extra = '<span class="dz dz-win">' + (d.winner === net.myId ? 'VICTORY!' : (esc(nameOfId(d.winner) || 'PLAYER') + ' WINS')) + '</span>';
  hud.gunghud.innerHTML = '<span class="dz-score">GUN GAME</span>' + chips + extra;
}
function updateModeBadge() {
  const activeMapName = (G.map && G.map.name) || (MAPS[G.mapIdx] && MAPS[G.mapIdx].name) || '';
  if (activeMapName) $('maptag').textContent = activeMapName.toUpperCase();
  const st = net.getStatus();
  const connecting = net.open && !st.live;
  const mk = modeKeyForIdx(G.selMode);
  const teamSuffix = G.myTeam === 0 ? ' · RED' : G.myTeam === 1 ? ' · BLUE' : '';
  const modeName = mk === 'gungame' ? 'GUN GAME' : mk === 'ctf' ? ('CTF' + teamSuffix) : mk === 'hardpoint' ? ('HARDPOINT' + teamSuffix) : mk === 'domination' ? ('DOMINATION' + teamSuffix) : mk === 'teams' ? ('TEAMS' + teamSuffix) : 'FREE FOR ALL';
  let text, live = false;
  if (st.live) { live = true; text = `LIVE MULTIPLAYER — ${st.players} PLAYER${st.players === 1 ? '' : 'S'}${activeMapName ? ' · ' + activeMapName.toUpperCase() : ''} · ${modeName}${st.pingMs !== null ? ' · ' + st.pingMs + 'ms' : ''}`; }
  else if (connecting) text = 'CONNECTING… (BOTS UNTIL SERVER STATE)';
  else text = 'BOTS ONLY — OFFLINE MATCH';
  hud.modebadgeText.textContent = text;
  hud.modebadge.classList.toggle('live', live);
  hud.hudmode.innerHTML = `<span class="pulse"></span>${st.live ? `LIVE · ${st.players} PLAYERS${activeMapName ? ' · ' + activeMapName.toUpperCase() : ''} · ${modeName}${st.pingMs !== null ? ' · ' + st.pingMs + 'ms' : ''}` : connecting ? 'CONNECTING…' : 'BOTS ONLY'}`;
  hud.hudmode.className = st.live ? 'live' : 'bots';
}
function refreshScoreboard() {
  let rows;
  if (G.netMode) {
    rows = [];
    const me = net.latest.get(net.myId);
    rows.push({ name: G.player.name + ' (you)', team: Number.isFinite(G.myTeam) ? G.myTeam : -1, k: G.player.kills, d: G.player.deaths, hp: G.player.alive ? Math.round(G.player.hp) : 0, ping: net.pingMs !== null ? net.pingMs + '' : '--', me: true, dead: !G.player.alive });
    for (const [id, e] of G.remotes) rows.push({ name: e.name, team: Number.isFinite(e.team) ? e.team : -1, k: e.kills || 0, d: e.deaths || 0, hp: e.alive ? Math.round(e.hp) : 0, ping: '--', me: false, dead: !e.alive });
  } else {
    rows = [{ name: G.player.name, team: -1, k: G.player.kills, d: G.player.deaths, hp: G.player.alive ? Math.round(G.player.hp) : 0, ping: '--', me: true, dead: !G.player.alive }]
      .concat(G.bots.map(b => ({ name: b.name, team: -1, k: b.kills, d: b.deaths, hp: b.alive ? Math.round(b.hp) : 0, ping: '--', me: false, dead: !b.alive })));
  }
  if (modeKeyForIdx(G.selMode) === 'teams' || modeKeyForIdx(G.selMode) === 'domination' || modeKeyForIdx(G.selMode) === 'hardpoint' || modeKeyForIdx(G.selMode) === 'ctf') rows.sort((a, b) => ((a.team < 0 ? 2 : a.team) - (b.team < 0 ? 2 : b.team)) || b.k - a.k || a.d - b.d);
  else rows.sort((a, b) => b.k - a.k || a.d - b.d);
  hud.scorebody.innerHTML = rows.map(r => `<tr class="${r.me ? 'me' : ''} ${r.dead ? 'dead' : ''}"><td>${esc(r.name)}</td><td>${r.team === 0 ? 'RED' : r.team === 1 ? 'BLUE' : '—'}</td><td>${r.k}</td><td>${r.d}</td><td>${r.hp}</td><td>${r.ping}</td></tr>`).join('');
}

// minimap (pre-rendered static layer per map)
const mmCanvas = $('minimap'), mmCtx = mmCanvas.getContext('2d');
let mmStatic = null, mmView = null;
function buildMinimap() {
  const S = 156, map = G.map, b = map.bounds;
  const w = b.maxX - b.minX, d = b.maxZ - b.minZ;
  const scale = Math.min(S / w, S / d) * 0.96;
  mmView = { scale, ox: (S - w * scale) / 2, oy: (S - d * scale) / 2, minX: b.minX, minZ: b.minZ };
  mmStatic = document.createElement('canvas'); mmStatic.width = mmStatic.height = S;
  const g = mmStatic.getContext('2d');
  g.fillStyle = 'rgba(16,22,30,0.92)'; g.fillRect(0, 0, S, S);
  g.fillStyle = '#39434f'; g.fillRect(mmView.ox, mmView.oy, w * scale, d * scale);
  for (const box of map.boxes) {
    if (box.y - box.sy / 2 < -0.4) continue;
    const top = box.y + box.sy / 2;
    const hgt = clamp(top / 7, 0.12, 1);
    g.fillStyle = top < 0.4 ? 'rgba(255,255,255,0.05)' : `rgba(${140 + hgt * 60 | 0},${150 + hgt * 50 | 0},${160 + hgt * 40 | 0},0.85)`;
    g.fillRect(mmView.ox + (box.x - box.sx / 2 - b.minX) * scale, mmView.oy + (box.z - box.sz / 2 - b.minZ) * scale, box.sx * scale, box.sz * scale);
  }
}
function drawMinimap() {
  if (!mmStatic || !mmView) return;
  const g = mmCtx, S = 156, v = mmView;
  g.clearRect(0, 0, S, S);
  g.drawImage(mmStatic, 0, 0);
  const pt = (x, z) => [v.ox + (x - v.minX) * v.scale, v.oy + (z - v.minZ) * v.scale];
  const dot = (x, z, col, r) => { const p = pt(x, z); g.fillStyle = col; g.beginPath(); g.arc(p[0], p[1], r, 0, 7); g.fill(); };
  const teamsOn = modeKeyForIdx(G.selMode) === 'teams' || modeKeyForIdx(G.selMode) === 'domination' || modeKeyForIdx(G.selMode) === 'hardpoint' || modeKeyForIdx(G.selMode) === 'ctf';
  const dotCol = (tm) => teamsOn ? (tm === 0 ? '#ff5348' : tm === 1 ? '#4da3ff' : '#ffffff') : '#ff5348';
  if (G.dom && Array.isArray(G.dom.zones)) {
    for (const z of G.dom.zones) {
      const c = pt(z.x, z.z), rr = Math.max(4, (z.r || 6) * v.scale);
      g.beginPath(); g.arc(c[0], c[1], rr, 0, Math.PI * 2);
      g.fillStyle = z.owner === 0 ? 'rgba(255,83,72,0.20)' : z.owner === 1 ? 'rgba(77,163,255,0.20)' : 'rgba(255,255,255,0.08)'; g.fill();
      g.strokeStyle = z.owner === 0 ? '#ff5348' : z.owner === 1 ? '#4da3ff' : 'rgba(255,255,255,0.75)'; g.lineWidth = 1.5; g.stroke();
      if (z.capTeam === 0 || z.capTeam === 1) { g.beginPath(); g.arc(c[0], c[1], rr, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * clamp(z.capProg || 0, 0, 1)); g.strokeStyle = z.capTeam === 0 ? '#ff8a7a' : '#8ab8ff'; g.lineWidth = 3; g.stroke(); }
      g.fillStyle = '#fff'; g.font = '800 9px system-ui'; g.textAlign = 'center'; g.fillText(z.id || '?', c[0], c[1] + 3);
    }
  }
  if (G.hp && Array.isArray(G.hp.zones) && Number.isInteger(G.hp.active)) {
    const z = G.hp.zones[G.hp.active];
    if (z) {
      const c = pt(z.x, z.z), rr = Math.max(4, (z.r || 6) * v.scale);
      g.beginPath(); g.arc(c[0], c[1], rr, 0, Math.PI * 2);
      g.fillStyle = z.owner === 0 ? 'rgba(255,83,72,0.20)' : z.owner === 1 ? 'rgba(77,163,255,0.20)' : 'rgba(255,255,255,0.08)'; g.fill();
      g.strokeStyle = z.owner === 0 ? '#ff5348' : z.owner === 1 ? '#4da3ff' : 'rgba(255,255,255,0.75)'; g.lineWidth = 1.5; g.stroke();
      if (z.capTeam === 0 || z.capTeam === 1) { g.beginPath(); g.arc(c[0], c[1], rr, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * clamp(z.capProg || 0, 0, 1)); g.strokeStyle = z.capTeam === 0 ? '#ff8a7a' : '#8ab8ff'; g.lineWidth = 3; g.stroke(); }
      g.fillStyle = '#fff'; g.font = '800 9px system-ui'; g.textAlign = 'center'; g.fillText(z.id || '?', c[0], c[1] + 3);
    }
  }
  if (G.ctf && G.ctf.bases && Array.isArray(G.ctf.flags)) {
    const baseSq = (b, col) => {
      if (!b) return;
      const c = pt(b.x, b.z), half = Math.max(3, 3 * v.scale);
      g.fillStyle = col; g.globalAlpha = 0.9; g.fillRect(c[0] - half, c[1] - half, half * 2, half * 2); g.globalAlpha = 1;
      g.strokeStyle = '#fff'; g.lineWidth = 1.5; g.strokeRect(c[0] - half, c[1] - half, half * 2, half * 2);
    };
    baseSq(G.ctf.bases.red, '#ff5348');
    baseSq(G.ctf.bases.blue, '#4da3ff');
    for (const f of G.ctf.flags) {
      const c = pt(f.x, f.z), r = 5;
      const col = f.team === 1 ? '#4da3ff' : '#ff5348';
      g.beginPath(); g.moveTo(c[0], c[1] - r); g.lineTo(c[0] + r, c[1]); g.lineTo(c[0], c[1] + r); g.lineTo(c[0] - r, c[1]); g.closePath();
      g.fillStyle = col; g.fill(); g.strokeStyle = '#fff'; g.lineWidth = 1.5; g.stroke();
      if (f.state === 'carried') { g.beginPath(); g.arc(c[0], c[1], 2, 0, 7); g.fillStyle = '#fff'; g.fill(); }
    }
  }
  if (G.netMode) { for (const e of G.remotes.values()) if (e.alive) dot(e.pos.x, e.pos.z, dotCol(e.team), 3); }
  else for (const b of G.bots) if (b.alive) dot(b.pos.x, b.pos.z, '#ff5348', 3);
  const me = G.player, p = pt(me.pos.x, me.pos.z);
  g.save(); g.translate(p[0], p[1]); g.rotate(-G.yaw + Math.PI);
  // canvas y-down aligns z-down; yaw 0 faces -Z = up on map
  g.fillStyle = '#26d9c7'; g.beginPath(); g.moveTo(0, -6); g.lineTo(4.5, 5); g.lineTo(-4.5, 5); g.closePath(); g.fill();
  g.restore();
  g.strokeStyle = 'rgba(255,255,255,0.14)'; g.strokeRect(0.5, 0.5, S - 1, S - 1);
}

// ---------------- input ----------------
document.addEventListener('keydown', (e) => {
  if (G.state !== 'playing') return;
  if (e.code === 'Tab') { e.preventDefault(); G.scoreboardOn = true; hud.scoreboard.classList.remove('hidden'); refreshScoreboard(); }
  G.keys[e.code] = true;
  if (e.code === 'KeyF' && !e.repeat) { G.fpsOn = !G.fpsOn; hud.fpscounter.classList.toggle('hidden', !G.fpsOn); }
  if (e.code.startsWith('Digit')) {
    const n = parseInt(e.code.slice(5), 10) - 1;
    if (n >= 0 && n < WEAPONS.length && G.player.wpn !== n) switchWeapon(n);
  }
  if (e.code === 'KeyR') startReload(G.player);
});
document.addEventListener('keyup', (e) => {
  G.keys[e.code] = false;
  if (e.code === 'Tab') { e.preventDefault(); G.scoreboardOn = false; hud.scoreboard.classList.add('hidden'); }
});
function lockPointer() { try { const p = canvas.requestPointerLock(); if (p && p.catch) p.catch(() => {}); } catch (e) {} }
canvas.addEventListener('click', () => {
  if (G.state === 'playing' && !G.locked && !G.demo) lockPointer();
});
document.addEventListener('pointerlockchange', () => {
  G.locked = document.pointerLockElement === canvas;
  if (!G.locked && G.state === 'playing' && !G.demo && G.started) {
    $('pause').classList.remove('hidden');
    G.mouseDown = false; G.adsHeld = false;
  } else {
    $('pause').classList.add('hidden');
  }
});
$('pause').addEventListener('click', () => { if (!G.demo) lockPointer(); });
document.addEventListener('mousemove', (e) => {
  if (!G.locked || G.state !== 'playing') return;
  const sens = 0.0021 * (1 - G.adsF * 0.35);
  G.yaw -= e.movementX * sens;
  G.pitch = clamp(G.pitch - e.movementY * sens, -1.45, 1.45);
});
document.addEventListener('mousedown', (e) => {
  sfx.ensure();
  if (G.state !== 'playing') return;
  if (!G.locked && !G.demo) return;
  if (e.button === 0) G.mouseDown = true;
  if (e.button === 2) G.adsHeld = true;
});
document.addEventListener('mouseup', (e) => {
  if (e.button === 0) G.mouseDown = false;
  if (e.button === 2) G.adsHeld = false;
});
document.addEventListener('contextmenu', (e) => e.preventDefault());
window.addEventListener('resize', () => renderer.resize(innerWidth, innerHeight));
function switchWeapon(n) {
  const pl = G.player;
  pl.wpn = n; pl.ammo = WEAPONS[n].mag; pl.reloadingUntil = 0;
  if (G.netMode || net.myId !== null) { G.pendingWpn = n; G.pendingWpnAt = G.time; } // hold until server echoes it in state
  G.vmKickZ = Math.max(G.vmKickZ, 0.06);
  sfx.ui(); updateSlots();
}
function startReload(e) {
  const w = WEAPONS[e.wpn];
  if (e.ammo >= w.mag || G.time < e.reloadingUntil) return;
  e.reloadingUntil = G.time + w.reload;
  if (e === G.player) sfx.reload();
}

// ---------------- player fire ----------------
function playerShoot() {
  const pl = G.player, w = WEAPONS[pl.wpn];
  pl.ammo--; pl.lastFiredAt = G.time;
  pl.nextShotAt = G.time + 60 / w.rpm;
  if (w.id === 'shotgun') pl.nextShotAt = G.time + 0.8;
  // recoil
  G.recoilP = clamp(G.recoilP + 0.016 * w.kick, 0, 0.09);
  G.recoilY += (rng() - 0.5) * 0.004 * w.kick;
  G.vmKickZ = clamp(G.vmKickZ + 0.045 * w.kick, 0, 0.22);
  G.vmKickRot = clamp(G.vmKickRot + 0.05 * w.kick, 0, 0.24);
  G.spreadBloom = clamp(G.spreadBloom + w.bloom, 0, 0.055);
  pl.pitch = G.pitch;
  const eye = trackEye();
  const origin = { x: eye[0], y: eye[1] - 0.08, z: eye[2] };
  const spd = Math.hypot(pl.vel.x, pl.vel.z);
  let spread = w.spread + G.spreadBloom;
  spread *= (pl.grounded ? (spd > 3 ? 1.9 : 1) : 2.6);
  spread *= (1 - G.adsF * 0.72);
  if (pl.sliding) spread *= 1.5;
  fireHitscan(pl, origin, null, pl.wpn, spread, true);
  sfx.shot(w.id, 0, 0);
  // muzzle flash particles + shell
  const b = renderer.basis;
  const mx = eye[0] + b.fwd[0] * 1.0 + b.right[0] * lerp(0.27, 0, G.adsF) + b.up[0] * -0.2;
  const my = eye[1] + b.fwd[1] * 1.0 + b.right[1] * lerp(0.27, 0, G.adsF) + b.up[1] * -0.2;
  const mz = eye[2] + b.fwd[2] * 1.0 + b.right[2] * lerp(0.27, 0, G.adsF) + b.up[2] * -0.2;
  spawnParticle(mx, my, mz, 0, 0, 0, 0.05, 0.34 + w.kick * 0.04, 1.0, 0.72, 0.3, 0.95, 0);
  spawnParticle(mx, my, mz, b.fwd[0] * 3, b.fwd[1] * 3, b.fwd[2] * 3, 0.07, 0.16, 1.0, 0.85, 0.5, 0.8, 0);
  spawnShell(eye[0] + b.right[0] * 0.24, eye[1] - 0.18, eye[2] + b.right[2] * 0.24,
    b.right[0] * 1.6 + (rng() - 0.5), 2.2 + rng(), b.right[2] * 1.6 + (rng() - 0.5));
  if (pl.ammo <= 0) startReload(pl);
}

// ---------------- update ----------------
let lastT = performance.now();
let badgeAt = 0, hudAt = 0, minimapAt = 0, scoreAt = 0;
function frame(now) {
  requestAnimationFrame(frame);
  let dtMs = now - lastT; lastT = now;
  if (dtMs > 250) dtMs = 250;
  const dt = dtMs / 1000;
  G.time += dt;
  // frame time stats (ring buffer, zero alloc)
  G.frameTimes[G.ftI % G.frameTimes.length] = dtMs;
  G.ftI++; if (G.ftN < G.frameTimes.length) G.ftN++;
  const t = G.time;
  renderer.resize(innerWidth, innerHeight);

  const pl = G.player;
  const map = G.map;
  const playing = G.state === 'playing';

  // touch reload completion (player+bots)
  for (const e of [pl, ...G.bots]) {
    if (e.reloadingUntil && t >= e.reloadingUntil) { e.ammo = WEAPONS[e.wpn].mag; e.reloadingUntil = 0; }
  }

  if (playing && pl.alive) {
    // ---- local player input ----
    let mx = 0, mz = 0, jumpIn = false, sprintIn = false, crouchIn = false;
    if (!G.demo) {
      const k = G.keys;
      if (k['KeyW'] || k['ArrowUp']) mz += 1;
      if (k['KeyS'] || k['ArrowDown']) mz -= 1;
      if (k['KeyD'] || k['ArrowRight']) mx += 1;
      if (k['KeyA'] || k['ArrowLeft']) mx -= 1;
      jumpIn = !!(k['Space']);
      sprintIn = !!(k['ShiftLeft'] || k['ShiftRight']);
      crouchIn = !!(k['KeyC'] || k['ControlLeft']);
    } else {
      // demo gunner: advance slowly + auto fire handled below; stand at spawn vista
    }
    pl.yaw = G.yaw; pl.pitch = G.pitch;
    if (G.demo) { const dv = demoVantage(); pl.pos.x = dv.eye[0]; pl.pos.y = dv.eye[1] - 1.6; pl.pos.z = dv.eye[2]; pl.vel.x = 0; pl.vel.y = 0; pl.vel.z = 0; pl.grounded = true; }
    const adsTarget = (G.adsHeld && !G.demo && pl.alive) ? 1 : 0;
    G.adsF += (adsTarget - G.adsF) * Math.min(1, dt * (adsTarget ? 13 : 16));
    if (!G.netMode) {
      const landed = stepEntity(pl, { mx, mz, jump: jumpIn, sprint: sprintIn, crouch: crouchIn, adsF: G.adsF }, dt, map, {
        onJump: () => { sfx.jump(); },
        onSlide: () => { sfx.slide(); G.strafeTilt = -0.05; },
      });
      if (landed > 0) {
        sfx.land(landed > 9);
        G.landDipVel -= clamp(landed * 0.012, 0.03, 0.13);
      }
      pl.yaw = G.yaw;
    } else {
      // predicted locally for camera only this frame step is replaced by server snap in handleState;
      // still step physics for smooth feel between states, snap overrides on state arrival
      const landed = stepEntity(pl, { mx, mz, jump: jumpIn, sprint: sprintIn, crouch: crouchIn, adsF: G.adsF }, dt, map, {});
      if (landed > 0) G.landDipVel -= clamp(landed * 0.012, 0.03, 0.13);
      pl.yaw = G.yaw;
    }
    // recoil recovery
    G.recoilP *= Math.exp(-9 * dt); G.recoilY *= Math.exp(-9 * dt);
    G.spreadBloom *= Math.exp(-7 * dt);
    G.vmKickZ *= Math.exp(-11 * dt); G.vmKickRot *= Math.exp(-10 * dt);
    // landing dip spring
    const acc = -180 * G.landDip - 16 * G.landDipVel;
    G.landDipVel += acc * dt; G.landDip += G.landDipVel * dt;
    G.landDip = clamp(G.landDip, -0.14, 0.05);
    // fire
    if (!G.netMode || true) {
      const w = WEAPONS[pl.wpn];
      const wantFire = G.demo ? demoWantsFire() : (G.mouseDown && G.locked || G.mouseDown && G.demo);
      if (wantFire && pl.alive && t >= pl.nextShotAt && t >= pl.reloadingUntil) {
        if (pl.ammo <= 0) { sfx.dry(); pl.nextShotAt = t + 0.3; startReload(pl); }
        else playerShoot();
      }
    }
    // net input @ ~33Hz
    if (!G.demo && t >= G.netSendAt && net.myId !== null) {
      G.netSendAt = t + 0.03;
      net.sendInput({
        yaw: G.yaw, pitch: G.pitch, mx, mz, jump: jumpIn, crouch: crouchIn, slide: pl.sliding,
        fire: !!(G.mouseDown && pl.alive), wpn: pl.wpn, ads: G.adsF > 0.5,
      });
    }
  } else if (playing && !pl.alive && !G.netMode) {
    // dead: wait respawn, world keeps moving
    if (t >= pl.respawnAt) {
      placeAtSpawn(pl);
      G.yaw = pl.yaw; G.pitch = 0;
      $('deathfx').style.opacity = '0';
      sfx.spawn();
      centerMsg('REDEPLOYED', '', 900);
    }
  }

  // ---- bots / remotes ----
  if (!G.netMode) {
    for (const b of G.bots) {
      if (!b.alive) {
        if (G.state === 'playing' && t >= b.respawnAt) placeAtSpawn(b);
        continue;
      }
      if (b.reloadingUntil && t >= b.reloadingUntil) { b.ammo = WEAPONS[b.wpn].mag; b.reloadingUntil = 0; }
      const inp = botThink(b, dt);
      const landed = stepEntity(b, inp, dt, map, {});
      if (landed > 7) burst(b.pos.x, b.pos.y + 0.1, b.pos.z, 6, [0.7, 0.65, 0.55, 0.7], 1.8, 0.35, 0.08, 5);
    }
  } else {
    // sample interpolated remotes (100ms behind) — net.render exactly server players
    if (net.myId !== null) { if (G.remotes.has(net.myId)) G.remotes.delete(net.myId); net.latest.delete(net.myId); } // prune any pre-welcome self-remote
    const out = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, hp: 100, wpn: 0, dead: true, ads: false, crouch: false, name: '' };
    for (const [id, p] of net.latest) {
      if (id === net.myId) continue;
      let e = G.remotes.get(id);
      if (!e) { e = makeEntity(id, p.name || 'Player', false); e.tint = BOT_TINTS[(G.remotes.size) % BOT_TINTS.length]; G.remotes.set(id, e); }
      if (net.sampleRemote(id, out)) {
        e.pos.x = out.x; e.pos.y = out.y; e.pos.z = out.z;
        e.yaw = out.yaw; e.pitch = out.pitch; e.hp = out.hp; e.wpn = out.wpn || 0;
        e.alive = !out.dead; e.name = out.name || e.name;
        e.team = Number.isFinite(p.team) ? p.team : (Number.isFinite(out.team) ? out.team : -1);
        e.eyeH = out.crouch ? PHYS.EYE_CROUCH : PHYS.EYE;
        const spd = Math.hypot(out.x - (e._lx || out.x), out.z - (e._lz || out.z));
        e.phase += spd * 2.2; e._lx = out.x; e._lz = out.z;
        e.vel.x = 0; e.vel.z = 0;
      }
    }
    for (const id of [...G.remotes.keys()]) if (!net.latest.has(id)) G.remotes.delete(id);
    // stale watchdog: if server state stops >4s, drop to bots (badge already says BOTS ONLY from staleness)
    if (net.getStatus().live) G.netStaleSince = 0; else G.netStaleSince += dt;
    if (G.netStaleSince > 4) {
      G.netMode = false; G.remotes.clear();
      resetMatch(false);
    }
  }

  // ---- effects update (pooled) ----
  renderer.dynReset();
  // tracers as thin boxes
  for (let i = 0; i < T_MAX; i++) {
    if (!trLive[i]) continue;
    trData[i * 8 + 6] -= dt;
    if (trData[i * 8 + 6] <= 0) { trLive[i] = 0; continue; }
    const o = i * 8;
    const ax = trData[o], ay = trData[o + 1], az2 = trData[o + 2], bx = trData[o + 3], by = trData[o + 4], bz = trData[o + 5];
    const dx = bx - ax, dy = by - ay, dz = bz - az2;
    const len = Math.hypot(dx, dy, dz) || 0.001;
    const yaw = Math.atan2(-dx, -dz), pitch = Math.asin(clamp(dy / len, -1, 1));
    const fade = clamp(trData[o + 6] / 0.09, 0, 1);
    mat4Compose(G.scratchM, (ax + bx) / 2, (ay + by) / 2, (az2 + bz) / 2, yaw, pitch, 0, 0.018, 0.018, len);
    renderer.dynPush(G.scratchM, TILE.METAL, [2.0 * fade + 0.3, 1.55 * fade + 0.25, 0.8 * fade + 0.15]);
  }
  // shells
  for (let i = 0; i < SH_MAX; i++) {
    if (shLife[i] <= 0) continue;
    shLife[i] -= dt;
    shVel[i * 3 + 1] -= 14 * dt;
    shPos[i * 3] += shVel[i * 3] * dt; shPos[i * 3 + 1] += shVel[i * 3 + 1] * dt; shPos[i * 3 + 2] += shVel[i * 3 + 2] * dt;
    shRot[i * 2] += dt * 14; shRot[i * 2 + 1] += dt * 9;
    if (shPos[i * 3 + 1] < 0.03) { shPos[i * 3 + 1] = 0.03; shVel[i * 3 + 1] *= -0.35; shVel[i * 3] *= 0.6; shVel[i * 3 + 2] *= 0.6; }
    const fade = clamp(shLife[i] / 0.4, 0, 1);
    mat4Compose(G.scratchM, shPos[i * 3], shPos[i * 3 + 1], shPos[i * 3 + 2], shRot[i * 2 + 1], shRot[i * 2], 0, 0.022, 0.022, 0.05);
    renderer.dynPush(G.scratchM, TILE.CAUTION, [1.5 * fade, 1.1 * fade, 0.35 * fade]);
  }
  // characters
  if (G.state === 'playing') {
    if (G.netMode) { for (const e of G.remotes.values()) buildCharacter(e, e.tint || BOT_TINTS[0]); }
    else for (const b of G.bots) buildCharacter(b, b.tint || BOT_TINTS[0]);
  }
  // particles -> billboards
  renderer.billReset();
  for (let i = 0; i < P_MAX; i++) {
    if (pLife[i] <= 0) continue;
    pLife[i] -= dt;
    if (pLife[i] <= 0) continue;
    pVel[i * 3 + 1] -= pGrav[i] * dt;
    const dr = Math.exp(-1.4 * dt);
    pVel[i * 3] *= dr; pVel[i * 3 + 2] *= dr;
    pPos[i * 3] += pVel[i * 3] * dt; pPos[i * 3 + 1] += pVel[i * 3 + 1] * dt; pPos[i * 3 + 2] += pVel[i * 3 + 2] * dt;
    if (pPos[i * 3 + 1] < 0.03 && pGrav[i] > 0) { pPos[i * 3 + 1] = 0.03; pVel[i * 3 + 1] *= -0.3; }
    const f = clamp(pLife[i] / pMaxLife[i], 0, 1);
    renderer.billPush(pPos[i * 3], pPos[i * 3 + 1], pPos[i * 3 + 2], pSize[i] * (0.7 + (1 - f) * 0.7),
      pCol[i * 4], pCol[i * 4 + 1], pCol[i * 4 + 2], pCol[i * 4 + 3] * f);
  }
  // ---- camera ----
  let camEye, camYaw = G.yaw, camPitch = G.pitch + G.recoilP, camRoll = 0, fov = 95;
  if (G.state === 'lobby') {
    const a = t * 0.07;
    camEye = [Math.cos(a) * 30, 13, Math.sin(a) * 30];
    const toC = Math.atan2(-(0 - camEye[0]), -(0 - camEye[2]));
    camYaw = toC; camPitch = -0.32; fov = 72;
    renderer.basis.fwd[0]=-Math.sin(camYaw)*Math.cos(camPitch); renderer.basis.fwd[1]=Math.sin(camPitch); renderer.basis.fwd[2]=-Math.cos(camYaw)*Math.cos(camPitch);
    // set full basis via setCamera below using _tmp basis object from kgl camBasis through renderer.setCamera
  } else if (G.demo) {
    const v = demoVantage();
    camEye = v.eye; camYaw = v.yaw + Math.sin(t * 0.35) * 0.08; camPitch = v.pitch + Math.sin(t * 0.5) * 0.015; fov = 64;
    renderer.basis.fwd[0]=-Math.sin(camYaw)*Math.cos(camPitch); renderer.basis.fwd[1]=Math.sin(camPitch); renderer.basis.fwd[2]=-Math.cos(camYaw)*Math.cos(camPitch);
  } else {
    camEye = trackEye();
    // speed FOV kick + sprint kick
    const spd = Math.hypot(pl.vel.x, pl.vel.z);
    const speedKick = clamp((spd - 9) * 1.1, 0, 13) + (pl.grounded && spd > 8 ? 2 : 0);
    const zoomFov = WEAPONS[pl.wpn].zoomFov;
    fov = lerp(95 + speedKick, zoomFov, Math.pow(G.adsF, 1.25));
    camRoll = G.strafeTilt + (pl.sliding ? -0.03 : 0) + (!pl.alive ? 0.16 : 0);
    G.strafeTilt *= Math.exp(-8 * dt);
  }
  if (G.state === 'playing' && !pl.alive) { camEye = G.deathEye || trackEye(); }
  renderer.setCamera({ eye: camEye, yaw: camYaw, pitch: camPitch, roll: camRoll, fov });
  buildViewmodel();
  // demo/auto fire aim uses camera basis set above (renderer.basis fresh)
  renderer.uploadDynamic();

  const shadowOn = renderer.shadowOK && renderer.frameMsEMA < 42;
  renderer.beginFrame();
  if (shadowOn) renderer.renderShadow();
  renderer.drawSky();
  renderer.drawWorld();
  renderer.drawWorldDynamic(shadowOn);
  renderer.drawBillboards(true);
  if (G.state === 'playing') renderer.drawViewmodel(renderer.vmProjection(lerp(78, WEAPONS[pl.wpn].zoomFov + 14, G.adsF)));
  renderer.endFrame(dtMs);

  // ---- HUD (throttled text writes) ----
  if (playing) {
    hudAt += dt;
    if (hudAt > 0.05) {
      hudAt = 0;
      const hp = Math.max(0, Math.round(pl.hp));
      if (hp !== hudCache.hp) {
        hudCache.hp = hp;
        hud.hpnum.innerHTML = `${hp} <small>/ 100</small>`;
        hud.hpfill.style.width = hp + '%';
        hud.hpfill.style.background = hp > 50 ? 'linear-gradient(90deg,#26d9c7,#58f0a0)' : hp > 25 ? 'linear-gradient(90deg,#ffc44d,#ffb020)' : 'linear-gradient(90deg,#ff5348,#ff2d20)';
      }
      const w = WEAPONS[pl.wpn];
      if (pl.wpn !== hudCache.wpn) { hudCache.wpn = pl.wpn; hud.wpnname.textContent = w.name; updateSlots(); }
      const ammoTxt = pl.ammo + '';
      if (ammoTxt !== hudCache.ammo) { hudCache.ammo = ammoTxt; hud.ammo.innerHTML = `${pl.ammo} <small>/ ${w.mag}</small>`; }
      hud.reloadhint.textContent = t < pl.reloadingUntil ? 'RELOADING…' : (pl.ammo === 0 ? '[R] RELOAD' : '');
      const spd = Math.hypot(pl.vel.x, pl.vel.z);
      hud.speedline.textContent = spd.toFixed(1) + ' U/S' + (pl.sliding ? ' · SLIDE' : pl.grounded ? '' : ' · AIR');
      // crosshair gap from spread
      const spreadRad = (w.spread + G.spreadBloom) * (pl.grounded ? 1 : 2.2) * (1 - G.adsF * 0.7);
      const gapPx = clamp(Math.tan(spreadRad) / Math.tan(fov * Math.PI / 360) * innerHeight * 0.5, 4, 110);
      hud.crosshair.style.setProperty('--gap', gapPx.toFixed(1) + 'px');
      hud.crosshair.style.opacity = G.adsF > 0.85 && WEAPONS[pl.wpn].id === 'sniper' ? '0' : (G.adsF > 0.6 ? '0.35' : '1');
      // overlays
      hud.vignette.style.opacity = String(clamp((30 - pl.hp) / 30, 0, 1) * 0.85 * (0.75 + 0.25 * Math.sin(t * 6)));
      hud.adsfade.style.opacity = String(clamp(G.adsF, 0, 1) * 0.85);
      hud.scopefx.style.opacity = String(WEAPONS[pl.wpn].id === 'sniper' ? clamp((G.adsF - 0.75) * 4, 0, 1) : 0); // scope circle is sniper-only; other ADS is pure FOV zoom
      hud.speedfx.style.opacity = String(clamp((Math.hypot(pl.vel.x, pl.vel.z) - 11) / 10, 0, 0.85));
      if (dmgFlashA > 0.01) { hud.dmgflash.style.opacity = String(dmgFlashA); dmgFlashA *= Math.exp(-6 * dt); }
      else hud.dmgflash.style.opacity = '0';
      const nowMs = performance.now();
      if (nowMs > hitmarkUntil) hud.hitmarker.style.opacity = '0';
      if (nowMs > dmgDirUntil) hud.damagedir.style.opacity = '0';
      // killfeed expiry
      while (feedItems.length && nowMs - feedItems[0].at > 4500) { feedItems.shift().el.remove(); }
      if (G.fpsOn) {
        hud.fpscounter.firstChild.textContent = G.fpsShown + ' FPS';
        hud.fpscounter.querySelector('small').textContent = 'FRAME ' + G.frameMsShown.toFixed(1) + ' ms · ' + renderer.drawCalls + ' DC · RES ' + Math.round(renderer.scale * 100) + '%';
      }
    }
    minimapAt += dt;
    if (minimapAt > 0.08) { minimapAt = 0; drawMinimap(); }
    if (G.scoreboardOn && t - scoreAt > 0.3) { scoreAt = t; refreshScoreboard(); }
    badgeAt += dt;
    if (badgeAt > 0.7) { badgeAt = 0; updateModeBadge(); }
  }
  // expose player hurt direction for bots shooting me (checked in damageEntity via hook below)
}

// hook bot damage direction: wrap damageEntity calls already flash; add direction when bot hits player
const _origDamage = damageEntity;
// (damageEntity defined as function declaration; direction shown from hurtAt changes) — polling:
let lastPlayerHurtAt = -9;
setInterval(() => {
  if (G.netMode) { lastPlayerHurtAt = G.player.lastHurtAt; return; } // net hits set the arrow in handleState; the bot-scan poll must not overwrite it
  if (G.player.lastHurtAt !== lastPlayerHurtAt) {
    lastPlayerHurtAt = G.player.lastHurtAt;
    // find most recent damager: nearest bot that fired recently
    let best = null, bd = 0.25;
    for (const b of G.bots) { const d = G.time - b.lastFiredAt; if (d < bd) { bd = d; best = b; } }
    if (best) {
      const dx = best.pos.x - G.player.pos.x, dz = best.pos.z - G.player.pos.z;
      const yawTo = Math.atan2(-dx, -dz);
      const rel = wrapAngle(yawTo - G.yaw);
      hud.damagedir.style.transform = `translate(-50%,-50%) rotate(${-rel}rad)`;
      hud.damagedir.style.opacity = '1';
      dmgDirUntil = performance.now() + 900;
    }
  }
}, 90);

function centerMsg(main, sub, ms) {
  hud.centerMsg.innerHTML = main + (sub ? `<small>${esc(sub)}</small>` : '');
  hud.centerMsg.classList.remove('hidden');
  setTimeout(() => hud.centerMsg.classList.add('hidden'), ms || 1200);
}

const DEMO_VANTAGES = [
  { eye: [0, 7, -24] },
  { eye: [0, 6.5, -20] },
  { eye: [0, 6, -15] },
];
function demoVantage() {
  const v = DEMO_VANTAGES[G.mapIdx] || DEMO_VANTAGES[0];
  const yaw = Math.atan2(-(0 - v.eye[0]), -(0 - v.eye[2]));
  const horiz = Math.hypot(v.eye[0], v.eye[2]) || 1;
  const pitch = Math.atan2(1.4 - v.eye[1], horiz);
  return { eye: v.eye, yaw, pitch };
}
let demoNextShot = 0;
function demoWantsFire() {
  if (G.time < demoNextShot) return false;
  demoNextShot = G.time + 0.14;
  // aim camera gunner at nearest visible bot
  const v = demoVantage();
  let best = null, bd = 1e9;
  for (const b of G.bots) {
    if (!b.alive) continue;
    if (!losClear(v.eye[0], v.eye[1], v.eye[2], b.pos.x, b.pos.y + 1.3, b.pos.z)) continue;
    const d = (b.pos.x - v.eye[0]) ** 2 + (b.pos.z - v.eye[2]) ** 2;
    if (d < bd) { bd = d; best = b; }
  }
  if (!best) return false;
  G.yaw = Math.atan2(-(best.pos.x - v.eye[0]), -(best.pos.z - v.eye[2]));
  G.pitch = clamp(Math.atan2((best.pos.y + 1.25) - v.eye[1], Math.sqrt(bd)), -0.6, 0.6);
  G.player.pos.x = v.eye[0]; G.player.pos.y = v.eye[1] - 1.6; G.player.pos.z = v.eye[2];
  G.player.yaw = G.yaw;
  return true;
}

// ---------------- boot / debug hooks ----------------
function computeStats() {
  const n = Math.min(G.ftN, G.frameTimes.length);
  const arr = new Float32Array(n);
  for (let i = 0; i < n; i++) arr[i] = G.frameTimes[i];
  arr.sort();
  const q = (p) => n ? arr[Math.min(n - 1, Math.floor(p * n))] : 0;
  const p50 = q(0.5), p95 = q(0.95), p99 = q(0.99);
  const avg = n ? arr.reduce((a, b) => a + b, 0) / n : 16;
  return {
    fps: avg > 0 ? Math.round(1000 / avg) : 0,
    frameMs: { p50: +p50.toFixed(2), p95: +p95.toFixed(2), p99: +p99.toFixed(2), avg: +avg.toFixed(2), n },
    drawCalls: renderer.drawCalls,
    fov: +(renderer.fov || 0).toFixed(1), locked: G.locked, adsF: +G.adsF.toFixed(2),
    resScale: +renderer.scale.toFixed(2),
    canvas: [canvas.width, canvas.height],
    entities: G.netMode ? G.remotes.size + 1 : G.bots.length + 1,
    mode: G.netMode ? 'live' : 'bots',
    net: net.getStatus(),
    errors: errors.slice(),
    time: +G.time.toFixed(2),
  };
}
setInterval(() => {
  const s = computeStats();
  G.fpsShown = s.fps; G.frameMsShown = s.frameMs.avg;
  let el = document.getElementById('statsdump');
  if (!el) { el = document.createElement('div'); el.id = 'statsdump'; document.body.appendChild(el); }
  el.textContent = 'STATSJSON:' + JSON.stringify(s);
}, 500);

const rigOut = { ran: false };
function runRig() {
  // deterministic bhop rig: flat start, hold W + Space (bhop), measure speed at landings
  const map = G.map;
  const e = makeEntity('rig', 'Rig', false);
  const sp = map.spawns[4] || map.spawns[0];
  e.pos.x = sp.x; e.pos.y = sp.y + 0.02; e.pos.z = sp.z;
  const trace = [];
  e.yaw = -Math.PI / 2; // face +X
  e.vel.x = PHYS.WALK; e.vel.y = 0; e.vel.z = 0; e.grounded = true;
  const speeds = [], landSpeeds = [];
  let prevGrounded = true;
  const dt = 1 / 240;
  for (let i = 0; i < 240 * 4; i++) {
    // hold W, and steer yaw slightly to simulate air-strafe turning? keep straight: pure bhop preservation test
    const before = Math.hypot(e.vel.x, e.vel.z);
    stepEntity(e, { mx: 0, mz: 1, jump: true, sprint: false, crouch: false, adsF: 0 }, dt, map, {});
    const spNow = Math.hypot(e.vel.x, e.vel.z);
    if (i % 24 === 0) { speeds.push(+spNow.toFixed(2)); trace.push([i, +e.pos.x.toFixed(1), +e.pos.z.toFixed(1), +e.pos.y.toFixed(2), e.grounded ? 1 : 0, +spNow.toFixed(2), +e.vel.y.toFixed(1)]); }
    if (!prevGrounded && e.grounded) landSpeeds.push(+spNow.toFixed(2));
    prevGrounded = e.grounded;
    if (e.pos.x > 24) { e.pos.x = -24; e.pos.z = sp.z; e.vel.x = PHYS.WALK; e.vel.z = 0; }
  }
  rigOut.ran = true;
  rigOut.bhop = { samples: speeds, landSpeeds, trace, finalSpeed: +Math.hypot(e.vel.x, e.vel.z).toFixed(2), start: [sp.x, sp.z], finalPos: [+e.pos.x.toFixed(1), +e.pos.y.toFixed(2), +e.pos.z.toFixed(1)], note: 'hold W+Space straight-line bhop at 240Hz physics; trace=[i,x,z,y,grounded,hSpeed,vy] every 24 steps' };
  const div = document.createElement('div');
  div.id = 'rigout';
  div.textContent = 'RIGJSON:' + JSON.stringify(rigOut.bhop);
  document.body.appendChild(div);
}

window.__klunker = {
  ready: false,
  stats: () => computeStats(),
  start: () => startGame(),
  renderer, map: () => G.map, player: G.player, bots: () => G.bots, G, WEAPONS,
  net, rig: () => rigOut,
  loadMap,
  errors,
};

buildLobby();
loadMap(G.selMap);
G.player.name = ($('nameinput').value || 'Player');
updateModeBadge();
if (params.has('fps')) { G.fpsOn = true; hud.fpscounter.classList.remove('hidden'); }
if (params.has('evidence')) {
  G.state = 'playing'; G.started = true;
  G.player.wpn = G.selWeapon;
  G.player.pos.x = 0; G.player.pos.y = 0.02; G.player.pos.z = -24;
  G.player.vel.x = G.player.vel.y = G.player.vel.z = 0;
  G.yaw = Math.PI; G.pitch = 0; G.player.yaw = Math.PI;
  const b0 = G.bots[0];
  if (b0) { b0.pos.x = 0; b0.pos.z = -12; b0.pos.y = 0.02; b0.vel.x = b0.vel.y = b0.vel.z = 0; b0.yaw = 0; b0.spawnProtUntil = 0; b0.hp = 100; b0.alive = true; }
  G.player.spawnProtUntil = 0;
  G.locked = true;
  $('lobby').classList.add('hidden');
  $('hud').classList.remove('hidden');
  if (!params.has('offline')) { try { net.connect(G.player.name, { map: mapSlugForIdx(G.selMap), mode: modeKeyForIdx(G.selMode) }); } catch (e) {} }
} else if (G.demo || params.has('auto')) {
  // headless evidence path: skip lobby, no pointer lock, demo camera + gunner
  G.demo = true;
  G.state = 'playing'; G.started = true;
  G.player.wpn = G.selWeapon;
  pl_refreshSlots();
  $('lobby').classList.add('hidden');
  $('hud').classList.remove('hidden');
  if (!params.has('offline')) { try { net.connect(G.player.name, { map: mapSlugForIdx(G.selMap), mode: modeKeyForIdx(G.selMode) }); } catch (e) {} }
} else if (params.has('rig')) {
  runRig();
}
function pl_refreshSlots() { WEAPONS.forEach((w, i) => { const el = $('slot' + i); if (el) el.classList.toggle('on', G.player.wpn === i); }); }
window.__klunker.ready = true;
requestAnimationFrame(frame);
