'use strict';
/* Sweat With Wilk — standalone bet tracker.
   Dependencies: node:http, node:crypto, global fetch, and @libsql/client
   (Turso/libSQL storage — remote when TURSO_DATABASE_URL is set, else the local DB file). */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createClient } = require('@libsql/client');
/* Web Push is optional at boot: if the package or the VAPID keys are missing,
   the server still runs and the push endpoints report "not configured". */
let webpush = null;
try { webpush = require('web-push'); } catch { webpush = null; }

const PORT = parseInt(process.env.PORT || '3000', 10);
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'app.db');
const PUSH_TOKEN = process.env.PUSH_TOKEN || '';
const PUBLIC_DIR = path.join(__dirname, 'public');
/* Web Push (VAPID). Keys live in env vars on the host; the public key is safe
   to hand to browsers, the private key never leaves the server. */
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:bosscochon1804@gmail.com';
const PUSH_ENABLED = !!(webpush && VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
if (PUSH_ENABLED) {
  try { webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY); }
  catch (e) { console.error('VAPID setup failed: ' + (e && e.message ? e.message : 'unknown')); }
}
const UPLOAD_DIR = path.join(__dirname, 'data', 'uploads');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

/* ---------------- database ---------------- */
/* Data layer — libSQL via @libsql/client. Remote Turso when TURSO_DATABASE_URL
   is set; otherwise the same local SQLite file as before (file: URL). The adapter
   keeps the old node:sqlite call shapes (prepare -> get/all/run) but every method
   is async: get -> first row as a plain object (or undefined), all -> plain rows,
   run -> { lastInsertRowid, changes }. BigInt values are coerced to Number. */
const DB_URL = process.env.TURSO_DATABASE_URL || ('file:' + DB_PATH);
const client = createClient({ url: DB_URL, authToken: process.env.TURSO_AUTH_TOKEN || undefined });
function plainRow(row, columns) {
  const out = {};
  for (const c of columns) {
    const v = row[c];
    out[c] = typeof v === 'bigint' ? Number(v) : v;
  }
  return out;
}
const db = {
  prepare(sql) {
    return {
      async get(...args) {
        const rs = await client.execute({ sql, args });
        return rs.rows.length ? plainRow(rs.rows[0], rs.columns) : undefined;
      },
      async all(...args) {
        const rs = await client.execute({ sql, args });
        return rs.rows.map((r) => plainRow(r, rs.columns));
      },
      async run(...args) {
        const rs = await client.execute({ sql, args });
        return { lastInsertRowid: rs.lastInsertRowid == null ? 0 : Number(rs.lastInsertRowid), changes: rs.rowsAffected };
      },
    };
  },
};
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  email TEXT NOT NULL,
  pass_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recovery_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  code_hash TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  user_id INTEGER PRIMARY KEY,
  default_book TEXT NOT NULL DEFAULT 'Hard Rock Bet',
  starting_bankroll REAL NOT NULL DEFAULT 0,
  unit_size REAL NOT NULL DEFAULT 10
);
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  sportsbook TEXT NOT NULL DEFAULT 'Hard Rock Bet',
  stake REAL NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  boosted_payout REAL,
  combined_override INTEGER,
  status TEXT NOT NULL DEFAULT 'open',
  payout REAL,
  image_file TEXT,
  external_ref TEXT,
  created_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE TABLE IF NOT EXISTS legs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL,
  league TEXT NOT NULL DEFAULT '',
  game_label TEXT NOT NULL DEFAULT '',
  selection TEXT NOT NULL DEFAULT '',
  market TEXT NOT NULL DEFAULT '',
  line TEXT NOT NULL DEFAULT '',
  odds INTEGER NOT NULL DEFAULT -110,
  starts_at TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  event_id TEXT,
  final_value REAL
);
CREATE TABLE IF NOT EXISTS board_plays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  board_date TEXT NOT NULL,
  league TEXT NOT NULL DEFAULT '',
  play TEXT NOT NULL,
  market TEXT NOT NULL DEFAULT '',
  odds INTEGER,
  tier TEXT NOT NULL DEFAULT 'actionable',
  edge_note TEXT NOT NULL DEFAULT '',
  sportsbook TEXT NOT NULL DEFAULT 'Hard Rock Bet',
  verified INTEGER NOT NULL DEFAULT 0,
  verified_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(board_date, league, play)
);
CREATE TABLE IF NOT EXISTS community_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'discussion',
  body TEXT NOT NULL DEFAULT '',
  ticket_id INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS community_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS community_reactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  reaction TEXT NOT NULL,
  UNIQUE(post_id, user_id, reaction)
);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  ticket_id INTEGER,
  event_id TEXT,
  dedupe_key TEXT UNIQUE NOT NULL,
  held_quietly INTEGER NOT NULL DEFAULT 0,
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS alert_prefs (
  user_id INTEGER PRIMARY KEY,
  prefs TEXT NOT NULL DEFAULT '{}',
  quiet_start TEXT NOT NULL DEFAULT '',
  quiet_end TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS alert_subs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  scope TEXT NOT NULL,
  ticket_id INTEGER,
  event_id TEXT,
  on_flag INTEGER NOT NULL DEFAULT 1,
  UNIQUE(user_id, scope, ticket_id, event_id)
);
CREATE TABLE IF NOT EXISTS alert_leg_states (
  leg_id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  state_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS follows (
  follower_id INTEGER NOT NULL,
  followee_id INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  PRIMARY KEY (follower_id, followee_id)
);
CREATE TABLE IF NOT EXISTS potd_record (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  play_date TEXT NOT NULL,
  play TEXT NOT NULL,
  odds INTEGER NOT NULL,
  result TEXT NOT NULL,
  final_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(play_date, play)
);
CREATE TABLE IF NOT EXISTS broadcast_log (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (day, kind)
);
CREATE TABLE IF NOT EXISTS app_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL,
  type TEXT NOT NULL,
  user_id INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS utm_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL,
  session_key TEXT NOT NULL,
  user_id INTEGER,
  utm_source TEXT NOT NULL DEFAULT '(none)',
  utm_medium TEXT NOT NULL DEFAULT '(none)',
  utm_campaign TEXT NOT NULL DEFAULT '(none)',
  hits INTEGER NOT NULL DEFAULT 1,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  UNIQUE(day, session_key, utm_source, utm_medium, utm_campaign)
);
`;

async function initDb() {
  // WAL is a local-file journaling mode; remote Turso manages its own storage.
  if (DB_URL.startsWith('file:')) await client.execute('PRAGMA journal_mode = WAL');
  await client.executeMultiple(SCHEMA_SQL);
  await seedPotdRecord();
  // Older databases predate the SGP combined-odds override — add the column
  // if it is missing. Handlers reference it only when a combined price is
  // actually supplied, and ticketJSON guards on the value.
  try {
    const cols = await client.execute('PRAGMA table_info(tickets)');
    const names = (cols.rows || []).map((r) => r.name);
    if (!names.includes('combined_override')) await client.execute('ALTER TABLE tickets ADD COLUMN combined_override INTEGER');
  } catch { /* best-effort */ }
  // Hot-path indexes (2026-10-15 speed pass). CREATE INDEX IF NOT EXISTS is
  // idempotent, so this is safe on every boot, local file or Turso.
  try {
    for (const sql of [
      'CREATE INDEX IF NOT EXISTS idx_tickets_user ON tickets(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status)',
      'CREATE INDEX IF NOT EXISTS idx_legs_ticket ON legs(ticket_id)',
      'CREATE INDEX IF NOT EXISTS idx_board_plays_date ON board_plays(board_date)',
      'CREATE INDEX IF NOT EXISTS idx_comments_post ON community_comments(post_id)',
      'CREATE INDEX IF NOT EXISTS idx_reactions_post ON community_reactions(post_id)',
      'CREATE INDEX IF NOT EXISTS idx_reactions_user ON community_reactions(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_follows_followee ON follows(followee_id)',
      'CREATE INDEX IF NOT EXISTS idx_utm_sessions_day ON utm_sessions(day)',
      'CREATE INDEX IF NOT EXISTS idx_users_created ON users(created_at)',
      'ALTER TABLE board_plays ADD COLUMN potd INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE board_plays ADD COLUMN edge_pct REAL',
      'ALTER TABLE board_plays ADD COLUMN board_odds INTEGER',
      'ALTER TABLE board_plays ADD COLUMN kill_note TEXT',
      'CREATE INDEX IF NOT EXISTS idx_app_events_day ON app_events(day, type)',
    ]) await client.execute(sql);
  } catch { /* best-effort */ }
}

/* ---------------- small utils ---------------- */
const nowISO = () => new Date().toISOString();
function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function cleanDeep(v) {
  // Repair unpaired surrogates + strip control chars: pasted text (e.g. an emoji
  // mangled by copy/paste) can carry a lone surrogate, which the database rejects
  // with an opaque HTTP 400. Sanitize every JSON body at the door.
  if (typeof v === 'string') return v.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  if (Array.isArray(v)) return v.map(cleanDeep);
  if (v && typeof v === 'object') { for (const k of Object.keys(v)) v[k] = cleanDeep(v[k]); }
  return v;
}
function readBody(req, limitBytes = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(cleanDeep(JSON.parse(raw))); } catch { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}
function parseCookies(req) {
  const out = {};
  const h = req.headers.cookie || '';
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function newSalt() { return crypto.randomBytes(16).toString('hex'); }
function hashCode(code) { return crypto.createHash('sha256').update(code).digest('hex'); }
function makeRecoveryCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const seg = (n) => Array.from(crypto.randomBytes(n)).map((b) => alphabet[b % alphabet.length]).join('');
  return `${seg(4)}-${seg(4)}`;
}
function decimalFromAmerican(odds) {
  odds = Number(odds) || 0;
  if (odds > 0) return 1 + odds / 100;
  if (odds < 0) return 1 + 100 / Math.abs(odds);
  return 1;
}
function money(n) { return Math.round((Number(n) || 0) * 100) / 100; }

/* Eastern Time helpers (ESPN rolls its day on UTC; we query a 3-day ET window) */
function etDateStr(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function etDatesWindow() {
  const out = [];
  const now = new Date();
  for (const off of [-1, 0, 1]) {
    const d = new Date(now.getTime() + off * 86400000);
    out.push(etDateStr(d).replace(/-/g, ''));
  }
  return out;
}
function etHourNow() {
  const s = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false }).format(new Date());
  return parseInt(s, 10) % 24;
}
/* ET day boundaries as UTC ISO instants, so "today" in stats means the
   Eastern calendar day (the app's board day), not the UTC day. Reuses the
   etOffsetMs(Date) helper defined with the leg-time code below. */
function etDayRange(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  let start = Date.UTC(y, m - 1, d) - etOffsetMs(new Date(Date.UTC(y, m - 1, d, 12)));
  start = Date.UTC(y, m - 1, d) - etOffsetMs(new Date(start));
  // ET days are 23–25h across DST, so the end is the next date's midnight.
  const nextStr = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  const [ny, nm, ndd] = nextStr.split('-').map(Number);
  let end = Date.UTC(ny, nm - 1, ndd) - etOffsetMs(new Date(Date.UTC(ny, nm - 1, ndd, 12)));
  end = Date.UTC(ny, nm - 1, ndd) - etOffsetMs(new Date(end));
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}
function etShiftDate(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/* ---------------- UTM session capture + stats (2026-12-08) ----------------
   Privacy-light: a random first-party cookie id (sww_vid) identifies a
   browser. No IP address or User-Agent is stored. (A UA/IP hash fallback
   was rejected: Facebook in-app traffic shares carrier IPs and identical
   UA strings, so hashes would merge distinct visitors. Browsers that
   block cookies count once per hit instead — a small, known overcount.) */
const OWNER_USERNAME = process.env.OWNER_USERNAME || 'Bosscochon1804';
function utmClean(v) {
  const s = String(v || '').trim().slice(0, 100);
  return s || '(none)';
}
async function captureUtmSession(req, res, url, { alwaysLog }) {
  try {
    const hasUtm = ['utm_source', 'utm_medium', 'utm_campaign'].some((k) => url.searchParams.get(k));
    if (!alwaysLog && !hasUtm) return;
    const cookies = parseCookies(req);
    const day = etDateStr();
    let sessionKey = /^[A-Za-z0-9_-]{8,64}$/.test(cookies.sww_vid || '') ? cookies.sww_vid : '';
    if (!sessionKey) {
      sessionKey = crypto.randomBytes(16).toString('hex');
      res.setHeader('Set-Cookie', `sww_vid=${sessionKey}; Path=/; SameSite=Lax; Max-Age=${180 * 86400}`);
    }
    const u = await currentUser(req).catch(() => null);
    const now = nowISO();
    await db.prepare(`INSERT INTO utm_sessions (day, session_key, user_id, utm_source, utm_medium, utm_campaign, hits, first_seen, last_seen)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(day, session_key, utm_source, utm_medium, utm_campaign)
      DO UPDATE SET hits = hits + 1, last_seen = excluded.last_seen, user_id = COALESCE(excluded.user_id, user_id)`)
      .run(day, sessionKey, u ? u.id : null,
        utmClean(url.searchParams.get('utm_source')), utmClean(url.searchParams.get('utm_medium')), utmClean(url.searchParams.get('utm_campaign')),
        now, now);
  } catch { /* analytics must never break a page load */ }
}
async function dauForDay(dateStr) {
  const { start, end } = etDayRange(dateStr);
  // Daily active = distinct non-owner users with any recorded activity that
  // ET day: sign-in (sessions), a ticket, a community post/comment, or a
  // UTM-captured visit while signed in. Reactions carry no timestamp and
  // pre-patch days have no visit log, so older DAU is a floor, not exact.
  const row = await db.prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM (
      SELECT user_id FROM sessions WHERE created_at >= ? AND created_at < ?
      UNION ALL SELECT user_id FROM tickets WHERE created_at >= ? AND created_at < ?
      UNION ALL SELECT user_id FROM community_posts WHERE created_at >= ? AND created_at < ?
      UNION ALL SELECT user_id FROM community_comments WHERE created_at >= ? AND created_at < ?
      UNION ALL SELECT user_id FROM utm_sessions WHERE day = ? AND user_id IS NOT NULL
    ) WHERE user_id NOT IN (SELECT id FROM users WHERE lower(username) = lower(?))`)
    .get(start, end, start, end, start, end, start, end, dateStr, OWNER_USERNAME);
  return row ? Number(row.n) : 0;
}
/* ---------------- POTD record archive (2026-12-08) ----------------
   Seed = the graded public record through 2026-12-07 (46-14, -0.69u at
   flat 1u, graded at published board prices; Nov 30 graded at -1300 per
   the Dec 1 correction). Seeded once with INSERT OR IGNORE; the morning
   run appends new graded POTDs via POST /api/push/record. Units are
   computed from the rows, never stored, so the page cannot drift from
   the underlying record. */
