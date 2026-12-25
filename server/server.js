'use strict';
/*
 * Klunker authoritative multiplayer server (fresh build).
 * Plain Node >= 20, ZERO external dependencies.
 * Hand-rolled WebSocket RFC 6455: HTTP upgrade, frame encode/decode,
 * ping/pong, fragmentation, 16/64-bit lengths, masking.
 * Pure WebSocket on PORT (default 8080). GET /health -> {ok:true,players:N}.
 *
 * Protocol (EXACT):
 *   client -> server {t:'join',name,map?,mode?}  map: 'factory9'|'courtyard'|'pit'|'fourcorners'|'switchyard'|'skyline' (or display names); missing/unknown -> factory9; mode: 'teams'|'tdm'|'domination'|'dom'|'hardpoint'|'hp'|'ctf'|'capture'|'gungame'|'gun'|'ffa', missing/unknown -> ffa
 *             {t:'input',seq,yaw,pitch,mx,mz,jump,crouch,slide,fire,wpn,ads}
 *             {t:'ping',ts}
 *   server -> client {t:'welcome',id,map:{name,boxes,spawns}}
 *             {t:'state',tick,players:[{id,name,x,y,z,yaw,pitch,hp,wpn,dead,ads,crouch,team}],dom:null|{zones:[{id,x,z,r,owner,capTeam,capProg}],scores:[red,blue],winner},hp:null|{zones:[{id,x,z,r,owner,capTeam,capProg}],scores:[red,blue],winner,active,rotIn},ctf:null|{scores:[red,blue],winner,winTarget,bases:{red:{x,z},blue:{x,z}},flags:[{team,state,carrierId,x,z}]},gun:null|{winner,winStage,ladder:[1,0,2,3]},
 *              events:[{k:'hit',by,target,dmg,head},{k:'kill',by,target,wpn,head},
 *                      {k:'spawn',id},{k:'respawn',id},{k:'dom_cap',zone,team},{k:'dom_win',team,winner,scores},{k:'hp_cap',zone,team},{k:'hp_win',team,winner,scores},{k:'ctf_pickup',flag,by,team},{k:'ctf_drop',flag,by},{k:'ctf_return',flag,by},{k:'ctf_capture',flag,team,by,scores},{k:'ctf_win',team,winner,scores},{k:'gun_advance',by,target,stage,wpn},{k:'gun_demote',id,by,target,stage,wpn},{k:'gun_win',winner,by,target,stage,wpn}]}
 *             {t:'pong',ts}
 *
 * Authority: inputs-only. The server NEVER reads client-sent position,
 * velocity or hp fields; all simulation state is server-owned.
 */
const http = require('node:http');
const crypto = require('node:crypto');
const MAP = require('./maps.js');

// ---------- constants (spec-exact) ----------
const PORT = (() => { const p = parseInt(process.env.PORT || '8080', 10); return Number.isFinite(p) && p > 0 ? p : 8080; })();
const TICK_HZ = 30;
const STEP = 1 / TICK_HZ;          // fixed-step dt (s)
const WALK_SPEED = 7.2;            // u/s
const GROUND_FRICTION = 10;        // exp decay 10/s on ground
const AIR_ACCEL = 2.2;
const GROUND_ACCEL = 10;
const GRAVITY = -22;
const JUMP_VEL = 8.2;
const SLIDE_MULT = 1.35;           // slide burst multiplier at speed > 5
const SLIDE_MIN_SPEED = 5;
const SLIDE_TIME = 0.75;           // s the burst decays over
const PLAYER_R = 0.45;
const PLAYER_H = 1.8;
const EYE_H = 1.62;
const HEAD_TOP = 0.3;              // top 0.3 of the AABB is the head zone
const MAX_PLAYERS = 16;              // global human cap across all maps (bots may push total rows past it)
const BOT_TARGET = 8;              // per populated map: bots fill that map to 8 total players (humans+bots)
const RESPAWN_DELAY = 2;           // s
const HISTORY_SECS = 1.0;          // lag-compensation history kept per player
const BROADCAST_HZ = 20;
const MAX_PAYLOAD = 1024 * 1024;
const MAX_RANGE = 250;
const DOM_WIN = Math.max(1, parseInt(process.env.KLUNKER_DOM_WIN || '100', 10) || 100); // domination score to win (env is a test seam only)
const DOM_ZONE_R = 6;
const DOM_CAPTURE_SEC = 1.5;       // sole-team hold time to flip a zone
const HP_WIN = Math.max(1, parseInt(process.env.KLUNKER_HP_WIN || '100', 10) || 100); // hardpoint score to win (env is a test seam only)
const HP_ROT_SEC = (() => { const v = parseFloat(process.env.KLUNKER_HP_ROT_SEC || '45'); return Number.isFinite(v) && v > 0 ? v : 45; })(); // active-zone rotation period in server seconds (env is a test seam only; shipped default 45)
const CTF_WIN = Math.max(1, parseInt(process.env.KLUNKER_CTF_WIN || '3', 10) || 3); // captures to win (env is a test seam only)
const CTF_CAPTURE_R = 6;     // carrier within this distance of own base scores
const CTF_PICKUP_R = 2.5;    // XZ distance to pick up / return a flag
const CTF_DROP_SEC = 15;     // dropped flag auto-returns home after this long

const WEAPONS = {
  rifle:   { dmg: 26,  rof: 10,   auto: true,  spread: 0.011, pellets: 1 },
  smg:     { dmg: 15,  rof: 15,   auto: true,  spread: 0.022, pellets: 1 },
  shotgun: { dmg: 11,  rof: 1.25, auto: true,  spread: 0.045, pellets: 8 },
  sniper:  { dmg: 100, rof: 0.85, auto: false, spread: 0.0015, pellets: 1 }, // semi, no pierce
  pistol:  { dmg: 25,  rof: 5,    auto: true,  spread: 0.008, pellets: 1 }, // legacy alias (tests)
};
// Client sends numeric wpn 0..3 = rifle/smg/shotgun/sniper; state echoes numeric.
const WPN_BY_NUM = { 0: 'rifle', 1: 'smg', 2: 'shotgun', 3: 'sniper' };
const WPN_TO_NUM = { rifle: 0, smg: 1, shotgun: 2, sniper: 3, pistol: 0 };
const BOT_NAMES = ['Viper', 'Ghost', 'Juno', 'Koda', 'Rune', 'Sable', 'Onyx', 'Echo', 'Pixel', 'Rogue', 'Nova', 'Talon', 'Wraith', 'Dash', 'Mira'];

