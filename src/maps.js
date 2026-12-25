// Six box-layout maps built fresh from my own design. Boxes are authored
// as {x,z center, baseY(bottom), sx,sy,sz, tile, tint} and converted to the
// renderer's center-based boxes. Colliders are the same AABBs.

const T = { CONCRETE:0, DARK:1, METAL:2, HAZARD:3, BRICK:4, WOOD:5, SAND:6, GLASS:7, TRIM:8, GRASS:9, RUST:10, PANEL:11, CHECKER:12, ROOF:13, CAUTION:14, INTERIOR:15 };

function B(list, x, baseY, z, sx, sy, sz, tile, tint) {
  const b = { x, y: baseY + sy / 2, z, sx, sy, sz, tile, tint: tint || [1,1,1], baseY };
  list.push(b); return b;
}
function wall(list, x, z, len, h, dir, tile) { // dir 'x' runs along X
  if (dir === 'x') B(list, x, 0, z, len, h, 0.6, tile || T.CONCRETE);
  else B(list, x, 0, z, 0.6, h, len, tile || T.CONCRETE);
}
function crate(list, x, z, y0, s, tile) { const sz = (typeof y0 === 'number' && typeof s === 'number') ? s : 1.2; const by = (typeof y0 === 'number' && typeof s === 'number') ? y0 : 0; B(list, x, by, z, sz, sz, sz, tile || T.WOOD); }
function stack(list, x, z, n, s, tile) { for (let i = 0; i < n; i++) crate(list, x, z, i * s, s, tile); }
function stairs(list, x, z, dir, steps, tile) {
  // ascending toward +dir ('x+','x-','z+','z-'), each step 0.5 high, 1 deep, 3 wide
  for (let i = 0; i < steps; i++) {
    const h = (i + 1) * 0.5, off = i + 0.5;
    if (dir === 'x+') B(list, x + off, 0, z, 1, h, 3, tile || T.METAL);
    if (dir === 'x-') B(list, x - off, 0, z, 1, h, 3, tile || T.METAL);
    if (dir === 'z+') B(list, x, 0, z + off, 3, h, 1, tile || T.METAL);
    if (dir === 'z-') B(list, x, 0, z - off, 3, h, 1, tile || T.METAL);
  }
}
function tower(list, x, z, w, h, tile) {
  B(list, x, 0, z, w, h, w, tile || T.CONCRETE);
  B(list, x, h, z, w + 0.8, 0.5, w + 0.8, T.TRIM);
}
function ring(list, cx, cz, r, h, tile, gapEvery) {
  const seg = Math.max(8, Math.round((2 * Math.PI * r) / 4));
  for (let i = 0; i < seg; i++) {
    if (gapEvery && i % gapEvery === gapEvery - 1) continue;
    const a = (i / seg) * Math.PI * 2;
    const x = cx + Math.cos(a) * r, z = cz + Math.sin(a) * r;
    const horiz = Math.abs(Math.cos(a)) > Math.abs(Math.sin(a));
    if (horiz) B(list, x, 0, z, 4.4, h, 0.8, tile);
    else B(list, x, 0, z, 0.8, h, 4.4, tile);
  }
}