const POTD_SEED = [{"date": "2026-10-09", "play": "Detroit Red Wings ML", "odds": -140, "result": "L", "final": "Kraken 6, Red Wings 3"}, {"date": "2026-10-10", "play": "Indiana ML", "odds": -300, "result": "W", "final": "20-17"}, {"date": "2026-10-11", "play": "New York Rangers ML", "odds": -275, "result": "W", "final": "6-2"}, {"date": "2026-10-12", "play": "Ottawa Senators ML", "odds": 110, "result": "W", "final": "Senators 4-1"}, {"date": "2026-10-13", "play": "Boston Bruins ML", "odds": -110, "result": "W", "final": "Bruins 6, Sharks 3"}, {"date": "2026-10-14", "play": "Sam Houston ML +100 vs Western Kentucky", "odds": 100, "result": "L", "final": "Western Kentucky 16, Sam Houston 3"}, {"date": "2026-10-15", "play": "Buffalo Sabres ML -105 @ Toronto Maple Leafs", "odds": -105, "result": "W", "final": "Buffalo Sabres 5, Toronto Maple Leafs 4"}, {"date": "2026-10-16", "play": "Nick Martinez OVER 2.5 strikeouts (+105)", "odds": 105, "result": "W", "final": "Rays 7, Guardians 3"}, {"date": "2026-10-17", "play": "Boston Bruins ML +115 @ Los Angeles Kings", "odds": 115, "result": "W", "final": "Boston Bruins 4, Los Angeles Kings 1"}, {"date": "2026-10-18", "play": "Green Bay Packers ML -115 vs Dallas Cowboys", "odds": -115, "result": "W", "final": "Green Bay Packers 23, Dallas Cowboys 13"}, {"date": "2026-10-19", "play": "Toronto Maple Leafs ML -135 vs San Jose Sharks", "odds": -135, "result": "W", "final": "Toronto Maple Leafs 3, San Jose Sharks 1"}, {"date": "2026-10-20", "play": "Washington Capitals ML -150 vs Los Angeles Kings", "odds": -150, "result": "L", "final": "Los Angeles Kings 5, Washington Capitals 2"}, {"date": "2026-10-21", "play": "Ottawa Senators ML -105 vs Florida Panthers", "odds": -105, "result": "W", "final": "Ottawa Senators 5, Florida Panthers 1"}, {"date": "2026-10-22", "play": "New York Islanders ML", "odds": -115, "result": "L", "final": "Los Angeles Kings 3, New York Islanders 2 (OT)"}, {"date": "2026-10-23", "play": "San Antonio Spurs -5.5 vs Houston Rockets", "odds": -115, "result": "L", "final": "Rockets 114, Spurs 110"}, {"date": "2026-10-24", "play": "Auston Matthews ANYTIME GOAL (+125) @ Edmonton", "odds": 125, "result": "W", "final": "Maple Leafs 7, Oilers 2"}, {"date": "2026-10-25", "play": "Patrick Mahomes OVER 1.5 passing TDs", "odds": 150, "result": "L", "final": "Seahawks 20, Chiefs 3"}, {"date": "2026-10-26", "play": "Dak Prescott OVER 267.5 passing yards @ PHI", "odds": -115, "result": "L", "final": "Cowboys 38, Eagles 21 (Dak 212 passing yards)"}, {"date": "2026-10-27", "play": "Jackson Chourio OVER 1.5 total bases", "odds": 105, "result": "W", "final": "Rays 4, Brewers 3"}, {"date": "2026-10-28", "play": "Jackson Chourio OVER 1.5 total bases", "odds": 120, "result": "L", "final": "Brewers 4, Rays 1 (Chourio 1-for-4, 1 TB)"}, {"date": "2026-10-29", "play": "Kirill Kaprizov ANYTIME GOAL vs Islanders", "odds": -105, "result": "L", "final": "Islanders 4, Wild 3 (OT \u2014 Kaprizov no goal)"}, {"date": "2026-10-30", "play": "Kraken -1.5", "odds": 180, "result": "L", "final": "Flames 6, Kraken 2"}, {"date": "2026-10-31", "play": "Connor Bedard OVER 0.5 points", "odds": -170, "result": "W", "final": "Bruins 5, Blackhawks 4 (OT \u2014 Bedard 1G+1A=2 pts)"}, {"date": "2026-11-01", "play": "Colts @ Jaguars UNDER 46.5", "odds": -105, "result": "L", "final": "Jaguars 42, Colts 7"}, {"date": "2026-11-02", "play": "SPURS ML (-1400) VS JAZZ", "odds": -1400, "result": "W", "final": "Spurs 119, Jazz 97"}, {"date": "2026-11-03", "play": "IOWA ML (-5000) VS LIPSCOMB", "odds": -5000, "result": "W", "final": "Iowa 76, Lipscomb 54"}, {"date": "2026-11-04", "play": "SANTA CLARA ML (-2500) VS MILWAUKEE", "odds": -2500, "result": "W", "final": "Santa Clara 95, Milwaukee 72"}, {"date": "2026-11-05", "play": "PITTSBURGH ML (-5000) VS BUFFALO", "odds": -5000, "result": "W", "final": "Pittsburgh 80, Buffalo 61"}, {"date": "2026-11-06", "play": "PURDUE ML (-5000) VS VALPARAISO", "odds": -5000, "result": "L", "final": "Valparaiso 83, Purdue 80"}, {"date": "2026-11-07", "play": "JACKSON STATE ML (-5000) VS MISS VALLEY STATE", "odds": -5000, "result": "W", "final": "Jackson State 38, Miss Valley State 7"}, {"date": "2026-11-08", "play": "South Carolina ML -2500", "odds": -2500, "result": "W", "final": "South Carolina 78, SE Missouri State 68"}, {"date": "2026-11-09", "play": "Samuel ML -1100 vs Borg", "odds": -1100, "result": "W", "final": "Samuel 6-3, 6-2"}, {"date": "2026-11-10", "play": "Wake Forest ML -3000", "odds": -3000, "result": "W", "final": "Wake Forest 82, Charleston Southern 64"}, {"date": "2026-11-11", "play": "San Diego State ML (-10000) vs Bethune-Cookman", "odds": -10000, "result": "W", "final": "San Diego State 88, Bethune-Cookman 75"}, {"date": "2026-11-12", "play": "Guyana win -6000", "odds": -6000, "result": "W", "final": "Cayman Islands 0, Guyana 6"}, {"date": "2026-11-13", "play": "Houston Rockets ML -1800", "odds": -1800, "result": "W", "final": "Utah Jazz 118, Houston Rockets 125"}, {"date": "2026-11-14", "play": "Wake Forest ML -3000", "odds": -3000, "result": "W", "final": "Wake Forest 89, Southern Utah 51"}, {"date": "2026-11-15", "play": "Finland win -5000", "odds": -5000, "result": "W", "final": "Finland 7, San Marino 2"}, {"date": "2026-11-16", "play": "Saint Mary's ML -3000", "odds": -3000, "result": "W", "final": "Saint Mary's 94, Portland State 78"}, {"date": "2026-11-17", "play": "Dayton ML -700", "odds": -700, "result": "W", "final": "Dayton 88, Central Michigan 63"}, {"date": "2026-11-18", "play": "Lakers ML -450", "odds": -450, "result": "L", "final": "Utah 109, Lakers 97"}, {"date": "2026-11-19", "play": "Spurs ML -1100", "odds": -1100, "result": "W", "final": "Spurs 124, Clippers 112"}, {"date": "2026-11-20", "play": "Air Force ML -3000", "odds": -3000, "result": "W", "final": "Air Force 52, UTEP 3"}, {"date": "2026-11-21", "play": "North Dakota State ML -10000", "odds": -10000, "result": "W", "final": "North Dakota State 31, Northern Illinois 25"}, {"date": "2026-11-22", "play": "Buffalo Bills ML", "odds": -1600, "result": "W", "final": "Bills 26, Dolphins 9"}, {"date": "2026-11-23", "play": "Arizona ML -2000", "odds": -2000, "result": "W", "final": "Arizona 96, Colorado State 83"}, {"date": "2026-11-24", "play": "Tennessee ML -220", "odds": -220, "result": "W", "final": "Tennessee 72, Maryland 64"}, {"date": "2026-11-25", "play": "Miami (OH) ML -1400", "odds": -1400, "result": "W", "final": "Miami (OH) 85, Eastern Kentucky 72"}, {"date": "2026-11-26", "play": "Alabama ML -1300", "odds": -1300, "result": "W", "final": "Alabama 104, Kansas State 91"}, {"date": "2026-11-27", "play": "Utah ML -5000", "odds": -5000, "result": "W", "final": "Utah 52, West Virginia 28"}, {"date": "2026-11-28", "play": "Miami ML -3000", "odds": -3000, "result": "W", "final": "Miami 45, Boston College 11"}, {"date": "2026-11-29", "play": "Tulsa ML -1100", "odds": -1100, "result": "W", "final": "Tulsa 93, IU Indy 62"}, {"date": "2026-11-30", "play": "Houston Christian ML -1100 vs Western Illinois", "odds": -1300, "result": "W", "final": "Houston Christian 80, Western Illinois 65"}, {"date": "2026-12-01", "play": "Penn State ML -10000", "odds": -10000, "result": "W", "final": "Penn State 97, Albany 64"}, {"date": "2026-12-02", "play": "South Florida ML -5000", "odds": -5000, "result": "W", "final": "South Florida 94, West Florida 60"}, {"date": "2026-12-03", "play": "UC Santa Barbara ML -650", "odds": -650, "result": "L", "final": "CSU Bakersfield 72, UC Santa Barbara 67"}, {"date": "2026-12-04", "play": "Boise State ML -850", "odds": -850, "result": "W", "final": "Boise State 28, San Diego State 17"}, {"date": "2026-12-05", "play": "New Mexico ML -3000", "odds": -3000, "result": "W", "final": "New Mexico 72, New Mexico State 64"}, {"date": "2026-12-06", "play": "South Carolina ML -1400", "odds": -1400, "result": "W", "final": "South Carolina 64, UT Martin 57"}, {"date": "2026-12-07", "play": "McNeese ML -3000", "odds": -3000, "result": "W", "final": "McNeese 70, Incarnate Word 64"}];
async function seedPotdRecord() {
  try {
    const ins = db.prepare('INSERT OR IGNORE INTO potd_record (play_date, play, odds, result, final_note, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    for (const r of POTD_SEED) await ins.run(r.date, r.play, r.odds, r.result, r.final || '', nowISO());
  } catch { /* best-effort: record page degrades to DB rows only */ }
}
function potdUnits(odds, result) {
  if (result === 'L') return -1;
  if (result === 'P') return 0;
  return odds < 0 ? 100 / Math.abs(odds) : odds / 100;
}
async function buildRecord() {
  const rows = await db.prepare('SELECT * FROM potd_record ORDER BY play_date, id').all();
  let wins = 0, losses = 0, pushes = 0, units = 0;
  const history = rows.map((r) => {
    const u = potdUnits(Number(r.odds), r.result);
    units += u;
    if (r.result === 'W') wins++; else if (r.result === 'L') losses++; else pushes++;
    return { date: r.play_date, play: r.play, odds: Number(r.odds), result: r.result, final: r.final_note || '', units: Math.round(u * 10000) / 10000, cumulative: Math.round(units * 10000) / 10000 };
  });
  return {
    wins, losses, pushes,
    record: `${wins}-${losses}${pushes ? '-' + pushes : ''}`,
    units: Math.round(units * 100) / 100,
    graded: history.length,
    staking: 'flat 1u, graded at published board price',
    updatedThrough: history.length ? history[history.length - 1].date : null,
    history,
  };
}
async function recordSummary() {
  const r = await buildRecord();
  return { wins: r.wins, losses: r.losses, pushes: r.pushes, record: r.record, units: r.units, graded: r.graded, updatedThrough: r.updatedThrough };
}
/* ---------------- push broadcasts (2026-12-08) ----------------
   Reuses the existing web-push subscriptions. Broadcasts are deduped
   per ET day + kind in broadcast_log so a re-run of the morning push
   can never double-notify subscribers. */
async function broadcastPush({ title, body, url, kind, dedupeDay }) {
  const day = etDateStr();
  if (dedupeDay !== false && kind) {
    try {
      const r = await db.prepare('INSERT INTO broadcast_log (day, kind, created_at) VALUES (?, ?, ?)').run(day, String(kind).slice(0, 80), nowISO());
      if (r && r.changes === 0) return { sent: 0, skipped: 'already broadcast today' };
    } catch { return { sent: 0, skipped: 'already broadcast today' }; }
  }
  if (!PUSH_ENABLED) return { sent: 0, skipped: 'push not configured' };
  const subs = await db.prepare('SELECT * FROM push_subscriptions').all();
  let sent = 0, pruned = 0;
  const payload = JSON.stringify({ title: String(title || 'Sweat With Wilk').slice(0, 120), body: String(body || '').slice(0, 240), url: String(url || '/').slice(0, 200) });
  await Promise.allSettled(subs.map(async (sub) => {
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, { TTL: 3600 });
      sent++;
    } catch (e) {
      if (e && (e.statusCode === 404 || e.statusCode === 410)) { pruned++; await db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(sub.id).catch(() => {}); }
    }
  }));
  return { sent, pruned, subscribers: subs.length };
}
async function buildStats() {
  const today = etDateStr();
  const yesterday = etShiftDate(today, -1);
  const weekStart = etShiftDate(today, -6);
  const tRange = etDayRange(today);
  const count = async (sql, ...args) => { const r = await db.prepare(sql).get(...args); return r ? Number(r.n) : 0; };
  const registeredUsers = await count('SELECT COUNT(*) AS n FROM users');
  const registeredUsersExcludingOwner = await count('SELECT COUNT(*) AS n FROM users WHERE lower(username) != lower(?)', OWNER_USERNAME);
  const newUsersToday = await count('SELECT COUNT(*) AS n FROM users WHERE created_at >= ? AND created_at < ? AND lower(username) != lower(?)', tRange.start, tRange.end, OWNER_USERNAME);
  const communityPostsToday = await count('SELECT COUNT(*) AS n FROM community_posts WHERE created_at >= ? AND created_at < ?', tRange.start, tRange.end);
  const communityCommentsToday = await count('SELECT COUNT(*) AS n FROM community_comments WHERE created_at >= ? AND created_at < ?', tRange.start, tRange.end);
  const nonOwnerPostsToday = await count(`SELECT COUNT(*) AS n FROM community_posts p JOIN users u ON u.id = p.user_id
    WHERE p.created_at >= ? AND p.created_at < ? AND lower(u.username) != lower(?)`, tRange.start, tRange.end, OWNER_USERNAME);
  const byCampaign = async (fromDay, toDay) => {
    const rows = await db.prepare(`SELECT utm_campaign AS campaign, COUNT(DISTINCT session_key) AS n
      FROM utm_sessions WHERE day >= ? AND day <= ? GROUP BY utm_campaign ORDER BY n DESC, campaign`).all(fromDay, toDay);
    const out = {};
    for (const r of rows) out[r.campaign] = Number(r.n);
    return out;
  };
  return {
    registeredUsers,
    registeredUsersExcludingOwner,
    newUsersToday,
    dauToday: await dauForDay(today),
    dauYesterday: await dauForDay(yesterday),
    communityPostsToday,
    communityCommentsToday,
    nonOwnerPostsToday,
    eventsToday: {
      board_view: await count('SELECT COUNT(*) AS n FROM app_events WHERE day = ? AND type = ?', today, 'board_view'),
      sign_up: await count('SELECT COUNT(*) AS n FROM app_events WHERE day = ? AND type = ?', today, 'sign_up'),
      track: await count('SELECT COUNT(*) AS n FROM app_events WHERE day = ? AND type = ?', today, 'track'),
    },
    sessionsByUtmCampaign: {
      today: await byCampaign(today, today),
      last7d: await byCampaign(weekStart, today),
    },
    ownerExcludedFromActivity: OWNER_USERNAME,
    dateET: today,
    generatedAt: nowISO(),
  };
}