// Map registry (server/maps.js): per-map data + precomputed collision
// AABBs (center+size boxes) + welcome payload. Legacy MAP export is
// factory9; WELCOME_MAP kept as the factory9 welcome for the boot log.
const MAP_KEYS = ['factory9', 'courtyard', 'pit', 'fourcorners', 'switchyard', 'skyline'];
const MAPS_REG = {};
for (const key of MAP_KEYS) {
  const m = MAP[key];
  MAPS_REG[key] = {
    name: m.name,
    boxes: m.boxes,
    spawns: m.spawns,
    waypoints: m.waypoints,
    bounds: m.bounds,
    colliders: m.boxes.map(b => ({
      minX: b.x - b.sx / 2, maxX: b.x + b.sx / 2,
      minY: b.y - b.sy / 2, maxY: b.y + b.sy / 2,
      minZ: b.z - b.sz / 2, maxZ: b.z + b.sz / 2,
    })),
    welcome: { name: m.name, boxes: m.boxes, spawns: m.spawns },
  };
}
// Domination zones per map: A/B/C at 20/50/80% of bounds X, mid-Z,
// each snapped to a distinct nearest waypoint (radius 6).
function deriveDomZones(reg) {
  const b = reg.bounds, wps = reg.waypoints, midZ = (b.minZ + b.maxZ) / 2;
  const targets = [
    { id: 'A', x: b.minX + (b.maxX - b.minX) * 0.2, z: midZ },
    { id: 'B', x: b.minX + (b.maxX - b.minX) * 0.5, z: midZ },
    { id: 'C', x: b.minX + (b.maxX - b.minX) * 0.8, z: midZ },
  ];
  const used = new Set(), out = [];
  for (const tg of targets) {
    let best = -1, bestD = Infinity;
    for (let i = 0; i < wps.length; i++) {
      if (used.has(i)) continue;
      const d = (wps[i].x - tg.x) * (wps[i].x - tg.x) + (wps[i].z - tg.z) * (wps[i].z - tg.z);
      if (d < bestD) { bestD = d; best = i; }
    }
    used.add(best);
    out.push({ id: tg.id, x: wps[best].x, z: wps[best].z, r: DOM_ZONE_R });
  }
  return out;
}
for (const key of MAP_KEYS) MAPS_REG[key].domZones = deriveDomZones(MAPS_REG[key]);
// Hardpoint uses the same three derived zone positions (A/B/C, r=6).
for (const key of MAP_KEYS) MAPS_REG[key].hpZones = MAPS_REG[key].domZones;
// Capture the Flag bases per map (derived once at boot, maps.js untouched):
// redBase = waypoint nearest the westmost spawn (min x), blueBase = waypoint
// nearest the eastmost spawn (max x); if both pick the same waypoint, blue
// takes the next-nearest distinct waypoint.
function deriveCtfBases(reg) {
  const wps = reg.waypoints, spawns = reg.spawns;
  let west = spawns[0], east = spawns[0];
  for (const sp of spawns) { if (sp.x < west.x) west = sp; if (sp.x > east.x) east = sp; }
  function nearestWpIdx(target, exclude) {
    let best = -1, bestD = Infinity;
    for (let i = 0; i < wps.length; i++) {
      if (i === exclude) continue;
      const d = (wps[i].x - target.x) * (wps[i].x - target.x) + (wps[i].z - target.z) * (wps[i].z - target.z);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }
  const redIdx = nearestWpIdx(west, -1);
  let blueIdx = nearestWpIdx(east, -1);
  if (blueIdx === redIdx) blueIdx = nearestWpIdx(east, redIdx);
  return { red: { x: wps[redIdx].x, z: wps[redIdx].z }, blue: { x: wps[blueIdx].x, z: wps[blueIdx].z }, redIdx, blueIdx };
}
for (const key of MAP_KEYS) MAPS_REG[key].ctfBases = deriveCtfBases(MAPS_REG[key]);
const WELCOME_MAP = MAPS_REG.factory9.welcome;

// Join map resolution: slug or display name, case-insensitive, spaces/
// underscores/hyphens ignored. Anything unknown/non-string -> factory9.
// Whitelist match only (no prototype-key surprises from direct lookup).
function resolveMapKey(raw) {
  if (typeof raw !== 'string') return 'factory9';
  const s = raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (s === 'courtyard') return 'courtyard';
  if (s === 'pit' || s === 'thepit' || s === 'arena') return 'pit';
  if (s === 'fourcorners' || s === 'fourcorner' || s === 'corners') return 'fourcorners';
  if (s === 'switchyard' || s === 'switch' || s === 'yard') return 'switchyard';
  if (s === 'skyline' || s === 'sky') return 'skyline';
  return 'factory9'; // 'factory9', 'factory', unknown -> factory9
}

// Join mode resolution: 'teams' (aliases team/tdm), 'domination'
// (alias dom), 'hardpoint' (alias hp), 'ctf' (alias capture), 'gungame' (alias gun) or 'ffa', case/space-insensitive. Anything unknown/
// non-string -> ffa, so a client that sends no mode plays exactly
// the original free-for-all.
function resolveModeKey(raw) {
  if (typeof raw !== 'string') return 'ffa';
  const s = raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (s === 'ctf' || s === 'capture') return 'ctf';
  if (s === 'gungame' || s === 'gun') return 'gungame';
  if (s === 'hardpoint' || s === 'hp') return 'hardpoint';
  if (s === 'domination' || s === 'dom') return 'domination';
  if (s === 'teams' || s === 'team' || s === 'tdm') return 'teams';
  return 'ffa';
}
// A lobby is one map in one mode: FFA and Teams never share rows,
// bots, spawns or shots even on the same map.
function lobbyKey(mapKey, modeKey) {
  const mk = MAP_KEYS.indexOf(mapKey) !== -1 ? mapKey : 'factory9';
  return mk + ':' + (modeKey === 'gungame' ? 'gungame' : modeKey === 'ctf' ? 'ctf' : modeKey === 'domination' ? 'domination' : modeKey === 'hardpoint' ? 'hardpoint' : modeKey === 'teams' ? 'teams' : 'ffa');
}
// Balanced team for a new lobby member: smaller team wins, ties are
// random. Existing players are never reshuffled. FFA has no teams (-1).
function pickTeamFor(mapKey, modeKey) {
  const targetMode = modeKey === 'ctf' ? 'ctf' : modeKey === 'domination' ? 'domination' : modeKey === 'hardpoint' ? 'hardpoint' : modeKey === 'teams' ? 'teams' : null;
  if (!targetMode) return -1;
  const mk = MAP_KEYS.indexOf(mapKey) !== -1 ? mapKey : 'factory9';
  let red = 0, blue = 0;
  for (const q of players.values()) {
    if (q.mapKey !== mk || (q.modeKey || 'ffa') !== targetMode) continue;
    if (q.team === 0) red++; else if (q.team === 1) blue++;
  }
  if (red < blue) return 0;
  if (blue < red) return 1;
  return Math.random() < 0.5 ? 0 : 1;
}
function isEnemy(a, b) {
  if (!a || !b || a.mapKey !== b.mapKey) return false;
  const am = a.modeKey || 'ffa', bm = b.modeKey || 'ffa';
  if (am !== bm) return false;
  if (am !== 'teams' && am !== 'domination' && am !== 'hardpoint' && am !== 'ctf') return true;
  return a.team !== b.team;
}

// ---------- domination (per-lobby zone state) ----------
// One live state per map:domination lobby, created lazily and dropped
// when its last player leaves. Capture: a sole present team progresses
// its capTeam toward flipping the zone over DOM_CAPTURE_SEC; both
// teams present holds progress; empty or owner-present decays it.
// Scoring: 1 pt/sec per owned zone; first to DOM_WIN wins once, emits
// dom_win, then capture+scoring freeze while play continues.
const domLobbies = new Map();
function getDomLobby(mapKey, modeKey) {
  if (modeKey !== 'domination') return null;
  const mk = MAP_KEYS.indexOf(mapKey) !== -1 ? mapKey : 'factory9';
  const k = lobbyKey(mk, 'domination');
  let s = domLobbies.get(k);
  if (!s) {
    s = {
      mapKey: mk,
      zones: MAPS_REG[mk].domZones.map(z => ({ id: z.id, x: z.x, z: z.z, r: z.r, owner: -1, capTeam: -1, capProg: 0 })),
      scores: [0, 0],
      winner: -1,
    };
    domLobbies.set(k, s);
  }
  return s;
}
function domPayload(mapKey, modeKey) {
  const s = getDomLobby(mapKey, modeKey);
  if (!s) return null;
  return {
    zones: s.zones.map(z => ({ id: z.id, x: r3(z.x), z: r3(z.z), r: z.r, owner: z.owner, capTeam: z.capTeam, capProg: r3(z.capProg) })),
    scores: [r3(s.scores[0]), r3(s.scores[1])],
    winner: s.winner,
  };
}
function stepDomination(dt) {
  const active = new Set();
  for (const p of players.values()) if ((p.modeKey || 'ffa') === 'domination') active.add(lobbyKey(p.mapKey, 'domination'));
  for (const k of [...domLobbies.keys()]) if (!active.has(k)) domLobbies.delete(k);
  for (const s of domLobbies.values()) {
    if (s.winner >= 0) continue; // frozen after the win
    for (const z of s.zones) {
      let c0 = 0, c1 = 0;
      for (const p of players.values()) {
        if (p.dead || p.mapKey !== s.mapKey || (p.modeKey || 'ffa') !== 'domination') continue;
        if (p.team !== 0 && p.team !== 1) continue;
        const dx = p.pos.x - z.x, dz = p.pos.z - z.z;
        if (dx * dx + dz * dz > z.r * z.r) continue;
        if (p.team === 0) c0++; else c1++;
      }
      if (c0 > 0 && c1 > 0) {
        // contested: hold progress, flip nothing
      } else if (c0 + c1 === 0) {
        z.capProg = Math.max(0, z.capProg - dt / DOM_CAPTURE_SEC);
        if (z.capProg <= 0) z.capTeam = -1;
      } else {
        const t = c0 > 0 ? 0 : 1;
        if (z.owner === t) {
          z.capProg = Math.max(0, z.capProg - dt / DOM_CAPTURE_SEC);
          if (z.capProg <= 0) z.capTeam = -1;
        } else {
          if (z.capTeam !== t) { z.capTeam = t; z.capProg = 0; }
          z.capProg += dt / DOM_CAPTURE_SEC;
          if (z.capProg >= 1) {
            z.owner = t; z.capTeam = -1; z.capProg = 0;
            pendingEvents.push({ k: 'dom_cap', zone: z.id, team: t, owner: t, mapKey: s.mapKey, modeKey: 'domination' });
          }
        }
      }
    }
    for (const z of s.zones) if (z.owner === 0 || z.owner === 1) s.scores[z.owner] += dt;
    if (s.scores[0] >= DOM_WIN || s.scores[1] >= DOM_WIN) {
      const w = s.scores[0] >= s.scores[1] ? 0 : 1;
      s.winner = w;
      pendingEvents.push({ k: 'dom_win', team: w, winner: w, scores: [r3(s.scores[0]), r3(s.scores[1])], mapKey: s.mapKey, modeKey: 'domination' });
    }
  }
}

// ---------- hardpoint (per-lobby active-zone state) ----------
// One live state per map:hardpoint lobby, created lazily and dropped
// when its last player leaves. Exactly one zone is active (starting
// at A); every HP_ROT_SEC of server time the active zone advances
// A->B->C->A and every zone resets to neutral. Only the active zone
// captures (sole-team hold over DOM_CAPTURE_SEC, contested holds,
// empty/owner-present decays), contests and scores 1 pt/sec for its
// owner; inactive zones never progress or score. First to HP_WIN
// wins once, emits hp_win, then capture/scoring/rotation freeze
// while play continues.
const hpLobbies = new Map();
function getHpLobby(mapKey, modeKey) {
  if (modeKey !== 'hardpoint') return null;
  const mk = MAP_KEYS.indexOf(mapKey) !== -1 ? mapKey : 'factory9';
  const k = lobbyKey(mk, 'hardpoint');
  let s = hpLobbies.get(k);
  if (!s) {
    s = {
      mapKey: mk,
      zones: MAPS_REG[mk].hpZones.map(z => ({ id: z.id, x: z.x, z: z.z, r: z.r, owner: -1, capTeam: -1, capProg: 0 })),
      scores: [0, 0],
      winner: -1,
      active: 0,
      rotLeft: HP_ROT_SEC,
    };
    hpLobbies.set(k, s);
  }
  return s;
}
function hpPayload(mapKey, modeKey) {
  const s = getHpLobby(mapKey, modeKey);
  if (!s) return null;
  return {
    zones: s.zones.map(z => ({ id: z.id, x: r3(z.x), z: r3(z.z), r: z.r, owner: z.owner, capTeam: z.capTeam, capProg: r3(z.capProg) })),
    scores: [r3(s.scores[0]), r3(s.scores[1])],
    winner: s.winner,
    active: s.active,
    rotIn: r3(Math.max(0, s.rotLeft)),
  };
}
function stepHardpoint(dt) {
  const active = new Set();
  for (const p of players.values()) if ((p.modeKey || 'ffa') === 'hardpoint') active.add(lobbyKey(p.mapKey, 'hardpoint'));
  for (const k of [...hpLobbies.keys()]) if (!active.has(k)) hpLobbies.delete(k);
  for (const s of hpLobbies.values()) {
    if (s.winner >= 0) continue; // frozen after the win (capture, scoring, rotation)
    s.rotLeft -= dt;
    if (s.rotLeft <= 0) {
      s.active = (s.active + 1) % s.zones.length;
      s.rotLeft = HP_ROT_SEC;
      for (const z of s.zones) { z.owner = -1; z.capTeam = -1; z.capProg = 0; }
    }
    const z = s.zones[s.active];
    let c0 = 0, c1 = 0;
    for (const p of players.values()) {
      if (p.dead || p.mapKey !== s.mapKey || (p.modeKey || 'ffa') !== 'hardpoint') continue;
      if (p.team !== 0 && p.team !== 1) continue;
      const dx = p.pos.x - z.x, dz = p.pos.z - z.z;
      if (dx * dx + dz * dz > z.r * z.r) continue;
      if (p.team === 0) c0++; else c1++;
    }
    if (c0 > 0 && c1 > 0) {
      // contested: hold progress, flip nothing
    } else if (c0 + c1 === 0) {
      z.capProg = Math.max(0, z.capProg - dt / DOM_CAPTURE_SEC);
      if (z.capProg <= 0) z.capTeam = -1;
    } else {
      const t = c0 > 0 ? 0 : 1;
      if (z.owner === t) {
        z.capProg = Math.max(0, z.capProg - dt / DOM_CAPTURE_SEC);
        if (z.capProg <= 0) z.capTeam = -1;
      } else {
        if (z.capTeam !== t) { z.capTeam = t; z.capProg = 0; }
        z.capProg += dt / DOM_CAPTURE_SEC;
        if (z.capProg >= 1) {
          z.owner = t; z.capTeam = -1; z.capProg = 0;
          pendingEvents.push({ k: 'hp_cap', zone: z.id, team: t, owner: t, mapKey: s.mapKey, modeKey: 'hardpoint' });
        }
      }
    }
    if (z.owner === 0 || z.owner === 1) s.scores[z.owner] += dt;
    if (s.scores[0] >= HP_WIN || s.scores[1] >= HP_WIN) {
      const w = s.scores[0] >= s.scores[1] ? 0 : 1;
      s.winner = w;
      pendingEvents.push({ k: 'hp_win', team: w, winner: w, scores: [r3(s.scores[0]), r3(s.scores[1])], mapKey: s.mapKey, modeKey: 'hardpoint' });
    }
  }
}


// ---------- capture the flag (per-lobby flag state) ----------
// One live state per map:ctf lobby, created lazily and dropped when
// its last player leaves. flags[0] is RED's flag (sits at redBase),
// flags[1] is BLUE's flag (sits at blueBase). A flag is home, carried
// (carrierId follows that player), or dropped (enemy carrier died or
// left; auto-returns home after CTF_DROP_SEC, or instantly when an
// owner-team player touches it). An enemy carrier scores by reaching
// within CTF_CAPTURE_R of their OWN base while their own flag is home
// (blocked otherwise, no score and no event). First to CTF_WIN wins
// once, emits ctf_win, then flag changes freeze while play continues.
const ctfLobbies = new Map();
function getCtfLobby(mapKey, modeKey) {
  if (modeKey !== 'ctf') return null;
  const mk = MAP_KEYS.indexOf(mapKey) !== -1 ? mapKey : 'factory9';
  const k = lobbyKey(mk, 'ctf');
  let st = ctfLobbies.get(k);
  if (!st) {
    const bases = MAPS_REG[mk].ctfBases;
    st = {
      mapKey: mk,
      bases,
      flags: [
        { team: 0, state: 'home', carrierId: null, x: bases.red.x, z: bases.red.z, dropLeft: 0, cx: bases.red.x, cz: bases.red.z },
        { team: 1, state: 'home', carrierId: null, x: bases.blue.x, z: bases.blue.z, dropLeft: 0, cx: bases.blue.x, cz: bases.blue.z },
      ],
      scores: [0, 0],
      winner: -1,
    };
    ctfLobbies.set(k, st);
  }
  return st;
}
function ctfPayload(mapKey, modeKey) {
  const st = getCtfLobby(mapKey, modeKey);
  if (!st) return null;
  return {
    scores: [r3(st.scores[0]), r3(st.scores[1])],
    winner: st.winner,
    winTarget: CTF_WIN,
    bases: { red: { x: r3(st.bases.red.x), z: r3(st.bases.red.z) }, blue: { x: r3(st.bases.blue.x), z: r3(st.bases.blue.z) } },
    flags: st.flags.map((f) => {
      let fx = f.x, fz = f.z;
      if (f.state === 'carried') {
        const c = players.get(f.carrierId);
        if (c) { fx = c.pos.x; fz = c.pos.z; } else { fx = f.cx; fz = f.cz; }
      }
      return { team: f.team, state: f.state, carrierId: f.carrierId, x: r3(fx), z: r3(fz) };
    }),
  };
}
function sendFlagHome(st, f) {
  const base = f.team === 1 ? st.bases.blue : st.bases.red;
  f.state = 'home'; f.carrierId = null; f.x = base.x; f.z = base.z; f.dropLeft = 0; f.cx = base.x; f.cz = base.z;
}
function stepCtf(dt) {
  const active = new Set();
  for (const p of players.values()) if ((p.modeKey || 'ffa') === 'ctf') active.add(lobbyKey(p.mapKey, 'ctf'));
  for (const k of [...ctfLobbies.keys()]) if (!active.has(k)) ctfLobbies.delete(k);
  for (const st of ctfLobbies.values()) {
    if (st.winner >= 0) continue; // frozen after the win: no pickup/capture/return changes
    // Carried validity first: a carrier who is missing, dead, or in the
    // wrong lobby drops the flag at their last known position.
    for (const f of st.flags) {
      if (f.state !== 'carried') continue;
      const c = players.get(f.carrierId);
      const valid = !!c && !c.dead && c.mapKey === st.mapKey && (c.modeKey || 'ffa') === 'ctf' && c.team !== f.team;
      if (!valid) {
        const oldCarrierId = f.carrierId;
        f.state = 'dropped'; f.carrierId = null;
        f.x = f.cx; f.z = f.cz; f.dropLeft = CTF_DROP_SEC;
        pendingEvents.push({ k: 'ctf_drop', flag: f.team, by: oldCarrierId, mapKey: st.mapKey, modeKey: 'ctf' });
      } else {
        f.cx = c.pos.x; f.cz = c.pos.z;
      }
    }
    // Pickup (enemy touching a home/dropped flag) and owner-touch return
    // (owner team touching its own dropped flag).
    for (const f of st.flags) {
      if (f.state === 'carried') continue;
      for (const p of players.values()) {
        if (p.dead || p.mapKey !== st.mapKey || (p.modeKey || 'ffa') !== 'ctf') continue;
        if (p.team !== 0 && p.team !== 1) continue;
        const dx = p.pos.x - f.x, dz = p.pos.z - f.z;
        if (dx * dx + dz * dz > CTF_PICKUP_R * CTF_PICKUP_R) continue;
        if (p.team !== f.team) {
          f.state = 'carried'; f.carrierId = p.id; f.cx = p.pos.x; f.cz = p.pos.z; f.dropLeft = 0;
          pendingEvents.push({ k: 'ctf_pickup', flag: f.team, by: p.id, team: p.team, mapKey: st.mapKey, modeKey: 'ctf' });
          break;
        }
        if (p.team === f.team && f.state === 'dropped') {
          sendFlagHome(st, f);
          pendingEvents.push({ k: 'ctf_return', flag: f.team, by: p.id, mapKey: st.mapKey, modeKey: 'ctf' });
          break;
        }
      }
    }
    // Dropped flags auto-return when their timer expires.
    for (const f of st.flags) {
      if (f.state !== 'dropped') continue;
      f.dropLeft -= dt;
      if (f.dropLeft <= 0) {
        sendFlagHome(st, f);
        pendingEvents.push({ k: 'ctf_return', flag: f.team, by: null, mapKey: st.mapKey, modeKey: 'ctf' });
      }
    }
    // Capture: an enemy carrier at their own base scores only while
    // their own flag is home; otherwise the capture is blocked.
    for (const f of st.flags) {
      if (f.state !== 'carried') continue;
      const c = players.get(f.carrierId);
      if (!c || c.dead) continue;
      const ownBase = c.team === 1 ? st.bases.blue : st.bases.red;
      const dx = c.pos.x - ownBase.x, dz = c.pos.z - ownBase.z;
      if (dx * dx + dz * dz > CTF_CAPTURE_R * CTF_CAPTURE_R) continue;
      const ownFlag = st.flags[c.team === 1 ? 1 : 0];
      if (!ownFlag || ownFlag.state !== 'home') continue; // blocked capture: no score, no event
      st.scores[c.team] += 1;
      const capturedFlagTeam = f.team;
      sendFlagHome(st, f);
      pendingEvents.push({ k: 'ctf_capture', flag: capturedFlagTeam, team: c.team, by: c.id, scores: [r3(st.scores[0]), r3(st.scores[1])], mapKey: st.mapKey, modeKey: 'ctf' });
      if (st.scores[c.team] >= CTF_WIN) {
        const w = st.scores[0] >= st.scores[1] ? 0 : 1;
        st.winner = w;
        pendingEvents.push({ k: 'ctf_win', team: w, winner: w, scores: [r3(st.scores[0]), r3(st.scores[1])], mapKey: st.mapKey, modeKey: 'ctf' });
        break;
      }
    }
  }
}

// ---------- small helpers ----------
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const r3 = v => Math.round(v * 1000) / 1000;
function normalizeWpn(w, fallback) {
  if (typeof w === 'number' && WPN_BY_NUM[w]) return WPN_BY_NUM[w];
  if (typeof w === 'string') {
    const s = w.toLowerCase();
    if (WEAPONS[s]) return s;
    if (WPN_BY_NUM[s]) return WPN_BY_NUM[s];
  }
  return fallback || 'rifle';
}

// ---------- gun game (per-lobby winner state) ----------
// One live state per map:gungame lobby, created lazily and dropped
// when its last player leaves. Ladder by NUMERIC weapon id:
// stage0=1 SMG, stage1=0 Rifle, stage2=2 Shotgun, stage3=3 Sniper.
// A kill inside the canonical alive-flip guard (shoot()) advances
// the killer one stage; a death demotes the victim one stage
// (min 0). A kill made while at the win stage sets the lobby
// winner once and freezes progression (play/shooting continue).
// State key `gun` was verified unused before this slice (the only
// `gun` hits in shipped code were client viewmodel comments).
const GUN_LADDER = [1, 0, 2, 3];
const _GUN_WIN_RAW = parseInt(process.env.KLUNKER_GUN_WIN_STAGE || '3', 10);
const GUN_WIN_STAGE = clamp(Number.isFinite(_GUN_WIN_RAW) ? _GUN_WIN_RAW : 3, 0, 3); // env is a test seam only; shipped default 3 (Sniper kill wins). Finite-checked so the '0' seam stays 0 instead of being swallowed by `|| 3`.
const gunLobbies = new Map();
function getGunLobby(mapKey, modeKey) {
  if (modeKey !== 'gungame') return null;
  const mk = MAP_KEYS.indexOf(mapKey) !== -1 ? mapKey : 'factory9';
  const k = lobbyKey(mk, 'gungame');
  let s = gunLobbies.get(k);
  if (!s) {
    s = { mapKey: mk, winner: -1 };
    gunLobbies.set(k, s);
  }
  return s;
}
function gunPayload(mapKey, modeKey) {
  const s = getGunLobby(mapKey, modeKey);
  if (!s) return null;
  return { winner: s.winner, winStage: GUN_WIN_STAGE, ladder: GUN_LADDER.slice() };
}
function pruneGunLobbies() {
  const active = new Set();
  for (const p of players.values()) if ((p.modeKey || 'ffa') === 'gungame') active.add(lobbyKey(p.mapKey, 'gungame'));
  for (const k of [...gunLobbies.keys()]) if (!active.has(k)) gunLobbies.delete(k);
}
// Force a gungame player's weapon to their ladder stage. The server
// keeps NO ammo/mag state (verified by grep: ammo exists only in
// client src/main.js, which adopts the server wpn and refills that
// weapon's magazine on change), so forcing wpn is the whole server
// refill; nextFireAt is intentionally left unchanged.
function applyGunWeapon(p) {
  if (!p || (p.modeKey || 'ffa') !== 'gungame') return p ? p.wpn : null;
  const stage = clamp(p.gunStage || 0, 0, GUN_LADDER.length - 1);
  p.gunStage = stage;
  p.wpn = WPN_BY_NUM[GUN_LADDER[stage]];
  p.lastWpn = p.wpn;
  return p.wpn;
}

// ---------- game state ----------
let nextId = 1;
let tickCount = 0;
let simTime = Date.now() / 1000;
let nextBroadcastAt = simTime + 1 / BROADCAST_HZ;
let pendingEvents = [];
const players = new Map(); // id -> player (humans + bots on all maps; humans capped globally at MAX_PLAYERS)
const conns = new Set();   // all live WS connections (incl. spectators)

function overlaps(p, b) {
  return p.pos.x - PLAYER_R < b.maxX && p.pos.x + PLAYER_R > b.minX &&
         p.pos.y < b.maxY && p.pos.y + PLAYER_H > b.minY &&
         p.pos.z - PLAYER_R < b.maxZ && p.pos.z + PLAYER_R > b.minZ;
}

function chooseSpawn(self) {
  const map = MAPS_REG[self.mapKey || 'factory9'];
  const foes = [];
  for (const q of players.values()) {
    if (q !== self && !q.dead && isEnemy(self, q)) foes.push(q.pos);
  }
  let best = map.spawns[0], bestScore = -Infinity;
  for (const s of map.spawns) {
    let score = Infinity;
    for (const f of foes) {
      const d = (s.x - f.x) ** 2 + (s.z - f.z) ** 2;
      if (d < score) score = d;
    }
    if (foes.length === 0) score = Math.random();
    score += Math.random() * 4; // tie-break jitter
    if (score > bestScore) { bestScore = score; best = s; }
  }
  return best;
}

function resetHistory(p) {
  p.history = [{ t: simTime, x: p.pos.x, y: p.pos.y, z: p.pos.z }];
}

function spawnPlayer(p) {
  const s = chooseSpawn(p);
  p.pos.x = s.x; p.pos.y = s.y; p.pos.z = s.z;
  p.vel.x = 0; p.vel.y = 0; p.vel.z = 0;
  p.yaw = Math.atan2(-(0 - s.x), -(0 - s.z)); // face map center
  p.pitch = 0;
  p.hp = 100;
  p.dead = false;
  p.grounded = false;
  p.slideTimer = 0;
  p.sliding = false;
  p.prevCrouch = false;
  p.prevSlide = false;
  p.prevFire = false;
  resetHistory(p);
  // Gun Game: re-force the stage weapon at spawn/respawn. gunStage
  // itself is NOT reset here, so a death demote persists.
  if ((p.modeKey || 'ffa') === 'gungame') applyGunWeapon(p);
}

function makePlayer(name, isBot, mapKey, modeKey) {
  const p = {
    id: nextId++,
    name,
    isBot: !!isBot,
    mapKey: MAP_KEYS.indexOf(mapKey) !== -1 ? mapKey : 'factory9',
    modeKey: modeKey === 'gungame' ? 'gungame' : modeKey === 'ctf' ? 'ctf' : modeKey === 'domination' ? 'domination' : modeKey === 'hardpoint' ? 'hardpoint' : modeKey === 'teams' ? 'teams' : 'ffa',
    team: pickTeamFor(mapKey, modeKey),
    sock: null, // conn for humans
    pos: { x: 0, y: 0, z: 0 },
    vel: { x: 0, y: 0, z: 0 },
    yaw: 0, pitch: 0,
    hp: 100,
    wpn: 'rifle',
    dead: false,
    grounded: false,
    crouch: false,
    ads: false,
    input: { yaw: 0, pitch: 0, mx: 0, mz: 0, jump: false, crouch: false, slide: false, fire: false, wpn: 'rifle', ads: false },
    prevCrouch: false,
    prevSlide: false,
    prevFire: false,
    nextFireAt: 0,
    lastWpn: 'rifle',
    slideTimer: 0,
    sliding: false,
    rttMs: 60,
    history: [],
    respawnAt: 0,
    gunStage: 0, // Gun Game ladder stage (harmless in other modes; persists across respawn)
    lastAttackerId: null,
    ai: null,
  };
  players.set(p.id, p);
  spawnPlayer(p);
  return p;
}

// ---------- bots ----------
let botNameIdx = 0;
function createBot(mapKey, modeKey) {
  const used = new Set([...players.values()].map(p => p.name));
  let name = BOT_NAMES[botNameIdx++ % BOT_NAMES.length];
  if (used.has(name)) {
    let n = 2;
    while (used.has(name + n)) n++;
    name = name + n;
  }
  const p = makePlayer(name, true, mapKey, modeKey);
  const cycle = ['rifle', 'smg', 'rifle', 'shotgun', 'smg', 'rifle', 'sniper'];
  p.wpn = cycle[p.id % cycle.length];
  p.lastWpn = p.wpn;
  if ((p.modeKey || 'ffa') === 'gungame') applyGunWeapon(p); // stage 0 SMG, not the free cycle
  p.rttMs = 30 + (p.id % 5) * 8;
  p.ai = {
    wpIdx: Math.floor(Math.random() * MAPS_REG[p.mapKey].waypoints.length),
    targetId: null, acquireAt: 0, reaction: 0.35 + (p.id % 5) * 0.07,
    errX: 0, errY: 0, errZ: 0, nextErrAt: 0,
    burstUntil: 0, pauseUntil: 0,
    strafeDir: 1, strafeUntil: 0,
    stuckAt: 0, stuckX: p.pos.x, stuckZ: p.pos.z, stuckTimer: 0,
    zoneIdx: -1, zoneRetargetAt: 0,
  };
  pendingEvents.push({ k: 'spawn', id: p.id });
  return p;
}

// Bots live only on human-populated maps (factory9 always, so a cold
// server starts with factory9 bots exactly as before). When the last
// human leaves a non-factory9 map its bots are pruned, so /health
// returns to 8 once everyone has left. Displacement/refill is
// within-map only; other maps' bots are never evicted here.
function pruneBots() {
  const humanLobbies = new Set();
  for (const p of players.values()) if (!p.isBot) humanLobbies.add(lobbyKey(p.mapKey, p.modeKey));
  for (const p of [...players.values()]) {
    const isBootLobby = p.mapKey === 'factory9' && (p.modeKey || 'ffa') === 'ffa';
    if (p.isBot && !isBootLobby && !humanLobbies.has(lobbyKey(p.mapKey, p.modeKey))) players.delete(p.id);
  }
}
function ensureBots() {
  const populated = new Set(['factory9:ffa']);
  for (const p of players.values()) if (!p.isBot) populated.add(lobbyKey(p.mapKey, p.modeKey));
  for (const key of populated) {
    const sep = key.lastIndexOf(':');
    const mk = key.slice(0, sep), md = key.slice(sep + 1);
    let count = 0;
    for (const p of players.values()) if (p.mapKey === mk && (p.modeKey || 'ffa') === md) count++;
    while (count < BOT_TARGET) { createBot(mk, md); count++; }
  }
}

// Ray vs map boxes only; returns nearest t >= 0 or Infinity.
function rayVsMap(boxes, o, d, maxT) {
  let best = maxT;
  for (const b of boxes) {
    let tmin = 0, tmax = best;
    // X slab
    if (Math.abs(d.x) < 1e-12) { if (o.x < b.minX || o.x > b.maxX) continue; }
    else {
      let t1 = (b.minX - o.x) / d.x, t2 = (b.maxX - o.x) / d.x;
      if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
      tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
      if (tmax < tmin) continue;
    }
    if (Math.abs(d.y) < 1e-12) { if (o.y < b.minY || o.y > b.maxY) continue; }
    else {
      let t1 = (b.minY - o.y) / d.y, t2 = (b.maxY - o.y) / d.y;
      if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
      tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
      if (tmax < tmin) continue;
    }
    if (Math.abs(d.z) < 1e-12) { if (o.z < b.minZ || o.z > b.maxZ) continue; }
    else {
      let t1 = (b.minZ - o.z) / d.z, t2 = (b.maxZ - o.z) / d.z;
      if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
      tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
      if (tmax < tmin) continue;
    }
    if (tmin < best) best = tmin;
  }
  return best;
}

// Bot "brains": produce a normal input object; it then goes through the
// exact same movement + hitscan path as a human input.
function botThink(p) {
  const ai = p.ai;
  const inp = { yaw: p.yaw, pitch: p.pitch, mx: 0, mz: 0, jump: false, crouch: false, slide: false, fire: false, wpn: p.wpn, ads: false };
  if ((p.modeKey || 'ffa') === 'gungame') inp.wpn = applyGunWeapon(p); // forced ladder weapon
  const eye = { x: p.pos.x, y: p.pos.y + EYE_H, z: p.pos.z };

  // acquire nearest visible alive opponent
  let target = null, targetDist = Infinity;
  for (const q of players.values()) {
    if (q === p || q.dead || !isEnemy(p, q)) continue; // same lobby only; in Teams, opposing team only (friendly fire off)
    const dx = q.pos.x - p.pos.x, dy = (q.pos.y + 1.1) - eye.y, dz = q.pos.z - p.pos.z;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dist > 70 || dist >= targetDist) continue;
    const inv = dist > 0 ? 1 / dist : 0;
    const dir = { x: dx * inv, y: dy * inv, z: dz * inv };
    if (rayVsMap(MAPS_REG[p.mapKey].colliders, eye, dir, dist - 0.5) < dist - 0.5) continue; // wall in the way
    target = q; targetDist = dist;
  }

  let moveX = 0, moveZ = 0;
  if (target) {
    if (ai.targetId !== target.id) {
      ai.targetId = target.id;
      ai.acquireAt = simTime;
      ai.burstUntil = 0; ai.pauseUntil = 0;
      ai.nextErrAt = 0;
    }
    // aim with reaction-delayed tracking + aim error (refreshed periodically)
    if (simTime >= ai.nextErrAt) {
      ai.nextErrAt = simTime + 0.18 + Math.random() * 0.12;
      const w = WEAPONS[p.wpn];
      const errR = targetDist * (p.wpn === 'sniper' ? 0.005 : p.wpn === 'smg' ? 0.014 : 0.010);
      const a = Math.random() * Math.PI * 2, rr = Math.sqrt(Math.random()) * errR;
      ai.errX = Math.cos(a) * rr; ai.errZ = Math.sin(a) * rr;
      ai.errY = (Math.random() * 2 - 1) * errR * 0.5;
    }
    const lead = 0.12; // s of target-velocity lead, partially covering reaction lag
    const ax = target.pos.x + target.vel.x * lead + ai.errX;
    const ay = target.pos.y + 1.1 + ai.errY;
    const az = target.pos.z + target.vel.z * lead + ai.errZ;
    const dx = ax - eye.x, dy = ay - eye.y, dz = az - eye.z;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    inp.yaw = Math.atan2(-dx, -dz);
    inp.pitch = Math.asin(clamp(dy / len, -1, 1));

    // movement: close in, back off, or strafe in the sweet spot
    const tx = target.pos.x - p.pos.x, tz = target.pos.z - p.pos.z;
    const td = Math.sqrt(tx * tx + tz * tz) || 1;
    const ux = tx / td, uz = tz / td;
    if (simTime >= ai.strafeUntil) {
      ai.strafeUntil = simTime + 0.8 + Math.random() * 1.2;
      ai.strafeDir = Math.random() < 0.5 ? -1 : 1;
    }
    if (targetDist > 16) { moveX = ux; moveZ = uz; }
    else if (targetDist < 6) { moveX = -ux; moveZ = -uz; }
    else { moveX = -uz * ai.strafeDir; moveZ = ux * ai.strafeDir; }

    // firing with reaction delay + burst/pause cadence
    const reacted = simTime - ai.acquireAt >= ai.reaction;
    if (reacted) {
      if (simTime >= ai.pauseUntil) {
        if (ai.burstUntil === 0) ai.burstUntil = simTime + 0.4 + Math.random() * 0.7;
        inp.fire = true;
        if (simTime >= ai.burstUntil) {
          ai.burstUntil = 0;
          ai.pauseUntil = simTime + 0.35 + Math.random() * 0.5;
          inp.fire = false;
        }
      }
    }
    inp.ads = targetDist > 10;
    if (Math.random() < 0.002) inp.jump = true;
  } else {
    ai.targetId = null;
    const wps = MAPS_REG[p.mapKey].waypoints;
    // Domination: contest the nearest zone not owned by this team.
    // Hardpoint: contest the ACTIVE zone only. Both retarget every
    // 3-5s (and immediately when the hardpoint active zone rotates).
    // Other modes keep waypoint wandering.
    let zoneGoal = null;
    if (p.modeKey === 'domination' || p.modeKey === 'hardpoint') {
      const ds = p.modeKey === 'hardpoint' ? getHpLobby(p.mapKey, p.modeKey) : getDomLobby(p.mapKey, p.modeKey);
      if (ds && ds.winner < 0) {
        if (simTime >= ai.zoneRetargetAt || ai.zoneIdx < 0 || ai.zoneIdx >= ds.zones.length || (p.modeKey === 'hardpoint' && ai.zoneIdx !== ds.active)) {
          let best = -1, bestD = Infinity;
          if (p.modeKey === 'hardpoint') {
            best = ds.active;
          } else {
            ds.zones.forEach((z, zi) => {
              if (z.owner === p.team) return;
              const dd = Math.hypot(z.x - p.pos.x, z.z - p.pos.z);
              if (dd < bestD) { bestD = dd; best = zi; }
            });
          }
          ai.zoneIdx = best;
          ai.zoneRetargetAt = simTime + 3 + Math.random() * 2;
          if (best >= 0) {
            const z = ds.zones[best];
            let wi = 0, wd = Infinity;
            MAPS_REG[p.mapKey].waypoints.forEach((w, idx) => { const dd = Math.hypot(w.x - z.x, w.z - z.z); if (dd < wd) { wd = dd; wi = idx; } });
            ai.wpIdx = wi;
          }
        }
        if (ai.zoneIdx >= 0) {
          const z = ds.zones[ai.zoneIdx];
          if (p.modeKey === 'hardpoint') zoneGoal = z;
          else if (z.owner === p.team) ai.zoneIdx = -1; else zoneGoal = z;
        }
      }
    }
    // Capture the Flag (ctf only): run the flag home when carrying the
    // enemy flag, hunt the carrier when our flag is taken, escort a
    // teammate carrier home, otherwise go pick the enemy flag up.
    // botThink runs every tick, so becoming a carrier retargets at once;
    // the flag-state checks below re-evaluate every think as well.
    let ctfGoal = null;
    if (p.modeKey === 'ctf') {
      const cs = getCtfLobby(p.mapKey, p.modeKey);
      if (cs && cs.winner < 0 && (p.team === 0 || p.team === 1)) {
        const ownBase = p.team === 1 ? cs.bases.blue : cs.bases.red;
        const myFlag = cs.flags[p.team];
        const enemyFlag = cs.flags[p.team === 1 ? 0 : 1];
        if (enemyFlag.state === 'carried' && enemyFlag.carrierId === p.id) {
          ctfGoal = ownBase;
        } else if (myFlag.state === 'carried') {
          const carrier = players.get(myFlag.carrierId);
          if (carrier) ctfGoal = carrier.pos;
        }
        if (!ctfGoal) {
          if (enemyFlag.state === 'carried') ctfGoal = ownBase; // teammate carries it: escort home
          else ctfGoal = enemyFlag; // home/dropped at enemy base/drop pos: go pick up
        }
      }
    }
    if (ctfGoal) {
      const dx = ctfGoal.x - p.pos.x, dz = ctfGoal.z - p.pos.z;
      const dist = Math.hypot(dx, dz);
      if (dist >= 2.5) { inp.yaw = Math.atan2(-dx, -dz); inp.pitch = 0; moveX = dx / dist; moveZ = dz / dist; }
      else if (dist > 0.01) { inp.yaw = Math.atan2(-dx, -dz); inp.pitch = 0; }
    } else if (zoneGoal) {
      const dx = zoneGoal.x - p.pos.x, dz = zoneGoal.z - p.pos.z;
      const dist = Math.hypot(dx, dz);
      if (dist >= 2.5) { inp.yaw = Math.atan2(-dx, -dz); inp.pitch = 0; moveX = dx / dist; moveZ = dz / dist; }
      else if (dist > 0.01) { inp.yaw = Math.atan2(-dx, -dz); inp.pitch = 0; }
    } else {
      const wp = wps[ai.wpIdx % wps.length];
      const dx = wp.x - p.pos.x, dz = wp.z - p.pos.z;
      const dist = Math.sqrt(dx * dx + dz * dz);
      if (dist < 2.5) {
        ai.wpIdx = (ai.wpIdx + 1) % wps.length;
      } else {
        inp.yaw = Math.atan2(-dx, -dz);
        inp.pitch = 0;
        moveX = dx / dist; moveZ = dz / dist;
      }
    }
    // stuck detection: skip waypoint + hop
    ai.stuckTimer += STEP;
    if (ai.stuckTimer >= 1.5) {
      const moved = Math.hypot(p.pos.x - ai.stuckX, p.pos.z - ai.stuckZ);
      ai.stuckX = p.pos.x; ai.stuckZ = p.pos.z; ai.stuckTimer = 0;
      if (moved < 0.6) {
        ai.wpIdx = (ai.wpIdx + 1) % wps.length;
        ai.zoneRetargetAt = 0;
        inp.jump = true;
      }
    }
  }

  // world-space desired move -> yaw-local mx/mz
  const fwdX = -Math.sin(inp.yaw), fwdZ = -Math.cos(inp.yaw);
  const rgtX = Math.cos(inp.yaw), rgtZ = -Math.sin(inp.yaw);
  inp.mz = moveX * fwdX + moveZ * fwdZ;
  inp.mx = moveX * rgtX + moveZ * rgtZ;
  const ml = Math.hypot(inp.mx, inp.mz);
  if (ml > 1) { inp.mx /= ml; inp.mz /= ml; }
  return inp;
}

