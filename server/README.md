# Klunker — authoritative server

Plain Node >=20 CommonJS, zero dependencies. Pure WebSocket server in
`server.js` (+ `maps.js`). The browser client must mirror this contract exactly.

## Run locally

```sh
PORT=8080 node server.js   # PORT env, default 8080
node test.mjs              # proof test
fly deploy                 # app klunker-server, region ord
```

Health: `GET /health` -> `{ok:true,players:N}`

## Wire protocol (EXACT)

Client -> server:

- `{t:'join', name}`
- `{t:'input', seq, yaw, pitch, mx, mz, jump, crouch, slide, fire, wpn, ads}`
- `{t:'ping', ts}`

Server -> client:

- `{t:'welcome', id, map:{name, boxes, spawns}}`
- `{t:'state', tick, players:[{id, name, x, y, z, yaw, pitch, hp, wpn, dead, ads, crouch}], events:[{k:'hit', by, target, dmg, head}, {k:'kill', by, target, wpn, head}, {k:'spawn', id}, {k:'respawn', id}]}`
- `{t:'pong', ts}`

State is sent at 20Hz as full snapshots, at <=16 players. Spectators beyond
16 still receive state.

## Coordinates and conventions

- Map boxes `{x, y, z, sx, sy, sz}` = center + full sizes. World units are meters.
  Exit map list comes in `welcome.map`.
- Player position in `state` = feet-center.
- Player AABB: radius 0.45 (`x±0.45, z±0.45`), height 1.8 (`y..y+1.8`).
  Eye height 1.62 for aim/render.
- Yaw 0 faces `-Z`.
  - forward = `(-sin yaw, 0, -cos yaw)`
  - aim direction = `(-sin yaw*cos pitch, sin pitch, -cos yaw*cos pitch)`, pitch>0 = up
  - to aim at a point: `yaw = atan2(-dx, -dz)`, `pitch = asin(dy/len)`
- Input `mx` = strafe right, `mz` = forward, each in `[-1, 1]` (server clamps/normalizes).
- Weapon ids in state/input: `'pistol' | 'smg' | 'rifle' | 'sniper'`
  (server also accepts numeric 1-4 in input).

## Movement constants (server authoritative, 30Hz)

- Walk: 7.2 u/s
- Ground friction: exponential decay 10/s
- Air accel: 2.2
- Gravity: -22
- Jump velocity (`jumpVel`): 8.2
- Bhop preserves speed on ground-contact jump.
- Slide burst: 1.35x when crouch is pressed at speed > 5 (decays).
- Inputs-only authority: the server ignores any client-sent position/velocity/hp.

## Weapons

| id | damage | rate | mode | spread |
|---|---|---|---|---|
| pistol | 25 | 5/s | auto | low |
| smg | 18 | 12/s | auto | medium |
| rifle | 34 | 7/s | auto | — |
| sniper | 95 | 0.9/s | semi (tap) | — |

- Headshot: x2 damage on the top 0.3 of the target AABB.
- Spread grows with weapon + movement.

## Server notes

- Bots fill to 8 total (humans displace bots).
- Lag compensation rewinds by rtt/2 within 1s history.
- Respawn after 2s at the far spawn.
- Graceful SIGTERM shutdown.
- `/health` returns JSON `{ok:true, players:N}`.
