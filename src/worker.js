// Daberna — Telegram Mini App backend (Cloudflare Worker + Durable Object)
// نسخه ۱: بدون پول. مدیر اتاق می‌سازد، لینک می‌دهد، بازیکن‌ها کارت انتخاب می‌کنند،
// مدیر شروع می‌کند، سرور عدد می‌کشد و ادعای «تک‌خط» و «دبرنا» را بررسی می‌کند.

import { DurableObject } from "cloudflare:workers";

const enc = new TextEncoder();
const GRACE_MS = 10000; // فرصت دبرنای هم‌زمان
const MAX_CARDS = 100;
const DEFAULT_INTERVAL = 5000; // فاصله بین اعداد (میلی‌ثانیه)

// ---------- ابزارها ----------
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

function randInt(n) {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] % n;
}
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
function range(lo, hi) {
  const out = [];
  for (let i = lo; i <= hi; i++) out.push(i);
  return out;
}
function roomCode() {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < 6; i++) s += abc[randInt(abc.length)];
  return s;
}

// کارت کلاسیک: ۳ ردیف × ۹ ستون، هر ردیف ۵ عدد، جمعاً ۱۵ عدد از ۱ تا ۹۰
export function genCard() {
  const colRange = (c) => (c === 0 ? [1, 9] : c === 8 ? [80, 90] : [c * 10, c * 10 + 9]);
  let layout;
  for (;;) {
    layout = [0, 1, 2].map(() => shuffle(range(0, 8)).slice(0, 5));
    if (new Set(layout.flat()).size === 9) break; // هر ستون حداقل یک عدد
  }
  const rows = [0, 1, 2].map(() => Array(9).fill(null));
  for (let c = 0; c < 9; c++) {
    const rs = [0, 1, 2].filter((r) => layout[r].includes(c));
    const [lo, hi] = colRange(c);
    const nums = shuffle(range(lo, hi)).slice(0, rs.length).sort((a, b) => a - b);
    rs.forEach((r, i) => (rows[r][c] = nums[i]));
  }
  return rows;
}
const rowNums = (row) => row.filter((x) => x !== null);
const cardNums = (card) => card.flat().filter((x) => x !== null);