// ---------- movement (authoritative, shared by humans and bots) ----------
function accelerate(p, wishX, wishZ, wishSpeed, accel, dt) {
  const cur = p.vel.x * wishX + p.vel.z * wishZ;
  const add = wishSpeed - cur;
  if (add <= 0) return;
  const amount = Math.min(accel * wishSpeed * dt, add);
  p.vel.x += amount * wishX;
  p.vel.z += amount * wishZ;
}

function moveAxis(p, axis, delta) {
  if (delta === 0) return;
  const BOXES = MAPS_REG[p.mapKey || 'factory9'].colliders;
  p.pos[axis] += delta;
  if (axis === 'x') {
    if (delta > 0) {
      let m = Infinity;
      for (const b of BOXES) if (overlaps(p, b)) m = Math.min(m, b.minX);
      if (m !== Infinity) { p.pos.x = m - PLAYER_R; p.vel.x = 0; }
    } else {
      let m = -Infinity;
      for (const b of BOXES) if (overlaps(p, b)) m = Math.max(m, b.maxX);
      if (m !== -Infinity) { p.pos.x = m + PLAYER_R; p.vel.x = 0; }
    }
  } else if (axis === 'z') {
    if (delta > 0) {
      let m = Infinity;
      for (const b of BOXES) if (overlaps(p, b)) m = Math.min(m, b.minZ);
      if (m !== Infinity) { p.pos.z = m - PLAYER_R; p.vel.z = 0; }
    } else {
      let m = -Infinity;
      for (const b of BOXES) if (overlaps(p, b)) m = Math.max(m, b.maxZ);
      if (m !== -Infinity) { p.pos.z = m + PLAYER_R; p.vel.z = 0; }
    }
  } else { // y
    if (delta < 0) {
      let top = -Infinity;
      for (const b of BOXES) if (overlaps(p, b)) top = Math.max(top, b.maxY);
      if (top !== -Infinity) { p.pos.y = top; p.vel.y = 0; p.grounded = true; }
    } else if (delta > 0) {
      let ceil = Infinity;
      for (const b of BOXES) if (overlaps(p, b)) ceil = Math.min(ceil, b.minY);
      if (ceil !== Infinity) { p.pos.y = ceil - PLAYER_H; p.vel.y = 0; }
    }
  }
}

