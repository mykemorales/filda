/*
  Filda Go race server.
  One "room" per 4-digit race code. Each room is a Cloudflare Durable Object that holds the
  WebSocket connections of up to 4 players, keeps the lobby list, picks the start time,
  passes each penguin's position on to the others and decides the finishing order.
  Nothing is saved about the players: rooms are emptied when everyone has left.
  It also counts visits to the game: one total per day, with nothing about who visited (/stats shows them).
*/
import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 4;
const TRACKS = ["meadow", "cave", "night", "harbor", "funfair", "volcano", "lagoon", "rainforest", "waterpark", "aquarium", "moon"];
// cups: three races in a row for points (the game has the same list)
const CUPS = { wild: ["lagoon", "rainforest", "volcano"], splash: ["waterpark", "aquarium", "moon"] };
const CUP_PTS = [4, 3, 2, 1];
const DIFFS = ["easy", "medium", "hard"];
const SKINS = ["filda", "beba", "dyda", "birn", "kristalik", "rainbow", "gold", "emerald", "diamond", "rose"];
const HATS = ["none", "tophat", "bunny", "alien", "pumpkin", "tree", "crown"];
const COUNTDOWN_MS = 4500;      // time from "Start" to GO, covers slow connections + the 3-2-1
const CUP_COUNTDOWN_MS = 6500;  // a little longer, to show which race of the cup is next
const CUP_BREAK_MS = 45 * 1000; // the next cup race starts by itself after this, even if someone isn't ready
const CUP_LAST_MS = 40 * 1000;  // time to finish once the first player has finished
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
    // the game calls this once when it opens; only the day's total goes up
    if (url.pathname === "/visit" && request.method === "POST") {
      if (!originAllowed(request, env)) return new Response("This site may not use the counter", { status: 403 });
      await env.VISITS.get(env.VISITS.idFromName("all")).add();
      return new Response(null, { status: 204, headers: cors });
    }
    if (url.pathname === "/stats") return statsPage(await env.VISITS.get(env.VISITS.idFromName("all")).totals());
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

// today's date in Prague, as 2026-12-29
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

// one row per day: the date and how many times the game was opened. No addresses, devices or names.
export class VisitCounter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS visits (day TEXT PRIMARY KEY, n INTEGER NOT NULL)");
  }
  add() { this.sql.exec("INSERT INTO visits VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1", today()); }
  totals() {
    const all = this.sql.exec("SELECT COALESCE(SUM(n), 0) AS n, MIN(day) AS since FROM visits").one();
    const byDay = Object.fromEntries(this.sql.exec("SELECT day, n FROM visits ORDER BY day DESC LIMIT 30").toArray().map((r) => [r.day, r.n]));
    const now = today(), days = [];
    for (let i = 0; i < 30; i++) {
      const d = new Date(now + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - i);
      const day = d.toISOString().slice(0, 10);
      if (all.since && day >= all.since) days.push({ day, n: byDay[day] || 0 });
    }
    return { total: all.n, since: all.since, days };
  }
}