function factory() {
  const L = [];
  B(L, 0, -1, 0, 88, 1, 88, T.CONCRETE_DARK);                       // floor slab
  wall(L, 0, -42, 88, 6, 'x', T.METAL); wall(L, 0, 42, 88, 6, 'x', T.METAL);
  wall(L, -42, 0, 88, 6, 'z', T.METAL); wall(L, 42, 0, 88, 6, 'z', T.METAL);
  B(L, 0, 6, -42, 20, 0.6, 2, T.HAZARD); B(L, 0, 6, 42, 20, 0.6, 2, T.HAZARD);
  // main hall blocks with lanes between
  B(L, -18, 0, -18, 20, 5, 14, T.PANEL); B(L, -18, 5, -18, 21, 0.6, 15, T.TRIM);
  B(L, 18, 0, -18, 20, 5, 14, T.PANEL); B(L, 18, 5, -18, 21, 0.6, 15, T.TRIM);
  B(L, -18, 0, 18, 20, 5, 14, T.PANEL); B(L, -18, 5, 18, 21, 0.6, 15, T.TRIM);
  B(L, 18, 0, 18, 20, 5, 14, T.PANEL); B(L, 18, 5, 18, 21, 0.6, 15, T.TRIM);
  // central silo yard
  B(L, 0, 0, 0, 6, 7, 6, T.RUST); B(L, 0, 7, 0, 7, 0.6, 7, T.TRIM);
  crate(L, -6, -6); crate(L, -6, -6, 1.2); crate(L, 6, 6); crate(L, 6, -6, 1.2, 1.2);
  stack(L, -30, 2, 3, 1.2, T.WOOD); stack(L, 30, -2, 3, 1.2, T.METAL);
  stack(L, 2, -30, 2, 1.2, T.WOOD); stack(L, -2, 30, 4, 1.2, T.WOOD);
  // elevated catwalks + stairs (two levels, slide lanes beneath)
  B(L, -18, 4.5, -8, 3, 0.5, 20, T.METAL); stairs(L, -18, -18, 'z+', 9);
  B(L, 18, 4.5, 8, 3, 0.5, 20, T.METAL); stairs(L, 18, 18, 'z-', 9);
  B(L, 0, 4.5, -33, 26, 0.5, 3, T.METAL); stairs(L, -13, -33, 'x+', 9);
  B(L, 0, 4.5, 33, 26, 0.5, 3, T.METAL); stairs(L, 13, 33, 'x-', 9);
  // containers & clutter (cover at many heights)
  B(L, -30, 0, -30, 8, 3, 2.6, T.RUST); B(L, 30, 0, 30, 8, 3, 2.6, T.METAL);
  B(L, -30, 3, -30, 8, 3, 2.6, T.PANEL); B(L, 30, 0, -32, 2.6, 3, 8, T.RUST);
  B(L, -30, 0, 32, 2.6, 3, 8, T.PANEL);
  for (let i = 0; i < 10; i++) crate(L, -36 + (i % 5) * 6, (i < 5 ? -6 : 6) + ((i * 7) % 3), 0, 1.2, i % 2 ? T.WOOD : T.METAL);
  // crane legs mid
  B(L, -10, 0, 10, 1, 6, 1, T.HAZARD); B(L, 10, 0, 10, 1, 6, 1, T.HAZARD); B(L, 10, 0, -10, 1, 6, 1, T.HAZARD); B(L, -10, 0, -10, 1, 6, 1, T.HAZARD);
  B(L, 0, 6, 0, 22, 0.8, 1.2, T.HAZARD, [0.9, 0.9, 0.9]);
  return {
    name: 'Factory 9', boxes: L, bounds: { minX: -41, maxX: 41, minZ: -41, maxZ: 41 },
    sky: { top: [0.22,0.38,0.66], horizon: [0.72,0.78,0.84], ground: [0.36,0.34,0.3], fog: [0.68,0.73,0.79], fogNear: 45, fogFar: 150, sunDir: [0.55,0.75,0.35], sunColor: [1.1,1.02,0.88], radius: 62 },
    spawns: [[-36,-36],[36,-36],[-36,36],[36,36],[0,-36],[0,36],[-36,0],[36,0]].map(p => ({ x: p[0], y: 0, z: p[1], yaw: Math.atan2(p[0], p[1]) })),
    waypoints: [[0,-24],[0,24],[-24,0],[24,0],[0,0],[-24,-24],[24,24],[-24,24],[24,-24],[-12,-12],[12,12],[-12,12],[12,-12],[0,-36],[0,36],[-36,0],[36,0],[-30,-30],[30,-30],[-30,30],[30,30]].map(p => [p[0], 0, p[1]]),
  };
}

