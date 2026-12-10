// HOLLOWDEEP online relay, the room logic. Pure JavaScript: no ws, no real timers. A Conn is
// anything with sendText(string), sendBinary(Uint8Array) and close(code, reason); the caller gives
// the clock (now) and a timer function, so the tests run whole rooms in memory.
//
// The shape follows Hotzone (docs/ref/hotzone/src/net/room.ts): a Hub holds Rooms, each
// connection is a Session that must say hello first. Unlike Hotzone the relay does not run the
// game: one player's exe (the host) runs the world, and the relay only FORWARDS bytes:
//   host  -> relay: binary [to:u8][payload]   to = 0 means every guest, else one guest id
//   guest -> relay: binary [payload]          always goes to the host
//   relay -> client: binary [from:u8][payload]
// Text frames are small JSON control messages (hello, welcome, error, peer_join, peer_leave,
// host_left, sping/spong, ping). The relay never looks inside a payload.

export const RELAY_VERSION = 1;
export const ROOM_CODE_LENGTH = 5;
/** Letters that cannot be mistaken for each other when read out (no I, O, 0 or 1). Same as Hotzone. */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** Host plus three guests (the plan's 4 lobby slots). */
export const MAX_PLAYERS = 4;
/** No simulation runs here, so a room costs almost nothing; 50 is still small for a free server. */
export const MAX_ROOMS = 50;
export const ROOMS_PER_ADDRESS = 2;
export const MAX_CONNECTIONS = 200;
export const MAX_PER_ADDRESS = 6;
/** Largest single message, either way (ws closes the socket with 1009 above this). */
export const MAX_PAYLOAD = 32 * 1024;
/** A host sends about 20 state + 15 enemy snapshots + events a second; this is 5x headroom. */
export const MAX_MSGS_PER_SECOND = 240;
export const MAX_BYTES_PER_SECOND = 256 * 1024;
/** Control (text) messages: anything past this is dropped without a word. */
export const MAX_TEXT_PER_SECOND = 10;
export const MAX_TEXT_LENGTH = 1024;
/** Wrong room codes allowed from one address per minute before it has to wait. */
export const MAX_CODE_GUESSES = 10;
export const CODE_GUESS_WINDOW_MS = 60_000;
/** A connection that is not in a room by now is closed. */
export const HELLO_MS = 30_000;
/** The relay measures each member's round trip this often. */
export const PING_EVERY_MS = 2_000;
export const MAX_PING = 9_999;

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/** A room code: trimmed, upper case, 5 letters from the alphabet, or null. */
export function cleanRoomCode(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toUpperCase().replace(/^HD-/, '');
  if (s.length !== ROOM_CODE_LENGTH) return null;
  for (const ch of s) if (!ROOM_CODE_ALPHABET.includes(ch)) return null;
  return s;
}

/** A player name: printable, trimmed, at most 12 characters (the lobby limit in the plan). */
export function cleanName(v) {
  const s = typeof v === 'string' ? v.replace(/[^\p{L}\p{N} _.\-']/gu, '').trim().slice(0, 12) : '';
  return s || 'Player';
}

/** The game's own version string (the host's and the guests' must match exactly). */
export function cleanGameVersion(v) {
  if (typeof v !== 'string') return '';
  return v.replace(/[^A-Za-z0-9._+\-]/g, '').slice(0, 32);
}

/**
 * Checks a text control message from a client. Anything malformed is null (and ignored).
 * hello: { t, v, gv, role: 'host'|'guest', room?, name }
 * spong: { t, n }
 */
export function parseControl(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_TEXT_LENGTH) return null;
  let m;
  try { m = JSON.parse(raw); } catch { return null; }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  switch (m.t) {
    case 'hello': {
      if (m.role !== 'host' && m.role !== 'guest') return null;
      if (!finite(m.v) || !Number.isInteger(m.v)) return null;
      let room;
      if (m.room !== undefined && m.room !== null && m.room !== '') {
        room = cleanRoomCode(m.room);
        if (room === null) return null;
      }
      if (m.role === 'guest' && !room) return null;
      return { t: 'hello', v: m.v, gv: cleanGameVersion(m.gv), role: m.role, room, name: cleanName(m.name) };
    }
    case 'spong':
      return finite(m.n) && Number.isInteger(m.n) && m.n >= 0 ? { t: 'spong', n: m.n } : null;
    default:
      return null;
  }
}

export class Member {
  constructor(id, session, name) {
    this.id = id;
    this.session = session;
    this.name = name;
    /** Round-trip measuring: next ping due, the one in flight (-1 none), smoothed result ms (-1 unknown). */
    this.pingDue = 0;
    this.pingN = 0;
    this.pingSentAt = -1;
    this.ping = -1;
  }
}

export class Room {
  constructor(hub, code, gameVersion, madeBy) {
    this.hub = hub;
    this.code = code;
    this.gameVersion = gameVersion;
    this.madeBy = madeBy;
    /** members[0] is the host while it is connected. */
    this.members = [];
    this.nextId = 1;
    this.host = null;
  }

  get empty() { return this.members.length === 0; }

  add(session, name, isHost) {
    if (this.members.length >= MAX_PLAYERS) return null;
    // Ids 1..255 fit the one-byte header; a room that has churned through them is simply full.
    if (this.nextId > 255) return null;
    const m = new Member(this.nextId++, session, name);
    if (isHost) this.host = m;
    this.members.push(m);
    for (const o of this.members) if (o !== m) o.session.text({ t: 'peer_join', id: m.id, name: m.name });
    return m;
  }

  remove(m) {
    const i = this.members.indexOf(m);
    if (i < 0) return;
    this.members.splice(i, 1);
    if (m === this.host) {
      // No host migration: the game lives in the host's exe. Guests are told, then let go.
      this.host = null;
      const left = this.members.splice(0);
      for (const o of left) {
        o.session.text({ t: 'host_left' });
        o.session.member = null;
        o.session.room = null;
        o.session.conn.close(4000, 'host left');
      }
    } else if (this.host) {
      for (const o of this.members) o.session.text({ t: 'peer_leave', id: m.id });
    }
  }

  find(id) { return this.members.find((m) => m.id === id) ?? null; }

  /** A binary message from a member: forward it, with the sender's id in front. */
  forward(from, data) {
    if (from === this.host) {
      if (data.length < 2) return;   // the target byte plus at least one payload byte
      const to = data[0];
      const out = new Uint8Array(data.length);
      out[0] = from.id;
      out.set(data.subarray(1), 1);
      if (to === 0) {
        for (const m of this.members) if (m !== from) this.hub.deliver(m.session, out);
      } else {
        const m = this.find(to);
        if (m && m !== from) this.hub.deliver(m.session, out);
      }
    } else {
      if (!this.host || data.length < 1) return;
      const out = new Uint8Array(data.length + 1);
      out[0] = from.id;
      out.set(data, 1);
      this.hub.deliver(this.host.session, out);
    }
  }

  /** Sends due pings (one in flight per member). */
  tick(now) {
    for (const m of this.members) {
      if (now < m.pingDue) continue;
      m.pingDue = now + PING_EVERY_MS;
      m.pingN++;
      m.pingSentAt = now;
      m.session.text({ t: 'sping', n: m.pingN });
    }
  }

  pong(m, n, now) {
    if (n !== m.pingN || m.pingSentAt < 0) return;   // late or repeated: ignored
    const sample = Math.min(MAX_PING, Math.max(0, Math.round(now - m.pingSentAt)));
    m.pingSentAt = -1;
    m.ping = m.ping < 0 ? sample : Math.round(m.ping * 0.5 + sample * 0.5);
    m.session.text({ t: 'ping', ms: m.ping });
  }
}

/** One connection: it is not in a room until its hello. */
export class Session {
  constructor(hub, conn, ip = '') {
    this.hub = hub;
    this.conn = conn;
    this.ip = ip;
    this.room = null;
    this.member = null;
    this.closed = false;
    this.windowStart = hub.now();
    this.msgs = 0;
    this.bytes = 0;
    this.texts = 0;
    /** Lag simulation: the last delivery time given to this session (keeps order, like TCP). */
    this.lastDeliverAt = 0;
    this.lagQueue = [];
    this.lagTimer = null;
    this.helloTimer = hub.setTimer(() => { if (!this.member && !this.closed) this.conn.close(4001, 'no hello'); }, HELLO_MS);
  }

  text(obj) {
    if (!this.closed) this.conn.sendText(JSON.stringify(obj));
  }

  error(code, msg) {
    this.text({ t: 'error', code, msg });
  }

  /** Rate limits: true means this message may go on. A flood closes the connection. */
  admit(size, isText) {
    const now = this.hub.now();
    if (now - this.windowStart >= 1000) { this.windowStart = now; this.msgs = 0; this.bytes = 0; this.texts = 0; }
    this.msgs++;
    this.bytes += size;
    if (this.msgs > MAX_MSGS_PER_SECOND || this.bytes > MAX_BYTES_PER_SECOND) {
      this.conn.close(4008, 'rate');
      return false;
    }
    if (isText && ++this.texts > MAX_TEXT_PER_SECOND) return false;
    return true;
  }

  /** A text frame from the client. */
  onText(raw) {
    if (this.closed) return;
    const size = typeof raw === 'string' ? raw.length : 0;
    if (size > MAX_PAYLOAD) { this.conn.close(1009, 'too big'); return; }
    if (!this.admit(size, true)) return;
    const m = parseControl(raw);
    if (!m || (m.t !== 'hello' && !this.member)) {
      if (!this.member) this.error('bad_hello', 'The first message must be a hello.');
      return;
    }
    if (m.t === 'hello') { this.hello(m); return; }
    if (m.t === 'spong' && this.room && this.member) this.room.pong(this.member, m.n, this.hub.now());
  }

  /** A binary frame from the client (only after joining a room). */
  onBinary(data) {
    if (this.closed) return;
    if (data.length > MAX_PAYLOAD) { this.conn.close(1009, 'too big'); return; }
    if (!this.admit(data.length, false)) return;
    if (!this.room || !this.member) return;
    this.room.forward(this.member, data);
  }

  hello(m) {
    const hub = this.hub;
    if (this.member) return;   // one hello per connection
    if (m.v !== RELAY_VERSION) {
      this.error('version', 'This game version cannot use this server. Update the game.');
      this.conn.close(4002, 'version');
      return;
    }
    if (hub.blocked(this.ip)) {
      this.error('blocked', 'Too many wrong room codes. Wait a minute and try again.');
      return;
    }
    let room;
    if (m.role === 'host') {
      room = hub.create(this.ip, m.gv, m.room);
      if (!room) { this.error('busy', 'The server is busy. Try again in a minute.'); return; }
    } else {
      room = hub.rooms.get(m.room);
      if (!room || !room.host) {
        hub.failed(this.ip);
        this.error('not_found', `No game called ${m.room}. Check the code.`);
        return;
      }
      if (room.gameVersion !== m.gv) {
        this.error('version', 'Your game version differs from the host\'s. Both need the same version.');
        return;
      }
    }
    const member = room.add(this, m.name, m.role === 'host');
    if (!member) {
      if (room.empty) hub.remove(room);
      this.error('full', `That game is full (${MAX_PLAYERS} players).`);
      return;
    }
    this.room = room;
    this.member = member;
    hub.clearTimer(this.helloTimer);
    this.text({
      t: 'welcome', v: RELAY_VERSION, room: room.code, you: member.id, host: room.host ? room.host.id : 0,
      role: m.role, peers: room.members.filter((o) => o !== member).map((o) => ({ id: o.id, name: o.name })),
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.hub.clearTimer(this.helloTimer);
    if (this.lagTimer !== null) { this.hub.clearTimer(this.lagTimer); this.lagTimer = null; }
    this.lagQueue.length = 0;
    const room = this.room;
    if (room && this.member) room.remove(this.member);
    if (room && room.empty) this.hub.remove(room);
    this.room = null;
    this.member = null;
  }
}

/** Every room on this server. */
export class Hub {
  /**
   * opts.random: numbers in [0, 1) (crypto on the server, seeded in tests)
   * opts.now: milliseconds clock; opts.setTimer(fn, ms) / opts.clearTimer(handle)
   * opts.lagMs / opts.jitterMs: delay every forwarded binary message (tests only)
   * opts.fixedCodes: a host may ask for its room code (tests only)
   */
  constructor(opts = {}) {
    this.random = opts.random ?? Math.random;
    this.now = opts.now ?? (() => Date.now());
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h));
    this.lagMs = Math.max(0, opts.lagMs ?? 0);
    this.jitterMs = Math.max(0, opts.jitterMs ?? 0);
    this.fixedCodes = !!opts.fixedCodes;
    this.rooms = new Map();
    this.madeBy = new Map();
    this.misses = new Map();
    this.stats = { forwarded: 0, forwardedBytes: 0 };
  }

  connect(conn, ip = '') { return new Session(this, conn, ip); }

  create(ip, gameVersion, wanted) {
    if (this.rooms.size >= MAX_ROOMS) return null;
    const mine = ip ? this.madeBy.get(ip) : undefined;
    if (mine && mine.size >= ROOMS_PER_ADDRESS) return null;
    let code = '';
    if (this.fixedCodes && wanted && !this.rooms.has(wanted)) {
      code = wanted;
    } else {
      do {
        code = '';
        for (let i = 0; i < ROOM_CODE_LENGTH; i++) code += ROOM_CODE_ALPHABET[Math.floor(this.random() * ROOM_CODE_ALPHABET.length)];
      } while (this.rooms.has(code));
    }
    const room = new Room(this, code, gameVersion, ip);
    this.rooms.set(code, room);
    if (ip) {
      if (!this.madeBy.has(ip)) this.madeBy.set(ip, new Set());
      this.madeBy.get(ip).add(code);
    }
    return room;
  }

  remove(room) {
    if (this.rooms.get(room.code) !== room) return;
    this.rooms.delete(room.code);
    const set = this.madeBy.get(room.madeBy);
    set?.delete(room.code);
    if (set && !set.size) this.madeBy.delete(room.madeBy);
  }

  failed(ip) {
    if (!ip) return;
    const now = this.now();
    const m = this.misses.get(ip);
    if (!m || now - m.since > CODE_GUESS_WINDOW_MS) this.misses.set(ip, { n: 1, since: now });
    else m.n++;
  }

  blocked(ip) {
    const m = ip ? this.misses.get(ip) : undefined;
    if (!m) return false;
    if (this.now() - m.since > CODE_GUESS_WINDOW_MS) { this.misses.delete(ip); return false; }
    return m.n >= MAX_CODE_GUESSES;
  }

  /** Sends forwarded bytes, after the simulated lag if any (in order per receiver, like TCP). */
  deliver(session, data) {
    this.stats.forwarded++;
    this.stats.forwardedBytes += data.length;
    if (this.lagMs <= 0 && this.jitterMs <= 0) {
      if (!session.closed) session.conn.sendBinary(data);
      return;
    }
    const now = this.now();
    const delay = Math.max(0, this.lagMs + (this.random() * 2 - 1) * this.jitterMs);
    const at = Math.max(now + delay, session.lastDeliverAt);
    session.lastDeliverAt = at;
    // One queue and one timer per receiver: messages leave strictly in order, like TCP.
    session.lagQueue.push({ at, data });
    if (session.lagTimer === null) this.armLag(session);
  }

  armLag(session) {
    const head = session.lagQueue[0];
    if (!head) { session.lagTimer = null; return; }
    session.lagTimer = this.setTimer(() => {
      session.lagTimer = null;
      const now = this.now();
      while (session.lagQueue.length && session.lagQueue[0].at <= now + 1) {
        const { data } = session.lagQueue.shift();
        if (!session.closed) session.conn.sendBinary(data);
      }
      if (session.closed) { session.lagQueue.length = 0; return; }
      this.armLag(session);
    }, Math.max(0, head.at - this.now()));
  }

  /** Pings; call a few times a second. */
  tick() {
    const now = this.now();
    for (const r of this.rooms.values()) r.tick(now);
  }
}