// ---------- احراز هویت تلگرام ----------
async function hmac(keyBytes, data) {
  const key = await crypto.subtle.importKey(
    "raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

async function verifyInitData(initData, env) {
  if (!initData) return null;
  // حالت تست در مرورگر معمولی (فقط وقتی DEV_MODE=1 باشد)
  if (env.DEV_MODE === "1" && initData.startsWith("dev:")) {
    const [, id, name] = initData.split(":");
    return { id: Number(id) || 1, first_name: decodeURIComponent(name || "مهمان") };
  }
  if (!env.BOT_TOKEN) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get("hash");
  if (!hash) return null;
  p.delete("hash");
  const dcs = [...p.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = await hmac(enc.encode("WebAppData"), env.BOT_TOKEN);
  if (hex(await hmac(secret, dcs)) !== hash) return null;
  const authDate = Number(p.get("auth_date") || 0);
  if (Date.now() / 1000 - authDate > 7 * 86400) return null;
  try {
    return JSON.parse(p.get("user"));
  } catch {
    return null;
  }
}
const displayName = (u) =>
  [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || `کاربر ${u.id}`;

function isAdmin(user, env) {
  const ids = String(env.ADMIN_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  // سخت‌گیرانه: اگر ADMIN_IDS خالی باشد هیچ‌کس نمی‌تواند اتاق بسازد
  return ids.includes(String(user.id));
}

async function tg(env, method, body) {
  if (!env.BOT_TOKEN) return null;
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json().catch(() => null);
}

const FA = "۰۱۲۳۴۵۶۷۸۹";
const fa = (n) => String(n).replace(/[0-9]/g, (d) => FA[d]);
const GROUP_EDIT_GAP = 3000; // حداقل فاصله ویرایش پیام گروه (محدودیت تلگرام)

function inviteLink(env, origin, code) {
  if (env.BOT_USERNAME && env.APP_SHORTNAME)
    return `https://t.me/${env.BOT_USERNAME}/${env.APP_SHORTNAME}?startapp=${code}`;
  if (env.BOT_USERNAME) return `https://t.me/${env.BOT_USERNAME}?start=${code}`;
  return `${origin}/?room=${code}`;
}

// ---------- Worker ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/api/me" && request.method === "POST") {
        const { initData } = await request.json();
        const user = await verifyInitData(initData, env);
        if (!user) return json({ error: "auth" }, 401);
        return json({ user: { id: user.id, name: displayName(user) }, isAdmin: isAdmin(user, env) });
      }

      if (path === "/api/room" && request.method === "POST") {
        const { initData } = await request.json();
        const user = await verifyInitData(initData, env);
        if (!user) return json({ error: "auth" }, 401);
        if (!isAdmin(user, env)) return json({ error: "فقط مدیر می‌تواند اتاق بسازد" }, 403);
        const code = roomCode();
        const stub = env.ROOM.get(env.ROOM.idFromName(code));
        await stub.init(code, { id: user.id, name: displayName(user) });
        return json({ code, link: inviteLink(env, url.origin, code) });
      }

      if (path === "/ws") {
        if (request.headers.get("Upgrade") !== "websocket")
          return new Response("Expected websocket", { status: 426 });
        const code = (url.searchParams.get("room") || "").toUpperCase();
        if (!/^[A-Z0-9]{6}$/.test(code)) return new Response("bad room", { status: 400 });
        const user = await verifyInitData(url.searchParams.get("initData"), env);
        if (!user) return new Response("auth", { status: 401 });
        const stub = env.ROOM.get(env.ROOM.idFromName(code));
        const headers = new Headers(request.headers);
        headers.set("X-User", JSON.stringify({ id: user.id, name: displayName(user), username: user.username || "" }));
        headers.set("X-Invite", inviteLink(env, url.origin, code));
        return stub.fetch(new Request(request.url, { headers }));
      }

      // وب‌هوک بات: جواب /start با دکمه باز کردن بازی
      if (path === "/bot/webhook" && request.method === "POST") {
        if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET)
          return new Response("forbidden", { status: 403 });
        const update = await request.json();
        const msg = update.message;
        const isGroup = msg && (msg.chat.type === "group" || msg.chat.type === "supergroup");
        if (isGroup && typeof msg.text === "string" && /^\/daberna(@\w+)?(\s|$)/i.test(msg.text)) {
          const to = msg.text.split(/\s/)[0].split("@")[1];
          if (to && env.BOT_USERNAME && to.toLowerCase() !== env.BOT_USERNAME.toLowerCase())
            return new Response("ok");
          const from = msg.from || {};
          if (!isAdmin(from, env)) {
            await tg(env, "sendMessage", {
              chat_id: msg.chat.id,
              message_thread_id: msg.message_thread_id,
              reply_to_message_id: msg.message_id,
              text: "⛔️ فقط مدیرهای دبرنا می‌توانند اتاق بسازند.",
            });
            return new Response("ok");
          }
          const code = roomCode();
          const stub = env.ROOM.get(env.ROOM.idFromName(code));
          await stub.init(code, { id: from.id, name: displayName(from) });
          await stub.attachGroup(msg.chat.id, msg.message_thread_id || null, inviteLink(env, url.origin, code));
          return new Response("ok");
        }
        if (msg && msg.chat && msg.chat.type === "private" && typeof msg.text === "string" && msg.text.startsWith("/start")) {
          const param = msg.text.split(" ")[1] || "";
          const appUrl = `${url.origin}/${/^[A-Z0-9]{6}$/i.test(param) ? `?room=${param.toUpperCase()}` : ""}`;
          await tg(env, "sendMessage", {
            chat_id: msg.chat.id,
            text: param ? "🎲 برای ورود به اتاق دکمه زیر را بزن" : "🎲 به دبرنا خوش آمدی!",
            reply_markup: { inline_keyboard: [[{ text: "🎮 ورود به بازی", web_app: { url: appUrl } }]] },
          });
        }
        return new Response("ok");
      }

      // یک بار بعد از دیپلوی باز کن: /setup?key=WEBHOOK_SECRET
      if (path === "/setup") {
        if (!env.WEBHOOK_SECRET || url.searchParams.get("key") !== env.WEBHOOK_SECRET)
          return new Response("forbidden", { status: 403 });
        const a = await tg(env, "setWebhook", {
          url: `${url.origin}/bot/webhook`,
          secret_token: env.WEBHOOK_SECRET,
          allowed_updates: ["message"],
        });
        const b = await tg(env, "setChatMenuButton", {
          menu_button: { type: "web_app", text: "دبرنا", web_app: { url: `${url.origin}/` } },
        });
        const c = await tg(env, "setMyCommands", {
          commands: [{ command: "daberna", description: "ساخت اتاق دبرنا در گروه (فقط مدیر)" }],
          scope: { type: "all_group_chats" },
        });
        return json({ webhook: a, menuButton: b, groupCommands: c });
      }

      // عکس کارت برنده (از گوشی برنده) → ارسال در گروه
      if (path === "/api/winphoto" && request.method === "POST") {
        const fd = await request.formData();
        const user = await verifyInitData(fd.get("initData"), env);
        if (!user) return json({ error: "auth" }, 401);
        const code = String(fd.get("room") || "").toUpperCase();
        if (!/^[A-Z0-9]{6}$/.test(code)) return json({ error: "bad room" }, 400);
        const photo = fd.get("photo");
        if (!photo || typeof photo === "string" || photo.size > 2_000_000) return json({ error: "bad photo" }, 400);
        const stub = env.ROOM.get(env.ROOM.idFromName(code));
        const res = await stub.winPhoto(String(user.id), String(fd.get("token") || ""), await photo.arrayBuffer());
        return json(res);
      }

      if (path === "/api/health") return json({ ok: true });

      return env.ASSETS.fetch(request);
    } catch (e) {
      return json({ error: String(e && e.message ? e.message : e) }, 500);
    }
  },
};