function courtyard() {
  const L = [];
  B(L, 0, -1, 0, 64, 1, 64, T.SAND);
  B(L, 0, -0.05, 0, 30, 0.1, 30, T.CHECKER);                        // plaza inlay
  wall(L, 0, -30, 64, 4.5, 'x', T.BRICK); wall(L, 0, 30, 64, 4.5, 'x', T.BRICK);
  wall(L, -30, 0, 64, 4.5, 'z', T.BRICK); wall(L, 30, 0, 64, 4.5, 'z', T.BRICK);
  B(L, 0, 4.5, -30, 64, 0.5, 1.4, T.TRIM); B(L, 0, 4.5, 30, 64, 0.5, 1.4, T.TRIM);
  B(L, -30, 4.5, 0, 1.4, 0.5, 64, T.TRIM); B(L, 30, 4.5, 0, 1.4, 0.5, 64, T.TRIM);
  // central fountain: basin + pillar + top (jumpable cover)
  B(L, 0, 0, 0, 8, 1, 8, T.CONCRETE); B(L, 0, 1, 0, 2, 2.4, 2, T.CONCRETE_DARK); B(L, 0, 3.4, 0, 3.4, 0.5, 3.4, T.TRIM);
  // corner towers with stairs, mid walls with arch gaps
  tower(L, -22, -22, 6, 5, T.BRICK); tower(L, 22, 22, 6, 5, T.BRICK);
  tower(L, 22, -22, 6, 5, T.BRICK); tower(L, -22, 22, 6, 5, T.BRICK);
  stairs(L, -18.5, -22, 'x-', 10, T.CONCRETE); stairs(L, 18.5, 22, 'x+', 10, T.CONCRETE);
  // north mid-wall built as two segments with a centre arch gap (below)
  B(L, -6.5, 0, -15, 7, 3, 0.6, T.BRICK); B(L, 6.5, 0, -15, 7, 3, 0.6, T.BRICK); B(L, 0, 2.2, -15, 6, 0.8, 0.6, T.TRACE || T.TRIM);
  B(L, -6.5, 0, 15, 7, 3, 0.6, T.BRICK); B(L, 6.5, 0, 15, 7, 3, 0.6, T.BRICK); B(L, 0, 2.2, 15, 6, 0.8, 0.6, T.TRIM);
  B(L, -15, 0, -6.5, 0.6, 3, 7, T.BRICK); B(L, -15, 0, 6.5, 0.6, 3, 7, T.BRICK); B(L, -15, 2.2, 0, 0.6, 0.8, 6, T.TRIM);
  B(L, 15, 0, -6.5, 0.6, 3, 7, T.BRICK); B(L, 15, 0, 6.5, 0.6, 3, 7, T.BRICK); B(L, 15, 2.2, 0, 0.6, 0.8, 6, T.TRIM);
  // planters, benches, crates, market stalls
  stack(L, -10, -10, 2, 1.4, T.WOOD); stack(L, 10, 10, 2, 1.4, T.WOOD);
  stack(L, 10, -10, 3, 1.2, T.WOOD); stack(L, -10, 10, 3, 1.2, T.WOOD);
  B(L, -24, 0, 0, 3, 1.1, 8, T.BRICK); B(L, 24, 0, 0, 3, 1.1, 8, T.BRICK);
  B(L, 0, 0, -24, 8, 1.1, 3, T.BRICK); B(L, 0, 0, 24, 8, 1.1, 3, T.BRICK);
  B(L, -6, 0, -24, 4, 0.5, 1.2, T.WOOD); B(L, 6, 0, 24, 4, 0.5, 1.2, T.WOOD);
  crate(L, -14, 14); crate(L, 14, -14); crate(L, 0, 8, 0, 1.2, T.WOOD); crate(L, 8, 0, 0, 1.2, T.METAL); crate(L, -8, 0, 0, 1.2, T.METAL); crate(L, 0, -8, 0, 1.2, T.WOOD);
  B(L, -20, 2.6, 12, 5, 0.3, 4, T.HAZARD, [1, 0.75, 0.55]); B(L, -20, 0, 12, 0.4, 2.6, 0.4, T.WOOD); B(L, -22, 0, 12, 0.4, 2.6, 0.4, T.WOOD);
  return {
    name: 'Courtyard', boxes: L, bounds: { minX: -29, maxX: 29, minZ: -29, maxZ: 29 },
    sky: { top: [0.3,0.5,0.82], horizon: [0.82,0.86,0.88], ground: [0.5,0.45,0.36], fog: [0.8,0.84,0.86], fogNear: 55, fogFar: 170, sunDir: [-0.45,0.8,-0.25], sunColor: [1.1,1.0,0.85], radius: 55 },
    spawns: [[-25,-25],[25,-25],[-25,25],[25,25],[0,-26],[0,26],[-26,0],[26,0]].map(p => ({ x: p[0], y: 0, z: p[1], yaw: Math.atan2(p[0], p[1]) })),
    waypoints: [[0,-8],[0,8],[-8,0],[8,0],[0,0],[-14,-14],[14,14],[-14,14],[14,-14],[-20,0],[20,0],[0,-20],[0,20],[-24,-24],[24,24],[-24,24],[24,-24]].map(p => [p[0], 0, p[1]]),
  };
}