function stepPlayer(p, dt) {
  const inp = p.input;
  p.yaw = isNum(inp.yaw) ? inp.yaw : p.yaw;
  p.pitch = clamp(isNum(inp.pitch) ? inp.pitch : p.pitch, -1.45, 1.45);
  const wasGrounded = p.grounded;

  // weapon switch (validated ids only). Gun Game: the server-side
  // ladder stage is the sole authority and client/bot input wpn is
  // ignored here (and only here -- every other mode is shipped).
  if ((p.modeKey || 'ffa') === 'gungame') {
    applyGunWeapon(p);
  } else {
    const w = normalizeWpn(inp.wpn, p.wpn);
    if (w !== p.wpn) { p.wpn = w; p.nextFireAt = Math.max(p.nextFireAt, simTime + 0.15); }
  }
  p.crouch = !!inp.crouch;
  p.ads = !!inp.ads;

  // wish direction from yaw-local input (mx strafe right, mz forward)
  let wishX = (-Math.sin(p.yaw)) * inp.mz + Math.cos(p.yaw) * inp.mx;
  let wishZ = (-Math.cos(p.yaw)) * inp.mz + (-Math.sin(p.yaw)) * inp.mx;
  const wl = Math.hypot(wishX, wishZ);
  if (wl > 1e-9) { wishX /= wl; wishZ /= wl; } else { wishX = 0; wishZ = 0; }
  const hasWish = wl > 1e-9;

  // slide burst: crouch pressed (edge, or slide input) at speed > 5
  const hSpeed = Math.hypot(p.vel.x, p.vel.z);
  const crouchEdge = (p.crouch && !p.prevCrouch) || (!!inp.slide && !p.prevSlide);
  if (crouchEdge && wasGrounded && hSpeed > SLIDE_MIN_SPEED) {
    p.vel.x *= SLIDE_MULT;
    p.vel.z *= SLIDE_MULT;
    p.slideTimer = SLIDE_TIME;
  }
  if (p.slideTimer > 0) p.slideTimer -= dt;
  p.sliding = p.crouch && p.slideTimer > 0 && wasGrounded;

  // bhop: jumping on ground contact skips friction entirely, preserving speed
  let jumping = false;
  if (wasGrounded && inp.jump) jumping = true;

  if (wasGrounded && !jumping) {
    // ground friction: exponential decay (slower while the slide burst decays)
    const coeff = p.sliding ? 1.2 : GROUND_FRICTION;
    const f = Math.exp(-coeff * dt);
    p.vel.x *= f; p.vel.z *= f;
  }

  if (hasWish) {
    if (wasGrounded && !jumping) accelerate(p, wishX, wishZ, WALK_SPEED, GROUND_ACCEL, dt);
    else accelerate(p, wishX, wishZ, WALK_SPEED, AIR_ACCEL, dt);
  }

  // gravity, then the jump impulse overrides it this tick
  p.vel.y += GRAVITY * dt;
  if (jumping) p.vel.y = JUMP_VEL;

  p.grounded = false;
  moveAxis(p, 'x', p.vel.x * dt);
  moveAxis(p, 'z', p.vel.z * dt);
  moveAxis(p, 'y', p.vel.y * dt);

  // perimeter clamp: a player never leaves the playable bounds of
  // their map (bounds inset by the player radius). This is a backstop
  // behind the perimeter wall collision, so even a tunneling step at
  // bhop speed cannot end up outside the arena.
  const bnd = MAPS_REG[p.mapKey || 'factory9'].bounds;
  if (bnd) {
    if (p.pos.x < bnd.minX + PLAYER_R) { p.pos.x = bnd.minX + PLAYER_R; if (p.vel.x < 0) p.vel.x = 0; }
    if (p.pos.x > bnd.maxX - PLAYER_R) { p.pos.x = bnd.maxX - PLAYER_R; if (p.vel.x > 0) p.vel.x = 0; }
    if (p.pos.z < bnd.minZ + PLAYER_R) { p.pos.z = bnd.minZ + PLAYER_R; if (p.vel.z < 0) p.vel.z = 0; }
    if (p.pos.z > bnd.maxZ - PLAYER_R) { p.pos.z = bnd.maxZ - PLAYER_R; if (p.vel.z > 0) p.vel.z = 0; }
  }

  p.prevCrouch = p.crouch;
  p.prevSlide = !!inp.slide;
}

