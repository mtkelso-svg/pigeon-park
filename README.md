# Pigeon Park

A small family multiplayer bird game. Fly around a town, a beach or an industrial
wasteland, find food, build a nest and hatch your eggs, together with your flock.

- `public/index.html` is the whole game (Three.js, runs in the browser).
- `src/worker.js` is the room server: a Cloudflare Worker plus one Durable Object per room.
- `wrangler.jsonc` tells Cloudflare how to deploy both.

Cloudflare redeploys automatically whenever `main` changes.

## How rooms work

Pick a world and press **Create a room**. You get a four-letter code and an invite link.
Anyone with the code or link joins your world. Rooms are forgotten 12 hours after
the last bird leaves. Up to 8 birds per room.

## Running it locally

    npm install
    npx wrangler dev