function arena() {
  const L = [];
  B(L, 0, -1, 0, 56, 1, 56, T.CONCRETE);
  ring(L, 0, 0, 26, 4, T.PANEL, 6);
  ring(L, 0, 0, 18, 2.2, T.CONCRETE_DARK, 0);
  // central raised dais + throne block
  B(L, 0, 0, 0, 10, 1, 10, T.CHECKER); B(L, 0, 1, 0, 4, 1.5, 4, T.TRIM);
  stairs(L, -5, 0, 'x-', 2, T.CONCRETE); stairs(L, 5, 0, 'x+', 2, T.CONCRETE);
  stairs(L, 0, -5, 'z-', 2, T.CONCRETE); stairs(L, 0, 5, 'z+', 2, T.CONCRETE);
  // pillars quadrant
  [[-13,-13],[13,-13],[-13,13],[13,13]].forEach(p => { B(L, p[0], 0, p[1], 2.2, 5, 2.2, T.CONCRETE); B(L, p[0], 5, p[1], 3, 0.5, 3, T.TRIM); });
  // low cover blocks ring mid distances
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + 0.39;
    const x = Math.cos(a) * 14, z = Math.sin(a) * 14;
    B(L, x, 0, z, 3.4, 1.2, 1.2, T.METAL);
  }
  stack(L, -20, 0, 2, 1.4, T.WOOD); stack(L, 20, 0, 2, 1.4, T.WOOD);
  stack(L, 0, -20, 2, 1.4, crate ? T.WOOD : T.WOOD); stack(L, 0, 20, 2, 1.4, T.WOOD);
  crate(L, -7, -7, 0, 1.2, T.METAL); crate(L, 7, 7, 0, 1.2, T.METAL); crate(L, -7, 7, 0, 1.2, T.WOOD); crate(L, 7, -7, 0, 1.2, T.WOOD);
  // corner bunkers
  [[-22,-22],[22,-22],[-22,22],[22,22]].forEach(p => { B(L, p[0], 0, p[1], 4, 2.6, 4, T.DARK); B(L, p[0], 2.6, p[1], 4.6, 0.4, 4.6, T.TRIM); });
  return {
    name: 'The Pit', boxes: L, bounds: { minX: -25, maxX: 25, minZ: -25, maxZ: 25 },
    sky: { top: [0.16,0.24,0.45], horizon: [0.85,0.55,0.38], ground: [0.3,0.26,0.24], fog: [0.78,0.6,0.5], fogNear: 40, fogFar: 130, sunDir: [0.7,0.45,-0.4], sunColor: [1.15,0.85,0.6], radius: 50 },
    spawns: [[-22,-22],[22,-22],[-22,22],[22,22],[0,-22],[0,22],[-22,0],[22,0]].map(p => ({ x: p[0], y: 0, z: p[1], yaw: Math.atan2(p[0], p[1]) })),
    waypoints: [[0,-14],[0,14],[-14,0],[14,0],[0,0],[-10,-10],[10,10],[-10,10],[10,-10],[-20,-20],[20,20],[-20,20],[20,-20],[0,-22],[0,22],[-22,0],[22,0]].map(p => [p[0], 0, p[1]]),
  };
}