// ---------- hitscan with lag compensation ----------
function historyPos(p, t, out) {
  const h = p.history;
  if (!h.length) { out.x = p.pos.x; out.y = p.pos.y; out.z = p.pos.z; return out; }
  if (t <= h[0].t) { out.x = h[0].x; out.y = h[0].y; out.z = h[0].z; return out; }
  const last = h[h.length - 1];
  if (t >= last.t) { out.x = last.x; out.y = last.y; out.z = last.z; return out; }
  for (let i = 1; i < h.length; i++) {
    if (h[i].t >= t) {
      const a = h[i - 1], b = h[i];
      const span = b.t - a.t;
      const f = span > 0 ? (t - a.t) / span : 0;
      out.x = a.x + (b.x - a.x) * f;
      out.y = a.y + (b.y - a.y) * f;
      out.z = a.z + (b.z - a.z) * f;
      return out;
    }
  }
  out.x = last.x; out.y = last.y; out.z = last.z;
  return out;
}

// Slab ray vs one AABB; returns entry t (>=0) or Infinity.
function rayVsAABB(o, d, minX, minY, minZ, maxX, maxY, maxZ) {
  let tmin = 0, tmax = Infinity;
  if (Math.abs(d.x) < 1e-12) { if (o.x < minX || o.x > maxX) return Infinity; }
  else {
    let t1 = (minX - o.x) / d.x, t2 = (maxX - o.x) / d.x;
    if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
    tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
    if (tmax < tmin) return Infinity;
  }
  if (Math.abs(d.y) < 1e-12) { if (o.y < minY || o.y > maxY) return Infinity; }
  else {
    let t1 = (minY - o.y) / d.y, t2 = (maxY - o.y) / d.y;
    if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
    tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
    if (tmax < tmin) return Infinity;
  }
  if (Math.abs(d.z) < 1e-12) { if (o.z < minZ || o.z > maxZ) return Infinity; }
  else {
    let t1 = (minZ - o.z) / d.z, t2 = (maxZ - o.z) / d.z;
    if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
    tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
    if (tmax < tmin) return Infinity;
  }
  return tmin;
}