function statsPage({ total, days }) {
  const sum = (k) => days.slice(0, k).reduce((a, d) => a + d.n, 0);
  const nice = (day) => new Date(day + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  const box = (label, n) => `<div><b>${n}</b>${label}</div>`;
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Filda Go visits</title>
<style>body{margin:0 auto;max-width:520px;padding:24px 18px;background:#cfe8f3;color:#16324a;font:17px/1.5 system-ui,sans-serif}h1{margin:0 0 16px;font-size:30px}
.boxes{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:16px}.boxes div,table{background:#f6fbfd;border-radius:14px}.boxes div{padding:12px 16px}.boxes b{display:block;font-size:32px;line-height:1.1}
table{width:100%;border-collapse:collapse}td{padding:8px 16px;border-top:1px solid #d6e6ee}tr:first-child td{border:0}td+td{text-align:right;font-weight:700;font-variant-numeric:tabular-nums}</style>
<h1>Filda Go visits</h1><div class="boxes">${box("today", sum(1))}${box("last 7 days", sum(7))}${box("last 30 days", sum(30))}${box("all time", total)}</div>
${days.length ? `<table>${days.map((d) => `<tr><td>${nice(d.day)}</td><td>${d.n}</td></tr>`).join("")}</table>` : "<p>No visits counted yet.</p>"}
<p>A visit is one opening of the game, not one person. The same child playing twice counts as two.</p></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export class RaceRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.room = null; // {phase, host, track, cup, diff, startAt, finished:[ids], nextId, run}
    // phase: "lobby", "racing", or "break" (between two races of a cup)
    // run (the cup being raced): {id, i: which race, pts: [by slot], last: [places by slot], done}
    this.prog = [0, 0, 0, 0]; // how far each slot has got, to place anyone who hasn't finished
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
    return { t: "room", phase: r.phase, host: r.host, track: r.track, cup: r.cup || "", diff: r.diff,
      players: this.people().map(({ id, skin, hat, slot, name, ready }) => ({ id, skin, hat, slot, name, ready: !!ready })).sort((a, b) => a.slot - b.slot) };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const mode = url.searchParams.get("mode") === "host" ? "host" : "join";
    let room = await this.load();
    const people = this.people();
    const [client, server] = Object.values(new WebSocketPair());
    const refuse = (reason) => { this.ctx.acceptWebSocket(server); this.send(server, { t: "error", reason }); server.close(4000, reason); return new Response(null, { status: 101, webSocket: client }); };

    if (room && room.phase !== "lobby" && Date.now() - room.startAt > RACE_TIMEOUT_MS) { room.phase = "lobby"; room.run = null; }
    if (!people.length) room = null; // nobody left: the code is free again
    if (mode === "host" && room) return refuse("taken");
    if (mode === "join" && !room) return refuse("nobody");
    if (room && people.length >= MAX_PLAYERS) return refuse("full");
    if (room && room.phase !== "lobby") return refuse("racing");

    if (!room) {
      await this.ctx.storage.deleteAll();
      room = this.room = { phase: "lobby", host: null, track: "meadow", cup: "", run: null, diff: "easy", startAt: 0, finished: [], nextId: 1 };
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
        if (room.phase === "racing") break;
        me.ready = !!msg.on;
        ws.serializeAttachment(me); this.broadcast(this.roomMsg());
        if (room.phase === "break" && this.people().every((p) => p.ready)) await this.go(room);
        break;
      case "settings":
        if (!isHost || room.phase !== "lobby") break;
        room.track = pick(msg.track, TRACKS, room.track); room.diff = pick(msg.diff, DIFFS, room.diff);
        if (msg.cup != null) room.cup = CUPS[msg.cup] ? msg.cup : "";
        await this.save(); this.broadcast(this.roomMsg());
        break;
      case "start": {
        if (!isHost || room.phase !== "lobby") break;
        // the host can only start once every friend has tapped Ready
        if (this.people().some((p) => p.id !== room.host && !p.ready)) { this.send(ws, { t: "notready" }); break; }
        room.run = room.cup ? { id: room.cup, i: -1, pts: [0, 0, 0, 0], last: null, done: false } : null;
        await this.go(room);
        break;
      }
      case "pos": { // positions, passed straight on (the host also sends the computer penguins)
        if (room.phase !== "racing" || !Array.isArray(msg.s)) break;
        const s = msg.s.filter((p) => p && (p.id === me.id || (isHost && /^ai\d$/.test(p.id)))).slice(0, 4);
        if (s.length) this.broadcast({ t: "pos", s }, ws);
        if (room.run) for (const p of s) { const k = p.id === me.id ? me.slot : +p.id[2] % 4; if (p.p > this.prog[k]) this.prog[k] = p.p; }
        break;
      }
      case "finish": { // first to report crossing the line gets the higher place
        if (room.phase !== "racing") break;
        const who = msg.id === me.id || (isHost && /^ai\d$/.test(msg.id)) ? msg.id : null;
        if (!who || room.finished.includes(who)) break;
        room.finished.push(who);
        this.broadcast({ t: "order", ids: room.finished });
        if (room.run) {
          room.places = room.places || [];
          const k = who === me.id ? me.slot : +who[2] % 4;
          if (!room.places.includes(k)) room.places.push(k);
          // once a player is home, the others have a while to finish
          if (who === me.id && !room.closing) { room.closing = true; await this.ctx.storage.setAlarm(Date.now() + CUP_LAST_MS); }
        }
        await this.maybeBackToLobby(room);
        break;
      }
      case "lobby": // host can always bring everyone back to the lobby
        if (!isHost) break;
        room.phase = "lobby"; room.run = null; this.unready(); await this.save(); this.broadcast(this.roomMsg());
        break;
    }
  }

  // start a race (or the next race of a cup)
  async go(room) {
    room.phase = "racing"; room.finished = []; room.places = []; room.closing = false; this.prog = [0, 0, 0, 0];
    let track = room.track;
    if (room.run) {
      room.run.i++; room.run.last = null;
      track = CUPS[room.run.id][room.run.i];
      await this.ctx.storage.setAlarm(Date.now() + RACE_TIMEOUT_MS);
    }
    room.startAt = Date.now() + (room.run ? CUP_COUNTDOWN_MS : COUNTDOWN_MS);
    await this.save();
    this.broadcast({ t: "go", startAt: room.startAt, track, diff: room.diff, host: room.host, players: this.roomMsg().players, cup: room.run });
  }

  // a cup race is over: give out the points, then a break, or back to the lobby after the last race
  async cupRaceOver(room) {
    const run = room.run, rest = [0, 1, 2, 3].filter((k) => !room.places.includes(k)).sort((a, b) => this.prog[b] - this.prog[a]);
    run.last = [];
    [...room.places, ...rest].forEach((slot, i) => { run.last[slot] = i + 1; run.pts[slot] += CUP_PTS[i]; });
    run.done = run.i >= CUPS[run.id].length - 1;
    this.unready();
    const nextAt = Date.now() + CUP_BREAK_MS;
    this.broadcast({ t: "cup", run, nextAt });
    if (run.done) { room.phase = "lobby"; room.run = null; await this.ctx.storage.deleteAlarm(); }
    else { room.phase = "break"; await this.ctx.storage.setAlarm(nextAt); }
    this.broadcast(this.roomMsg());
  }

  // time's up: for finishing a cup race, or for the break between two
  async alarm() {
    const room = await this.load();
    if (!room || !room.run || !this.people().length) return;
    if (room.phase === "racing") { await this.cupRaceOver(room); await this.save(); }
    else if (room.phase === "break") await this.go(room);
  }

  // once every player still here has finished, the room is ready for another race
  async maybeBackToLobby(room, ids = this.people().map((p) => p.id)) {
    if (room.phase === "racing" && ids.every((id) => room.finished.includes(id))) {
      if (room.run) { await this.cupRaceOver(room); await this.save(); return; }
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
    if (room.phase === "break" && rest.every((p) => p.ready)) { await this.go(room); return; }
    await this.maybeBackToLobby(room, rest.map((p) => p.id));
  }
}