function fourcorners() {
  const L = [];
  B(L, 0, -1, 0, 72, 1, 72, T.CONCRETE_DARK);                        // floor slab
  wall(L, 0, -36, 72, 4.5, 'x', T.METAL); wall(L, 0, 36, 72, 4.5, 'x', T.METAL);
  wall(L, -36, 0, 72, 4.5, 'z', T.METAL); wall(L, 36, 0, 72, 4.5, 'z', T.METAL);
  B(L, 0, 4.5, -36, 72, 0.5, 1.4, T.TRIM); B(L, 0, 4.5, 36, 72, 0.5, 1.4, T.TRIM);
  B(L, -36, 4.5, 0, 1.4, 0.5, 72, T.TRIM); B(L, 36, 4.5, 0, 1.4, 0.5, 72, T.TRIM);
  B(L, 0, -0.05, 0, 24, 0.1, 24, T.CHECKER);                          // centre plaza inlay
  // corner forts
  tower(L, -20, -20, 6, 5, T.PANEL); tower(L, 20, -20, 6, 5, T.PANEL);
  tower(L, -20, 20, 6, 5, T.PANEL); tower(L, 20, 20, 6, 5, T.PANEL);
  // mid walls with open centre lanes (segments + lintel over the gap)
  B(L, -10.5, 0, -16, 9, 3, 0.6, T.BRICK); B(L, 10.5, 0, -16, 9, 3, 0.6, T.BRICK); B(L, 0, 2.2, -16, 6, 0.8, 0.6, T.TRIM);
  B(L, -10.5, 0, 16, 9, 3, 0.6, T.BRICK); B(L, 10.5, 0, 16, 9, 3, 0.6, T.BRICK); B(L, 0, 2.2, 16, 6, 0.8, 0.6, T.TRIM);
  B(L, -16, 0, -10.5, 0.6, 3, 9, T.BRICK); B(L, -16, 0, 10.5, 0.6, 3, 9, T.BRICK); B(L, -16, 2.2, 0, 0.6, 0.8, 6, T.TRIM);
  B(L, 16, 0, -10.5, 0.6, 3, 9, T.BRICK); B(L, 16, 0, 10.5, 0.6, 3, 9, T.BRICK); B(L, 16, 2.2, 0, 0.6, 0.8, 6, T.TRIM);
  // inner quadrant planters
  B(L, -10, 0, -10, 3, 1.1, 3, T.BRICK); B(L, 10, 0, -10, 3, 1.1, 3, T.BRICK);
  B(L, -10, 0, 10, 3, 1.1, 3, T.BRICK); B(L, 10, 0, 10, 3, 1.1, 3, T.BRICK);
  // crate stacks guarding the lanes
  stack(L, -24, -8, 3, 1.4, T.WOOD); stack(L, 24, 8, 3, 1.4, T.WOOD);
  stack(L, -8, 24, 3, 1.4, T.WOOD); stack(L, 8, -24, 3, 1.4, T.WOOD);
  // corner pillars
  [[-28,-28],[28,-28],[-28,28],[28,28]].forEach(p => { B(L, p[0], 0, p[1], 2.2, 5, 2.2, T.CONCRETE); B(L, p[0], 5, p[1], 3, 0.5, 3, T.TRIM); });
  // single crates in the quadrants
  crate(L, -28, -16); crate(L, 28, 16); crate(L, -16, 28); crate(L, 16, -28);
  crate(L, -28, 16); crate(L, 28, -16); crate(L, -16, -28); crate(L, 16, 28);
  // lane benches (off-centre cover)
  B(L, -6, 0, -24, 4, 0.5, 1.2, T.WOOD); B(L, 6, 0, 24, 4, 0.5, 1.2, T.WOOD);
  B(L, -24, 0, 6, 1.2, 0.5, 4, T.WOOD); B(L, 24, 0, -6, 1.2, 0.5, 4, T.WOOD);
  // market stalls (canopy on posts)
  B(L, -20, 2.6, -12, 5, 0.3, 4, T.HAZARD, [1, 0.75, 0.55]); B(L, -22, 0, -13.5, 0.4, 2.6, 0.4, T.WOOD); B(L, -18, 0, -10.5, 0.4, 2.6, 0.4, T.WOOD);
  B(L, 20, 2.6, 12, 5, 0.3, 4, T.HAZARD, [1, 0.75, 0.55]); B(L, 22, 0, 13.5, 0.4, 2.6, 0.4, T.WOOD); B(L, 18, 0, 10.5, 0.4, 2.6, 0.4, T.WOOD);
  // outer low walls
  B(L, -12, 0, -28, 6, 1.1, 0.6, T.CONCRETE); B(L, 12, 0, 28, 6, 1.1, 0.6, T.CONCRETE);
  B(L, -28, 0, 12, 0.6, 1.1, 6, T.CONCRETE); B(L, 28, 0, -12, 0.6, 1.1, 6, T.CONCRETE);
  // lane-edge crates and mini stacks
  crate(L, 4, -28); crate(L, -4, 28); crate(L, 28, 4); crate(L, -28, -4);
  stack(L, -4, -28, 2, 1.2, T.METAL); stack(L, 28, -4, 2, 1.2, T.WOOD);
  stack(L, 4, 28, 2, 1.2, T.WOOD); stack(L, -28, 4, 2, 1.2, T.METAL);
  return {
    name: 'Four Corners', boxes: L, bounds: { minX: -35, maxX: 35, minZ: -35, maxZ: 35 },
    sky: { top: [0.10,0.26,0.40], horizon: [0.78,0.66,0.48], ground: [0.32,0.29,0.25], fog: [0.72,0.66,0.56], fogNear: 48, fogFar: 150, sunDir: [-0.5,0.65,0.45], sunColor: [1.12,0.95,0.72], radius: 58 },
    spawns: [[-32,-32],[32,-32],[-32,32],[32,32],[0,-32],[0,32],[-32,0],[32,0]].map(p => ({ x: p[0], y: 0, z: p[1], yaw: Math.atan2(p[0], p[1]) })),
    waypoints: [[0,-24],[0,24],[-24,0],[24,0],[0,-8],[0,8],[-8,0],[8,0],[0,0],[-12,-24],[12,24],[-12,24],[12,-24],[-24,-12],[24,12],[-24,12],[24,-12]].map(p => [p[0], 0, p[1]]),
  };
}