const _hp = { x: 0, y: 0, z: 0 };
function shoot(p) {
  const w = WEAPONS[p.wpn] || WEAPONS.rifle;
  const origin = { x: p.pos.x, y: p.pos.y + EYE_H, z: p.pos.z };
  const cp = Math.cos(p.pitch);
  let dir = { x: -Math.sin(p.yaw) * cp, y: Math.sin(p.pitch), z: -Math.cos(p.yaw) * cp };

  // spread: weapon base, grows with movement/air, shrinks when ADS
  const hSpeed = Math.hypot(p.vel.x, p.vel.z);
  let spread = w.spread * (1 + hSpeed * 0.06 + (p.grounded ? 0 : 0.5));
  if (p.ads) spread *= 0.35;
  if (spread > 0) {
    const up = Math.abs(dir.y) > 0.99 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 };
    // right = normalize(cross(dir, up)); tangent = cross(right, dir)
    let rx = dir.y * up.z - dir.z * up.y;
    let ry = dir.z * up.x - dir.x * up.z;
    let rz = dir.x * up.y - dir.y * up.x;
    const rl = Math.hypot(rx, ry, rz) || 1; rx /= rl; ry /= rl; rz /= rl;
    const tx = ry * dir.z - rz * dir.y, ty = rz * dir.x - rx * dir.z, tz = rx * dir.y - ry * dir.x;
    const gx = (Math.random() * 2 - 1) * spread;
    const gy = (Math.random() * 2 - 1) * spread;
    dir = { x: dir.x + rx * gx + tx * gy, y: dir.y + ry * gx + ty * gy, z: dir.z + rz * gx + tz * gy };
    const dl = Math.hypot(dir.x, dir.y, dir.z) || 1;
    dir.x /= dl; dir.y /= dl; dir.z /= dl;
  }

  // lag compensation: rewind targets by rtt/2 within the stored 1s history
  const rewind = clamp((p.rttMs / 2) / 1000, 0, HISTORY_SECS);
  const atTime = simTime - rewind;
  const pellets = w.pellets || 1;
  for (let pellet = 0; pellet < pellets; pellet++) {
  // per-pellet wall distance (later pellets re-roll dir below)
  const wallT = rayVsMap(MAPS_REG[p.mapKey || 'factory9'].colliders, origin, dir, MAX_RANGE);
  if (pellets > 1 && pellet > 0) {
    // re-roll spread for subsequent shotgun pellets
    const up2 = Math.abs(dir.y) > 0.99 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 };
    let rx2 = dir.y * up2.z - dir.z * up2.y; let ry2 = dir.z * up2.x - dir.x * up2.z; let rz2 = dir.x * up2.y - dir.y * up2.x;
    const rl2 = Math.hypot(rx2, ry2, rz2) || 1; rx2 /= rl2; ry2 /= rl2; rz2 /= rl2;
    const tx2 = ry2 * dir.z - rz2 * dir.y, ty2 = rz2 * dir.x - rx2 * dir.z, tz2 = rx2 * dir.y - ry2 * dir.x;
    const gx2 = (Math.random() * 2 - 1) * spread, gy2 = (Math.random() * 2 - 1) * spread;
    dir = { x: dir.x + rx2 * gx2 + tx2 * gy2, y: dir.y + ry2 * gx2 + ty2 * gy2, z: dir.z + rz2 * gx2 + tz2 * gy2 };
    const dl2 = Math.hypot(dir.x, dir.y, dir.z) || 1; dir.x /= dl2; dir.y /= dl2; dir.z /= dl2;
  }
  let bestP = null, bestT = wallT, bestHead = false;
  for (const q of players.values()) {
    if (q === p || q.dead || !isEnemy(p, q)) continue; // same lobby only; in Teams, opposing team only (friendly fire off)
    historyPos(q, atTime, _hp);
    const t = rayVsAABB(origin, dir,
      _hp.x - PLAYER_R, _hp.y, _hp.z - PLAYER_R,
      _hp.x + PLAYER_R, _hp.y + PLAYER_H, _hp.z + PLAYER_R);
    if (t < bestT) {
      bestT = t; bestP = q;
      const hitY = origin.y + dir.y * t;
      bestHead = hitY >= _hp.y + PLAYER_H - HEAD_TOP; // top 0.3 of AABB
    }
  }
  if (!bestP) continue;

  const dmg = Math.round(w.dmg * (bestHead ? 2 : 1));
  bestP.hp -= dmg;
  bestP.lastAttackerId = p.id;
  pendingEvents.push({ k: 'hit', by: p.id, target: bestP.id, dmg, head: bestHead });
  if (bestP.hp <= 0) {
    bestP.hp = 0;
    bestP.dead = true;
    bestP.vel.x = 0; bestP.vel.y = 0; bestP.vel.z = 0;
    bestP.input.fire = false;
    bestP.respawnAt = simTime + RESPAWN_DELAY;
    pendingEvents.push({ k: 'kill', by: p.id, target: bestP.id, wpn: (p.wpn in WPN_TO_NUM ? WPN_TO_NUM[p.wpn] : 0), head: bestHead });
    // Gun Game progression: INSIDE the hp<=0 alive-flip guard above,
    // so it fires exactly once per death (never per hit / per pellet;
    // remaining shotgun pellets break out below once dead).
    if ((p.modeKey || 'ffa') === 'gungame') {
      const gl = getGunLobby(p.mapKey, p.modeKey);
      if (gl && gl.winner < 0) { // frozen after the win: no advance/demote
        const killer = p, victim = bestP;
        const selfKill = !killer || killer === victim; // no shipped self/world damage path exists; defensive demote-only
        if (!selfKill && (killer.gunStage || 0) >= GUN_WIN_STAGE) {
          gl.winner = killer.id;
          pendingEvents.push({ k: 'gun_win', winner: killer.id, by: killer.id, target: victim.id, stage: killer.gunStage || 0, wpn: GUN_LADDER[clamp(killer.gunStage || 0, 0, GUN_LADDER.length - 1)], mapKey: killer.mapKey, modeKey: 'gungame' });
        } else if (!selfKill) {
          const ns = Math.min((killer.gunStage || 0) + 1, GUN_LADDER.length - 1);
          killer.gunStage = ns;
          const kw = applyGunWeapon(killer);
          pendingEvents.push({ k: 'gun_advance', by: killer.id, target: victim.id, stage: ns, wpn: WPN_TO_NUM[kw], mapKey: killer.mapKey, modeKey: 'gungame' });
        }
        // Victim demote: exactly once per death, before any respawn.
        const vs = Math.max(0, (victim.gunStage || 0) - 1);
        victim.gunStage = vs;
        const vw = applyGunWeapon(victim);
        pendingEvents.push({ k: 'gun_demote', id: victim.id, by: selfKill ? null : killer.id, target: victim.id, stage: vs, wpn: WPN_TO_NUM[vw], mapKey: victim.mapKey, modeKey: 'gungame' });
      }
    }
  }
  if (bestP && bestP.dead) break; // target down: remaining pellets held
  } // pellet loop
}