/* ---------------- auth ---------------- */
async function currentUser(req) {
  const token = parseCookies(req).sww_session;
  if (!token) return null;
  const s = await db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
  if (!s) return null;
  if (new Date(s.expires_at) < new Date()) {
    await db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  const u = await db.prepare('SELECT id, username, email, display_name, created_at FROM users WHERE id = ?').get(s.user_id);
  return u || null;
}
async function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const exp = new Date(Date.now() + 30 * 86400000).toISOString();
  await db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(token, userId, nowISO(), exp);
  res.setHeader('Set-Cookie', `sww_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}`);
  return token;
}
async function endSession(req, res) {
  const token = parseCookies(req).sww_session;
  if (token) await db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.setHeader('Set-Cookie', 'sww_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}
async function getSettings(userId) {
  let s = await db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
  if (!s) {
    await db.prepare('INSERT INTO settings (user_id) VALUES (?)').run(userId);
    s = await db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
  }
  return { defaultBook: s.default_book, startingBankroll: s.starting_bankroll, unitSize: s.unit_size };
}
function displayNameOf(u) { return (u.display_name || '').trim() || u.username; }

/* ---------------- ESPN layer ---------------- */
const LEAGUES = {
  NFL: ['football', 'nfl'], NCAAF: ['football', 'college-football'],
  NBA: ['basketball', 'nba'], WNBA: ['basketball', 'wnba'],
  NCAAB: ['basketball', 'mens-college-basketball'], NCAAW: ['basketball', 'womens-college-basketball'],
  MLB: ['baseball', 'mlb'], NHL: ['hockey', 'nhl'],
  UFC: ['mma', 'ufc'], MLS: ['soccer', 'usa.1'], EPL: ['soccer', 'eng.1'],
};
const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports';
const cache = new Map(); // key -> {at, data}
async function fetchJSON(url, ttlMs = 15000) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  const r = await fetch(url, { headers: { 'User-Agent': 'SweatWithWilk/1.0' } });
  if (!r.ok) throw new Error(`ESPN ${r.status}`);
  const data = await r.json();
  cache.set(url, { at: Date.now(), data });
  return data;
}
function leaguePath(league) {
  const p = LEAGUES[(league || '').toUpperCase()];
  return p ? `${p[0]}/${p[1]}` : null;
}
function normalizeGame(ev, league) {
  const comp = (ev.competitions && ev.competitions[0]) || {};
  const competitors = comp.competitors || [];
  const home = competitors.find((c) => c.homeAway === 'home') || competitors[0] || {};
  const away = competitors.find((c) => c.homeAway === 'away') || competitors[1] || {};
  const st = ev.status || comp.status || {};
  const sit = comp.situation || {};
  const team = (c) => ({
    id: (c.team && c.team.id !== undefined && c.team.id !== null) ? String(c.team.id) : '',
    abbr: (c.team && (c.team.abbreviation || c.team.shortDisplayName)) || '',
    name: (c.team && (c.team.displayName || c.team.name)) || '',
    shortName: (c.team && (c.team.shortDisplayName || c.team.name)) || '',
    record: (c.records && c.records[0] && c.records[0].summary) || '',
    score: c.score === undefined || c.score === '' ? null : Number(c.score),
    logo: (c.team && c.team.logo) || '',
  });
  return {
    id: String(ev.id),
    league,
    state: (st.type && st.type.state) || 'pre',
    detail: (st.type && (st.type.shortDetail || st.type.detail)) || '',
    clock: st.displayClock || '',
    period: st.period || 0,
    start: ev.date || comp.date || '',
    home: team(home), away: team(away),
    broadcasts: (comp.broadcasts || []).flatMap((b) => b.names || []),
    odds: (() => { const o = (comp.odds || [])[0]; if (!o) return null; const ml = o.moneyline || {}; const grab = (x) => (x && x.close && x.close.odds !== undefined ? String(x.close.odds) : null); return { provider: (o.provider && (o.provider.displayName || o.provider.name)) || '', homeML: grab(ml.home), awayML: grab(ml.away), drawML: grab(ml.draw), details: o.details || '' }; })(),
    venue: (comp.venue && comp.venue.fullName) || '',
    possessionAbbr: sit.possession ? ((competitors.find((c) => String(c.id) === String(sit.possession)) || {}).team || {}).abbreviation || '' : '',
    yardLine: sit.yardLine ?? null,
    downDistanceText: sit.downDistanceText || '',
    situationText: sit.lastPlay ? (sit.lastPlay.text || '') : '',
    lastPlayText: sit.lastPlay ? (sit.lastPlay.text || '') : '',
    balls: sit.balls ?? null, strikes: sit.strikes ?? null, outs: sit.outs ?? null,
    onFirst: !!sit.onFirst, onSecond: !!sit.onSecond, onThird: !!sit.onThird,
    batterName: '', winProbHome: null,
  };
}
async function getScoreboardWindow(league) {
  const p = leaguePath(league);
  if (!p) throw new Error(`unknown league ${league}`);
  const byId = new Map();
  for (const d of etDatesWindow()) {
    const data = await fetchJSON(`${ESPN_BASE}/${p}/scoreboard?dates=${d}`, 20000);
    for (const ev of data.events || []) {
      const g = normalizeGame(ev, league.toUpperCase());
      byId.set(g.id, g);
    }
  }
  return [...byId.values()].sort((a, b) => String(a.start).localeCompare(String(b.start)));
}
async function getSummary(league, eventId) {
  const p = leaguePath(league);
  if (!p) throw new Error(`unknown league ${league}`);
  return fetchJSON(`${ESPN_BASE}/${p}/summary?event=${encodeURIComponent(eventId)}`, 12000);
}
function normalizePlay(pl, homeAbbr, awayAbbr) {
  const period = pl.period || {};
  return {
    id: String(pl.id || ''),
    periodLabel: period.displayValue || (period.number ? String(period.number) : ''),
    periodNumber: period.number || 0,
    clock: (pl.clock && pl.clock.displayValue) || '',
    teamAbbr: (pl.team && pl.team.abbreviation) || '',
    category: (pl.type && pl.type.text) || '',
    text: pl.text || pl.shortText || '',
    playersLine: (pl.participants || []).map((x) => (x.athlete && x.athlete.displayName) || '').filter(Boolean).join(' · '),
    scoringPlay: !!pl.scoringPlay,
    scoreValue: pl.scoreValue || 0,
    homeScore: pl.homeScore ?? null,
    awayScore: pl.awayScore ?? null,
  };
}
function normalizeDetail(sum, league, eventId) {
  const header = sum.header || {};
  const comp = (header.competitions && header.competitions[0]) || {};
  const competitors = comp.competitors || [];
  const home = competitors.find((c) => c.homeAway === 'home') || competitors[0] || {};
  const away = competitors.find((c) => c.homeAway === 'away') || competitors[1] || {};
  const homeAbbr = (home.team && home.team.abbreviation) || '';
  const awayAbbr = (away.team && away.team.abbreviation) || '';
  const linescores = competitors.map((c) => ({
    abbr: (c.team && c.team.abbreviation) || '',
    periods: (c.linescores || []).map((l) => String(l.displayValue ?? l.value ?? '')),
    total: c.score ?? '',
  }));
  // plays: summary.plays for NHL/MLB/most; NFL nests under drives
  let rawPlays = [];
  if (Array.isArray(sum.plays)) rawPlays = sum.plays;
  else if (sum.drives) {
    for (const drv of [...(sum.drives.previous || []), ...(sum.drives.current ? [sum.drives.current] : [])]) {
      for (const pl of drv.plays || []) rawPlays.push(pl);
    }
  }
  const plays = rawPlays.map((pl) => normalizePlay(pl, homeAbbr, awayAbbr)).reverse();
  const scoringPlays = plays.filter((p) => p.scoringPlay);
  // team stats
  const boxTeams = (sum.boxscore && sum.boxscore.teams) || [];
  const teamStats = [];
  const statTeamAbbrs = boxTeams.map((t) => (t.team && t.team.abbreviation) || '');
  const statMap = new Map();
  boxTeams.forEach((t, ti) => {
    for (const s of t.statistics || []) {
      if (!statMap.has(s.label || s.name)) statMap.set(s.label || s.name, { label: s.label || s.name, values: [] });
      statMap.get(s.label || s.name).values[ti] = s.displayValue ?? '';
    }
  });
  for (const v of statMap.values()) teamStats.push(v);
  // player stats
  const playerStats = [];
  for (const pg of (sum.boxscore && sum.boxscore.players) || []) {
    const teamAbbr = (pg.team && pg.team.abbreviation) || '';
    for (const cat of pg.statistics || []) {
      const columns = cat.labels || cat.names || [];
      const rows = (cat.athletes || []).map((a) => ({
        player: (a.athlete && a.athlete.displayName) || '',
        playerId: (a.athlete && String(a.athlete.id)) || '',
        values: a.stats || [],
      }));
      playerStats.push({ teamAbbr, category: cat.name || cat.displayName || '', columns, rows });
    }
  }
  const leaders = [];
  for (const lg of sum.leaders || []) {
    const teamAbbr = (lg.team && lg.team.abbreviation) || '';
    for (const l of lg.leaders || []) {
      leaders.push({ label: lg.displayName || lg.name || '', team: teamAbbr, value: `${(l.athlete && l.athlete.displayName) || ''} — ${l.displayValue || ''}` });
    }
  }
  let winProbHome = null;
  if (Array.isArray(sum.winprobability) && sum.winprobability.length) {
    const last = sum.winprobability[sum.winprobability.length - 1];
    if (typeof last.homeWinPercentage === 'number') winProbHome = Math.round(last.homeWinPercentage * 1000) / 10;
  }
  const sit = sum.situation || comp.situation || {};
  return {
    eventId: String(eventId), league,
    homeAbbr, awayAbbr, linescores, plays, scoringPlays, teamStats, statTeamAbbrs, playerStats, leaders,
    winProbHome,
    downDistanceText: sit.downDistanceText || '',
    driveText: sit.driveText || '',
    possessionAbbr: sit.possession ? ((competitors.find((c) => String(c.id) === String(sit.possession)) || {}).team || {}).abbreviation || '' : '',
    yardLine: sit.yardLine ?? null,
    balls: sit.balls ?? null, strikes: sit.strikes ?? null, outs: sit.outs ?? null,
    onFirst: !!sit.onFirst, onSecond: !!sit.onSecond, onThird: !!sit.onThird,
    batterName: sit.batter ? (sit.batter.athlete && sit.batter.athlete.displayName) || '' : '',
    lastPlayText: sit.lastPlay ? (sit.lastPlay.text || '') : '',
    venue: (sum.gameInfo && sum.gameInfo.venue && sum.gameInfo.venue.fullName) || '',
  };
}

/* ---------------- team matching & grading ---------------- */
const STOP_TOKENS = new Set(['the', 'at', 'vs', 'ml', 'moneyline']);
function tokens(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((t) => t && !STOP_TOKENS.has(t));
}
function teamTokenHit(team, textTokens) {
  // a team matches if its nickname (last token of display name) or its full-name tokens hit
  const nameToks = tokens(team.name);
  const nick = nameToks[nameToks.length - 1];
  const abbr = (team.abbr || '').toLowerCase();
  let hits = 0;
  for (const t of nameToks) if (textTokens.includes(t)) hits++;
  return { hits, nickHit: nick && textTokens.includes(nick), abbrHit: abbr.length >= 2 && textTokens.includes(abbr) };
}
/* ET offset (ms) for a UTC instant — used to read naive ET leg times. */
function etOffsetMs(utcDate) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(utcDate);
  const p = {};
  for (const x of parts) p[x.type] = x.value;
  const wallAsUTC = Date.UTC(+p.year, +p.month - 1, +p.day, (+p.hour) % 24, +p.minute, +p.second);
  return wallAsUTC - Math.floor(utcDate.getTime() / 1000) * 1000;
}
/* Leg starts_at is stored as a naive ET wall time ("2026-10-08T20:00") — convert to a UTC ms. */
function legStartMs(leg) {
  const s = String((leg && leg.starts_at) || '');
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (!m) return null;
  const wallAsUTC = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  return wallAsUTC - etOffsetMs(new Date(wallAsUTC));
}
/* A game matches a leg ONLY when BOTH teams hit (never a single team).
   When the same two teams meet more than once in the window (a series), the leg's
   own start date decides — a saved event_id never outranks the leg's date. */
function matchGameForLeg(leg, games) {
  const text = `${leg.game_label || ''} ${leg.selection || ''}`;
  const tt = tokens(text);
  const candidates = [];
  for (const g of games) {
    const a = teamTokenHit(g.away, tt);
    const h = teamTokenHit(g.home, tt);
    const awayOk = a.nickHit || a.hits >= 2 || a.abbrHit;
    const homeOk = h.nickHit || h.hits >= 2 || h.abbrHit;
    if (awayOk && homeOk) candidates.push({ game: g, score: a.hits + h.hits });
  }
  if (!candidates.length) return null;
  const legMs = legStartMs(leg);
  if (legMs !== null) {
    const legEtDate = String(leg.starts_at).slice(0, 10);
    candidates.sort((x, y) => {
      const xSameDay = etDateStr(new Date(x.game.start)) === legEtDate ? 0 : 1;
      const ySameDay = etDateStr(new Date(y.game.start)) === legEtDate ? 0 : 1;
      if (xSameDay !== ySameDay) return xSameDay - ySameDay;
      const xDiff = Math.abs(new Date(x.game.start).getTime() - legMs);
      const yDiff = Math.abs(new Date(y.game.start).getTime() - legMs);
      if (xDiff !== yDiff) return xDiff - yDiff;
      return y.score - x.score;
    });
    return candidates[0].game;
  }
  if (leg.event_id) {
    const saved = candidates.find((c) => String(c.game.id) === String(leg.event_id));
    if (saved && (saved.game.state !== 'post' || !candidates.some((c) => c.game.state !== 'post'))) return saved.game;
  }
  const stateRank = (s) => (s === 'in' ? 0 : s === 'pre' ? 1 : 2);
  candidates.sort((x, y) => {
    const r = stateRank(x.game.state) - stateRank(y.game.state);
    if (r !== 0) return r;
    if (y.score !== x.score) return y.score - x.score;
    return new Date(y.game.start).getTime() - new Date(x.game.start).getTime();
  });
  return candidates[0].game;
}
function pickTeam(leg, game) {
  // The SELECTION names the side — the game label names both teams (it's the matchup),
  // so only the selection text may be used to pick a side.
  const tt = tokens(leg.selection || '');
  const a = teamTokenHit(game.away, tt);
  const h = teamTokenHit(game.home, tt);
  const aOk = a.nickHit || a.abbrHit || a.hits >= 1;
  const hOk = h.nickHit || h.abbrHit || h.hits >= 1;
  if (aOk && !hOk) return 'away';
  if (hOk && !aOk) return 'home';
  return null;
}
function parseNumber(text) {
  const m = String(text || '').match(/([+-]?\d+(?:\.\d+)?)/);
  return m ? parseFloat(m[1]) : null;
}
function gradeTeamLeg(leg, game) {
  if (game.state !== 'post') return null;
  const market = (leg.market || '').toLowerCase();
  const sel = (leg.selection || '').toLowerCase();
  const isTotal = market.includes('total') || /\b(over|under)\b/.test(sel) || /\b(over|under)\b/.test((leg.line || '').toLowerCase());
  if (isTotal) {
    const src = `${leg.line || ''} ${leg.selection || ''}`;
    const dir = /under/.test(src.toLowerCase()) ? 'under' : (/over/.test(src.toLowerCase()) ? 'over' : null);
    const num = parseNumber(src.replace(/(over|under)/i, ' '));
    if (dir === null || num === null || game.home.score === null || game.away.score === null) return null;
    const total = game.home.score + game.away.score;
    if (total === num) return 'push';
    return (dir === 'over' ? total > num : total < num) ? 'won' : 'lost';
  }
  const side = pickTeam(leg, game);
  if (!side) return null;
  const mine = side === 'home' ? game.home.score : game.away.score;
  const theirs = side === 'home' ? game.away.score : game.home.score;
  if (mine === null || theirs === null) return null;
  const isSpread = market.includes('spread') || market.includes('run line') || market.includes('puck line') || (/[+-]\d/.test(leg.line || '') && !market.includes('moneyline'));
  if (isSpread) {
    const num = parseNumber(leg.line) ?? parseNumber(leg.selection);
    if (num === null) return null;
    const adj = mine + num;
    if (adj === theirs) return 'push';
    return adj > theirs ? 'won' : 'lost';
  }
  // moneyline
  if (mine === theirs) return 'push';
  return mine > theirs ? 'won' : 'lost';
}
function liveTeamLegState(leg, game) {
  if (!game || game.state !== 'in') return null;
  const market = (leg.market || '').toLowerCase();
  const sel = (leg.selection || '').toLowerCase();
  const isTotal = market.includes('total') || /\b(over|under)\b/.test(sel) || /\b(over|under)\b/.test((leg.line || '').toLowerCase());
  if (game.home.score === null || game.away.score === null) return null;
  if (isTotal) {
    const src = `${leg.line || ''} ${leg.selection || ''}`;
    const dir = /under/.test(src.toLowerCase()) ? 'under' : 'over';
    const num = parseNumber(src.replace(/(over|under)/i, ' '));
    if (num === null) return null;
    const total = game.home.score + game.away.score;
    if (total === num) return 'tied';
    return (dir === 'over' ? total > num : total < num) ? 'winning' : 'losing';
  }
  const side = pickTeam(leg, game);
  if (!side) return null;
  const mine = side === 'home' ? game.home.score : game.away.score;
  const theirs = side === 'home' ? game.away.score : game.home.score;
  const isSpread = market.includes('spread') || market.includes('run line') || market.includes('puck line');
  if (isSpread) {
    const num = parseNumber(leg.line) ?? parseNumber(leg.selection);
    if (num === null) return null;
    const adj = mine + num;
    if (adj === theirs) return 'tied';
    return adj > theirs ? 'winning' : 'losing';
  }
  if (mine === theirs) return 'tied';
  return mine > theirs ? 'winning' : 'losing';
}

/* ---------------- props ---------------- */
/* Taxonomy from the original product audit, mapped to ESPN boxscore categories/labels. */
const PROP_STATS = [
  { keys: ['anytime td', 'anytime touchdown', 'to score a touchdown', 'td scorer'], stat: 'anytime_td', label: 'Anytime TD' },
  { keys: ['passing yards', 'pass yards'], stat: 'pass_yards', label: 'Passing Yards', cats: ['passing'], labels: ['YDS'] },
  { keys: ['passing touchdowns', 'passing tds', 'pass tds'], stat: 'pass_td', label: 'Passing TDs', cats: ['passing'], labels: ['TD'] },
  { keys: ['interceptions thrown', 'interceptions'], stat: 'pass_int', label: 'Interceptions', cats: ['passing'], labels: ['INT'] },
  { keys: ['completions'], stat: 'completions', label: 'Completions', cats: ['passing'], labels: ['COMP', 'C'] },
  { keys: ['rushing yards', 'rush yards'], stat: 'rush_yards', label: 'Rushing Yards', cats: ['rushing'], labels: ['YDS'] },
  { keys: ['rushing touchdowns', 'rushing tds', 'rush tds'], stat: 'rush_td', label: 'Rushing TDs', cats: ['rushing'], labels: ['TD'] },
  { keys: ['carries', 'rushing attempts'], stat: 'carries', label: 'Carries', cats: ['rushing'], labels: ['CAR', 'ATT'] },
  { keys: ['receiving yards', 'rec yards'], stat: 'rec_yards', label: 'Receiving Yards', cats: ['receiving'], labels: ['YDS'] },
  { keys: ['receptions'], stat: 'receptions', label: 'Receptions', cats: ['receiving'], labels: ['REC'] },
  { keys: ['receiving touchdowns', 'receiving tds'], stat: 'rec_td', label: 'Receiving TDs', cats: ['receiving'], labels: ['TD'] },
  { keys: ['points'], stat: 'points', label: 'Points', cats: ['forwards', 'defenses', ''], labels: ['PTS'] },
  { keys: ['rebounds'], stat: 'rebounds', label: 'Rebounds', cats: [''], labels: ['REB'] },
  { keys: ['assists'], stat: 'assists', label: 'Assists', cats: ['forwards', 'defenses', ''], labels: ['A', 'AST'] },
  { keys: ['three pointers', '3-pointers', '3 pointers made', 'threes'], stat: 'threes', label: '3-Pointers Made', cats: [''], labels: ['3PT'] },
  { keys: ['steals'], stat: 'steals', label: 'Steals', cats: [''], labels: ['STL'] },
  { keys: ['blocks'], stat: 'blocks', label: 'Blocks', cats: [''], labels: ['BLK'] },
  { keys: ['shots on goal', 'sog'], stat: 'sog', label: 'Shots on Goal', cats: ['forwards', 'defenses'], labels: ['SOG', 'S'] },
  { keys: ['goals'], stat: 'goals', label: 'Goals', cats: ['forwards', 'defenses'], labels: ['G'] },
  { keys: ['saves'], stat: 'saves', label: 'Saves', cats: ['goalies'], labels: ['SV'] },
  { keys: ['hits'], stat: 'hits', label: 'Hits', cats: ['batting', ''], labels: ['H'] },
  { keys: ['home runs', 'hrs'], stat: 'hr', label: 'Home Runs', cats: ['batting', ''], labels: ['HR'] },
  { keys: ['rbis', 'runs batted in'], stat: 'rbi', label: 'RBIs', cats: ['batting', ''], labels: ['RBI'] },
  { keys: ['runs scored'], stat: 'runs', label: 'Runs', cats: ['batting', ''], labels: ['R'] },
  { keys: ['total bases'], stat: 'total_bases', label: 'Total Bases', cats: ['batting', ''], labels: ['TB'] },
  { keys: ['stolen bases'], stat: 'sb', label: 'Stolen Bases', cats: ['batting', ''], labels: ['SB'] },
  { keys: ['strikeouts'], stat: 'ks', label: 'Strikeouts', cats: ['pitching', 'batting', ''], labels: ['K', 'SO'] },
  { keys: ['tackles'], stat: 'tackles', label: 'Tackles', cats: ['defensive'], labels: ['TOT'] },
  { keys: ['sacks'], stat: 'sacks', label: 'Sacks', cats: ['defensive'], labels: ['SACK'] },
  { keys: ['field goals made', 'field goals'], stat: 'fg', label: 'Field Goals Made', cats: ['kicking'], labels: ['FG'] },
];
function parseProp(leg) {
  const market = (leg.market || '').toLowerCase();
  const sel = leg.selection || '';
  const selLow = sel.toLowerCase();
  const isPropMarket = market.includes('prop') || PROP_STATS.some((p) => market.includes(p.keys[0]) || p.keys.some((k) => market.includes(k)));
  const statDef = PROP_STATS.find((p) => p.keys.some((k) => selLow.includes(k) || market.includes(k)));
  if (!statDef && !isPropMarket) return null;
  if (!statDef) return { unresolved: true, player: sel.trim(), statLabel: leg.market, stat: null, dir: null, line: parseNumber(leg.line) };
  // direction + number
  let dir = null; let line = null;
  const m = selLow.match(/(over|under)\s*(\d+(?:\.\d+)?)/);
  if (m) { dir = m[1]; line = parseFloat(m[2]); }
  else {
    line = parseNumber(leg.line);
    if (/\bunder\b/.test(leg.line || '') || /\bunder\b/.test(selLow)) dir = 'under';
    else if (statDef.stat !== 'anytime_td') dir = 'over';
  }
  if (statDef.stat === 'anytime_td') { dir = 'over'; line = 0.5; }
  // player name = selection text before Over/Under, minus the stat phrase
  let player = sel;
  const ouIdx = selLow.search(/\b(over|under)\b/);
  if (ouIdx > 0) player = sel.slice(0, ouIdx);
  for (const k of statDef.keys) {
    const idx = player.toLowerCase().indexOf(k);
    if (idx >= 0) player = player.slice(0, idx);
  }
  player = player.replace(/[-–—]+$/g, '').trim();
  return { player, stat: statDef.stat, statLabel: statDef.label, def: statDef, dir, line };
}
function playerStatValue(detail, prop) {
  if (!prop || !prop.def) return null;
  const target = tokens(prop.player).join(' ');
  for (const cat of detail.playerStats) {
    if (prop.def.cats && prop.def.cats.length && prop.def.cats[0] !== '') {
      const catName = (cat.category || '').toLowerCase();
      if (!prop.def.cats.some((c) => c === '' || catName.includes(c))) continue;
    }
    for (const row of cat.rows) {
      if (tokens(row.player).join(' ') !== target) continue;
      for (const lab of prop.def.labels) {
        const idx = cat.columns.findIndex((c) => String(c).toUpperCase() === lab);
        if (idx >= 0) {
          const v = parseFloat(row.values[idx]);
          if (!Number.isNaN(v)) return v;
        }
      }
      // NHL points = goals + assists when PTS column absent
      if (prop.stat === 'points') {
        const gi = cat.columns.findIndex((c) => String(c).toUpperCase() === 'G');
        const ai = cat.columns.findIndex((c) => String(c).toUpperCase() === 'A');
        if (gi >= 0 && ai >= 0) {
          const g = parseFloat(row.values[gi]); const a = parseFloat(row.values[ai]);
          if (!Number.isNaN(g) && !Number.isNaN(a)) return g + a;
        }
      }
      // NBA PRA combos
      if (prop.stat === 'points' && prop.statLabel === 'Points') { /* plain PTS handled above */ }
      return null;
    }
  }
  return null;
}
function anytimeTdValue(detail, prop) {
  const target = tokens(prop.player).join(' ');
  for (const p of detail.scoringPlays) {
    const txt = tokens(p.text).join(' ');
    if (txt.includes(target) && /touchdown| td\b/.test(p.text.toLowerCase())) return 1;
    if (tokens(p.playersLine).join(' ').includes(target) && /touchdown/.test(p.text.toLowerCase())) return 1;
  }
  return 0;
}
async function propCurrentValue(leg, game) {
  const prop = parseProp(leg);
  if (!prop) return null;
  if (!game) return { prop, value: null, available: false };
  let detail;
  try { detail = normalizeDetail(await getSummary(leg.league, game.id), leg.league, game.id); }
  catch { return { prop, value: null, available: false }; }
  if (prop.stat === 'anytime_td') return { prop, value: anytimeTdValue(detail, prop), available: true, detail };
  const v = playerStatValue(detail, prop);
  return { prop, value: v, available: v !== null, detail };
}
function gradeProp(prop, value, gameFinal) {
  if (value === null || value === undefined) return null;
  if (prop.stat === 'anytime_td') return value >= 1 ? 'won' : (gameFinal ? 'lost' : null);
  if (prop.dir === 'over') return value > prop.line ? 'won' : (gameFinal ? (value === prop.line ? 'push' : 'lost') : null);
  if (prop.dir === 'under') return value < prop.line ? 'won' : (gameFinal ? (value === prop.line ? 'push' : 'lost') : null);
  return null;
}