function switchyard() {
  const L = [];
  B(L, 0, -1, 0, 84, 1, 84, T.DARK);                           // floor slab
  wall(L, 0, -39, 84, 4.5, 'x', T.METAL); wall(L, 0, 39, 84, 4.5, 'x', T.METAL);
  wall(L, -39, 0, 84, 4.5, 'z', T.METAL); wall(L, 39, 0, 84, 4.5, 'z', T.METAL);
  B(L, 0, 4.5, -39, 84, 0.5, 1.4, T.TRIM); B(L, 0, 4.5, 39, 84, 0.5, 1.4, T.TRIM);
  B(L, -39, 4.5, 0, 1.4, 0.5, 84, T.TRIM); B(L, 39, 4.5, 0, 1.4, 0.5, 84, T.TRIM);
  // corner bastions with crate steps and low outer walls
  [[-21,-21],[21,-21],[-21,21],[21,21]].forEach(p => {
    B(L, p[0], 0, p[1], 7, 1.2, 7, T.PANEL);
    stack(L, p[0] > 0 ? 25.2 : -25.2, p[1], 2, 1.2, T.WOOD);
    B(L, p[0], 0, p[1] > 0 ? 25.4 : -25.4, 6, 1.1, 0.6, T.CONCRETE);
  });
  // freight rows: paired containers with a crate step between them
  [[21,-7],[21,7],[-21,-7],[-21,7]].forEach(p => {
    B(L, p[0], 0, p[1] - 2.4, 8, 1.2, 2.6, T.RUST);
    B(L, p[0], 0, p[1] + 2.4, 8, 1.2, 2.6, T.PANEL);
    stack(L, p[0], p[1], 2, 1.2, T.WOOD);
  });
  [[-7,21],[7,21],[-7,-21],[7,-21]].forEach(p => {
    B(L, p[0] - 2.4, 0, p[1], 2.6, 1.2, 8, T.METAL);
    B(L, p[0] + 2.4, 0, p[1], 2.6, 1.2, 8, T.RUST);
    stack(L, p[0] > 0 ? 6.7 : -6.7, p[1], 2, 1.2, T.METAL);
  });
  // inner blocks: crossed container pairs with low wall cover
  [[-7,-7],[7,-7],[-7,7],[7,7]].forEach(p => {
    const sx = p[0] > 0 ? 1 : -1, sz = p[1] > 0 ? 1 : -1;
    B(L, p[0] - sx * 1, 0, p[1] - sz * 1.8, 6, 1.2, 2.6, T.PANEL);
    B(L, p[0] + sx * 3.7, 0, p[1] + sz * 1.8, 2.6, 1.2, 6, T.RUST);
    stack(L, p[0] - sx * 3.4, p[1] + sz * 3.4, 2, 1.2, T.WOOD);
    B(L, p[0] - sx * 2, 0, p[1] + sz * 4.4, 5, 1.1, 0.6, T.CONCRETE);
  });
  // overhead switch gantries across the centre lanes
  B(L, 0, 2.4, -7, 11.6, 0.4, 2.4, T.METAL); B(L, 0, 2.4, 7, 11.6, 0.4, 2.4, T.METAL);
  B(L, -7, 2.4, 0, 2.4, 0.4, 11.6, T.METAL); B(L, 7, 2.4, 0, 2.4, 0.4, 11.6, T.METAL);
  // centre switch stands
  [[-1.5,-1.5],[1.5,-1.5],[-1.5,1.5],[1.5,1.5]].forEach(p => crate(L, p[0], p[1], 0, 1.2, T.METAL));
  // outer apron: low walls and single crates inside the perimeter
  [[-20,-34],[20,-34],[-20,34],[20,34]].forEach(p => B(L, p[0], 0, p[1], 6, 1.1, 0.6, T.CONCRETE));
  [[-34,-20],[34,-20],[-34,20],[34,20]].forEach(p => B(L, p[0], 0, p[1], 0.6, 1.1, 6, T.CONCRETE));
  [[-27,-34],[27,-34],[-27,34],[27,34]].forEach(p => crate(L, p[0], p[1], 0, 1.2, T.WOOD));
  return {
    name: 'Switchyard', boxes: L, bounds: { minX: -38, maxX: 38, minZ: -38, maxZ: 38 },
    sky: { top: [0.18,0.28,0.48], horizon: [0.85,0.62,0.42], ground: [0.33,0.30,0.27], fog: [0.78,0.66,0.55], fogNear: 46, fogFar: 145, sunDir: [0.6,0.55,-0.35], sunColor: [1.12,0.92,0.7], radius: 60 },
    spawns: [[-32,-32],[32,-32],[-32,32],[32,32],[0,-32],[0,32],[-32,0],[32,0]].map(p => ({ x: p[0], y: 0, z: p[1], yaw: Math.atan2(p[0], p[1]) })),
    waypoints: [[-28, -28], [-14, -28], [0, -28], [14, -28], [28, -28], [28, -14], [14, -14], [0, -14], [0, 0], [14, 0], [22.8, 0], [28, 0], [28, 14], [14, 14], [14, 28], [0, 28], [0, 14], [-14, 14], [-14, 28], [-28, 28], [-28, 14], [-28, 0], [-22.8, 0], [-14, 0], [-14, -14], [-28, -14]].map(p => [p[0], 0, p[1]]),
  };
}