function stepShooting(p) {
  const inp = p.input;
  const fire = !!inp.fire;
  const w = WEAPONS[p.wpn] || WEAPONS.rifle;
  const edge = fire && !p.prevFire;
  if (fire && simTime >= p.nextFireAt && (w.auto || edge)) {
    shoot(p);
    p.nextFireAt = simTime + 1 / w.rof;
  }
  p.prevFire = fire;
}

// ---------- fixed-step simulation ----------
function step() {
  tickCount++;
  simTime += STEP;

  pruneBots();
  ensureBots();

  for (const p of players.values()) {
    if (p.dead) {
      if (simTime >= p.respawnAt) {
        spawnPlayer(p);
        pendingEvents.push({ k: 'respawn', id: p.id });
      }
    } else {
      if (p.isBot) p.input = botThink(p);
      stepPlayer(p, STEP);
      stepShooting(p);
    }
    // record position history (1s window) for lag compensation
    const h = p.history || (p.history = []);
    const last = h[h.length - 1];
    if (!last || Math.abs(last.t - simTime) > 1e-9) {
      h.push({ t: simTime, x: p.pos.x, y: p.pos.y, z: p.pos.z });
    }
    while (h.length > 1 && h[0].t < simTime - HISTORY_SECS - 0.2) h.shift();
  }

  stepDomination(STEP);
  stepHardpoint(STEP);
  stepCtf(STEP);
  pruneGunLobbies();

  if (simTime >= nextBroadcastAt) {
    broadcastState();
    while (nextBroadcastAt <= simTime) nextBroadcastAt += 1 / BROADCAST_HZ;
  }
}

// ---------- state broadcast (backpressure-safe) ----------
function playerRow(p) {
  return {
    id: p.id, name: p.name,
    x: r3(p.pos.x), y: r3(p.pos.y), z: r3(p.pos.z),
    yaw: r3(p.yaw), pitch: r3(p.pitch),
    hp: Math.max(0, Math.round(p.hp)),
    wpn: (p.wpn in WPN_TO_NUM ? WPN_TO_NUM[p.wpn] : 0),
    dead: !!p.dead,
    ads: !!p.ads,
    crouch: !!p.crouch,
    team: (p.modeKey === 'teams' || p.modeKey === 'domination' || p.modeKey === 'hardpoint' || p.modeKey === 'ctf') ? (p.team === 1 ? 1 : 0) : -1,
  };
}

// Per-connection state: each conn only ever receives rows/events for
// its own lobby (map + mode), so no cross-map/mode ghosts or killfeed leak.
// Event lobby = subject player's current lobby (spawn/respawn: ev.id;
// hit/kill: shooter ev.by); events whose actor is already gone drop.
function eventLobbyKey(ev) {
  if (ev && ev.mapKey && ev.modeKey) return lobbyKey(ev.mapKey, ev.modeKey);
  const id = ev.k === 'hit' || ev.k === 'kill' ? ev.by : ev.id;
  const pp = players.get(id);
  return pp ? lobbyKey(pp.mapKey, pp.modeKey) : null;
}
function broadcastState() {
  const rowsByLobby = {};
  for (const p of players.values()) {
    const k = lobbyKey(p.mapKey, p.modeKey);
    (rowsByLobby[k] || (rowsByLobby[k] = [])).push(playerRow(p));
  }
  const evs = pendingEvents;
  pendingEvents = [];
  const msgByLobby = {};
  for (const conn of conns) {
    if (!conn.joined || conn.cleaned) continue;
    const k = lobbyKey(conn.mapKey, conn.modeKey);
    if (!msgByLobby[k]) {
      msgByLobby[k] = JSON.stringify({ t: 'state', tick: tickCount, players: rowsByLobby[k] || [], dom: conn.modeKey === 'domination' ? domPayload(conn.mapKey, conn.modeKey) : null, hp: conn.modeKey === 'hardpoint' ? hpPayload(conn.mapKey, conn.modeKey) : null, ctf: conn.modeKey === 'ctf' ? ctfPayload(conn.mapKey, conn.modeKey) : null, gun: conn.modeKey === 'gungame' ? gunPayload(conn.mapKey, conn.modeKey) : null, events: evs.filter((ev) => eventLobbyKey(ev) === k) });
    }
    sendText(conn, msgByLobby[k]);
  }
}

// ---------- WebSocket RFC 6455 (hand-rolled) ----------
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(payload, opcode) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode; header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode; header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendFrame(conn, opcode, payload) {
  if (conn.cleaned || !conn.socket || conn.socket.destroyed || !conn.socket.writable) return false;
  // backpressure guard: never queue unbounded state frames behind a slow reader
  if (conn.socket.writableLength > 1024 * 1024) return false;
  try {
    conn.socket.write(encodeFrame(payload, opcode));
    return true;
  } catch (_) {
    cleanupConn(conn);
    return false;
  }
}

