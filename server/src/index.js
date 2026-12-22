/*
  Filda Go race server.
  One "room" per 4-digit race code. Each room is a Cloudflare Durable Object that holds the
  WebSocket connections of up to 4 players, keeps the lobby list, picks the start time,
  passes each penguin's position on to the others and decides the finishing order.
  Nothing is saved about the players: rooms are emptied when everyone has left.
*/
import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 4;
const TRACKS = ["meadow", "cave", "night", "harbor", "funfair", "volcano"];
const DIFFS = ["easy", "medium", "hard"];
const SKINS = ["filda", "beba", "dyda", "birn", "kristalik", "rainbow", "gold", "emerald", "diamond"];
const HATS = ["none", "tophat", "bunny", "alien", "pumpkin", "tree", "crown"];
const COUNTDOWN_MS = 4500;      // time from "Start" to GO, covers slow connections + the 3-2-1
const RACE_TIMEOUT_MS = 6 * 60 * 1000;

const pick = (v, list, dflt) => (list.includes(v) ? v : dflt);

// Player names: letters (any language), numbers and single spaces, at most 12 characters.
// A short list of rude words is blocked; a blocked or empty name becomes "Player 1" etc.
const NAME_MAX = 12;
const RUDE = ["fuck", "shit", "bitch", "cunt", "dick", "cock", "pussy", "penis", "vagina", "sex", "porn", "nazi", "hitler", "nigg", "fag", "slut", "whore", "rape", "kurv", "kurev", "prdel", "pica", "pice", "picu", "kokot", "debil", "zmrd", "hovno", "sracka", "curak", "mrdat", "jebat", "jebe", "buzna", "kunda", "cigan"];
function cleanName(v) {
  let n = String(v || "").normalize("NFC").replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim();
  n = [...n].slice(0, NAME_MAX).join("").trim();
  const flat = n.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "")
    .replace(/0/g, "o").replace(/1/g, "i").replace(/3/g, "e").replace(/4/g, "a").replace(/5/g, "s");
  if (RUDE.some((w) => flat.includes(w))) return "";
  return n;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    // /room/1234  (WebSocket)
    const m = url.pathname.match(/^\/room\/(\d{4})$/);
    if (m) {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426, headers: cors });
      if (!originAllowed(request, env)) return new Response("This site may not use the race server", { status: 403 });
      const stub = env.RACE_ROOM.get(env.RACE_ROOM.idFromName("room-" + m[1]));
      return stub.fetch(request);
    }
    return new Response("Filda Go race server is running.", { headers: { "content-type": "text/plain; charset=utf-8", ...cors } });
  },
};

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
}
function originAllowed(request, env) {
  const list = allowedOrigins(env);
  if (!list.length) return true;
  const o = request.headers.get("Origin") || "";
  return list.includes(o) || (env.ALLOW_LOCALHOST === "true" && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o));
}
function corsHeaders(request, env) {
  const o = request.headers.get("Origin") || "";
  return originAllowed(request, env) && o ? { "Access-Control-Allow-Origin": o, Vary: "Origin" } : {};
}