// ---------- اتاق (Durable Object) ----------
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.s = null;
    ctx.blockConcurrencyWhile(async () => {
      this.s = (await ctx.storage.get("s")) || null;
    });
  }

  async save() {
    await this.ctx.storage.put("s", this.s);
  }

  async init(code, host) {
    if (this.s) return { code };
    this.s = {
      code,
      host,
      status: "lobby", // lobby | running | paused | ended
      players: {}, // uid -> { name, cards: [] }
      bag: [],
      drawn: [],
      interval: DEFAULT_INTERVAL,
      lineWinners: [],
      fullWinners: [],
      banned: [],
      cardsLocked: false,
      roomClosed: false,
      createdAt: Date.now(),
    };
    await this.save();
    return { code };
  }

  // ---------- حالت گروهی ----------
  async attachGroup(chatId, threadId, invite) {
    if (!this.s) return;
    this.s.group = { chatId, threadId, msgId: null, invite, lastEdit: 0, pending: false };
    await this.save();
    await this.postGroup();
  }

  groupText() {
    const s = this.s;
    const ps = Object.values(s.players);
    const cards = ps.reduce((a, p) => a + p.cards.length, 0);
    const L = [`🎲 دبرنا — اتاق ${s.code}`, `میزبان: ${s.host.name}`];
    if (s.status === "lobby") {
      L.push(`👥 ${fa(ps.length)} نفر · 🃏 ${fa(cards)} کارت`);
      L.push(s.roomClosed ? "🚪 ورود بسته است" : "⏳ منتظر شروع… برای ورود دکمه زیر را بزن");
    } else {
      const last = s.drawn[s.drawn.length - 1];
      L.push(s.status === "ended" ? "🏁 بازی تمام شد" : s.status === "paused" ? "⏸ مکث" : "▶️ در حال بازی");
      if (last) L.push(`🔵 آخرین عدد: ${fa(last)}`);
      L.push(`📊 ${fa(s.drawn.length)} عدد از ۹۰ · 👥 ${fa(ps.length)} نفر · 🃏 ${fa(cards)} کارت`);
      if (s.drawn.length) L.push("آمده‌ها: " + [...s.drawn].sort((a, b) => a - b).map(fa).join("، "));
    }
    for (const w of s.lineWinners || []) L.push(`🏅 تک‌خط: ${w.name}`);
    for (const w of s.fullWinners || []) L.push(`🏆 دبرنا: ${w.name}`);
    return L.join("\n");
  }

  groupKb() {
    const s = this.s;
    if (s.status === "ended") return { inline_keyboard: [[{ text: "🎮 باز کردن اتاق", url: s.group.invite }]] };
    return { inline_keyboard: [[{ text: "🎮 ورود به بازی", url: s.group.invite }]] };
  }

  async postGroup() {
    const g = this.s && this.s.group;
    if (!g) return;
    const r = await tg(this.env, "sendMessage", {
      chat_id: g.chatId,
      message_thread_id: g.threadId || undefined,
      text: this.groupText(),
      reply_markup: this.groupKb(),
    }).catch(() => null);
    if (r && r.ok) {
      g.msgId = r.result.message_id;
      g.lastEdit = Date.now();
      g.pending = false;
      await this.save();
    }
  }

  // ویرایش پیام گروه با فاصله حداقل ۳ ثانیه؛ اگر زود بود، بعداً با alarm
  async touchGroup(force) {
    const g = this.s && this.s.group;
    if (!g || !g.msgId) return;
    const now = Date.now();
    if (!force && now - g.lastEdit < GROUP_EDIT_GAP) {
      if (!g.pending) {
        g.pending = true;
        await this.save();
        if (this.s.status !== "running") {
          const cur = await this.ctx.storage.getAlarm();
          if (!cur) await this.ctx.storage.setAlarm(g.lastEdit + GROUP_EDIT_GAP);
        }
      }
      return;
    }
    g.lastEdit = now;
    g.pending = false;
    await this.save();
    await tg(this.env, "editMessageText", {
      chat_id: g.chatId,
      message_id: g.msgId,
      text: this.groupText(),
      reply_markup: this.groupKb(),
    }).catch(() => null);
  }

  async winPhoto(uid, token, buf) {
    const s = this.s;
    const req = s && s.photoReqs && s.photoReqs[token];
    if (!s || !s.group) return { ok: false, why: "no-group" };
    if (!req) return { ok: false, why: "no-token" };
    if (req.uid !== uid) return { ok: false, why: "not-winner" };
    const g = s.group;
    const form = new FormData();
    form.append("chat_id", String(g.chatId));
    if (g.threadId) form.append("message_thread_id", String(g.threadId));
    if (g.msgId) form.append("reply_parameters", JSON.stringify({ message_id: g.msgId, allow_sending_without_reply: true }));
    form.append("caption", req.caption);
    form.append("photo", new Blob([buf], { type: "image/png" }), "card.png");
    const r = await fetch(`https://api.telegram.org/bot${this.env.BOT_TOKEN}/sendPhoto`, { method: "POST", body: form })
      .then((x) => x.json()).catch((e) => ({ ok: false, description: String(e) }));
    if (r && r.ok) { delete s.photoReqs[token]; await this.save(); return { ok: true }; }
    return { ok: false, why: (r && r.description) || "telegram" };
  }

  async announceGroup(text) {
    const g = this.s && this.s.group;
    if (!g) return;
    await tg(this.env, "sendMessage", {
      chat_id: g.chatId,
      message_thread_id: g.threadId || undefined,
      reply_to_message_id: g.msgId || undefined,
      text,
    }).catch(() => null);
  }

  async fetch(request) {
    if (!this.s) return new Response("room not found", { status: 404 });
    const user = JSON.parse(request.headers.get("X-User"));
    this.invite = request.headers.get("X-Invite") || "";
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const uid = String(user.id);
    const s = this.s;
    s.banned = s.banned || [];

    // مسدود یا اتاق بسته
    const isHost = this.isHost(uid);
    if (!isHost && (s.banned.includes(uid) || (s.roomClosed && !s.players[uid]))) {
      server.accept();
      server.send(JSON.stringify({ type: "kicked", reason: s.banned.includes(uid) ? "banned" : "closed" }));
      server.close(4001, "blocked");
      return new Response(null, { status: 101, webSocket: client });
    }

    this.ctx.acceptWebSocket(server, [uid]);
    server.serializeAttachment({ uid, name: user.name, invite: this.invite });

    if (s.status === "lobby" && !s.players[uid]) {
      s.players[uid] = { name: user.name, username: user.username || "", cards: [genCard()], warns: 0 };
      await this.save();
    } else if (s.players[uid]) {
      s.players[uid].name = user.name;
      s.players[uid].username = user.username || "";
    }
    this.broadcast();
    this.ctx.waitUntil(this.touchGroup());
    return new Response(null, { status: 101, webSocket: client });
  }

  isHost(uid) {
    return String(this.s.host.id) === String(uid);
  }

  online(uid) {
    return this.ctx.getWebSockets(String(uid)).length > 0;
  }

  viewFor(uid, invite) {
    const s = this.s;
    const players = Object.entries(s.players).map(([id, p]) => ({
      id,
      name: p.name,
      username: p.username || "",
      cards: p.cards.length,
      warns: p.warns || 0,
      online: this.online(id),
      host: this.isHost(id),
    }));
    return {
      type: "state",
      code: s.code,
      invite,
      status: s.status,
      host: s.host,
      isHost: this.isHost(uid),
      players,
      totalCards: players.reduce((a, p) => a + p.cards, 0),
      drawn: s.drawn,
      interval: s.interval,
      lineWinners: s.lineWinners,
      fullWinners: s.fullWinners,
      graceLeft: s.status === "ended" ? Math.max(0, (s.graceUntil || 0) - Date.now()) : 0,
      me: s.players[uid] ? { id: uid, cards: s.players[uid].cards } : { id: uid, cards: [], spectator: true },
      maxCards: MAX_CARDS,
      cardsLocked: !!s.cardsLocked,
      roomClosed: !!s.roomClosed,
    };
  }

  send(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }

  broadcast(extra) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() || {};
      this.send(ws, this.viewFor(a.uid, a.invite));
      if (extra) this.send(ws, extra);
    }
  }

  async webSocketMessage(ws, raw) {
    await this.handleMessage(ws, raw);
    let act = "";
    try { act = JSON.parse(raw).action; } catch {}
    if (["setCards", "hostSetCards", "lockRoom", "kick", "ban", "warn", "pause", "resume"].includes(act))
      await this.touchGroup();
    else if (act === "start") await this.touchGroup(true);
    else if (act === "newGame" && this.s.group) await this.postGroup();
  }

  async handleMessage(ws, raw) {
    const a = ws.deserializeAttachment() || {};
    const uid = a.uid;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const s = this.s;
    const err = (text) => this.send(ws, { type: "error", text });

    switch (m.action) {
      case "ping":
        return this.send(ws, { type: "pong" });

      case "setCards": {
        if (s.status !== "lobby") return err("بازی شروع شده و کارت را نمی‌شود عوض کرد");
        if (!s.players[uid]) return err("شما در این اتاق نیستید");
        if (s.cardsLocked && !this.isHost(uid)) return err("🔒 مدیر کارت‌ها را قفل کرده");
        const n = Math.max(1, Math.min(MAX_CARDS, Number(m.count) || 1));
        const cur = s.players[uid].cards;
        if (n > cur.length) for (let i = cur.length; i < n; i++) cur.push(genCard());
        else cur.length = n;
        await this.save();
        return this.broadcast();
      }

      case "reroll": {
        if (s.status !== "lobby") return err("بعد از شروع بازی نمی‌شود کارت عوض کرد");
        if (!s.players[uid]) return;
        if (s.cardsLocked && !this.isHost(uid)) return err("🔒 مدیر کارت‌ها را قفل کرده");
        const cards = s.players[uid].cards;
        const i = Number.isInteger(m.index) ? m.index : -1;
        if (i >= 0 && i < cards.length) cards[i] = genCard();
        else for (let k = 0; k < cards.length; k++) cards[k] = genCard();
        await this.save();
        return this.broadcast();
      }

      case "start": {
        if (!this.isHost(uid)) return err("فقط مدیر اتاق می‌تواند بازی را شروع کند");
        if (s.status !== "lobby") return;
        const withCards = Object.values(s.players).filter((p) => p.cards.length > 0);
        if (withCards.length < 1) return err("هنوز کسی کارت ندارد");
        s.status = "running";
        s.bag = shuffle(range(1, 90));
        s.drawn = [];
        s.startedAt = Date.now();
        await this.save();
        await this.ctx.storage.setAlarm(Date.now() + 3000);
        return this.broadcast({ type: "event", kind: "start" });
      }

      case "pause": {
        if (!this.isHost(uid) || s.status !== "running") return;
        s.status = "paused";
        await this.ctx.storage.deleteAlarm();
        await this.save();
        return this.broadcast({ type: "event", kind: "pause" });
      }

      case "resume": {
        if (!this.isHost(uid) || s.status !== "paused") return;
        s.status = "running";
        await this.save();
        await this.ctx.storage.setAlarm(Date.now() + 1500);
        return this.broadcast({ type: "event", kind: "resume" });
      }

      case "speed": {
        if (!this.isHost(uid)) return;
        s.interval = Math.max(2000, Math.min(15000, Number(m.ms) || DEFAULT_INTERVAL));
        await this.save();
        return this.broadcast();
      }

      case "claim":
        return this.claim(ws, uid, m.kind === "full" ? "full" : "line");

      // ---------- ابزارهای مدیر ----------
      case "hostSetCards": {
        if (!this.isHost(uid)) return;
        if (s.status !== "lobby") return err("بعد از شروع بازی نمی‌شود کارت‌ها را تغییر داد");
        const p = s.players[String(m.uid)];
        if (!p) return;
        const n = Math.max(1, Math.min(MAX_CARDS, Number(m.count) || 1));
        if (n > p.cards.length) for (let i = p.cards.length; i < n; i++) p.cards.push(genCard());
        else p.cards.length = n;
        await this.save();
        this.sendTo(m.uid, { type: "notice", text: `مدیر تعداد کارت‌های شما را ${n} کرد` });
        return this.broadcast();
      }

      case "lockCards": {
        if (!this.isHost(uid)) return;
        s.cardsLocked = !!m.on;
        await this.save();
        return this.broadcast({ type: "notice", text: s.cardsLocked ? "🔒 کارت‌ها قفل شد" : "🔓 کارت‌ها باز شد" });
      }

      case "lockRoom": {
        if (!this.isHost(uid)) return;
        s.roomClosed = !!m.on;
        await this.save();
        return this.broadcast({ type: "notice", text: s.roomClosed ? "🚪 ورود به اتاق بسته شد" : "🚪 ورود به اتاق باز شد" });
      }

      case "warn": {
        if (!this.isHost(uid)) return;
        const target = String(m.uid);
        const p = s.players[target];
        if (!p || this.isHost(target)) return;
        p.warns = (p.warns || 0) + 1;
        await this.save();
        if (p.warns >= 3) {
          await this.removePlayer(target, false, "۳ اخطار گرفتی و از اتاق حذف شدی");
          return this.broadcast({ type: "notice", text: `${p.name} با ۳ اخطار حذف شد` });
        }
        this.sendTo(target, { type: "warn", count: p.warns, text: `⚠️ اخطار ${p.warns} از ۳ از طرف مدیر` });
        return this.broadcast();
      }

      case "kick":
      case "ban": {
        if (!this.isHost(uid)) return;
        const target = String(m.uid);
        if (this.isHost(target) || !s.players[target]) return;
        const name = s.players[target].name;
        await this.removePlayer(target, m.action === "ban",
          m.action === "ban" ? "مدیر شما را از این اتاق مسدود کرد" : "مدیر شما را از اتاق حذف کرد");
        return this.broadcast({ type: "notice", text: `${name} ${m.action === "ban" ? "مسدود" : "حذف"} شد` });
      }

      case "newGame": {
        // مدیر بعد از پایان، همان اتاق را برای دست بعد آماده می‌کند
        if (!this.isHost(uid) || s.status !== "ended") return;
        s.status = "lobby";
        s.bag = [];
        s.drawn = [];
        s.lineWinners = [];
        s.fullWinners = [];
        s.graceUntil = 0;
        for (const p of Object.values(s.players)) p.cards = p.cards.map(() => genCard());
        await this.save();
        return this.broadcast({ type: "event", kind: "newGame" });
      }
    }
  }

  sendTo(uid, obj) {
    for (const w of this.ctx.getWebSockets(String(uid))) this.send(w, obj);
  }

  async removePlayer(target, ban, text) {
    const s = this.s;
    delete s.players[target];
    if (ban && !s.banned.includes(target)) s.banned.push(target);
    await this.save();
    for (const w of this.ctx.getWebSockets(target)) {
      this.send(w, { type: "kicked", reason: ban ? "banned" : "kicked", text });
      try { w.close(4000, "kicked"); } catch {}
    }
  }

  async claim(ws, uid, kind) {
    const s = this.s;
    const err = (text) => this.send(ws, { type: "claimResult", ok: false, kind, text });
    // بعد از اولین دبرنا چند ثانیه فرصت برای برنده‌های هم‌زمان (بدون عدد جدید)
    const inGrace = s.status === "ended" && (s.graceUntil || 0) > Date.now();
    if (s.status !== "running" && s.status !== "paused" && !inGrace) return err("بازی در جریان نیست");
    const p = s.players[uid];
    if (!p) return err("شما کارت ندارید");
    const list = kind === "line" ? s.lineWinners : s.fullWinners;
    if (list.some((w) => w.uid === uid)) return err("شما قبلاً برنده شدید");
    // برنده مشترک فقط اگر بعد از اولین برنده هنوز عدد جدیدی نیامده باشد
    if (list.length && list[0].afterNumbers !== s.drawn.length)
      return err(kind === "line" ? "تک‌خط قبلاً گرفته شده" : "دبرنا قبلاً گرفته شده");

    const drawn = new Set(s.drawn);
    let hit = -1;
    p.cards.forEach((card, idx) => {
      if (hit >= 0) return;
      const ok =
        kind === "line"
          ? card.some((row) => rowNums(row).every((n) => drawn.has(n)))
          : cardNums(card).every((n) => drawn.has(n));
      if (ok) hit = idx;
    });
    if (hit < 0)
      return err(kind === "line" ? "هنوز هیچ ردیفی کامل نشده" : "هنوز کارتی کامل نشده");

    const win = { uid, name: p.name, card: hit + 1, at: Date.now(), afterNumbers: s.drawn.length };
    const shared = list.length > 0;
    list.push(win);
    if (kind === "full" && !shared) {
      s.status = "ended";
      s.graceUntil = Date.now() + GRACE_MS;
      await this.ctx.storage.deleteAlarm();
    }
    await this.save();
    this.broadcast({ type: "event", kind: kind === "line" ? "lineWin" : "fullWin", win });

    // پیام به مدیر اتاق
    const label = kind === "line" ? "تک‌خط" : "دبرنا";
    const t = new Date(win.at).toLocaleTimeString("fa-IR", { timeZone: "Asia/Tehran" });
    await tg(this.env, "sendMessage", {
      chat_id: s.host.id,
      text: `🏆 ${label}!\nبرنده: ${win.name}${p.username ? " (@" + p.username + ")" : ""}\nاتاق: ${s.code}\nکارت شماره: ${win.card} از ${p.cards.length} کارت\nبعد از ${win.afterNumbers} عدد\nساعت: ${t}`,
    }).catch(() => {});

    if (s.group) {
      // از گوشی برنده عکس کارت را بخواه (توکن یک‌بارمصرف)
      const token = crypto.randomUUID();
      s.photoReqs = s.photoReqs || {};
      for (const [k, v] of Object.entries(s.photoReqs)) if (Date.now() - v.at > 300000) delete s.photoReqs[k];
      s.photoReqs[token] = {
        uid, at: Date.now(),
        caption: `${kind === "line" ? "🏅 تک‌خط" : "🏆 دبرنا"} — ${win.name}${p.username ? " (@" + p.username + ")" : ""}\nکارت ${fa(win.card)} · اتاق ${s.code}`,
      };
      await this.save();
      this.send(ws, { type: "winPhotoReq", token, kind, card: hit, afterNumbers: win.afterNumbers, code: s.code, name: win.name });
      await this.announceGroup(
        `${kind === "line" ? "🏅" : "🎉"} ${win.name}${p.username ? " (@" + p.username + ")" : ""} ${label} زد!${shared ? " (برنده مشترک 🤝)" : ""}\nکارت ${fa(win.card)} · بعد از ${fa(win.afterNumbers)} عدد`
      );
      await this.touchGroup(true);
    }
  }

  async alarm() {
    const s = this.s;
    if (!s) return;
    if (s.status !== "running") {
      if (s.group && s.group.pending) await this.touchGroup(true);
      return;
    }
    if (s.bag.length === 0) {
      s.status = "ended";
      await this.save();
      this.broadcast({ type: "event", kind: "bagEmpty" });
      return this.touchGroup(true);
    }
    const n = s.bag.pop();
    s.drawn.push(n);
    await this.save();
    this.broadcast({ type: "draw", n, count: s.drawn.length });
    await this.touchGroup();
    await this.ctx.storage.setAlarm(Date.now() + s.interval);
  }

  async webSocketClose(ws) {
    try { ws.close(); } catch {}
    this.broadcast();
  }
  async webSocketError() {
    this.broadcast();
  }
}