/* ---------------- props projections (ESPN game logs) ----------------
   Real math only: a player's last-10 completed ESPN game logs, averaged and
   scored against the posted line. A prop we cannot resolve is ABSENT from the
   output — never estimated, never fabricated. Lines come from the morning
   Board (Hard Rock-verified), the user's own open legs, and — only when
   ODDS_API_KEY is set — The Odds API adapter further down. */
const GAMELOG_BASE = 'https://site.web.api.espn.com/apis/common/v3/sports';
const SEARCH_URL = 'https://site.api.espn.com/apis/search/v2?query=';
const SEARCH_LEAGUE_LABEL = { NFL: 'NFL', NCAAF: 'NCAAF', NBA: 'NBA', WNBA: 'WNBA', NCAAB: 'NCAAB', NCAAW: 'NCAAW', MLB: 'MLB', NHL: 'NHL', MLS: 'MLS', EPL: 'Premier League' };
/* PROP_STATS.stat -> how to read the value out of an ESPN gamelog row.
   Stat names verified against live gamelogs on 2026-10-11 (see SOURCES.md).
   weights = weighted sum (total bases = H + 2B + 2x3B + 3xHR, all four must
   be present); sum = add whichever components exist (anytime TD). Combined
   "made-attempted" names (e.g. threePointFieldGoalsMade-...) parse via
   parseFloat, which reads the leading "made" number. */
const PROP_LOG_NAMES = {
  pass_yards: { n: 'passingYards' }, pass_td: { n: 'passingTouchdowns' }, pass_int: { n: 'interceptions' },
  completions: { n: 'completions' }, rush_yards: { n: 'rushingYards' }, rush_td: { n: 'rushingTouchdowns' },
  carries: { n: 'rushingAttempts' }, rec_yards: { n: 'receivingYards' }, receptions: { n: 'receptions' },
  rec_td: { n: 'receivingTouchdowns' }, tackles: { n: 'totalTackles' }, sacks: { n: 'sacks' },
  points: { n: 'points' }, rebounds: { n: 'totalRebounds', alt: 'rebounds' }, assists: { n: 'assists' },
  threes: { n: 'threePointFieldGoalsMade-threePointFieldGoalsAttempted' },
  steals: { n: 'steals' }, blocks: { n: 'blocks' },
  sog: { n: 'shotsTotal', alt: 'shots' }, goals: { n: 'goals' }, saves: { n: 'saves' },
  hits: { n: 'hits' }, hr: { n: 'homeRuns' }, rbi: { n: 'RBIs' }, runs: { n: 'runs' }, sb: { n: 'stolenBases' },
  ks: { n: 'strikeouts' }, fg: { n: 'fieldGoalsMade-fieldGoalsAttempted' },
  total_bases: { weights: { hits: 1, doubles: 1, triples: 2, homeRuns: 3 } },
  anytime_td: { sum: ['passingTouchdowns', 'rushingTouchdowns', 'receivingTouchdowns'] },
};
function gamelogStatValue(names, stats, stat) {
  const spec = PROP_LOG_NAMES[stat];
  if (!spec) return null;
  const num = (name) => {
    const i = names.indexOf(name);
    if (i < 0) return null;
    const raw = stats[i];
    if (raw === undefined || raw === null || raw === '') return null;
    const v = parseFloat(raw);
    return Number.isNaN(v) ? null : v;
  };
  if (spec.weights) {
    let total = 0;
    for (const [name, w] of Object.entries(spec.weights)) {
      const v = num(name);
      if (v === null) return null;
      total += v * w;
    }
    return total;
  }
  if (spec.sum) {
    let total = 0; let any = false;
    for (const name of spec.sum) { const v = num(name); if (v !== null) { total += v; any = true; } }
    return any ? total : null;
  }
  let v = num(spec.n);
  if (v === null && spec.alt) v = num(spec.alt);
  return v;
}
const playerIdCache = new Map(); // `${league}|${normalized name}` -> { id, at }
async function resolvePlayerId(league, playerName) {
  const key = `${league}|${tokens(playerName).join(' ')}`;
  const hit = playerIdCache.get(key);
  if (hit && Date.now() - hit.at < (hit.id ? 86400000 : 3600000)) return hit.id;
  let id = null;
  try {
    const data = await fetchJSON(SEARCH_URL + encodeURIComponent(playerName), 3600000);
    const grp = (data.results || []).find((x) => x.type === 'player');
    const contents = grp ? grp.contents || [] : [];
    const norm = tokens(playerName).join(' ');
    const exact = contents.filter((c) => tokens(c.displayName).join(' ') === norm);
    const label = SEARCH_LEAGUE_LABEL[league];
    const inLeague = exact.filter((c) => !label || (c.description || '') === label);
    const pick = inLeague.length === 1 ? inLeague[0] : (inLeague.length === 0 && exact.length === 1 ? exact[0] : null);
    if (pick) { const m = String(pick.uid || '').match(/~a:(\d+)/); if (m) id = m[1]; }
  } catch { id = null; }
  playerIdCache.set(key, { id, at: Date.now() });
  return id;
}
/* Last <=10 completed-game values for one stat, most recent first. Rows are
   collected across season types (e.g. MLB postseason + regular season),
   deduped by event, and sorted by the gamelog's own event dates. */
async function playerGameSeries(league, athleteId, stat) {
  const p = leaguePath(league);
  if (!p) return null;
  let gl;
  try { gl = await fetchJSON(`${GAMELOG_BASE}/${p}/athletes/${athleteId}/gamelog`, 900000); }
  catch { return null; }
  const names = gl.names || [];
  const meta = gl.events || {};
  const seen = new Set();
  const rows = [];
  for (const st of gl.seasonTypes || []) {
    for (const cat of st.categories || []) {
      if (cat.type !== 'event') continue;
      for (const ev of cat.events || []) {
        if (seen.has(ev.eventId)) continue;
        seen.add(ev.eventId);
        const v = gamelogStatValue(names, ev.stats || [], stat);
        if (v === null) continue;
        rows.push({ date: (meta[ev.eventId] && meta[ev.eventId].gameDate) || '', value: v });
      }
    }
  }
  rows.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  return rows.slice(0, 10).map((r) => r.value);
}
function projectionFromSeries(values, dir, line) {
  if (!values || !values.length || line === null || line === undefined || !dir) return null;
  const round1 = (x) => Math.round(x * 10) / 10;
  const avg = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const l5 = values.slice(0, 5);
  const hits = values.filter((v) => (dir === 'under' ? v < line : v > line)).length;
  return { proj: round1(avg(values)), avgL10: round1(avg(values)), avgL5: round1(avg(l5)), hitL10: { hits, games: values.length }, last5: l5 };
}
function isBoardPropPlayServer(pl) {
  const m = (pl.market || '').toLowerCase();
  if (m.includes('prop') || m.includes('player')) return true;
  const t = (pl.play || '').toLowerCase();
  return /\b(over|under)\s+\d/.test(t) && /(yard|reception|point|rebound|assist|strikeout|hits|goal|shot|touchdown|passing|rushing|receiving|threes|blocks|steals|saves)/.test(t);
}
async function collectProjectionTargets(userId) {
  const targets = [];
  try {
    const plays = await db.prepare('SELECT * FROM board_plays WHERE board_date = ? ORDER BY id').all(etDateStr());
    for (const pl of plays) {
      if (!isBoardPropPlayServer(pl)) continue;
      const prop = parseProp({ selection: pl.play, market: pl.market, line: '' });
      if (!prop || prop.unresolved || !prop.stat || !prop.dir || prop.line === null || prop.line === undefined) continue;
      targets.push({ kind: 'board', refId: pl.id, league: (pl.league || '').toUpperCase(), prop, book: pl.sportsbook || 'Hard Rock Bet', odds: pl.odds, play: pl.play });
    }
  } catch { /* the Board is optional input */ }
  if (userId) {
    const legs = await db.prepare("SELECT l.* FROM legs l JOIN tickets t ON t.id = l.ticket_id WHERE t.user_id = ? AND t.status = 'open' AND l.status = 'pending' ORDER BY l.id").all(userId);
    for (const leg of legs) {
      const prop = parseProp(leg);
      if (!prop || prop.unresolved || !prop.stat || !prop.dir || prop.line === null || prop.line === undefined) continue;
      targets.push({ kind: 'leg', refId: leg.id, league: (leg.league || '').toUpperCase(), prop, book: 'Hard Rock Bet' });
    }
  }
  try { targets.push(...await oddsBookTargets()); } catch { /* Odds API degrades silently */ }
  return targets;
}
const PROJ_TTL_MS = 15 * 60 * 1000;
const PROJ_PLAYER_CAP = 30;
let projCache = { at: 0, key: '', data: null };
let projInFlight = null;
async function getProjections(userId) {
  const key = 'u' + (userId || 0);
  if (projCache.data && projCache.key === key && Date.now() - projCache.at < PROJ_TTL_MS) return projCache.data;
  if (projInFlight && projInFlight.key === key) return projInFlight.promise;
  const promise = (async () => {
    const targets = await collectProjectionTargets(userId);
    const out = { board: [], mine: [], book: [], oddsApi: oddsApiEnabled(), asOf: nowISO() };
    const covered = new Set(); // league|player|stat already carried by an earlier target
    const players = new Set(); // unique resolved players, capped per refresh
    const seriesCache = new Map();
    for (const t of targets) {
      const coverKey = `${t.league}|${tokens(t.prop.player).join(' ')}|${t.prop.stat}|${t.prop.dir}`;
      if (t.kind === 'book' && covered.has(coverKey)) continue;
      covered.add(coverKey);
      const athleteId = await resolvePlayerId(t.league, t.prop.player);
      if (!athleteId) continue;
      if (!players.has(athleteId)) {
        if (players.size >= PROJ_PLAYER_CAP) continue;
        players.add(athleteId);
      }
      const sKey = `${t.league}|${athleteId}|${t.prop.stat}`;
      if (!seriesCache.has(sKey)) seriesCache.set(sKey, await playerGameSeries(t.league, athleteId, t.prop.stat));
      const proj = projectionFromSeries(seriesCache.get(sKey), t.prop.dir, t.prop.line);
      if (!proj) continue;
      const entry = {
        refId: t.refId, playerId: athleteId, player: t.prop.player, stat: t.prop.stat, statLabel: t.prop.statLabel,
        dir: t.prop.dir, line: t.prop.line, book: t.book, league: t.league, ...proj, asOf: out.asOf,
      };
      if (t.kind === 'board') { entry.odds = t.odds; entry.play = t.play; out.board.push(entry); }
      else if (t.kind === 'leg') out.mine.push(entry);
      else { entry.odds = t.odds; entry.matchup = t.matchup; entry.commenceTime = t.commenceTime; out.book.push(entry); }
    }
    projCache = { at: Date.now(), key, data: out };
    return out;
  })();
  projInFlight = { key, promise };
  try { return await promise; } finally { if (projInFlight && projInFlight.promise === promise) projInFlight = null; }
}

/* ---------------- The Odds API adapter (optional) ----------------
   Activates only when ODDS_API_KEY is set in the environment. Supplies real
   book prop lines (Hard Rock / FanDuel / DraftKings where offered) for the
   leagues ESPN says have games today. Player props live on the per-event
   endpoint: GET /v4/sports/{sport}/events (a free call) picks the next 3
   unstarted events per league, then ONE /events/{id}/odds call per event
   carries that league's full mapped market list. (The featured /odds
   endpoint rejects prop markets with a 422 — that was the v21 bug: the
   adapter degraded silently and book props were always empty.)
   Spend discipline (free plan = 500 credits/month; one event-odds call
   costs markets × regions credits — NFL 11, basketball 6, MLB 7, NHL 5):
   normalized lines are cached 6 HOURS per league, fetches are lazy (only
   when projections are requested), and a failed league backs off for 10
   minutes instead of retrying. The adapter tracks the
   x-requests-remaining header from every response and halts all paid
   fetches when fewer than 100 credits remain; the free events call
   doubles as the re-probe, so a monthly quota reset lifts the halt
   automatically (a server restart re-probes too, since the tracked value
   starts unknown). Every failure degrades silently to the Board-only
   behavior. ODDS_API_BASE exists so the adapter can be tested against a
   local mock; production uses the default. */