function sendText(conn, text) {
  return sendFrame(conn, 0x1, Buffer.from(text, 'utf8'));
}

function cleanupConn(conn) {
  if (conn.cleaned) return;
  conn.cleaned = true;
  conns.delete(conn);
  try { if (conn.socket && !conn.socket.destroyed) conn.socket.destroy(); } catch (_) {}
  if (conn.playerId != null) {
    const p = players.get(conn.playerId);
    if (p && !p.isBot) {
      players.delete(p.id);
      pruneBots(); ensureBots(); // prune orphaned bots, then refill live maps
    }
    conn.playerId = null;
  }
}

function feedFrames(conn, chunk) {
  conn.buffer = conn.buffer.length ? Buffer.concat([conn.buffer, chunk]) : chunk;
  for (;;) {
    const buf = conn.buffer;
    if (buf.length < 2) return;
    const b0 = buf[0], b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let off = 2;
    if (len === 126) {
      if (buf.length < off + 2) return;
      len = buf.readUInt16BE(off); off += 2;
    } else if (len === 127) {
      if (buf.length < off + 8) return;
      const big = buf.readBigUInt64BE(off);
      if (big > BigInt(MAX_PAYLOAD)) { cleanupConn(conn); return; }
      len = Number(big); off += 8;
    }
    if (len > MAX_PAYLOAD) { cleanupConn(conn); return; }
    let maskKey = null;
    if (masked) {
      if (buf.length < off + 4) return;
      maskKey = buf.subarray(off, off + 4); off += 4;
    }
    if (buf.length < off + len) return;
    let payload = buf.subarray(off, off + len);
    conn.buffer = buf.subarray(off + len);
    if (masked) {
      const un = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) un[i] = payload[i] ^ maskKey[i & 3];
      payload = un;
    } else {
      payload = Buffer.from(payload);
    }
    if (!handleFrame(conn, fin, opcode, payload)) return; // conn closed
  }
}

function handleFrame(conn, fin, opcode, payload) {
  try {
    if (opcode === 0x8) { // close
      sendFrame(conn, 0x8, payload);
      cleanupConn(conn);
      return false;
    }
    if (opcode === 0x9) { sendFrame(conn, 0xA, payload); return true; } // ping -> pong
    if (opcode === 0xA) { conn.lastPongAt = Date.now(); return true; }   // pong
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) { onMessage(conn, payload); return !conn.cleaned; }
      conn.frags = [payload]; conn.fragOpcode = opcode;
      return true;
    }
    if (opcode === 0x0) {
      if (!conn.frags) return true; // stray continuation: ignore
      conn.frags.push(payload);
      if (fin) {
        const full = Buffer.concat(conn.frags);
        conn.frags = null; conn.fragOpcode = 0;
        onMessage(conn, full);
      }
      return !conn.cleaned;
    }
    return true; // unknown opcode: ignore, stay robust
  } catch (_) {
    return true; // a bad frame must never take the server down
  }
}

function onMessage(conn, payload) {
  let msg;
  try { msg = JSON.parse(payload.toString('utf8')); } catch (_) { return; }
  if (!msg || typeof msg !== 'object') return;

  if (msg.t === 'ping') {
    // best-effort RTT estimate for lag compensation when ts is epoch-ms
    if (isNum(msg.ts) && msg.ts > 1e12) {
      const oneWay = Date.now() - msg.ts;
      if (oneWay >= 0 && oneWay < 1000) {
        const p = conn.playerId != null ? players.get(conn.playerId) : null;
        if (p) p.rttMs = clamp(p.rttMs * 0.7 + (oneWay * 2) * 0.3, 0, 500);
      }
    }
    sendText(conn, JSON.stringify({ t: 'pong', ts: msg.ts === undefined ? null : msg.ts }));
    return;
  }

  if (msg.t === 'join') {
    if (conn.joined) return;
    conn.joined = true;
    conn.mapKey = resolveMapKey(msg.map);
    conn.modeKey = resolveModeKey(msg.mode);
    const humans = [...players.values()].filter(p => !p.isBot).length;
    if (humans >= MAX_PLAYERS) {
      conn.spectator = true; // spectators still receive their lobby's state broadcasts
      sendText(conn, JSON.stringify({ t: 'welcome', id: 0, map: MAPS_REG[conn.mapKey].welcome }));
      return;
    }
    // humans displace a bot on their own lobby so that lobby stays filled
    // to BOT_TARGET; other lobbies' bots are untouched
    let onLobby = 0;
    for (const p of players.values()) if (p.mapKey === conn.mapKey && (p.modeKey || 'ffa') === conn.modeKey) onLobby++;
    if (onLobby >= BOT_TARGET) {
      let victim = null;
      for (const p of players.values()) if (p.isBot && p.mapKey === conn.mapKey && (p.modeKey || 'ffa') === conn.modeKey && (!victim || p.id > victim.id)) victim = p;
      if (victim) players.delete(victim.id);
    }
    let name = typeof msg.name === 'string' ? msg.name.trim().slice(0, 24) : '';
    if (!name) name = 'Player';
    const p = makePlayer(name, false, conn.mapKey, conn.modeKey);
    p.sock = conn;
    conn.playerId = p.id;
    pendingEvents.push({ k: 'spawn', id: p.id });
    sendText(conn, JSON.stringify({ t: 'welcome', id: p.id, map: MAPS_REG[p.mapKey].welcome }));
    return;
  }

  if (msg.t === 'input') {
    if (conn.playerId == null) return;
    const p = players.get(conn.playerId);
    if (!p || p.isBot) return;
    // Inputs-only authority: read ONLY input fields. Any client-sent
    // x/y/z/vx/vy/vz/hp/etc. are ignored by construction.
    const inp = p.input;
    if (isNum(msg.yaw)) inp.yaw = msg.yaw;
    if (isNum(msg.pitch)) inp.pitch = clamp(msg.pitch, -1.45, 1.45);
    inp.mx = isNum(msg.mx) ? clamp(msg.mx, -1, 1) : 0;
    inp.mz = isNum(msg.mz) ? clamp(msg.mz, -1, 1) : 0;
    const ml = Math.hypot(inp.mx, inp.mz);
    if (ml > 1) { inp.mx /= ml; inp.mz /= ml; }
    inp.jump = msg.jump === true;
    inp.crouch = msg.crouch === true;
    inp.slide = msg.slide === true;
    inp.fire = msg.fire === true;
    inp.ads = msg.ads === true;
    inp.wpn = normalizeWpn(msg.wpn, p.wpn);
  }
  // unknown message types: ignore
}

// ---------- HTTP server: /health only, everything else is the WS upgrade ----------
const server = http.createServer((req, res) => {
  let pathname = '/';
  try { pathname = new URL(req.url || '/', 'http://localhost').pathname; } catch (_) {}
  if (pathname === '/health' && req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
    res.end();
    return;
  }
  if (pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
    const body = JSON.stringify({ ok: true, players: players.size });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'not found' }));
});

server.on('upgrade', (req, socket, head) => {
  try {
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (!key || upgrade !== 'websocket') { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    const conn = {
      socket, buffer: Buffer.alloc(0), frags: null, fragOpcode: 0,
      joined: false, spectator: false, playerId: null, mapKey: 'factory9', modeKey: 'ffa',
      cleaned: false, lastPongAt: Date.now(),
    };
    conns.add(conn);
    socket.on('data', chunk => { try { feedFrames(conn, chunk); } catch (_) { cleanupConn(conn); } });
    socket.on('error', () => cleanupConn(conn));
    socket.on('close', () => cleanupConn(conn));
    socket.on('end', () => cleanupConn(conn));
    if (head && head.length) { try { feedFrames(conn, head); } catch (_) { cleanupConn(conn); } }
  } catch (_) {
    try { socket.destroy(); } catch (_) {}
  }
});

server.on('clientError', (err, socket) => { try { socket.destroy(); } catch (_) {} });

// ---------- main loop: fixed-step accumulator ----------
ensureBots();
let lastReal = Date.now();
let accMs = 0;
const loopTimer = setInterval(() => {
  const now = Date.now();
  accMs += Math.min(now - lastReal, 250);
  lastReal = now;
  const stepMs = 1000 / TICK_HZ;
  let guard = 0;
  while (accMs >= stepMs && guard++ < 8) {
    try { step(); } catch (e) { console.error('tick error:', e && e.message); }
    accMs -= stepMs;
  }
  if (guard >= 8) accMs = 0; // drop backlog rather than spiral
}, 10);

// occasional protocol-level ping so dead sockets surface and get cleaned up
const pingTimer = setInterval(() => {
  for (const conn of [...conns]) {
    if (conn.cleaned) continue;
    if (Date.now() - conn.lastPongAt > 60000 && conn.joined) { cleanupConn(conn); continue; }
    sendFrame(conn, 0x9, Buffer.alloc(0));
  }
}, 30000);
if (pingTimer.unref) pingTimer.unref();

// ---------- graceful shutdown ----------
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('klunker-server shutting down (' + signal + ')');
  clearInterval(loopTimer);
  clearInterval(pingTimer);
  for (const conn of [...conns]) {
    try { sendFrame(conn, 0x8, Buffer.alloc(0)); } catch (_) {}
    try { conn.socket.end(); } catch (_) {}
  }
  let done = false;
  const finish = () => { if (!done) { done = true; process.exit(0); } };
  try { server.close(finish); } catch (_) { finish(); }
  setTimeout(finish, 2000).unref();
  // sockets that ignore FIN get destroyed shortly after
  setTimeout(() => { for (const conn of [...conns]) { try { conn.socket.destroy(); } catch (_) {} } }, 250).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', e => { console.error('uncaughtException:', e && e.message); });
process.on('unhandledRejection', e => { console.error('unhandledRejection:', e && e && e.message ? e.message : e); });

server.listen(PORT, () => {
  console.log(`klunker-server listening on port ${PORT} maps=${MAP_KEYS.map(k => MAPS_REG[k].name + ':' + MAPS_REG[k].boxes.length).join(',')} players=${players.size}`);
});
