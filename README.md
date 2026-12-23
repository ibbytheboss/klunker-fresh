# Klunker.io

A fast, blocky browser FPS built from scratch: custom WebGL2 graphics
library (KGL), Krunker-class movement (bhop, slide, ADS), always-on bots,
and an authoritative multiplayer server with client prediction and
lag-compensated hitscan.

- **Client** (`index.html`, `src/`): zero dependencies, no CDN. Whole map
  in one instanced draw call, pooled particles/tracers, one shadow-casting
  directional light, procedural textures and synthesized audio.
- **Server** (`server/`): plain Node >= 20, zero dependencies, hand-rolled
  WebSocket (RFC 6455). 30 Hz fixed-step simulation, 20 Hz state broadcast,
  inputs-only authority, server-side bots fill every room to 8.
- **Modes**: desktop browser FPS. Controls: WASD move, mouse aim, LMB fire,
  RMB ADS, Space jump/bhop, Shift sprint, C crouch/slide, R reload,
  1-4 weapons, Tab scores, F FPS counter.

## Run locally

```bash
node server/server.js          # authoritative server on :8080
python3 -m http.server 8000    # then open http://localhost:8000/?server=ws://localhost:8080
```

Without a server the game still plays instantly against bots (the HUD
badge says BOTS ONLY; LIVE MULTIPLAYER only appears on fresh server state).

## Deploy

- Client: static hosting (GitHub Pages from repo root).
- Server: any Node host (`node server/server.js`, `PORT` env, `/health`).
  `server/Dockerfile` and `server/fly.toml` are included.