const ODDS_API_BASE = process.env.ODDS_API_BASE || 'https://api.the-odds-api.com';
const FOOTBALL_PROP_MARKETS = ['player_pass_yds', 'player_pass_tds', 'player_pass_interceptions', 'player_pass_completions', 'player_rush_yds', 'player_rush_attempts', 'player_rush_tds', 'player_reception_yds', 'player_receptions', 'player_reception_tds', 'player_anytime_td'];
const BASKETBALL_PROP_MARKETS = ['player_points', 'player_rebounds', 'player_assists', 'player_threes', 'player_blocks', 'player_steals'];
const BASEBALL_PROP_MARKETS = ['batter_hits', 'batter_home_runs', 'batter_rbis', 'batter_runs_scored', 'batter_total_bases', 'batter_stolen_bases', 'pitcher_strikeouts'];
const HOCKEY_PROP_MARKETS = ['player_points', 'player_goals', 'player_assists', 'player_shots_on_goal', 'player_total_saves'];
const ODDS_LEAGUES = {
  NFL: { sport: 'americanfootball_nfl', markets: FOOTBALL_PROP_MARKETS },
  NCAAF: { sport: 'americanfootball_ncaaf', markets: FOOTBALL_PROP_MARKETS },
  NBA: { sport: 'basketball_nba', markets: BASKETBALL_PROP_MARKETS },
  WNBA: { sport: 'basketball_wnba', markets: BASKETBALL_PROP_MARKETS },
  NCAAB: { sport: 'basketball_ncaab', markets: BASKETBALL_PROP_MARKETS },
  MLB: { sport: 'baseball_mlb', markets: BASEBALL_PROP_MARKETS },
  NHL: { sport: 'icehockey_nhl', markets: HOCKEY_PROP_MARKETS },
};
const ODDS_MARKET_STAT = {
  player_pass_yds: 'pass_yards', player_pass_tds: 'pass_td', player_pass_interceptions: 'pass_int',
  player_pass_completions: 'completions', player_rush_yds: 'rush_yards', player_rush_attempts: 'carries',
  player_rush_tds: 'rush_td', player_reception_yds: 'rec_yards', player_receptions: 'receptions',
  player_reception_tds: 'rec_td', player_anytime_td: 'anytime_td',
  player_points: 'points', player_rebounds: 'rebounds', player_assists: 'assists', player_threes: 'threes',
  player_blocks: 'blocks', player_steals: 'steals',
  batter_hits: 'hits', batter_home_runs: 'hr', batter_rbis: 'rbi', batter_runs_scored: 'runs',
  batter_total_bases: 'total_bases', batter_stolen_bases: 'sb', pitcher_strikeouts: 'ks',
  player_goals: 'goals', player_shots_on_goal: 'sog', player_total_saves: 'saves',
};
const ODDS_BOOK_PRIORITY = ['hardrock', 'fanduel', 'draftkings']; // Hard Rock is the book of record
function oddsApiEnabled() { return !!(process.env.ODDS_API_KEY || ''); }
const ODDS_CACHE_MS = 6 * 60 * 60 * 1000;    // book lines refresh at most every 6h per league
const ODDS_FAIL_BACKOFF_MS = 10 * 60 * 1000; // a failed league backs off 10 min before retrying
const ODDS_QUOTA_FLOOR = 100;                // halt paid fetches when the key is nearly dry
const ODDS_EVENTS_PER_LEAGUE = 3;            // cap event-odds calls per league per refresh
let oddsLeagueCache = {};                    // league -> { at, lines, failAt }
let oddsQuotaRemaining = null;               // last x-requests-remaining seen (null = unknown)
/* Every Odds API response carries quota headers — remember the newest one. */
function noteOddsQuota(headers) {
  try {
    const v = Number(headers && headers.get && headers.get('x-requests-remaining'));
    if (Number.isFinite(v)) oddsQuotaRemaining = v;
  } catch { /* quota headers are best-effort */ }
}
function oddsQuotaHalted() { return oddsQuotaRemaining !== null && oddsQuotaRemaining < ODDS_QUOTA_FLOOR; }
async function oddsBookTargets() {
  const key = process.env.ODDS_API_KEY || '';
  if (!key) return [];
  const now = Date.now();
  const today = etDateStr();
  const active = [];
  for (const league of Object.keys(ODDS_LEAGUES)) {
    const games = await gamesForLeague(league);
    if (games.some((g) => g.state === 'in' || String(g.start).slice(0, 10) === today)) active.push(league);
  }
  const raw = [];
  let probed = false; // while quota-halted, one stale league per pass still makes its free events call
  for (const league of active) {
    const c = oddsLeagueCache[league];
    if (c && now - c.at < ODDS_CACHE_MS) { raw.push(...c.lines); continue; }
    if (c && c.failAt && now - c.failAt < ODDS_FAIL_BACKOFF_MS) { raw.push(...c.lines); continue; }
    if (oddsQuotaHalted()) {
      /* Paid fetches are halted (free-plan survival). fetchOddsLeague's
         events call is free and its headers report the live quota, so one
         stale league per pass still runs it: that is how a monthly reset
         (remaining back over the floor) lifts the halt on its own. Later
         leagues in the same pass just serve whatever cache they hold. */
      if (probed) { if (c) raw.push(...c.lines); continue; }
      probed = true;
    }
    try {
      const lines = await fetchOddsLeague(league, key);
      if (lines === null) { if (c) raw.push(...c.lines); continue; } // halted before any paid call: keep old lines, stay stale so the next pass re-probes
      oddsLeagueCache[league] = { at: Date.now(), lines, failAt: 0 };
      raw.push(...lines);
    } catch { /* silent: keep the league's previous lines and back it off */
      const prev = oddsLeagueCache[league] || { at: 0, lines: [] };
      oddsLeagueCache[league] = { at: prev.at, lines: prev.lines, failAt: Date.now() };
      raw.push(...prev.lines);
    }
  }
  const rank = (b) => { const i = ODDS_BOOK_PRIORITY.indexOf(b); return i < 0 ? 99 : i; };
  const best = new Map();
  for (const ln of raw) {
    const k = `${ln.league}|${tokens(ln.prop.player).join(' ')}|${ln.prop.stat}|${ln.prop.dir}`;
    const cur = best.get(k);
    if (!cur || rank(ln.bookKey) < rank(cur.bookKey)) best.set(k, ln);
  }
  return [...best.values()];
}
async function fetchOddsLeague(league, key) {
  const cfg = ODDS_LEAGUES[league];
  const ua = { headers: { 'User-Agent': 'SweatWithWilk/1.0' } };
  /* Step 1: the sport's events list. A free call — but its response still
     carries the quota headers noteOddsQuota tracks. */
  const evRes = await fetch(`${ODDS_API_BASE}/v4/sports/${cfg.sport}/events?apiKey=${encodeURIComponent(key)}`, ua);
  noteOddsQuota(evRes.headers);
  if (!evRes.ok) throw new Error('odds events ' + evRes.status);
  const events = await evRes.json();
  const nowMs = Date.now();
  const upcoming = (Array.isArray(events) ? events : [])
    .filter((ev) => ev && ev.id && Date.parse(ev.commence_time || '') > nowMs)
    .sort((a, b) => Date.parse(a.commence_time) - Date.parse(b.commence_time))
    .slice(0, ODDS_EVENTS_PER_LEAGUE);
  if (!upcoming.length) return [];
  /* Halt check AFTER the events call: its headers may have just lifted the
     halt (monthly reset). Returning null tells the caller "no paid data —
     keep your cached lines and stay stale", distinct from a real empty
     result (no upcoming events). */
  if (oddsQuotaHalted()) return null;
  /* Step 2: one event-odds call per event, the league's full mapped market
     list in the query (cost = markets x regions credits per call). */
  const markets = cfg.markets.join(',');
  const out = [];
  let attempted = 0;
  let succeeded = 0;
  for (const ev of upcoming) {
    if (oddsQuotaHalted()) break; // an earlier response in this loop reported the well dry
    const base = `${ODDS_API_BASE}/v4/sports/${cfg.sport}/events/${encodeURIComponent(ev.id)}/odds?apiKey=${encodeURIComponent(key)}&regions=us&markets=${markets}&oddsFormat=american`;
    let r = await fetch(`${base}&bookmakers=fanduel,draftkings,hardrock`, ua);
    noteOddsQuota(r.headers);
    if (!r.ok) {
      /* one retry without the bookmaker filter (in case a book key is not
         offered); lines are still matched to our books by key below. */
      r = await fetch(base, ua);
      noteOddsQuota(r.headers);
    }
    attempted++;
    if (!r.ok) continue;
    succeeded++;
    const data = await r.json();
    out.push(...oddsLinesFromEvent(data && typeof data === 'object' ? data : ev, league));
  }
  if (attempted && !succeeded) throw new Error('odds event odds failed');
  return out;
}
/* Normalize one event-odds response (bookmakers -> markets -> outcomes,
   outcome.description = player, name = Over/Under/Yes, point = line,
   price = american odds) into projection targets for that event. */
function oddsLinesFromEvent(ev, league) {
  const out = [];
  const matchup = `${ev.away_team || ''} at ${ev.home_team || ''}`;
  for (const bk of ev.bookmakers || []) {
    if (!ODDS_BOOK_PRIORITY.includes(bk.key)) continue;
    for (const mk of bk.markets || []) {
      const stat = ODDS_MARKET_STAT[mk.key];
      if (!stat) continue;
      const def = PROP_STATS.find((x) => x.stat === stat);
      if (!def) continue;
      const byPlayer = new Map();
      for (const oc of mk.outcomes || []) {
        const player = String(oc.description || '').trim();
        if (!player) continue;
        if (!byPlayer.has(player)) byPlayer.set(player, {});
        const sides = byPlayer.get(player);
        const side = String(oc.name || '').toLowerCase();
        if (side === 'over' || side === 'under') sides[side] = oc;
        else if (stat === 'anytime_td' && side === 'yes') sides.yes = oc;
      }
      for (const [player, sides] of byPlayer) {
        if (stat === 'anytime_td') {
          if (sides.yes) out.push({ kind: 'book', refId: `odds-${league}-${bk.key}-${player}-${stat}`, league, prop: { player, stat, statLabel: def.label, dir: 'over', line: 0.5 }, book: bk.title || bk.key, bookKey: bk.key, odds: sides.yes.price ?? null, matchup, commenceTime: ev.commence_time || '' });
          continue;
        }
        for (const dir of ['over', 'under']) {
          const oc = sides[dir];
          if (!oc || oc.point === undefined || oc.point === null) continue;
          out.push({ kind: 'book', refId: `odds-${league}-${bk.key}-${player}-${stat}-${dir}`, league, prop: { player, stat, statLabel: def.label, dir, line: Number(oc.point) }, book: bk.title || bk.key, bookKey: bk.key, odds: oc.price ?? null, matchup, commenceTime: ev.commence_time || '' });
        }
      }
    }
  }
  return out;
}

/* ---------------- pregame form + head-to-head (ESPN schedules) ---------------- */
async function teamScheduleEvents(league, teamId) {
  const p = leaguePath(league);
  if (!p || !teamId) return { team: null, events: [] };
  const base = `${ESPN_BASE}/${p}/teams/${encodeURIComponent(teamId)}/schedule`;
  let cur = null;
  try { cur = await fetchJSON(base, 600000); } catch { cur = null; }
  if (!cur) return { team: null, events: [] };
  let events = Array.isArray(cur.events) ? [...cur.events] : [];
  const year = cur.season && cur.season.year;
  if (year) {
    try {
      const prev = await fetchJSON(`${base}?season=${Number(year) - 1}`, 600000);
      if (prev && Array.isArray(prev.events)) events = events.concat(prev.events);
    } catch { /* previous season is a bonus, not a requirement */ }
  }
  return { team: cur.team || null, events };
}
function completedTeamRows(events, teamId) {
  const seen = new Set();
  const rows = [];
  for (const ev of events) {
    if (!ev || ev.id === undefined || seen.has(String(ev.id))) continue;
    seen.add(String(ev.id));
    const comp = (ev.competitions || [])[0];
    if (!comp) continue;
    const st = comp.status && comp.status.type;
    if (!st || st.state !== 'post') continue;
    const cs = comp.competitors || [];
    const mine = cs.find((c) => String((c.team || {}).id) === String(teamId));
    const opp = cs.find((c) => String((c.team || {}).id) !== String(teamId));
    if (!mine || !opp) continue;
    const ts = mine.score && mine.score.value !== undefined ? Number(mine.score.value) : null;
    const os = opp.score && opp.score.value !== undefined ? Number(opp.score.value) : null;
    if (ts === null || os === null || Number.isNaN(ts) || Number.isNaN(os)) continue;
    rows.push({
      eventId: String(ev.id), date: ev.date || comp.date || '',
      oppId: String((opp.team || {}).id || ''), oppAbbr: (opp.team || {}).abbreviation || '', oppName: (opp.team || {}).displayName || '',
      home: mine.homeAway === 'home', teamScore: ts, oppScore: os,
      result: ts > os ? 'W' : ts < os ? 'L' : 'D',
    });
  }
  rows.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  return rows;
}
function recordString(rows) {
  const w = rows.filter((r) => r.result === 'W').length;
  const l = rows.filter((r) => r.result === 'L').length;
  const d = rows.filter((r) => r.result === 'D').length;
  return `${w} W · ${l} L${d ? ` · ${d} D` : ''}`;
}

/* ---------------- settle engine ---------------- */
const boardCache = new Map(); // league -> games (refreshed per settle pass)
async function gamesForLeague(league) {
  try { return await getScoreboardWindow(league); } catch { return []; }
}
function computeTicketOutcome(ticket, legs) {
  const graded = legs.filter((l) => ['won', 'lost', 'push'].includes(l.status));
  if (graded.length < legs.length) return null;
  if (legs.some((l) => l.status === 'lost')) return { status: 'lost', payout: 0 };
  const dec = legs.reduce((acc, l) => acc * (l.status === 'push' ? 1 : decimalFromAmerican(l.odds)), 1);
  let payout = money(ticket.stake * dec);
  if (legs.every((l) => l.status === 'push')) return { status: 'push', payout: money(ticket.stake) };
  if (ticket.boosted_payout && ticket.boosted_payout > 0) payout = money(ticket.boosted_payout);
  return { status: 'won', payout };
}
function validCombinedOdds(v) {
  const n = Number(v);
  return Number.isInteger(n) && n !== 0 && Math.abs(n) >= 100 ? n : null;
}
function parseBoostedPayout(notes) {
  const m = String(notes || '').match(/boosted payout[^$]*\$\s*([\d,]+(?:\.\d{1,2})?)/i);
  return m ? parseFloat(m[1].replace(/,/g, '')) : null;
}
async function settleTicket(ticket) {
  const legs = await db.prepare('SELECT * FROM legs WHERE ticket_id = ? ORDER BY id').all(ticket.id);
  let changed = false;
  const leaguesNeeded = [...new Set(legs.filter((l) => l.status === 'pending' || l.status === 'live' || (l.event_id && l.starts_at)).map((l) => l.league))];
  const leagueGames = {};
  for (const lg of leaguesNeeded) leagueGames[lg] = await gamesForLeague(lg);
  for (const leg of legs) {
    if (['won', 'lost', 'push'].includes(leg.status)) {
      // Heal a leg graded off the WRONG game (same two teams, different day): if its
      // saved event falls on a different ET date than the leg's own start and the
      // matcher now finds the right game, reset the leg so it re-grades correctly.
      if (leg.event_id && leg.starts_at) {
        const games0 = leagueGames[leg.league] || [];
        const saved = games0.find((g) => String(g.id) === String(leg.event_id));
        if (saved && etDateStr(new Date(saved.start)) !== String(leg.starts_at).slice(0, 10)) {
          const right = matchGameForLeg(leg, games0);
          if (right && String(right.id) !== String(leg.event_id)) {
            await db.prepare("UPDATE legs SET status = 'pending', event_id = NULL, final_value = NULL WHERE id = ?").run(leg.id);
            leg.status = 'pending'; leg.event_id = null; leg.final_value = null; changed = true;
          }
        }
      }
      if (['won', 'lost', 'push'].includes(leg.status)) continue;
    }
    const games = leagueGames[leg.league] || [];
    const game = matchGameForLeg(leg, games);
    if (!game) continue;
    if (game.id !== leg.event_id) {
      await db.prepare('UPDATE legs SET event_id = ? WHERE id = ?').run(game.id, leg.id);
      leg.event_id = game.id; changed = true;
    }
    const prop = parseProp(leg);
    if (game.state === 'post') {
      let result = null;
      if (prop) {
        const pv = await propCurrentValue(leg, game);
        if (pv && pv.available) result = gradeProp(pv.prop, pv.value, true);
        if (pv && pv.value !== null) await db.prepare('UPDATE legs SET final_value = ? WHERE id = ?').run(pv.value, leg.id);
      } else {
        result = gradeTeamLeg(leg, game);
      }
      if (result) {
        await db.prepare('UPDATE legs SET status = ? WHERE id = ?').run(result, leg.id);
        leg.status = result; changed = true;
        if (ticket.user_id) {
          const u = await db.prepare('SELECT * FROM users WHERE id = ?').get(ticket.user_id);
          if (u) await addAlert(ticket.user_id, 'leg_final', `Leg final: ${leg.selection}`, `${leg.selection} ${result.toUpperCase()} — ${game.away.abbr} ${game.away.score} @ ${game.home.abbr} ${game.home.score}`, ticket.id, game.id, `legfinal:${leg.id}:${result}`);
        }
      }
    } else if (game.state === 'in' && leg.status === 'pending') {
      await db.prepare('UPDATE legs SET status = ? WHERE id = ?').run('live', leg.id);
      leg.status = 'live'; changed = true;
    }
  }
  const freshLegs = await db.prepare('SELECT * FROM legs WHERE ticket_id = ? ORDER BY id').all(ticket.id);
  if (ticket.status === 'open') {
    const outcome = computeTicketOutcome(ticket, freshLegs);
    if (outcome) {
      await db.prepare('UPDATE tickets SET status = ?, payout = ?, settled_at = ? WHERE id = ?').run(outcome.status, outcome.payout, nowISO(), ticket.id);
      changed = true;
      const profit = money((outcome.payout || 0) - ticket.stake);
      await addAlert(ticket.user_id, 'ticket_settled',
        outcome.status === 'won' ? `Ticket cashed: +$${profit.toFixed(2)}` : outcome.status === 'lost' ? `Ticket lost: -$${money(ticket.stake).toFixed(2)}` : 'Ticket pushed',
        `${ticket.title || 'Ticket'} settled ${outcome.status.toUpperCase()} — payout $${money(outcome.payout || 0).toFixed(2)}`,
        ticket.id, null, `ticketsettled:${ticket.id}:${outcome.status}`);
    }
  }
  return changed;
}
let settling = false;
async function settleAll() {
  if (settling) return;
  settling = true;
  try {
    const open = await db.prepare("SELECT * FROM tickets WHERE status = 'open'").all();
    for (const t of open) { try { await settleTicket(t); } catch { /* keep going */ } }
  } finally { settling = false; }
}