function skyline() {
  const L = [];
  B(L, 0, -1, 0, 80, 1, 80, T.DARK);                            // roof court slab
  wall(L, 0, -37, 80, 4, 'x', T.PANEL); wall(L, 0, 37, 80, 4, 'x', T.PANEL);
  wall(L, -37, 0, 80, 4, 'z', T.PANEL); wall(L, 37, 0, 80, 4, 'z', T.PANEL);
  B(L, 0, 4, -37, 80, 0.5, 1.4, T.TRIM); B(L, 0, 4, 37, 80, 0.5, 1.4, T.TRIM);
  B(L, -37, 4, 0, 1.4, 0.5, 80, T.TRIM); B(L, 37, 4, 0, 1.4, 0.5, 80, T.TRIM);
  // central helipad deck with low lip (top 1.0, below graph ray height)
  B(L, 0, 0, 0, 8, 0.8, 8, T.CHECKER);
  B(L, 0, 0.8, -3.6, 6.4, 0.2, 0.8, T.TRIM); B(L, 0, 0.8, 3.6, 6.4, 0.2, 0.8, T.TRIM);
  B(L, -3.6, 0.8, 0, 0.8, 0.2, 8, T.TRIM); B(L, 3.6, 0.8, 0, 0.8, 0.2, 8, T.TRIM);
  // corner roof pads (jumpable 1.2 tops) with an AC crate on the outer edge
  [[-21,-21],[21,-21],[-21,21],[21,21]].forEach(p => {
    B(L, p[0], 0, p[1], 8, 1.2, 8, T.ROOF);
    crate(L, p[0], p[1] > 0 ? 24 : -24, 1.2, 1.2, T.METAL);
  });
  // corner water towers (tall unrouted decoration behind the corner spawns)
  [[-34,-34],[34,-34],[-34,34],[34,34]].forEach(p => {
    B(L, p[0], 0, p[1], 3, 3.6, 3, T.RUST);
    B(L, p[0], 3.6, p[1], 3.8, 0.4, 3.8, T.TRIM);
  });
  // overhead bridge slabs linking the north/south/east/west roof sections
  B(L, 0, 3.6, -21, 18, 0.4, 2.4, T.METAL); B(L, 0, 3.6, 21, 18, 0.4, 2.4, T.METAL);
  B(L, -26, 2.4, 0, 2.4, 0.4, 18, T.METAL); B(L, 26, 2.4, 0, 2.4, 0.4, 18, T.METAL);
  // AC units: paired low units with a crate stack between (jumpable 1.2 tops)
  [[21,-10],[21,10],[-21,-10],[-21,10]].forEach(p => {
    B(L, p[0], 0, p[1] - 2.4, 8, 1.2, 2.6, T.RUST);
    B(L, p[0], 0, p[1] + 2.4, 8, 1.2, 2.6, T.PANEL);
    stack(L, p[0], p[1], 2, 1.2, T.WOOD);
  });
  [[-10,21],[10,21],[-10,-21],[10,-21]].forEach(p => {
    B(L, p[0] - 2.4, 0, p[1], 2.6, 1.2, 8, T.METAL);
    B(L, p[0] + 2.4, 0, p[1], 2.6, 1.2, 8, T.RUST);
    stack(L, p[0], p[1], 2, 1.2, T.METAL);
  });
  // inner blocks: crossed AC pairs with a crate stack and low wall cover
  [[-8,-8],[8,-8],[-8,8],[8,8]].forEach(p => {
    const sx = p[0] > 0 ? 1 : -1, sz = p[1] > 0 ? 1 : -1;
    B(L, p[0] - sx * 1, 0, p[1] - sz * 1.8, 6, 1.2, 2.6, T.PANEL);
    B(L, p[0] + sx * 3.7, 0, p[1] + sz * 1.8, 2.6, 1.2, 6, T.RUST);
    crate(L, p[0] - sx * 3.4, p[1] + sz * 3.4, 0, 1.2, T.WOOD);
    B(L, p[0] - sx * 2, 0, p[1] + sz * 4.4, 5, 1.1, 0.6, T.CONCRETE);
  });
  // parapet apron: low walls, singles and benches inside the perimeter
  [[-19,-33],[19,-33],[-19,33],[19,33]].forEach(p => B(L, p[0], 0, p[1], 6, 1.1, 0.6, T.CONCRETE));
  [[-33,-19],[-33,19],[33,-19],[33,19]].forEach(p => B(L, p[0], 0, p[1], 0.6, 1.1, 6, T.CONCRETE));
  [[-27,-33],[27,-33],[-27,33],[27,33]].forEach(p => crate(L, p[0], p[1], 0, 1.2, T.WOOD));
  [[-14,-33],[14,-33],[-14,33],[14,33]].forEach(p => B(L, p[0], 0, p[1], 4, 0.5, 1.2, T.WOOD));
  return {
    name: 'Skyline', boxes: L, bounds: { minX: -36, maxX: 36, minZ: -36, maxZ: 36 },
    sky: { top: [0.14,0.30,0.52], horizon: [0.82,0.66,0.50], ground: [0.34,0.32,0.30], fog: [0.76,0.68,0.60], fogNear: 44, fogFar: 140, sunDir: [-0.55,0.7,0.4], sunColor: [1.12,0.96,0.74], radius: 58 },
    spawns: [[-30,-30],[30,-30],[-30,30],[30,30],[0,-30],[0,30],[-30,0],[30,0]].map(p => ({ x: p[0], y: 0, z: p[1], yaw: Math.atan2(p[0], p[1]) })),
        waypoints: [[-28, 0, -28], [-14, 0, -28], [0, 0, -28], [14, 0, -28], [28, 0, -28], [28, 0, -14], [14, 0, -14], [0, 0, -14], [0, 0.8, 0], [14, 0, 0], [21.6, 0, 0], [28, 0, 0], [28, 0, 14], [14, 0, 14], [14, 0, 28], [0, 0, 28], [0, 0, 14], [-14, 0, 14], [-14, 0, 28], [-28, 0, 28], [-28, 0, 14], [-28, 0, 0], [-21.6, 0, 0], [-14, 0, 0], [-14, 0, -14], [-28, 0, -14]],
  };
}

