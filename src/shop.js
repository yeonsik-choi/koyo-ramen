import { DurableObject } from "cloudflare:workers";
import { businessDay, nextDayStart } from "./day.js";
import { createKeys, isPushEndpoint, sendPush } from "./push.js";

const MAX_SIZE = 14; // 한 팀의 최대 인원. 화면의 버튼(public/common.js)도 같은 값을 쓴다.
const MAX_ACTIVE = 200;
const MAX_JOINS = 50; // 한 접속 주소에서 10분 동안. 가게 와이파이를 쓰는 손님은 모두 같은 주소로 보여서 넉넉히 둔다.
const PASSWORD_LENGTH = 6;
const SESSION_SECONDS = 180 * 24 * 3600;
const MINUTE = 60e3;

// 손님이나 직원에게 문구를 그대로 보여 줘도 되는 오류
class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class Shop extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.joins = new Map(); // 접속 주소별 최근 등록 시각. 메모리에만 두고 저장하지 않는다.

    // 닉네임을 받던 때 만든 표가 남아 있으면 버리고 새로 만든다. 날마다 비우는 목록이라 옮겨 담지 않는다.
    if (this.sql.exec("PRAGMA table_info(waits)").toArray().some((column) => column.name === "name")) {
      this.sql.exec("DROP TABLE waits");
    }
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS waits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token TEXT UNIQUE,                 -- 손님 휴대폰이 자기 번호표를 찾는 열쇠. 직원이 넣은 손님은 NULL
        no INTEGER NOT NULL,
        size INTEGER NOT NULL,             -- 인원
        status TEXT NOT NULL,              -- waiting, called, seated, noshow, cancelled
        ord REAL NOT NULL,                 -- 줄 선 순서
        rings INTEGER NOT NULL DEFAULT 0,  -- 부른 횟수
        coming INTEGER NOT NULL DEFAULT 0, -- 손님이 "지금 가겠습니다"를 눌렀는지
        push TEXT,
        created_at INTEGER NOT NULL,
        called_at INTEGER,
        done_at INTEGER,
        done_by TEXT                       -- guest, staff
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS login_tries (ip TEXT NOT NULL, at INTEGER NOT NULL);
    `);

    // 휴대폰이 보내는 생존 신호에는 Shop을 깨우지 않고 바로 답한다.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(nextDayStart(Date.now()));
    });
  }

  async alarm() {
    this.rollover();
    await this.ctx.storage.setAlarm(nextDayStart(Date.now()));
  }

  // ---------- 요청 처리 ----------

  async fetch(request) {
    const url = new URL(request.url);
    try {
      this.rollover();
      const path = url.pathname.slice("/api".length);
      if (request.method === "GET") {
        if (path === "/ws") return await this.openSocket(request, url);
        if (path === "/push-key") return json({ key: (await this.pushKeys()).publicKey });
        if (path === "/staff/me") {
          return json({ hasPassword: this.hasPassword(), signedIn: Boolean(await this.session(request)) });
        }
      }
      if (request.method === "POST") {
        checkOrigin(request, url);
        const body = await readBody(request);
        if (path === "/join") return json(this.join(body, clientIp(request)));
        if (path === "/coming") return json(this.coming(body));
        if (path === "/cancel") return json(this.cancel(body));
        if (path === "/push") return json(this.savePush(body));
        if (path === "/staff/setup") return await this.setUp(body, url);
        if (path === "/staff/login") return await this.logIn(body, request, url);

        const session = await this.session(request);
        if (!session) throw new Refusal(401, "다시 로그인해 주십시오.");
        if (path === "/staff/do") return json(this.act(body, url));
        if (path === "/staff/password") return json(await this.changePassword(body, session));
        if (path === "/staff/logout") return this.logOut(session, url);
      }
      throw new Refusal(404, "없는 주소입니다.");
    } catch (error) {
      if (error instanceof Refusal) return json({ error: error.message }, error.status);
      console.error(error);
      return json({ error: "문제가 생겼습니다. 잠시 후 다시 해 주십시오." }, 500);
    }
  }

  // 하루가 바뀌면 어제 목록을 지우고 1번부터 새로 시작한다. 접수는 직원이 다시 열 때까지 닫아 둔다.
  rollover() {
    const today = businessDay(Date.now());
    if (this.meta("day") === today) return;
    this.sql.exec("DELETE FROM waits");
    this.sql.exec("DELETE FROM login_tries");
    this.sql.exec("DELETE FROM sessions WHERE expires_at < ?", Date.now());
    this.setMeta("day", today);
    this.setMeta("last_no", "0");
    this.setMeta("open", "0");
    this.broadcast();
  }

  // ---------- 손님 ----------

  join({ size, token }, ip) {
    if (!isToken(token)) throw new Refusal(400, "페이지를 새로 고친 뒤 다시 해 주십시오.");
    // 등록은 됐는데 응답만 끊겨 다시 누른 경우. 번호표를 또 만들지 않는다.
    if (this.rows().some((w) => w.token === token)) return { ok: true };
    if (!this.isOpen()) throw new Refusal(409, "지금은 웨이팅을 받지 않고 있습니다.");

    const now = Date.now();
    const recent = (this.joins.get(ip) ?? []).filter((at) => at > now - 10 * MINUTE);
    if (recent.length >= MAX_JOINS) {
      throw new Refusal(429, "등록이 한꺼번에 몰렸습니다. 잠시 후 다시 하거나 직원에게 말씀해 주십시오.");
    }
    this.add(size, token);
    this.joins.set(ip, [...recent, now]);
    this.broadcast();
    return { ok: true };
  }

  coming({ token }) {
    const w = this.pickByToken(token, "called");
    this.sql.exec("UPDATE waits SET coming = 1 WHERE id = ?", w.id);
    this.broadcast();
    return { ok: true };
  }

  cancel({ token }) {
    const w = this.pickByToken(token, "waiting", "called");
    this.finish(w.id, "cancelled", "guest");
    this.broadcast();
    return { ok: true };
  }

  savePush({ token, endpoint }) {
    const w = this.pickByToken(token, "waiting", "called");
    if (!isPushEndpoint(endpoint)) throw new Refusal(400, "이 브라우저에서는 알림을 켤 수 없습니다.");
    this.sql.exec("UPDATE waits SET push = ? WHERE id = ?", endpoint, w.id);
    this.broadcast();
    return { ok: true };
  }

  // ---------- 직원 ----------

  act({ do: what, id, size, to }, url) {
    if (what === "add") {
      this.add(size);
    } else if (what === "open" || what === "close") {
      this.setMeta("open", what === "open" ? "1" : "0");
    } else if (what === "clear") {
      this.sql.exec("DELETE FROM waits");
      this.setMeta("last_no", "0");
    } else if (what === "call") {
      const w = this.pick(id, "waiting", "called");
      this.sql.exec(
        "UPDATE waits SET status = 'called', called_at = COALESCE(called_at, ?), rings = rings + 1, coming = 0 WHERE id = ?",
        Date.now(),
        w.id,
      );
      if (w.push) this.ctx.waitUntil(this.push(w, url));
    } else if (what === "seat") {
      this.finish(this.pick(id, "waiting", "called").id, "seated", "staff");
    } else if (what === "noshow") {
      this.finish(this.pick(id, "called").id, "noshow", "staff");
    } else if (what === "cancel") {
      this.finish(this.pick(id, "waiting", "called").id, "cancelled", "staff");
    } else if (what === "restore") {
      this.restore(this.pick(id, "called", "seated", "noshow", "cancelled"), to);
    } else if (what === "resize") {
      this.sql.exec("UPDATE waits SET size = ? WHERE id = ?", checkSize(size), this.pick(id, "waiting", "called").id);
    } else if (what === "up" || what === "down" || what === "last") {
      this.move(this.pick(id, "waiting", "called"), what);
    } else {
      throw new Refusal(400, "모르는 동작입니다.");
    }
    return this.broadcast();
  }

  restore(w, to) {
    // 방금 누른 "입장"을 되돌릴 때는 부른 상태 그대로, 그 밖에는 다시 대기로 돌린다.
    if (to === "called" && w.called_at) {
      this.sql.exec("UPDATE waits SET status = 'called', done_at = NULL, done_by = NULL WHERE id = ?", w.id);
    } else {
      this.sql.exec(
        "UPDATE waits SET status = 'waiting', called_at = NULL, coming = 0, done_at = NULL, done_by = NULL WHERE id = ?",
        w.id,
      );
    }
  }

  move(w, where) {
    const rows = this.rows();
    if (where === "last") {
      // 지난 손님까지 통틀어 맨 뒤로 보낸다. 그래야 나중에 누군가를 되돌려도 순서가 겹치지 않는다.
      this.sql.exec("UPDATE waits SET ord = ? WHERE id = ?", rows.at(-1).ord + 1, w.id);
      return;
    }
    const line = rows.filter(isActive);
    const at = line.findIndex((other) => other.id === w.id);
    const other = line[where === "up" ? at - 1 : at + 1];
    if (!other) return;
    this.sql.exec("UPDATE waits SET ord = ? WHERE id = ?", other.ord, w.id);
    this.sql.exec("UPDATE waits SET ord = ? WHERE id = ?", w.ord, other.id);
  }

  // ---------- 대기 목록 ----------

  rows() {
    return this.sql.exec("SELECT * FROM waits ORDER BY ord").toArray();
  }

  add(size, token = null) {
    checkSize(size);
    const rows = this.rows();
    if (rows.filter(isActive).length >= MAX_ACTIVE) {
      throw new Refusal(409, "기다리는 손님이 너무 많아 더 등록할 수 없습니다.");
    }
    const no = Number(this.meta("last_no")) + 1;
    this.setMeta("last_no", String(no));
    this.sql.exec(
      "INSERT INTO waits (token, no, size, status, ord, created_at) VALUES (?, ?, ?, 'waiting', ?, ?)",
      token,
      no,
      size,
      (rows.at(-1)?.ord ?? 0) + 1,
      Date.now(),
    );
  }

  pick(id, ...statuses) {
    const w = this.rows().find((row) => row.id === id);
    if (!w || !statuses.includes(w.status)) throw new Refusal(409, "그사이 상태가 바뀌었습니다. 목록을 다시 확인해 주십시오.");
    return w;
  }

  pickByToken(token, ...statuses) {
    const w = isToken(token) && this.rows().find((row) => row.token === token);
    if (!w || !statuses.includes(w.status)) throw new Refusal(409, "그사이 상태가 바뀌었습니다.");
    return w;
  }

  finish(id, status, by) {
    this.sql.exec("UPDATE waits SET status = ?, done_at = ?, done_by = ? WHERE id = ?", status, Date.now(), by, id);
  }

  isOpen() {
    return this.meta("open") === "1";
  }

  meta(key) {
    return this.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value;
  }

  setMeta(key, value) {
    this.sql.exec("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2", key, value);
  }

  // ---------- 화면으로 실시간 전달 ----------

  staffView(rows) {
    return {
      seq: Number(this.meta("seq") ?? 0),
      now: Date.now(),
      open: this.isOpen(),
      waits: rows.map((w) => ({
        id: w.id,
        no: w.no,
        size: w.size,
        status: w.status,
        phone: w.token !== null,
        coming: w.coming === 1,
        rings: w.rings,
        createdAt: w.created_at,
        calledAt: w.called_at,
        doneAt: w.done_at,
        doneBy: w.done_by,
      })),
    };
  }

  // 손님에게는 자기 번호표와 팀 수만 보낸다. 다른 손님의 번호와 인원은 내려보내지 않는다.
  guestView(rows, token) {
    const waiting = rows.filter((w) => w.status === "waiting");
    const mine = token ? rows.find((w) => w.token === token) : undefined;
    return {
      open: this.isOpen(),
      waiting: waiting.length,
      me: mine
        ? {
            token,
            no: mine.no,
            size: mine.size,
            status: mine.status,
            doneBy: mine.done_by,
            ahead: waiting.filter((w) => w.ord < mine.ord).length,
            rings: mine.rings,
            coming: mine.coming === 1,
            push: mine.push !== null,
          }
        : null,
    };
  }

  // 연결된 모든 화면에 새 상태를 보내고, 요청한 직원 화면에 돌려줄 내용을 반환한다.
  // seq는 보낼 때마다 하나씩 커져서, 직원 화면이 늦게 도착한 옛 목록을 가려낼 수 있다.
  broadcast() {
    this.setMeta("seq", String(Number(this.meta("seq") ?? 0) + 1));
    const rows = this.rows();
    const staff = this.staffView(rows);
    for (const ws of this.ctx.getWebSockets()) {
      const who = ws.deserializeAttachment() ?? {};
      try {
        ws.send(JSON.stringify(who.staff ? staff : { ...this.guestView(rows, who.token), turn: who.turn }));
      } catch {
        // 막 끊긴 연결. 휴대폰이 다시 이으면 최신 상태를 받아 간다.
      }
    }
    return staff;
  }

  async openSocket(request, url) {
    if (request.headers.get("upgrade") !== "websocket") throw new Refusal(426, "웹소켓 주소입니다.");
    checkOrigin(request, url);
    const staff = url.searchParams.has("staff") ? await this.session(request) : null;
    if (url.searchParams.has("staff") && !staff) throw new Refusal(401, "다시 로그인해 주십시오.");

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ staff });
    if (staff) server.send(JSON.stringify(this.staffView(this.rows())));
    return new Response(null, { status: 101, webSocket: client });
  }

  // 손님 화면은 연결되면 가지고 있는 열쇠(tokens)를 보내고, 그 번호표의 상태를 받는다.
  // 열쇠가 둘이면 아직 기다리는 쪽을 고른다. 아이폰 홈 화면의 아이콘에는 처음 추가한 날의 열쇠가 계속 남는다.
  // turn은 그대로 돌려줘서, 열쇠를 바꾸기 전에 출발한 옛 상태를 화면이 걸러 내게 한다.
  webSocketMessage(ws, message) {
    if (ws.deserializeAttachment()?.staff) return;
    let hello;
    try {
      hello = Object(JSON.parse(message));
    } catch {
      return;
    }
    // 새로 배포하기 전부터 열려 있던 화면은 열쇠 하나(token)만 보낸다. 그 손님이 번호표를 잃지 않게 함께 받는다.
    const tokens = (Array.isArray(hello.tokens) ? hello.tokens.slice(0, 2) : [hello.token]).filter(isToken);
    const turn = Number(hello.turn) || 0;
    this.rollover();
    const rows = this.rows();
    const mine = rows.filter((w) => tokens.includes(w.token));
    const token = (mine.find(isActive) ?? mine.at(-1))?.token ?? null;
    ws.serializeAttachment({ token, turn });
    ws.send(JSON.stringify({ ...this.guestView(rows, token), turn }));
  }

  webSocketClose(ws, code, reason) {
    const usable = code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code);
    if (usable) ws.close(code, reason);
    else ws.close();
  }

  // ---------- 푸시 알림 ----------

  async pushKeys() {
    const saved = this.meta("push_keys");
    if (saved) return JSON.parse(saved);
    const keys = await createKeys();
    // 키를 만드는 사이 다른 요청이 먼저 저장했으면 그것을 쓴다.
    if (!this.meta("push_keys")) this.setMeta("push_keys", JSON.stringify(keys));
    return JSON.parse(this.meta("push_keys"));
  }

  async push(w, url) {
    try {
      const res = await sendPush(w.push, await this.pushKeys(), `https://${url.host}`);
      if (res.status === 404 || res.status === 410) {
        this.sql.exec("UPDATE waits SET push = NULL WHERE id = ?", w.id);
        this.broadcast();
      } else if (!res.ok) {
        console.error("푸시 실패", res.status, await res.text());
      }
    } catch (error) {
      console.error("푸시 실패", error);
    }
  }

  // ---------- 직원 로그인 ----------

  password() {
    const saved = JSON.parse(this.meta("password") ?? "null");
    return saved?.version === this.env.PASSWORD_VERSION ? saved : null;
  }

  hasPassword() {
    return this.password() !== null;
  }

  async setUp({ password }, url) {
    const saved = await newPassword(password, this.env.PASSWORD_VERSION);
    if (this.hasPassword()) throw new Refusal(409, "비밀번호가 이미 정해져 있습니다. 새로 고침해 주십시오.");
    this.setMeta("password", JSON.stringify(saved));
    this.sql.exec("DELETE FROM sessions");
    this.signOutScreens(() => true);
    return this.logInResponse(url);
  }

  async logIn({ password }, request, url) {
    const ip = clientIp(request);
    const since = Date.now() - 10 * MINUTE;
    const tries = this.sql.exec("SELECT ip FROM login_tries WHERE at > ?", since).toArray();
    if (tries.length >= 50 || tries.filter((t) => t.ip === ip).length >= 5) {
      throw new Refusal(429, "비밀번호를 여러 번 틀려 잠시 막아 두었습니다. 10분 뒤에 다시 해 주십시오.");
    }
    // 확인하기 전에 먼저 센다. 한꺼번에 여러 번 보내 횟수 제한을 피하지 못하게 한다.
    this.sql.exec("INSERT INTO login_tries (ip, at) VALUES (?, ?)", ip, Date.now());
    if (!(await this.isPassword(password))) throw new Refusal(403, "비밀번호가 다릅니다.");
    this.sql.exec("DELETE FROM login_tries WHERE ip = ?", ip);
    return this.logInResponse(url);
  }

  async changePassword({ current, next }, session) {
    if (!(await this.isPassword(current))) throw new Refusal(403, "지금 비밀번호가 다릅니다.");
    this.setMeta("password", JSON.stringify(await newPassword(next, this.env.PASSWORD_VERSION)));
    this.sql.exec("DELETE FROM sessions WHERE hash != ?", session);
    this.signOutScreens((staff) => staff !== session);
    return { ok: true };
  }

  async isPassword(password) {
    const saved = this.password();
    if (!saved || typeof password !== "string") return false;
    const text = new TextEncoder();
    return crypto.subtle.timingSafeEqual(text.encode(await hashPassword(password, saved.salt)), text.encode(saved.hash));
  }

  async logInResponse(url) {
    const token = randomHex(32);
    this.sql.exec(
      "INSERT INTO sessions (hash, expires_at) VALUES (?, ?)",
      await sha256(token),
      Date.now() + SESSION_SECONDS * 1000,
    );
    return json({ ok: true }, 200, { "set-cookie": sessionCookie(token, SESSION_SECONDS, url) });
  }

  logOut(session, url) {
    this.sql.exec("DELETE FROM sessions WHERE hash = ?", session);
    this.signOutScreens((staff) => staff === session);
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0, url) });
  }

  // 로그인한 기기면 세션 식별값을, 아니면 null을 준다.
  async session(request) {
    const token = request.headers.get("cookie")?.match(/(?:^|;\s*)staff=([0-9a-f]{64})/)?.[1];
    if (!token) return null;
    const hash = await sha256(token);
    const [found] = this.sql.exec("SELECT 1 FROM sessions WHERE hash = ? AND expires_at > ?", hash, Date.now()).toArray();
    return found ? hash : null;
  }

  signOutScreens(match) {
    for (const ws of this.ctx.getWebSockets()) {
      const { staff } = ws.deserializeAttachment() ?? {};
      if (staff && match(staff)) ws.close(4401, "signed out");
    }
  }
}