/* ---------------- alerts engine ---------------- */
async function getPrefs(userId) {
  let p = await db.prepare('SELECT * FROM alert_prefs WHERE user_id = ?').get(userId);
  if (!p) {
    await db.prepare('INSERT INTO alert_prefs (user_id) VALUES (?)').run(userId);
    p = await db.prepare('SELECT * FROM alert_prefs WHERE user_id = ?').get(userId);
  }
  let prefs = {};
  try { prefs = JSON.parse(p.prefs || '{}'); } catch { prefs = {}; }
  return { prefs, quietStart: p.quiet_start || '', quietEnd: p.quiet_end || '' };
}
const ALERT_TYPES = ['game_start', 'leg_flip', 'prop_cross', 'prop_dead', 'leg_final', 'ticket_settled'];
function inQuietHours(p) {
  if (!p.quietStart || !p.quietEnd) return false;
  const cur = etHourNow();
  const [sh] = p.quietStart.split(':').map(Number);
  const [eh] = p.quietEnd.split(':').map(Number);
  if (Number.isNaN(sh) || Number.isNaN(eh)) return false;
  return sh <= eh ? (cur >= sh && cur < eh) : (cur >= sh || cur < eh);
}
async function addAlert(userId, type, title, body, ticketId, eventId, dedupeKey) {
  const { prefs, quietStart, quietEnd } = await getPrefs(userId);
  if (prefs[type] === false) return;
  const held = inQuietHours({ quietStart, quietEnd }) ? 1 : 0;
  let inserted = false;
  try {
    const r = await db.prepare('INSERT INTO alerts (user_id, type, title, body, ticket_id, event_id, dedupe_key, held_quietly, is_read, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)')
      .run(userId, type, title, body, ticketId || null, eventId || null, dedupeKey, held, nowISO());
    inserted = !r || r.changes !== 0;
  } catch { /* duplicate dedupe_key — never fire the same event twice */ }
  /* Lock-screen push mirrors the in-app alert, but only when the alert
     actually landed and was not held by quiet hours. Fire-and-forget:
     a push failure must never slow or break the alerts engine. */
  if (inserted && !held && PUSH_ENABLED) {
    sendPushToUser(userId, title, body).catch(() => {});
  }
}
async function sendPushToUser(userId, title, body) {
  if (!PUSH_ENABLED) return;
  const subs = await db.prepare('SELECT * FROM push_subscriptions WHERE user_id = ?').all(userId);
  if (!subs.length) return;
  const payload = JSON.stringify({ title: String(title || 'Sweat With Wilk'), body: String(body || ''), url: '/' });
  await Promise.allSettled(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 3600 });
    } catch (e) {
      /* 404/410 = the browser killed this subscription; prune it. Anything
         else is transient — keep the row and try again next alert. */
      if (e && (e.statusCode === 404 || e.statusCode === 410)) {
        await db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id).catch(() => {});
      }
    }
  }));
}
async function alertsEnabledFor(userId, ticketId, eventId) {
  const rows = await db.prepare('SELECT * FROM alert_subs WHERE user_id = ?').all(userId);
  for (const r of rows) {
    if (r.scope === 'ticket' && r.ticket_id === ticketId && !r.on_flag) return false;
    if (r.scope === 'game' && r.event_id === String(eventId) && !r.on_flag) return false;
  }
  return true;
}
async function alertCycle() {
  const open = await db.prepare("SELECT * FROM tickets WHERE status = 'open'").all();
  for (const ticket of open) {
    const legs = await db.prepare('SELECT * FROM legs WHERE ticket_id = ?').all(ticket.id);
    const leaguesNeeded = [...new Set(legs.map((l) => l.league))];
    const leagueGames = {};
    for (const lg of leaguesNeeded) leagueGames[lg] = await gamesForLeague(lg);
    for (const leg of legs) {
      if (['won', 'lost', 'push'].includes(leg.status)) continue;
      const game = matchGameForLeg(leg, leagueGames[leg.league] || []);
      if (!game) continue;
      if (!(await alertsEnabledFor(ticket.user_id, ticket.id, game.id))) continue;
      const prevRow = await db.prepare('SELECT * FROM alert_leg_states WHERE leg_id = ?').get(leg.id);
      let prev = {};
      try { prev = prevRow ? JSON.parse(prevRow.state_json || '{}') : {}; } catch { prev = {}; }
      const state = { gameState: game.state, detail: game.detail };
      // game start
      if (prev.gameState === 'pre' && game.state === 'in') {
        await addAlert(ticket.user_id, 'game_start', `Game started: ${game.away.name} @ ${game.home.name}`, leg.selection, ticket.id, game.id, `gamestart:${leg.id}:${game.id}`);
      }
      // leg flip (team/total legs)
      const prop = parseProp(leg);
      if (!prop) {
        const live = liveTeamLegState(leg, game);
        state.legLive = live;
        if (prev.legLive && live && prev.legLive !== live && (live === 'winning' || live === 'losing')) {
          await addAlert(ticket.user_id, 'leg_flip', `Leg flipped: ${leg.selection}`, `Now ${live.toUpperCase()} — ${game.away.abbr} ${game.away.score} @ ${game.home.abbr} ${game.home.score} (${game.detail})`, ticket.id, game.id, `legflip:${leg.id}:${live}`);
        }
      } else {
        const pv = await propCurrentValue(leg, game);
        if (pv && pv.available && pv.prop.line !== null && pv.prop.dir) {
          state.propValue = pv.value;
          const crossed = pv.prop.dir === 'over' ? pv.value > pv.prop.line : pv.value >= pv.prop.line;
          if (crossed && !prev.propCrossed) {
            await addAlert(ticket.user_id, 'prop_cross', `Prop crossed: ${leg.selection}`, `${pv.prop.player} at ${pv.value} vs line ${pv.prop.line} (${pv.prop.statLabel})`, ticket.id, game.id, `propcross:${leg.id}`);
          }
          state.propCrossed = crossed;
          state.propDead = !!prev.propDead;
          // heuristic dead: late in the final period, still short of an Over line
          if (game.state === 'in' && pv.prop.dir === 'over' && pv.value <= pv.prop.line) {
            const latePeriod = { NFL: 4, NBA: 4, WNBA: 4, NHL: 3 }[leg.league];
            if (latePeriod && game.period >= latePeriod) {
              const clockSec = (() => { const m = String(game.clock || '').match(/(\d+):(\d+)/); return m ? Number(m[1]) * 60 + Number(m[2]) : null; })();
              if (clockSec !== null && clockSec <= 60 && !prev.propDead) {
                await addAlert(ticket.user_id, 'prop_dead', `Prop in trouble: ${leg.selection}`, `${pv.prop.player} needs ${pv.prop.line} (${pv.prop.statLabel}), at ${pv.value} with under a minute left`, ticket.id, game.id, `propdead:${leg.id}`);
                state.propDead = true;
              }
            }
          }
        }
      }
      await db.prepare('INSERT INTO alert_leg_states (leg_id, user_id, state_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(leg_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at')
        .run(leg.id, ticket.user_id, JSON.stringify(state), nowISO());
    }
  }
}

/* ---------------- serialization ---------------- */
async function ticketJSON(t, preLegs) {
  const legs = preLegs || await db.prepare('SELECT * FROM legs WHERE ticket_id = ? ORDER BY id').all(t.id);
  const combined = legs.reduce((a, l) => a * decimalFromAmerican(l.odds), 1);
  // SGP tickets carry one real combined price (the book never showed per-leg
  // odds) — when it is set, it wins over the leg-multiplied figure.
  const override = t.combined_override ? Number(t.combined_override) : 0;
  const combinedDec = override ? decimalFromAmerican(override) : combined;
  return {
    id: t.id, title: t.title, sportsbook: t.sportsbook, stake: t.stake, notes: t.notes,
    source: t.source, boostedPayout: t.boosted_payout, status: t.status, payout: t.payout,
    hasImage: !!t.image_file, externalRef: t.external_ref, createdAt: t.created_at, settledAt: t.settled_at,
    combinedOverride: override || null,
    combinedOdds: override || (combined <= 1 ? 0 : combined >= 2 ? Math.round((combined - 1) * 100) : -Math.round(100 / (combined - 1))),
    potentialPayout: t.boosted_payout && t.boosted_payout > 0 ? t.boosted_payout : money(t.stake * combinedDec),
    legs: legs.map((l) => ({
      id: l.id, league: l.league, gameLabel: l.game_label, selection: l.selection, market: l.market,
      line: l.line, odds: l.odds, startsAt: l.starts_at, status: l.status, eventId: l.event_id, finalValue: l.final_value,
    })),
  };
}
async function ticketJSONWithGames(t, preLegs) {
  const base = await ticketJSON(t, preLegs);
  if (t.status === 'open') {
    const leagues = [...new Set(base.legs.map((l) => l.league))];
    const map = {};
    for (const lg of leagues) {
      const games = await gamesForLeague(lg);
      for (const g of games) map[g.id] = g;
    }
    base.games = {};
    for (const leg of base.legs) {
      const legsRaw = preLegs ? preLegs.find((l) => l.id === leg.id) : await db.prepare('SELECT * FROM legs WHERE id = ?').get(leg.id);
      const game = matchGameForLeg(legsRaw, Object.values(map).filter((g) => g.league === leg.league));
      if (game) base.games[leg.id] = game;
    }
  }
  return base;
}
async function bankrollFor(userId) {
  const s = await getSettings(userId);
  const settled = await db.prepare("SELECT * FROM tickets WHERE user_id = ? AND status IN ('won','lost','push') ORDER BY settled_at DESC").all(userId);
  let wins = 0, losses = 0, pushes = 0, net = 0, staked = 0;
  const byDayMap = new Map();
  for (const t of settled) {
    const profit = money((t.payout || 0) - t.stake);
    net = money(net + profit); staked = money(staked + t.stake);
    if (t.status === 'won') wins++; else if (t.status === 'lost') losses++; else pushes++;
    const day = etDateStr(new Date(t.settled_at || t.created_at));
    const d = byDayMap.get(day) || { date: day, profit: 0, wins: 0, losses: 0 };
    d.profit = money(d.profit + profit);
    if (t.status === 'won') d.wins++; else if (t.status === 'lost') d.losses++;
    byDayMap.set(day, d);
  }
  let streak = { type: null, count: 0 };
  for (const t of settled) {
    if (t.status === 'push') continue;
    if (!streak.type) { streak = { type: t.status, count: 1 }; }
    else if (streak.type === t.status) streak.count++;
    else break;
  }
  const decided = wins + losses;
  return {
    startingBankroll: s.startingBankroll, unitSize: s.unitSize,
    currentBankroll: money(s.startingBankroll + net),
    wins, losses, pushes, winRate: decided ? Math.round((wins / decided) * 1000) / 10 : null,
    netProfit: net, totalStaked: staked, streak,
    byDay: [...byDayMap.values()].sort((a, b) => b.date.localeCompare(a.date)),
  };
}
/* Ensure a ticket is shared to Community (and therefore the Board's Friends'
   tickets feed) exactly once. Used by the morning push when the job sets
   shareToCommunity — same dedupe rule as the in-app share route. */