export const MAPS = [factory(), courtyard(), arena(), fourcorners(), switchyard(), skyline()];

// ---- collision helpers over AABBs {minX..maxZ} precomputed per map ----
export function prepareMap(map) {
  map.boxes = map.boxes.filter(b => Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.z) && Number.isFinite(b.sx) && Number.isFinite(b.sy) && Number.isFinite(b.sz));
  map.colliders = map.boxes.map(b => ({
    minX: b.x - b.sx / 2, maxX: b.x + b.sx / 2,
    minY: b.y - b.sy / 2, maxY: b.y + b.sy / 2,
    minZ: b.z - b.sz / 2, maxZ: b.z + b.sz / 2,
  }));
  // waypoint graph: edges where a crouched-height-free segment at chest height is clear
  const wp = map.waypoints;
  map.graph = wp.map(() => []);
  for (let i = 0; i < wp.length; i++) for (let j = i + 1; j < wp.length; j++) {
    const a = wp[i], b = wp[j];
    const dx = b[0] - a[0], dz = b[2] - a[2];
    const dist = Math.hypot(dx, dz);
    if (dist > 26) continue;
    // sample the segment at y=1.0: blocked if inside any collider taller than low cover... use raycast
    if (segmentBlocked(map, a[0], 1.1, a[2], b[0], 1.1, b[2])) continue;
    map.graph[i].push(j); map.graph[j].push(i);
  }
  return map;
}
export function segmentBlocked(map, x0, y0, z0, x1, y1, z1) {
  return rayHit(map.colliders, x0, y0, z0, x1 - x0, y1 - y0, z1 - z0, 1) !== null;
}
// Slab ray vs AABB list. dir need not be normalized; maxT in same units. Returns {t, box} | null.
export function rayHit(boxes, ox, oy, oz, dx, dy, dz, maxT) {
  let best = null, bestT = maxT;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    let tmin = 0, tmax = bestT;
    if (Math.abs(dx) < 1e-9) { if (ox < b.minX || ox > b.maxX) continue; }
    else { let t1 = (b.minX - ox) / dx, t2 = (b.maxX - ox) / dx; if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; } tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2); if (tmin > tmax) continue; }
    if (Math.abs(dy) < 1e-9) { if (oy < b.minY || oy > b.maxY) continue; }
    else { let t1 = (b.minY - oy) / dy, t2 = (b.maxY - oy) / dy; if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; } tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2); if (tmin > tmax) continue; }
    if (Math.abs(dz) < 1e-9) { if (oz < b.minZ || oz > b.maxZ) continue; }
    else { let t1 = (b.minZ - oz) / dz, t2 = (b.maxZ - oz) / dz; if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; } tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2); if (tmin > tmax) continue; }
    if (tmin < bestT && tmin >= 0) { bestT = tmin; best = { t: tmin, box: b }; }
  }
  return best;
}
export function nearestWaypoint(map, x, z) {
  let bi = 0, bd = 1e18;
  for (let i = 0; i < map.waypoints.length; i++) {
    const w = map.waypoints[i], d = (w[0] - x) * (w[0] - x) + (w[2] - z) * (w[2] - z);
    if (d < bd) { bd = d; bi = i; }
  }
  return bi;
}
export function findPath(map, fromIdx, toIdx) {
  if (fromIdx === toIdx) return [toIdx];
  const prev = new Map([[fromIdx, -1]]);
  const q = [fromIdx];
  while (q.length) {
    const cur = q.shift();
    for (const nb of map.graph[cur]) {
      if (prev.has(nb)) continue;
      prev.set(nb, cur);
      if (nb === toIdx) {
        const path = [nb];
        let c = cur; while (c !== -1) { path.push(c); c = prev.get(c); }
        return path.reverse();
      }
      q.push(nb);
    }
  }
  return [fromIdx, toIdx];
}
MAPS.forEach(prepareMap);
