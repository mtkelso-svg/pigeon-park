// Pigeon Park server: serves the game page and runs one "Room" per room code.
// Each Room is a Cloudflare Durable Object that relays messages between the
// birds in it. The game itself runs in each player's browser.

import { DurableObject } from "cloudflare:workers";

const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ"; // no I, L or O, so codes are easy to read aloud
const WORLDS = ["town", "beach", "industry"];
const MAX_PLAYERS = 8;
const ROOM_IDLE_MS = 12 * 60 * 60 * 1000; // empty rooms are forgotten after 12 hours
const COLORS = ["#e8453c", "#f39c1f", "#f5d02b", "#4caf50", "#20b2aa", "#3d7be0", "#8e5bd8", "#e85fa8"];

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const cleanName = (s) => String(s || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 16) || "Bird";
const cleanColor = (c) => (COLORS.includes(c) ? c : COLORS[0]);
const randomCode = () => {
  const b = crypto.getRandomValues(new Uint8Array(4));
  return [...b].map((x) => CODE_CHARS[x % CODE_CHARS.length]).join("");
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean); // e.g. ["api","room","ABCD","ws"]
    if (parts[0] !== "api") return env.ASSETS.fetch(request);

    if (parts[1] === "ping") return json({ ok: true });

    // GET /api/turn -> short-lived voice relay credentials (needs TURN_KEY_ID and TURN_KEY_API_TOKEN secrets)
    if (parts[1] === "turn") {
      const stun = [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }];
      if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return json({ iceServers: stun, relay: false });
      try {
        const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
          method: "POST",
          headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({ ttl: 86400 }),
        });
        if (!r.ok) throw new Error("TURN " + r.status);
        const j = await r.json();
        const ice = Array.isArray(j.iceServers) ? j.iceServers : [j.iceServers];
        return json({ iceServers: ice, relay: true });
      } catch (e) {
        return json({ iceServers: stun, relay: false, error: String(e.message || e) });
      }
    }

    // POST /api/rooms {world, poopHurts} -> {code}
    if (parts[1] === "rooms" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const world = WORLDS.includes(body.world) ? body.world : "town";
      for (let tries = 0; tries < 8; tries++) {
        const code = randomCode();
        const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        const hostKey = [...crypto.getRandomValues(new Uint8Array(12))].map((x) => x.toString(16).padStart(2, "0")).join("");
        const ok = await stub.init(code, { world, poopHurts: !!body.poopHurts, hostKey });
        if (ok) return json({ code, world, hostKey });
      }
      return json({ error: "Couldn't make a room. Try again." }, 503);
    }

    // /api/room/CODE and /api/room/CODE/ws
    if (parts[1] === "room" && parts[2]) {
      const code = parts[2].toUpperCase();
      if (!/^[A-Z]{4}$/.test(code)) return json({ error: "Room codes are four letters." }, 400);
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      if (parts[3] === "ws") return stub.fetch(request);
      const info = await stub.info();
      return info ? json(info) : json({ error: "No room with that code." }, 404);
    }
    return json({ error: "Not found" }, 404);
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.eaten = new Map(); // snack index -> time eaten (kept in memory; fine to lose)
  }

  async init(code, settings) {
    const existing = await this.ctx.storage.get("settings");
    if (existing && (this.ctx.getWebSockets().length || Date.now() - existing.created < ROOM_IDLE_MS)) return false;
    await this.ctx.storage.put("settings", { ...settings, code, created: Date.now() });
    await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_MS);
    return true;
  }

  async info() {
    const s = await this.ctx.storage.get("settings");
    if (!s) return null;
    return { code: s.code, world: s.world, poopHurts: s.poopHurts, players: this.players().length, max: MAX_PLAYERS };
  }

  players() {
    return this.ctx.getWebSockets().map((ws) => ws.deserializeAttachment()).filter((a) => a && a.joined);
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a websocket", { status: 426 });
    const s = await this.ctx.storage.get("settings");
    if (!s) return new Response("No room with that code", { status: 404 });
    if (this.ctx.getWebSockets().length >= MAX_PLAYERS) return new Response("Room is full", { status: 403 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    const used = new Set(this.ctx.getWebSockets().map((w) => w.deserializeAttachment()?.id));
    let id = 1;
    while (used.has(id)) id++;
    server.serializeAttachment({ id, joined: false });
    await this.ctx.storage.deleteAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  broadcast(msg, except) {
    const text = typeof msg === "string" ? msg : JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      const a = ws.deserializeAttachment();
      if (!a || !a.joined) continue;
      try { ws.send(text); } catch (e) {}
    }
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 16000) return;
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    const me = ws.deserializeAttachment();
    if (!me) return;

    if (m.t === "hello") {
      const s = await this.ctx.storage.get("settings");
      const taken = new Set(this.players().map((p) => p.color));
      let color = cleanColor(m.color);
      if (taken.has(color)) color = COLORS.find((c) => !taken.has(c)) || color;
      const host = !!(s.hostKey && m.hostKey === s.hostKey);
      if (host) await this.ctx.storage.put("settings", { ...s, hostName: cleanName(m.name) });
      Object.assign(me, { host, joined: true, name: cleanName(m.name), color, sp: String(m.sp || "pigeon").slice(0, 12), nest: m.nest || null, voice: m.voice ? { on: !!m.voice.on, muted: !!m.voice.muted } : null });
      ws.serializeAttachment(me);
      const now = Date.now();
      const eaten = [...this.eaten].filter(([, t]) => now - t < 40000).map(([i, t]) => [i, (now - t) / 1000]);
      const others = this.players().filter((p) => p.id !== me.id);
      ws.send(JSON.stringify({ t: "welcome", now: Date.now(), id: me.id, color, host, hostName: host ? cleanName(m.name) : s.hostName || "", room: { code: s.code, world: s.world, poopHurts: s.poopHurts, voiceProx: s.voiceProx !== false }, players: others, eaten }));
      this.broadcast({ t: "join", p: { id: me.id, name: me.name, color, sp: me.sp, nest: me.nest, voice: me.voice } }, ws);
      return;
    }
    if (!me.joined) return;

    // Things the room remembers so late arrivals see them
    if (m.t === "me") {
      if (m.name) me.name = cleanName(m.name);
      if (m.sp) me.sp = String(m.sp).slice(0, 12);
      if (m.color) me.color = cleanColor(m.color);
      ws.serializeAttachment(me);
      m.name = me.name;
      if (m.color) m.color = me.color;
    } else if (m.t === "nest") {
      me.nest = m.nest || null;
      if (JSON.stringify(me).length < 1800) ws.serializeAttachment(me);
    } else if (m.t === "voice") {
      me.voice = { on: !!m.on, muted: !!m.muted };
      ws.serializeAttachment(me);
    } else if (m.t === "prox") {
      if (!me.host) return; // only the room's creator can change voice fading
      const s = await this.ctx.storage.get("settings");
      if (s) await this.ctx.storage.put("settings", { ...s, voiceProx: !!m.on });
      m.on = !!m.on;
    } else if (m.t === "eat") {
      this.eaten.set(m.i | 0, Date.now());
    }

    m.id = me.id;
    if (m.to) {
      // private messages: poop hits and voice-call setup go to one bird only
      for (const w of this.ctx.getWebSockets()) {
        const a = w.deserializeAttachment();
        if (a && a.id === m.to) { try { w.send(JSON.stringify(m)); } catch (e) {} }
      }
      return;
    }
    this.broadcast(m, ws);
  }

  async webSocketClose(ws) {
    const me = ws.deserializeAttachment();
    try { ws.close(1000, "bye"); } catch (e) {}
    if (me && me.joined) this.broadcast({ t: "leave", id: me.id }, ws);
    if (this.ctx.getWebSockets().filter((w) => w !== ws).length === 0) {
      await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_MS);
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }

  async alarm() {
    if (this.ctx.getWebSockets().length === 0) await this.ctx.storage.deleteAll();
  }
}