async function ensureTicketShare(ownerId, ticketId, bodyText) {
  const dup = await db.prepare('SELECT id FROM community_posts WHERE kind = ? AND ticket_id = ? AND user_id = ?').get('ticket', ticketId, ownerId);
  if (dup) return false;
  await db.prepare('INSERT INTO community_posts (user_id, kind, body, ticket_id, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(ownerId, 'ticket', String(bodyText || '').trim().slice(0, 2000), ticketId, nowISO());
  return true;
}

async function communityJSON(viewer) {
  const posts = await db.prepare('SELECT p.*, u.username, u.display_name FROM community_posts p JOIN users u ON u.id = p.user_id ORDER BY p.id DESC LIMIT 100').all();
  const out = [];
  if (posts.length) {
    /* Batched feed assembly (2026-10-15 speed fix): the old loop ran ~8
       sequential queries PER POST (comments, 3 reaction counts, 3 reaction
       "mine" checks, ticket + legs) — 200+ Turso round trips per feed load,
       10-30s on the live app. Everything below is one query per data type,
       grouped in JS; the JSON shape and ordering are unchanged. */
    const postIds = posts.map((p) => p.id);
    const postPh = postIds.map(() => '?').join(',');
    const commentRows = await db.prepare(`SELECT c.*, u.username, u.display_name FROM community_comments c JOIN users u ON u.id = c.user_id WHERE c.post_id IN (${postPh}) ORDER BY c.id`).all(...postIds);
    const commentsByPost = new Map();
    for (const c of commentRows) {
      const arr = commentsByPost.get(c.post_id) || [];
      arr.push({ id: c.id, authorName: displayNameOf(c), body: c.body, createdAt: c.created_at });
      commentsByPost.set(c.post_id, arr);
    }
    const countRows = await db.prepare(`SELECT post_id, reaction, COUNT(*) AS n FROM community_reactions WHERE post_id IN (${postPh}) GROUP BY post_id, reaction`).all(...postIds);
    const countsByPost = new Map();
    for (const r of countRows) {
      const m = countsByPost.get(r.post_id) || {};
      m[r.reaction] = r.n;
      countsByPost.set(r.post_id, m);
    }
    const mineSet = new Set();
    if (viewer) {
      const mineRows = await db.prepare(`SELECT post_id, reaction FROM community_reactions WHERE user_id = ? AND post_id IN (${postPh})`).all(viewer.id, ...postIds);
      for (const r of mineRows) mineSet.add(r.post_id + ':' + r.reaction);
    }
    const ticketIds = [...new Set(posts.filter((p) => p.kind === 'ticket' && p.ticket_id).map((p) => p.ticket_id))];
    const ticketEntryById = new Map();
    if (ticketIds.length) {
      const ticketPh = ticketIds.map(() => '?').join(',');
      const ticketRows = await db.prepare(`SELECT * FROM tickets WHERE id IN (${ticketPh})`).all(...ticketIds);
      const legRows = await db.prepare(`SELECT * FROM legs WHERE ticket_id IN (${ticketPh}) ORDER BY id`).all(...ticketIds);
      const legsByTicket = new Map();
      for (const l of legRows) {
        const arr = legsByTicket.get(l.ticket_id) || [];
        arr.push(l);
        legsByTicket.set(l.ticket_id, arr);
      }
      for (const t of ticketRows) ticketEntryById.set(t.id, { row: t, legs: legsByTicket.get(t.id) || [] });
    }
    for (const p of posts) {
      const comments = commentsByPost.get(p.id) || [];
      const counts = countsByPost.get(p.id) || {};
      const reactions = ['respect', 'tail', 'hot'].map((r) => ({ reaction: r, count: counts[r] || 0, mine: viewer ? mineSet.has(p.id + ':' + r) : false }));
      let ticket = null;
      if (p.kind === 'ticket' && p.ticket_id) {
        const entry = ticketEntryById.get(p.ticket_id);
        if (entry) { const tj = await ticketJSON(entry.row, entry.legs); ticket = { ticketId: entry.row.id, title: tj.title, sportsbook: tj.sportsbook, stake: tj.stake, combinedOdds: tj.combinedOdds, payout: tj.potentialPayout, outcome: tj.status === 'open' ? 'live' : tj.status, legs: tj.legs }; }
      }
      out.push({ id: p.id, kind: p.kind, authorName: displayNameOf(p), body: p.body, createdAt: p.created_at, comments, reactions, ticket, mine: viewer ? p.user_id === viewer.id : false });
    }
  }
  // leaderboard: ONLY real graded results
  const lb = await db.prepare(`
    SELECT u.username, u.display_name,
      SUM(CASE WHEN t.status='won' THEN 1 ELSE 0 END) AS w,
      SUM(CASE WHEN t.status='lost' THEN 1 ELSE 0 END) AS l,
      SUM((COALESCE(t.payout,0) - t.stake)) AS net
    FROM tickets t JOIN users u ON u.id = t.user_id
    WHERE t.status IN ('won','lost')
    GROUP BY t.user_id HAVING (w + l) > 0
    ORDER BY net DESC, w DESC`).all();
  const leaderboard = lb.map((r) => ({
    name: (r.display_name || '').trim() || r.username, wins: r.w, losses: r.l,
    winRate: Math.round((r.w / (r.w + r.l)) * 1000) / 10, netProfit: money(r.net),
  }));
  return { posts: out, leaderboard };
}

/* ---------------- routes ---------------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    /* ---- short attributed links: /go/<campaign> -> /?utm_* (Dec 8, 2026) ---- */
    const goMatch = p.match(/^\/go\/([a-z0-9_-]{1,40})$/i);
    if (goMatch && req.method === 'GET') {
      const campaign = goMatch[1].toLowerCase();
      const q = new URLSearchParams(url.searchParams);
      if (!q.get('utm_source')) q.set('utm_source', 'fbpage');
      if (!q.get('utm_medium')) q.set('utm_medium', 'post');
      q.set('utm_campaign', campaign);
      res.writeHead(302, { Location: `/?${q.toString()}` });
      return res.end();
    }
    /* ---- auth ---- */
    if (p === '/api/auth/signup' && req.method === 'POST') {
      const b = await readBody(req);
      const username = String(b.username || '').trim();
      const email = String(b.email || '').trim();
      const password = String(b.password || '');
      if (!/^[A-Za-z0-9_.\-]{3,24}$/.test(username)) return sendJSON(res, 400, { error: 'Username must be 3–24 characters (letters, numbers, _ . -).' });
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return sendJSON(res, 400, { error: 'Enter a valid email.' });
      if (password.length < 10) return sendJSON(res, 400, { error: 'Password must be at least 10 characters.' });
      if (await db.prepare('SELECT id FROM users WHERE username = ?').get(username)) return sendJSON(res, 409, { error: 'That username is taken.' });
      const salt = newSalt();
      const info = await db.prepare('INSERT INTO users (username, email, pass_hash, salt, display_name, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(username, email, hashPassword(password, salt), salt, username, nowISO());
      const userId = Number(info.lastInsertRowid);
      await db.prepare('INSERT INTO settings (user_id) VALUES (?)').run(userId);
      const codes = [];
      for (let i = 0; i < 8; i++) {
        const code = makeRecoveryCode();
        codes.push(code);
        await db.prepare('INSERT INTO recovery_codes (user_id, code_hash, used) VALUES (?, ?, 0)').run(userId, hashCode(code));
      }
      await startSession(res, userId);
      const u = await db.prepare('SELECT id, username, email, display_name FROM users WHERE id = ?').get(userId);
      return sendJSON(res, 201, { user: { id: u.id, username: u.username, email: u.email, displayName: displayNameOf(u) }, recoveryCodes: codes });
    }
    if (p === '/api/auth/signin' && req.method === 'POST') {
      const b = await readBody(req);
      const u = await db.prepare('SELECT * FROM users WHERE username = ?').get(String(b.username || '').trim());
      if (!u || hashPassword(String(b.password || ''), u.salt) !== u.pass_hash) return sendJSON(res, 401, { error: 'Wrong username or password.' });
      await startSession(res, u.id);
      return sendJSON(res, 200, { user: { id: u.id, username: u.username, email: u.email, displayName: displayNameOf(u) } });
    }
    if (p === '/api/auth/signout' && req.method === 'POST') {
      await endSession(req, res);
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/auth/reset' && req.method === 'POST') {
      const b = await readBody(req);
      const u = await db.prepare('SELECT * FROM users WHERE username = ?').get(String(b.username || '').trim());
      if (!u) return sendJSON(res, 404, { error: 'Account not found.' });
      const newPassword = String(b.newPassword || '');
      if (newPassword.length < 10) return sendJSON(res, 400, { error: 'New password must be at least 10 characters.' });
      const rc = await db.prepare('SELECT * FROM recovery_codes WHERE user_id = ? AND code_hash = ? AND used = 0').get(u.id, hashCode(String(b.code || '').trim().toUpperCase()));
      if (!rc) return sendJSON(res, 401, { error: 'That recovery code is not valid (codes work one time only).' });
      const salt = newSalt();
      await db.prepare('UPDATE users SET pass_hash = ?, salt = ? WHERE id = ?').run(hashPassword(newPassword, salt), salt, u.id);
      await db.prepare('UPDATE recovery_codes SET used = 1 WHERE id = ?').run(rc.id);
      await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/me' && req.method === 'GET') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 200, { user: null });
      return sendJSON(res, 200, { user: { id: u.id, username: u.username, email: u.email, displayName: displayNameOf(u) }, settings: await getSettings(u.id) });
    }
    if (p === '/api/settings' && req.method === 'PUT') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const b = await readBody(req);
      if (b.displayName !== undefined) await db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(String(b.displayName).slice(0, 40), u.id);
      const s = await getSettings(u.id);
      await db.prepare('UPDATE settings SET default_book = ?, starting_bankroll = ?, unit_size = ? WHERE user_id = ?')
        .run(String(b.defaultBook ?? s.defaultBook).slice(0, 60), Number(b.startingBankroll ?? s.startingBankroll) || 0, Number(b.unitSize ?? s.unitSize) || 0, u.id);
      return sendJSON(res, 200, { settings: await getSettings(u.id) });
    }

    /* ---- scores / news / game detail (public) ---- */
    if (p === '/api/scores' && req.method === 'GET') {
      const league = (url.searchParams.get('league') || 'NFL').toUpperCase();
      try {
        const games = await getScoreboardWindow(league);
        return sendJSON(res, 200, { league, games, fetchedAt: nowISO(), error: '' });
      } catch (e) {
        return sendJSON(res, 200, { league, games: [], fetchedAt: nowISO(), error: `Could not load ${league} scores right now.` });
      }
    }
    if (p === '/api/game' && req.method === 'GET') {
      const league = (url.searchParams.get('league') || '').toUpperCase();
      const eventId = url.searchParams.get('eventId') || '';
      try {
        const sum = await getSummary(league, eventId);
        const detail = normalizeDetail(sum, league, eventId);
        const games = await gamesForLeague(league);
        const g = games.find((x) => x.id === String(eventId));
        if (g) detail.game = g;
        return sendJSON(res, 200, detail);
      } catch {
        return sendJSON(res, 502, { error: 'Could not load game detail right now.' });
      }
    }
    if (p === '/api/news' && req.method === 'GET') {
      const league = (url.searchParams.get('league') || 'NFL').toUpperCase();
      const lp = leaguePath(league);
      if (!lp) return sendJSON(res, 200, { items: [], error: 'Unknown league.' });
      try {
        const data = await fetchJSON(`${ESPN_BASE}/${lp}/news?limit=12`, 300000);
        const items = (data.articles || []).map((a) => ({
          id: String(a.id), headline: a.headline || '', description: a.description || '',
          published: a.published || '', source: 'ESPN',
          image: (a.images && a.images[0] && a.images[0].url) || '',
          url: (a.links && a.links.web && a.links.web.href) || '',
        }));
        return sendJSON(res, 200, { items, fetchedAt: nowISO(), error: '' });
      } catch {
        return sendJSON(res, 200, { items: [], fetchedAt: nowISO(), error: 'Could not load news right now.' });
      }
    }

    /* ---- tickets ---- */
    if (p === '/api/tickets' && req.method === 'GET') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      // No in-request settleAll (2026-10-15 speed pass): it scanned EVERY
      // user's open tickets + ESPN feeds inside this page load. Settling is
      // handled by the background loop (boot + every 60s, see startup), so
      // tickets still auto-settle — just not on the critical path of a load.
      const rows = await db.prepare('SELECT * FROM tickets WHERE user_id = ? ORDER BY id DESC').all(u.id);
      const out = [];
      if (rows.length) {
        // Batched legs for the whole list (2026-10-15 speed fix) — one query
        // instead of a legs query per ticket; shape unchanged.
        const ticketPh = rows.map(() => '?').join(',');
        const legRows = await db.prepare(`SELECT * FROM legs WHERE ticket_id IN (${ticketPh}) ORDER BY id`).all(...rows.map((t) => t.id));
        const legsByTicket = new Map();
        for (const l of legRows) {
          const arr = legsByTicket.get(l.ticket_id) || [];
          arr.push(l);
          legsByTicket.set(l.ticket_id, arr);
        }
        for (const t of rows) out.push(await ticketJSONWithGames(t, legsByTicket.get(t.id) || []));
      }
      return sendJSON(res, 200, { tickets: out });
    }
    if (p === '/api/tickets' && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const b = await readBody(req);
      const legs = Array.isArray(b.legs) ? b.legs : [];
      if (!legs.length) return sendJSON(res, 400, { error: 'Add at least one leg.' });
      if (legs.length > 25) return sendJSON(res, 400, { error: 'Too many legs.' });
      const notes = String(b.notes || '').slice(0, 1000);
      const boosted = b.boostedPayout ? Number(b.boostedPayout) : parseBoostedPayout(notes);
      const tCols = ['user_id', 'title', 'sportsbook', 'stake', 'notes', 'source', 'boosted_payout', 'status', 'external_ref', 'created_at'];
      const tVals = [u.id, String(b.title || '').slice(0, 120), String(b.sportsbook || (await getSettings(u.id)).defaultBook || 'Hard Rock Bet').slice(0, 60),
        Math.max(0, Number(b.stake) || 0), notes, ['manual', 'screenshot', 'morning'].includes(b.source) ? b.source : 'manual',
        boosted || null, 'open', b.externalRef ? String(b.externalRef).slice(0, 120) : null, nowISO()];
      const coManual = validCombinedOdds(b.combinedOdds);
      if (coManual !== null) { tCols.push('combined_override'); tVals.push(coManual); }
      const info = await db.prepare(`INSERT INTO tickets (${tCols.join(', ')}) VALUES (${tCols.map(() => '?').join(', ')})`).run(...tVals);
      const ticketId = Number(info.lastInsertRowid);
      const ins = db.prepare('INSERT INTO legs (ticket_id, league, game_label, selection, market, line, odds, starts_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (const l of legs) {
        await ins.run(ticketId, String(l.league || '').toUpperCase().slice(0, 20), String(l.gameLabel || '').slice(0, 120),
          String(l.selection || '').slice(0, 200), String(l.market || '').slice(0, 80), String(l.line || '').slice(0, 40),
          Math.round(Number(l.odds) || -110), String(l.startsAt || '').slice(0, 40), 'pending');
      }
      const t = await db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
      return sendJSON(res, 201, { ticket: await ticketJSON(t) });
    }
    const ticketImgMatch = p.match(/^\/api\/tickets\/(\d+)\/image$/);
    if (ticketImgMatch && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const t = await db.prepare('SELECT * FROM tickets WHERE id = ? AND user_id = ?').get(Number(ticketImgMatch[1]), u.id);
      if (!t) return sendJSON(res, 404, { error: 'Ticket not found.' });
      const b = await readBody(req);
      const m = String(b.dataUrl || '').match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/);
      if (!m) return sendJSON(res, 400, { error: 'Image must be a PNG, JPG, or WebP data URL.' });
      const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
      const fname = `ticket-${t.id}.${ext}`;
      fs.writeFileSync(path.join(UPLOAD_DIR, fname), Buffer.from(m[2], 'base64'));
      await db.prepare('UPDATE tickets SET image_file = ? WHERE id = ?').run(fname, t.id);
      return sendJSON(res, 200, { ok: true });
    }
    if (ticketImgMatch && req.method === 'GET') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const t = await db.prepare('SELECT * FROM tickets WHERE id = ? AND user_id = ?').get(Number(ticketImgMatch[1]), u.id);
      if (!t || !t.image_file) return sendJSON(res, 404, { error: 'No image.' });
      const fp = path.join(UPLOAD_DIR, path.basename(t.image_file));
      if (!fs.existsSync(fp)) return sendJSON(res, 404, { error: 'No image.' });
      const ext = path.extname(fp).slice(1);
      res.writeHead(200, { 'Content-Type': ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg' });
      return res.end(fs.readFileSync(fp));
    }
    const ticketDelMatch = p.match(/^\/api\/tickets\/(\d+)$/);
    if (ticketDelMatch && req.method === 'DELETE') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const t = await db.prepare('SELECT * FROM tickets WHERE id = ? AND user_id = ?').get(Number(ticketDelMatch[1]), u.id);
      if (!t) return sendJSON(res, 404, { error: 'Ticket not found.' });
      await db.prepare('DELETE FROM legs WHERE ticket_id = ?').run(t.id);
      await db.prepare('DELETE FROM tickets WHERE id = ?').run(t.id);
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/props' && req.method === 'GET') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const ticketId = Number(url.searchParams.get('ticketId') || 0);
      const t = await db.prepare('SELECT * FROM tickets WHERE id = ? AND user_id = ?').get(ticketId, u.id);
      if (!t) return sendJSON(res, 404, { error: 'Ticket not found.' });
      const legs = await db.prepare('SELECT * FROM legs WHERE ticket_id = ?').all(ticketId);
      const out = [];
      for (const leg of legs) {
        const prop = parseProp(leg);
        if (!prop) continue;
        const games = await gamesForLeague(leg.league);
        const game = matchGameForLeg(leg, games);
        const pv = await propCurrentValue(leg, game);
        let statusText = 'Player stat not available in feed';
        let progress = null, remaining = null;
        if (pv && pv.available) {
          statusText = '';
          const line = pv.prop.line;
          if (pv.prop.stat === 'anytime_td') {
            progress = pv.value >= 1 ? 100 : 0;
            remaining = pv.value >= 1 ? 'Cashed' : 'Needs a touchdown';
          } else if (line) {
            progress = Math.max(0, Math.min(100, Math.round((pv.value / line) * 100)));
            if (pv.prop.dir === 'under') {
              remaining = `Room left: ${Math.max(0, money(line - pv.value))}`;
              progress = Math.max(0, Math.min(100, Math.round((1 - pv.value / (line + 1)) * 100)));
            } else {
              remaining = pv.value >= line ? 'Line crossed' : `${money(line - pv.value)} to go`;
            }
          }
        }
        out.push({
          legId: leg.id, selection: leg.selection, player: pv ? pv.prop.player : prop.player,
          statLabel: pv ? pv.prop.statLabel : prop.statLabel, dir: pv ? pv.prop.dir : prop.dir,
          line: pv ? pv.prop.line : prop.line, value: pv ? pv.value : null, available: pv ? pv.available : false,
          display: pv && pv.available && pv.prop.line !== null ? `${pv.value} / ${pv.prop.line} (${pv.prop.dir === 'under' ? 'Under' : 'Over'})` : null,
          progress, remaining, statusText, legStatus: leg.status,
        });
      }
      return sendJSON(res, 200, { props: out });
    }
    if (p === '/api/props/mine' && req.method === 'GET') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const tickets = await db.prepare("SELECT * FROM tickets WHERE user_id = ? AND status = 'open' ORDER BY id DESC").all(u.id);
      const out = [];
      const gamesCache = {};
      // Batched legs for all open tickets (2026-10-15 speed fix) — one query
      // instead of a legs query per ticket; shape unchanged.
      const legsByTicket = new Map();
      if (tickets.length) {
        const ticketPh = tickets.map(() => '?').join(',');
        const legRows = await db.prepare(`SELECT * FROM legs WHERE ticket_id IN (${ticketPh}) ORDER BY id`).all(...tickets.map((t) => t.id));
        for (const l of legRows) {
          const arr = legsByTicket.get(l.ticket_id) || [];
          arr.push(l);
          legsByTicket.set(l.ticket_id, arr);
        }
      }
      for (const t of tickets) {
        const legs = legsByTicket.get(t.id) || [];
        for (const leg of legs) {
          const prop = parseProp(leg);
          if (!prop) continue;
          if (!gamesCache[leg.league]) gamesCache[leg.league] = await gamesForLeague(leg.league);
          const game = matchGameForLeg(leg, gamesCache[leg.league]);
          const pv = await propCurrentValue(leg, game);
          let statusText = 'Player stat not available in feed';
          let progress = null, remaining = null;
          if (pv && pv.available) {
            statusText = '';
            const line = pv.prop.line;
            if (pv.prop.stat === 'anytime_td') {
              progress = pv.value >= 1 ? 100 : 0;
              remaining = pv.value >= 1 ? 'Cashed' : 'Needs a touchdown';
            } else if (line) {
              progress = Math.max(0, Math.min(100, Math.round((pv.value / line) * 100)));
              if (pv.prop.dir === 'under') {
                remaining = `Room left: ${Math.max(0, money(line - pv.value))}`;
                progress = Math.max(0, Math.min(100, Math.round((1 - pv.value / (line + 1)) * 100)));
              } else {
                remaining = pv.value >= line ? 'Line crossed' : `${money(line - pv.value)} to go`;
              }
            }
          }
          out.push({
            ticketId: t.id, ticketTitle: t.title || '', legId: leg.id, selection: leg.selection,
            player: pv ? pv.prop.player : prop.player, statLabel: pv ? pv.prop.statLabel : prop.statLabel,
            dir: pv ? pv.prop.dir : prop.dir, line: pv ? pv.prop.line : prop.line, value: pv ? pv.value : null,
            available: pv ? pv.available : false,
            display: pv && pv.available && pv.prop.line !== null ? `${pv.value} / ${pv.prop.line} (${pv.prop.dir === 'under' ? 'Under' : 'Over'})` : null,
            progress, remaining, statusText, legStatus: leg.status, odds: leg.odds,
            gameLabel: leg.game_label, league: leg.league, startsAt: leg.starts_at,
            gameState: game ? game.state : null, gameDetail: game ? game.detail : '',
          });
        }
      }
      return sendJSON(res, 200, { props: out });
    }
    if (p === '/api/props/projections' && req.method === 'GET') {
      const u = await currentUser(req); // optional: board + book projections are public, "mine" needs the session
      try {
        const data = await getProjections(u ? u.id : null);
        return sendJSON(res, 200, data);
      } catch {
        return sendJSON(res, 200, { board: [], mine: [], book: [], oddsApi: oddsApiEnabled(), asOf: nowISO() });
      }
    }
    if (p === '/api/games/form' && req.method === 'GET') {
      const league = (url.searchParams.get('league') || '').toUpperCase();
      const homeId = url.searchParams.get('homeId') || '';
      const awayId = url.searchParams.get('awayId') || '';
      const empty = { league, home: null, away: null, h2h: [], h2hRecord: '', asOf: nowISO() };
      if (!leaguePath(league) || !homeId || !awayId) return sendJSON(res, 200, empty);
      try {
        const [hs, as] = await Promise.all([teamScheduleEvents(league, homeId), teamScheduleEvents(league, awayId)]);
        const homeAbbr = (hs.team && hs.team.abbreviation) || '';
        const awayAbbr = (as.team && as.team.abbreviation) || '';
        const pack = (sched, rows, teamId) => ({
          teamId: String(teamId), abbr: (sched.team && sched.team.abbreviation) || '', name: (sched.team && sched.team.displayName) || '',
          last5: rows.slice(0, 5), record: recordString(rows.slice(0, 5)),
        });
        const hRows = completedTeamRows(hs.events, homeId);
        const aRows = completedTeamRows(as.events, awayId);
        const meetings = hRows.filter((r) => r.oppId === String(awayId)).slice(0, 5);
        const h2h = meetings.map((r) => ({
          date: r.date, eventId: r.eventId,
          homeAbbr: r.home ? homeAbbr : r.oppAbbr, awayAbbr: r.home ? r.oppAbbr : homeAbbr,
          homeScore: r.home ? r.teamScore : r.oppScore, awayScore: r.home ? r.oppScore : r.teamScore,
          result: r.result, // from the dialog home team's perspective
        }));
        return sendJSON(res, 200, {
          league, asOf: nowISO(),
          home: pack(hs, hRows, homeId), away: pack(as, aRows, awayId),
          h2h, h2hRecord: meetings.length ? recordString(meetings) : '',
        });
      } catch {
        return sendJSON(res, 200, empty);
      }
    }

    /* ---- stats (token-guarded, same x-push-token pattern as /api/push/*) ---- */
    if (p === '/api/stats' && req.method === 'GET') {
      if (!PUSH_TOKEN || req.headers['x-push-token'] !== PUSH_TOKEN) return sendJSON(res, 403, { error: 'Bad push token.' });
      return sendJSON(res, 200, await buildStats());
    }

    /* ---- board ---- */
    if (p === '/api/board' && req.method === 'GET') {
      await captureUtmSession(req, res, url, { alwaysLog: false });
      const date = url.searchParams.get('date') || etDateStr();
      const plays = (await db.prepare('SELECT * FROM board_plays WHERE board_date = ? ORDER BY id').all(date))
        .map((r) => ({ id: r.id, boardDate: r.board_date, league: r.league, play: r.play, market: r.market, odds: r.odds, tier: r.tier, edgeNote: r.edge_note, sportsbook: r.sportsbook, verified: !!r.verified, verifiedAt: r.verified_at, potd: !!r.potd, edgePct: r.edge_pct === null || r.edge_pct === undefined ? null : Number(r.edge_pct), boardOdds: r.board_odds === null || r.board_odds === undefined ? null : Number(r.board_odds), killNote: r.kill_note || '' }));
      const dates = (await db.prepare('SELECT DISTINCT board_date FROM board_plays ORDER BY board_date DESC LIMIT 30').all()).map((r) => r.board_date);
      const record = await recordSummary().catch(() => null);
      return sendJSON(res, 200, { date, plays, dates, record });
    }
    if (p === '/api/push/board' && req.method === 'POST') {
      if (!PUSH_TOKEN || req.headers['x-push-token'] !== PUSH_TOKEN) return sendJSON(res, 403, { error: 'Bad push token.' });
      const b = await readBody(req);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : etDateStr();
      const list = Array.isArray(b.plays) ? b.plays : [b];
      let inserted = 0;
      const ins = db.prepare('INSERT OR IGNORE INTO board_plays (board_date, league, play, market, odds, tier, edge_note, sportsbook, verified, verified_at, created_at, potd, edge_pct, board_odds, kill_note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (const pl of list) {
        if (!pl || !pl.play) continue;
        const info = await ins.run(date, String(pl.league || '').toUpperCase().slice(0, 20), String(pl.play).slice(0, 200), String(pl.market || '').slice(0, 80),
          pl.odds === null || pl.odds === undefined ? null : Math.round(Number(pl.odds)), pl.tier === 'watch' ? 'watch' : 'actionable',
          String(pl.edgeNote || '').slice(0, 300), String(pl.sportsbook || 'Hard Rock Bet').slice(0, 60), pl.verified ? 1 : 0,
          pl.verifiedAt || (pl.verified ? nowISO() : null), nowISO(), pl.potd ? 1 : 0,
          pl.edgePct === null || pl.edgePct === undefined ? null : Number(pl.edgePct),
          pl.boardOdds === null || pl.boardOdds === undefined ? null : Math.round(Number(pl.boardOdds)),
          String(pl.killNote || '').slice(0, 300));
        inserted += Number(info.changes);
      }
      if (inserted > 0 && b.notify !== false) {
        const potdPlay = list.find((pl) => pl && pl.potd && pl.play);
        broadcastPush({
          title: "Today's board is live",
          body: potdPlay ? `Play of the Day: ${String(potdPlay.play).slice(0, 120)} — full board in the app.` : `${inserted} plays on today's board — open the app to track yours.`,
          url: '/?utm_source=push&utm_medium=notification&utm_campaign=board-live',
          kind: 'board-live',
        }).catch(() => {});
      }
      return sendJSON(res, 200, { ok: true, date, inserted });
    }

    /* ---- POTD record archive (public read; token-guarded append) ---- */
    if (p === '/api/record' && req.method === 'GET') {
      return sendJSON(res, 200, await buildRecord());
    }
    if (p === '/api/push/record' && req.method === 'POST') {
      if (!PUSH_TOKEN || req.headers['x-push-token'] !== PUSH_TOKEN) return sendJSON(res, 403, { error: 'Bad push token.' });
      const b = await readBody(req);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : null;
      const result = ['W', 'L', 'P'].includes(b.result) ? b.result : null;
      if (!date || !b.play || !result || b.odds === null || b.odds === undefined) return sendJSON(res, 400, { error: 'date, play, odds, result (W/L/P) required.' });
      await db.prepare(`INSERT INTO potd_record (play_date, play, odds, result, final_note, created_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(play_date, play) DO UPDATE SET odds = excluded.odds, result = excluded.result, final_note = excluded.final_note`)
        .run(date, String(b.play).slice(0, 200), Math.round(Number(b.odds)), result, String(b.final || '').slice(0, 200), nowISO());
      const rec = await buildRecord();
      if (b.notify) {
        broadcastPush({
          title: result === 'W' ? 'POTD cashed' : result === 'L' ? 'POTD result' : 'POTD pushed',
          body: `${String(b.play).slice(0, 100)} — record now ${rec.record}, ${rec.units >= 0 ? '+' : ''}${rec.units.toFixed(2)}u. Full archive in the app.`,
          url: '/?utm_source=push&utm_medium=notification&utm_campaign=potd-result',
          kind: `potd-result:${date}`,
        }).catch(() => {});
      }
      return sendJSON(res, 200, { ok: true, record: rec.record, units: rec.units, graded: rec.graded });
    }

    /* ---- push broadcast to all subscribers (token-guarded) ---- */
    if (p === '/api/push/broadcast' && req.method === 'POST') {
      if (!PUSH_TOKEN || req.headers['x-push-token'] !== PUSH_TOKEN) return sendJSON(res, 403, { error: 'Bad push token.' });
      const b = await readBody(req);
      if (!b.title && !b.body) return sendJSON(res, 400, { error: 'title or body required.' });
      const out = await broadcastPush({ title: b.title, body: b.body, url: b.url, kind: b.kind || null, dedupeDay: b.dedupeDay });
      return sendJSON(res, 200, { ok: true, ...out });
    }

    /* ---- lightweight funnel events (board_view / sign_up / track) ---- */
    if (p === '/api/events' && req.method === 'POST') {
      const b = await readBody(req);
      const type = ['board_view', 'sign_up', 'track'].includes(b.type) ? b.type : null;
      if (!type) return sendJSON(res, 400, { error: 'Unknown event type.' });
      const u = await currentUser(req).catch(() => null);
      await db.prepare('INSERT INTO app_events (day, type, user_id, created_at) VALUES (?, ?, ?, ?)').run(etDateStr(), type, u ? u.id : null, nowISO());
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/push/ticket' && req.method === 'POST') {
      if (!PUSH_TOKEN || req.headers['x-push-token'] !== PUSH_TOKEN) return sendJSON(res, 403, { error: 'Bad push token.' });
      const b = await readBody(req);
      const ref = String(b.externalRef || '');
      if (!ref) return sendJSON(res, 400, { error: 'externalRef required for idempotent ticket push.' });
      // morning tickets attach to the first registered account (the owner's) — or the user named in the push
      let owner = null;
      if (b.username) owner = await db.prepare('SELECT * FROM users WHERE username = ?').get(String(b.username));
      if (!owner) owner = await db.prepare('SELECT * FROM users ORDER BY id LIMIT 1').get();
      if (!owner) return sendJSON(res, 409, { error: 'No account exists yet to own the pushed ticket.' });
      const existing = await db.prepare('SELECT id FROM tickets WHERE user_id = ? AND external_ref = ?').get(owner.id, ref);
      if (existing) {
        let shared = false;
        if (b.shareToCommunity) shared = await ensureTicketShare(owner.id, existing.id, b.shareBody);
        return sendJSON(res, 200, { ok: true, deduped: true, ticketId: existing.id, shared });
      }
      const legs = Array.isArray(b.legs) ? b.legs : [];
      if (!legs.length) return sendJSON(res, 400, { error: 'legs required.' });
      const notes = String(b.notes || 'Morning ticket — from today\'s Board').slice(0, 1000);
      const pCols = ['user_id', 'title', 'sportsbook', 'stake', 'notes', 'source', 'boosted_payout', 'status', 'external_ref', 'created_at'];
      const pVals = [owner.id, String(b.title || 'Morning ticket').slice(0, 120), String(b.sportsbook || 'Hard Rock Bet').slice(0, 60), Math.max(0, Number(b.stake) || 0), notes, 'morning', b.boostedPayout ? Number(b.boostedPayout) : parseBoostedPayout(notes), 'open', ref, nowISO()];
      const coPush = validCombinedOdds(b.combinedOdds);
      if (coPush !== null) { pCols.push('combined_override'); pVals.push(coPush); }
      const info = await db.prepare(`INSERT INTO tickets (${pCols.join(', ')}) VALUES (${pCols.map(() => '?').join(', ')})`).run(...pVals);
      const ticketId = Number(info.lastInsertRowid);
      const ins = db.prepare('INSERT INTO legs (ticket_id, league, game_label, selection, market, line, odds, starts_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (const l of legs) {
        await ins.run(ticketId, String(l.league || '').toUpperCase().slice(0, 20), String(l.gameLabel || '').slice(0, 120), String(l.selection || '').slice(0, 200), String(l.market || '').slice(0, 80), String(l.line || '').slice(0, 40), Math.round(Number(l.odds) || -110), String(l.startsAt || '').slice(0, 40), 'pending');
      }
      let shared = false;
      if (b.shareToCommunity) shared = await ensureTicketShare(owner.id, ticketId, b.shareBody);
      return sendJSON(res, 201, { ok: true, ticketId, shared });
    }

    /* ---- bankroll ---- */
    if (p === '/api/bankroll' && req.method === 'GET') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      // Settle runs on the background loop (see GET /api/tickets note) — not in this request.
      return sendJSON(res, 200, await bankrollFor(u.id));
    }

    /* ---- people (follow requests / approved followers) ---- */
    if (p === '/api/people' && req.method === 'GET') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const person = (r) => ({ userId: r.id, name: displayNameOf(r), username: r.username });
      const requests = (await db.prepare(`SELECT u.* FROM follows f JOIN users u ON u.id = f.follower_id
        WHERE f.followee_id = ? AND f.state = 'pending' ORDER BY f.created_at`).all(u.id)).map(person);
      const followers = (await db.prepare(`SELECT u.* FROM follows f JOIN users u ON u.id = f.follower_id
        WHERE f.followee_id = ? AND f.state = 'approved' ORDER BY u.username`).all(u.id)).map(person);
      const following = (await db.prepare(`SELECT u.* FROM follows f JOIN users u ON u.id = f.followee_id
        WHERE f.follower_id = ? AND f.state = 'approved' ORDER BY u.username`).all(u.id)).map(person);
      const others = await db.prepare('SELECT * FROM users WHERE id != ? ORDER BY username LIMIT 200').all(u.id);
      const people = [];
      for (const o of others) {
        const out = await db.prepare('SELECT state FROM follows WHERE follower_id = ? AND followee_id = ?').get(u.id, o.id);
        const inc = await db.prepare('SELECT state FROM follows WHERE follower_id = ? AND followee_id = ?').get(o.id, u.id);
        people.push({ ...person(o), outState: out ? out.state : '', inState: inc ? inc.state : '' });
      }
      return sendJSON(res, 200, { requests, followers, following, people });
    }
    if (p === '/api/people/request' && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const { userId } = await readBody(req);
      const target = await db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userId));
      if (!target || target.id === u.id) return sendJSON(res, 400, { error: 'Pick someone else to follow.' });
      const existing = await db.prepare('SELECT state FROM follows WHERE follower_id = ? AND followee_id = ?').get(u.id, target.id);
      if (existing && existing.state === 'approved') return sendJSON(res, 400, { error: 'You already follow them.' });
      if (!existing) await db.prepare('INSERT INTO follows (follower_id, followee_id, state, created_at) VALUES (?, ?, ?, ?)').run(u.id, target.id, 'pending', nowISO());
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/people/approve' && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const { userId } = await readBody(req);
      await db.prepare("UPDATE follows SET state = 'approved' WHERE follower_id = ? AND followee_id = ? AND state = 'pending'").run(Number(userId), u.id);
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/people/decline' && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const { userId } = await readBody(req);
      await db.prepare("DELETE FROM follows WHERE follower_id = ? AND followee_id = ? AND state = 'pending'").run(Number(userId), u.id);
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/people/unfollow' && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const { userId } = await readBody(req);
      await db.prepare('DELETE FROM follows WHERE follower_id = ? AND followee_id = ?').run(u.id, Number(userId));
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/people/remove-follower' && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const { userId } = await readBody(req);
      await db.prepare('DELETE FROM follows WHERE follower_id = ? AND followee_id = ?').run(Number(userId), u.id);
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/people/remove-all' && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      await db.prepare('DELETE FROM follows WHERE followee_id = ?').run(u.id);
      return sendJSON(res, 200, { ok: true });
    }

    /* ---- community ---- */
    if (p === '/api/community' && req.method === 'GET') {
      const u = await currentUser(req);
      return sendJSON(res, 200, await communityJSON(u));
    }
    if (p === '/api/community/posts' && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required to post.' });
      const b = await readBody(req);
      const body = String(b.body || '').trim().slice(0, 2000);
      if (!body) return sendJSON(res, 400, { error: 'Write something first.' });
      const info = await db.prepare('INSERT INTO community_posts (user_id, kind, body, ticket_id, created_at) VALUES (?, ?, ?, ?, ?)').run(u.id, 'discussion', body, null, nowISO());
      return sendJSON(res, 201, { id: Number(info.lastInsertRowid) });
    }
    if (p === '/api/community/ticket' && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required to post.' });
      const b = await readBody(req);
      const t = await db.prepare('SELECT * FROM tickets WHERE id = ? AND user_id = ?').get(Number(b.ticketId), u.id);
      if (!t) return sendJSON(res, 404, { error: 'Ticket not found.' });
      const dup = await db.prepare('SELECT id FROM community_posts WHERE kind = ? AND ticket_id = ? AND user_id = ?').get('ticket', t.id, u.id);
      if (dup) return sendJSON(res, 200, { id: dup.id, deduped: true });
      const info = await db.prepare('INSERT INTO community_posts (user_id, kind, body, ticket_id, created_at) VALUES (?, ?, ?, ?, ?)').run(u.id, 'ticket', String(b.body || '').trim().slice(0, 2000), t.id, nowISO());
      return sendJSON(res, 201, { id: Number(info.lastInsertRowid) });
    }
    const commentMatch = p.match(/^\/api\/community\/posts\/(\d+)\/comments$/);
    if (commentMatch && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required to comment.' });
      const post = await db.prepare('SELECT * FROM community_posts WHERE id = ?').get(Number(commentMatch[1]));
      if (!post) return sendJSON(res, 404, { error: 'Post not found.' });
      const b = await readBody(req);
      const body = String(b.body || '').trim().slice(0, 1000);
      if (!body) return sendJSON(res, 400, { error: 'Write something first.' });
      const info = await db.prepare('INSERT INTO community_comments (post_id, user_id, body, created_at) VALUES (?, ?, ?, ?)').run(post.id, u.id, body, nowISO());
      return sendJSON(res, 201, { id: Number(info.lastInsertRowid) });
    }
    const reactionMatch = p.match(/^\/api\/community\/posts\/(\d+)\/reactions$/);
    if (reactionMatch && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required to react.' });
      const post = await db.prepare('SELECT * FROM community_posts WHERE id = ?').get(Number(reactionMatch[1]));
      if (!post) return sendJSON(res, 404, { error: 'Post not found.' });
      const b = await readBody(req);
      const reaction = ['respect', 'tail', 'hot'].includes(b.reaction) ? b.reaction : null;
      if (!reaction) return sendJSON(res, 400, { error: 'Unknown reaction.' });
      const existing = await db.prepare('SELECT id FROM community_reactions WHERE post_id = ? AND user_id = ? AND reaction = ?').get(post.id, u.id, reaction);
      if (existing) await db.prepare('DELETE FROM community_reactions WHERE id = ?').run(existing.id);
      else await db.prepare('INSERT INTO community_reactions (post_id, user_id, reaction) VALUES (?, ?, ?)').run(post.id, u.id, reaction);
      return sendJSON(res, 200, { ok: true, on: !existing });
    }
    const postDelMatch = p.match(/^\/api\/community\/posts\/(\d+)$/);
    if (postDelMatch && req.method === 'DELETE') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const post = await db.prepare('SELECT * FROM community_posts WHERE id = ? AND user_id = ?').get(Number(postDelMatch[1]), u.id);
      if (!post) return sendJSON(res, 404, { error: 'Post not found.' });
      await db.prepare('DELETE FROM community_comments WHERE post_id = ?').run(post.id);
      await db.prepare('DELETE FROM community_reactions WHERE post_id = ?').run(post.id);
      await db.prepare('DELETE FROM community_posts WHERE id = ?').run(post.id);
      return sendJSON(res, 200, { ok: true });
    }

    /* ---- alerts ---- */
    if (p === '/api/alerts' && req.method === 'GET') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const rows = await db.prepare('SELECT * FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(u.id);
      const unread = (await db.prepare('SELECT COUNT(*) AS n FROM alerts WHERE user_id = ? AND is_read = 0 AND held_quietly = 0').get(u.id)).n;
      const subs = (await db.prepare('SELECT * FROM alert_subs WHERE user_id = ?').all(u.id))
        .map((r) => ({ scope: r.scope, ticketId: r.ticket_id, eventId: r.event_id, on: !!r.on_flag }));
      const { prefs, quietStart, quietEnd } = await getPrefs(u.id);
      return sendJSON(res, 200, {
        alerts: rows.map((a) => ({ id: a.id, type: a.type, title: a.title, body: a.body, ticketId: a.ticket_id, eventId: a.event_id, heldQuietly: !!a.held_quietly, read: !!a.is_read, createdAt: a.created_at })),
        unread, subs, prefs, quietStart, quietEnd, types: ALERT_TYPES,
      });
    }
    if (p === '/api/alerts/read' && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const b = await readBody(req);
      await db.prepare('UPDATE alerts SET is_read = 1 WHERE id = ? AND user_id = ?').run(Number(b.id), u.id);
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/alerts/read-all' && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      await db.prepare('UPDATE alerts SET is_read = 1 WHERE user_id = ?').run(u.id);
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/alerts/prefs' && req.method === 'PUT') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const b = await readBody(req);
      const cur = await getPrefs(u.id);
      const prefs = { ...cur.prefs };
      for (const t of ALERT_TYPES) if (typeof b.prefs?.[t] === 'boolean') prefs[t] = b.prefs[t];
      await db.prepare('UPDATE alert_prefs SET prefs = ?, quiet_start = ?, quiet_end = ? WHERE user_id = ?')
        .run(JSON.stringify(prefs), String(b.quietStart ?? cur.quietStart).slice(0, 5), String(b.quietEnd ?? cur.quietEnd).slice(0, 5), u.id);
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/alerts/toggle' && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const b = await readBody(req);
      const scope = b.scope === 'game' ? 'game' : 'ticket';
      const on = b.on === false ? 0 : 1;
      await db.prepare('INSERT INTO alert_subs (user_id, scope, ticket_id, event_id, on_flag) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, scope, ticket_id, event_id) DO UPDATE SET on_flag = excluded.on_flag')
        .run(u.id, scope, scope === 'ticket' ? Number(b.ticketId) || null : null, scope === 'game' ? String(b.eventId || '') : null, on);
      return sendJSON(res, 200, { ok: true });
    }

    /* ---- Web Push subscriptions ---- */
    if (p === '/api/push/key' && req.method === 'GET') {
      return sendJSON(res, 200, { enabled: PUSH_ENABLED, publicKey: PUSH_ENABLED ? VAPID_PUBLIC_KEY : '' });
    }
    if (p === '/api/push/subscribe' && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      if (!PUSH_ENABLED) return sendJSON(res, 503, { error: 'Push is not configured on the server yet.' });
      const b = await readBody(req);
      const endpoint = String(b.endpoint || '');
      const p256dh = String((b.keys && b.keys.p256dh) || '');
      const auth = String((b.keys && b.keys.auth) || '');
      if (!endpoint.startsWith('https://') || !p256dh || !auth) return sendJSON(res, 400, { error: 'Bad subscription.' });
      await db.prepare('INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth')
        .run(u.id, endpoint, p256dh, auth, nowISO());
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/push/unsubscribe' && req.method === 'POST') {
      const u = await currentUser(req);
      if (!u) return sendJSON(res, 401, { error: 'Sign in required.' });
      const b = await readBody(req);
      await db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(u.id, String(b.endpoint || ''));
      return sendJSON(res, 200, { ok: true });
    }

    if (p.startsWith('/api/')) return sendJSON(res, 404, { error: 'Not found.' });

    /* ---- static / PWA ---- */
    if (p === '/' && req.method === 'GET') await captureUtmSession(req, res, url, { alwaysLog: true });
    const STATIC_OK = new Set(['index.html', 'app.js', 'styles.css', 'manifest.json', 'sw.js', 'icon.svg']);
    const rel = (p === '/' ? 'index.html' : p.replace(/^\/+/, ''));
    let filePath = path.join(PUBLIC_DIR, rel);
    if ((!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) && STATIC_OK.has(rel)) {
      const flat = path.join(__dirname, rel);
      if (fs.existsSync(flat)) filePath = flat;
    }
    if (!filePath.startsWith(PUBLIC_DIR) && filePath !== path.join(__dirname, rel)) return sendJSON(res, 403, { error: 'Forbidden' });
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = fs.existsSync(path.join(PUBLIC_DIR, 'index.html')) ? path.join(PUBLIC_DIR, 'index.html') : path.join(__dirname, 'index.html'); // SPA fallback
    }
    const ext = path.extname(filePath).toLowerCase();
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600' });
    return res.end(fs.readFileSync(filePath));
  } catch (e) {
    console.error(e && e.stack ? e.stack : e);
    return sendJSON(res, 500, { error: 'Server error: ' + (e && e.message ? e.message : 'unknown') });
  }
});

(async () => {
  try {
    await initDb();
  } catch (e) {
    console.error('Database init failed: ' + (e && e.message ? e.message : 'unknown'));
    process.exit(1);
  }
  server.listen(PORT, () => {
    console.log(`Sweat With Wilk listening on http://localhost:${PORT}`);
  });
  setInterval(() => { settleAll().catch(() => {}); }, 60000);
  setInterval(() => { alertCycle().catch(() => {}); }, 30000);
  setTimeout(() => { settleAll().catch(() => {}); }, 3000);
})();