export class RaceRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.room = null; // {phase, host, track, diff, startAt, finished:[ids], nextId}
  }

  async load() {
    if (!this.room) {
      this.room = (await this.ctx.storage.get("room")) || null;
    }
    return this.room;
  }
  async save() { await this.ctx.storage.put("room", this.room); }

  // everyone connected, with the details kept on each connection
  people() {
    return this.ctx.getWebSockets().map((ws) => ({ ws, ...(ws.deserializeAttachment() || {}) })).filter((p) => p.id);
  }
  send(ws, msg) { try { ws.send(JSON.stringify(msg)); } catch (e) {} }
  broadcast(msg, except) {
    const s = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) if (ws !== except) { try { ws.send(s); } catch (e) {} }
  }
  roomMsg() {
    const r = this.room;
    return { t: "room", phase: r.phase, host: r.host, track: r.track, diff: r.diff,
      players: this.people().map(({ id, skin, hat, slot, name, ready }) => ({ id, skin, hat, slot, name, ready: !!ready })).sort((a, b) => a.slot - b.slot) };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const mode = url.searchParams.get("mode") === "host" ? "host" : "join";
    let room = await this.load();
    const people = this.people();
    const [client, server] = Object.values(new WebSocketPair());
    const refuse = (reason) => { this.ctx.acceptWebSocket(server); this.send(server, { t: "error", reason }); server.close(4000, reason); return new Response(null, { status: 101, webSocket: client }); };

    if (room && room.phase === "racing" && Date.now() - room.startAt > RACE_TIMEOUT_MS) { room.phase = "lobby"; }
    if (!people.length) room = null; // nobody left: the code is free again
    if (mode === "host" && room) return refuse("taken");
    if (mode === "join" && !room) return refuse("nobody");
    if (room && people.length >= MAX_PLAYERS) return refuse("full");
    if (room && room.phase === "racing") return refuse("racing");

    if (!room) {
      await this.ctx.storage.deleteAll();
      room = this.room = { phase: "lobby", host: null, track: "meadow", diff: "easy", startAt: 0, finished: [], nextId: 1 };
    }
    const used = new Set(people.map((p) => p.slot));
    let slot = 0; while (used.has(slot)) slot++;
    const id = "p" + room.nextId++;
    const me = {
      id, slot,
      skin: pick(url.searchParams.get("skin"), SKINS, "filda"),
      hat: pick(url.searchParams.get("hat"), HATS, "none"),
      ready: false,
    };
    me.name = cleanName(url.searchParams.get("name")) || "Player " + (slot + 1);
    if (!room.host) room.host = id;
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(me);
    await this.save();
    this.send(server, { t: "welcome", you: id, now: Date.now() });
    this.broadcast(this.roomMsg());
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, data) {
    const me = ws.deserializeAttachment();
    if (!me || !me.id) return;
    let msg; try { msg = JSON.parse(data); } catch (e) { return; }
    const room = await this.load();
    if (!room) return;
    const isHost = room.host === me.id;

    switch (msg.t) {
      case "ping": // clock sync
        this.send(ws, { t: "pong", c: msg.c, s: Date.now() });
        break;
      case "look": // changed penguin, hat or name in the lobby (this also takes back "ready")
        if (room.phase !== "lobby") break;
        me.skin = pick(msg.skin, SKINS, me.skin); me.hat = pick(msg.hat, HATS, me.hat);
        if (msg.name != null) me.name = cleanName(msg.name) || me.name;
        me.ready = false;
        ws.serializeAttachment(me); this.broadcast(this.roomMsg());
        break;
      case "ready": // a friend says they're ready to race (or takes it back)
        if (room.phase !== "lobby") break;
        me.ready = !!msg.on;
        ws.serializeAttachment(me); this.broadcast(this.roomMsg());
        break;
      case "settings":
        if (!isHost || room.phase !== "lobby") break;
        room.track = pick(msg.track, TRACKS, room.track); room.diff = pick(msg.diff, DIFFS, room.diff);
        await this.save(); this.broadcast(this.roomMsg());
        break;
      case "start": {
        if (!isHost || room.phase !== "lobby") break;
        // the host can only start once every friend has tapped Ready
        if (this.people().some((p) => p.id !== room.host && !p.ready)) { this.send(ws, { t: "notready" }); break; }
        room.phase = "racing"; room.startAt = Date.now() + COUNTDOWN_MS; room.finished = [];
        await this.save();
        const r = this.roomMsg();
        this.broadcast({ t: "go", startAt: room.startAt, track: room.track, diff: room.diff, host: room.host, players: r.players });
        break;
      }
      case "pos": { // positions, passed straight on (the host also sends the computer penguins)
        if (room.phase !== "racing" || !Array.isArray(msg.s)) break;
        const s = msg.s.filter((p) => p && (p.id === me.id || (isHost && /^ai\d$/.test(p.id)))).slice(0, 4);
        if (s.length) this.broadcast({ t: "pos", s }, ws);
        break;
      }
      case "finish": { // first to report crossing the line gets the higher place
        if (room.phase !== "racing") break;
        const who = msg.id === me.id || (isHost && /^ai\d$/.test(msg.id)) ? msg.id : null;
        if (!who || room.finished.includes(who)) break;
        room.finished.push(who);
        this.broadcast({ t: "order", ids: room.finished });
        await this.maybeBackToLobby(room);
        break;
      }
      case "lobby": // host can always bring everyone back to the lobby
        if (!isHost) break;
        room.phase = "lobby"; this.unready(); await this.save(); this.broadcast(this.roomMsg());
        break;
    }
  }

  // once every player still here has finished, the room is ready for another race
  async maybeBackToLobby(room, ids = this.people().map((p) => p.id)) {
    if (room.phase === "racing" && ids.every((id) => room.finished.includes(id))) {
      room.phase = "lobby";
      this.unready();
      this.broadcast(this.roomMsg());
    }
    await this.save();
  }

  // after a race everyone picks again and taps Ready again
  unready() {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && a.id && a.ready) { a.ready = false; ws.serializeAttachment(a); }
    }
  }

  async webSocketClose(ws) { await this.left(ws); }
  async webSocketError(ws) { await this.left(ws); }
  async left(ws) {
    const me = ws.deserializeAttachment();
    try { ws.close(1000, "bye"); } catch (e) {}
    const room = await this.load();
    if (!room || !me || !me.id) return;
    const rest = this.people().filter((p) => p.id !== me.id);
    if (!rest.length) { this.room = null; await this.ctx.storage.deleteAll(); return; }
    if (room.host === me.id) room.host = rest.sort((a, b) => a.slot - b.slot)[0].id;
    ws.serializeAttachment({});
    this.broadcast({ t: "gone", id: me.id, host: room.host });
    this.broadcast(this.roomMsg());
    await this.maybeBackToLobby(room, rest.map((p) => p.id));
  }
}