const isActive = (w) => w.status === "waiting" || w.status === "called";
const isToken = (token) => typeof token === "string" && /^[0-9a-f]{32}$/.test(token);
const clientIp = (request) => request.headers.get("cf-connecting-ip") ?? "unknown";

function checkSize(size) {
  if (!Number.isInteger(size) || size < 1 || size > MAX_SIZE) {
    throw new Refusal(400, `인원은 1명부터 ${MAX_SIZE}명까지 고를 수 있습니다.`);
  }
  return size;
}

function checkOrigin(request, url) {
  // 다른 사이트가 직원의 로그인 상태를 빌려 요청하는 것을 막는다.
  if (request.headers.get("origin") !== url.origin) throw new Refusal(403, "이 사이트에서 보낸 요청이 아닙니다.");
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > 4096) throw new Refusal(413, "내용이 너무 깁니다.");
  try {
    return Object(JSON.parse(text));
  } catch {
    throw new Refusal(400, "잘못된 요청입니다.");
  }
}

async function newPassword(password, version) {
  if (typeof password !== "string" || [...password].length < PASSWORD_LENGTH) {
    throw new Refusal(400, `비밀번호는 ${PASSWORD_LENGTH}자 이상으로 정해 주십시오.`);
  }
  const salt = randomHex(16);
  return { version, salt, hash: await hashPassword(password, salt) };
}

async function hashPassword(password, salt) {
  const text = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", text.encode(password.normalize("NFC")), "PBKDF2", false, ["deriveBits"]);
  // 무료 요금제는 요청당 CPU 시간이 짧아 반복 횟수를 낮게 잡았다. 추측 공격은 로그인 횟수 제한으로 막는다.
  const params = { name: "PBKDF2", hash: "SHA-256", salt: text.encode(salt), iterations: 20_000 };
  return hex(await crypto.subtle.deriveBits(params, key, 256));
}

async function sha256(value) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

function sessionCookie(token, maxAge, url) {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `staff=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

const randomHex = (bytes) => hex(crypto.getRandomValues(new Uint8Array(bytes)));
const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers: { "cache-control": "no-store", ...headers } });
}
