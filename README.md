# Red Light, Green Light

A multiplayer browser game: sprint to the finish line while the Watcher robot looks away, and freeze when the light turns red. Up to **20 human players plus 20 AI bots** per server. Built with Node.js, WebSockets (`ws`) and three.js. No build step.

- Muscular noob character (user-supplied glTF, auto-rigged: arms lowered from the T-pose, walk cycle on legs and arms)
- Lime-on-black menu (Play / How it works / Settings / Leaderboard), pause menu on `Esc`
- Settings: graphics quality, name tags, sound + volume. Shirt colour picker
- Live progress bar, light-change sounds, red-flash when you're eliminated, touch controls

## Run locally
```bash
npm install
npm start
# open http://localhost:3000 (open two tabs to test multiplayer)
```

## Deploy on Render (from GitHub)
1. Push this folder to a GitHub repo.
2. On [render.com](https://render.com): **New + > Blueprint** and pick the repo. `render.yaml` sets everything up.
   (Or **New + > Web Service**: Build `npm install`, Start `npm start`, Health check path `/healthz`.)
3. Open the `.onrender.com` URL once it's live. WebSockets work out of the box (the client uses `wss://` on https).

Notes
- Render's free plan sleeps after ~15 min without traffic, so the first visit can take ~30-60 s to wake up.
- Environment variables: `BOTS` (default 20, set 0 for humans only), `MAX_PLAYERS` (human slots, default 20), `MIN_PLAYERS` (humans needed to start a round, default 1).
- Tune speed, round time, grace time and light durations in the `CFG` object in `server.js`.
- Bots keep the field full. They run on green and stop on red with random reaction times, so some get caught.
- Positions are client-reported with server-side speed/bounds clamping and server-side red-light checks. Fine for a fun game, not hardened against determined cheaters.

## Credits
3D model: "NOOB ROBLOX" by mortaleiros (https://sketchfab.com/3d-models/noob-roblox-4665575dd21342c38d6cfe7196d8b20b), licensed CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/). Included under `public/assets/noob/`. Credit must stay if you publish this.

Fan-made, not affiliated with or endorsed by Roblox.
