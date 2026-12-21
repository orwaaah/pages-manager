// Pages Manager — the one server endpoint (Supabase Edge Function "pm-api").
//
// POST { action, payload } with "Authorization: Bearer <token>":
// - pms_… a signed-in browser (from "login" with a username and password), or
// - pmk_… an agent's API key (made in Settings → the agent).
// Answers { ok: true, data } or { ok: false, error } (with an HTTP error status).
// Only this function reads or writes the "pm" schema and the "pm-files" bucket. It never touches KATAL's tables.
// Who may do what is in rules.js (the app uses the same file for its buttons).

import postgres from 'npm:postgres@3.4.5';
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';
import * as R from './rules.js';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const DIRECT_URL = Deno.env.get('SUPABASE_DB_URL')!;
// Through the pooler (6543) when it can be reached: faster to connect from a fresh worker.
const POOLER_URL = (() => {
  const u = new URL(DIRECT_URL);
  if (!/^db\.[a-z0-9]+\.supabase\.co$/.test(u.hostname) || u.port !== '5432') return '';
  u.port = '6543';
  return u.toString();
})();
const DB_OPTS = { prepare: false, max: 1, idle_timeout: 20 };
let sql = POOLER_URL ? postgres(POOLER_URL, { ...DB_OPTS, connect_timeout: 2 }) : postgres(DIRECT_URL, DB_OPTS);
let pooled = !!POOLER_URL;
const NOT_CONNECTED = ['CONNECT_TIMEOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', '28P01', '28000', '53300', '08001', '08004'];
type Db = typeof sql;
async function withDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  try {
    return await fn(sql);
  } catch (e) {
    // deno-lint-ignore no-explicit-any
    const code = String((e as any)?.code || '');
    if (!pooled || NOT_CONNECTED.indexOf(code) < 0) throw e;
    console.error('pooler unreachable, using the database directly:', code);
    pooled = false;
    sql = postgres(DIRECT_URL, DB_OPTS);
    return await fn(sql);
  }
}
const storage = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false }
}).storage;
const BUCKET = 'pm-files';
const MAX_FILE = 50 * 1024 * 1024;          // the free plan's limit for one file
const MAX_PUT = 12 * 1024 * 1024;           // a file sent inside the request (file.put, for agents)
const SIGN_SECONDS = 7 * 24 * 3600;         // file links last a week (the app keeps them, so pictures stay cached)
// A sign-in lasts 90 days after it was last used (see whoIs and login).

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, apikey, x-client-info',
  'access-control-allow-methods': 'POST, OPTIONS'
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } });

/** An answer for the user (not a crash): its message is shown as is. */
class Fail extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = '') {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const need = (ok: unknown, message: string, status = 403) => { if (!ok) throw new Fail(message, status); };

/* ---------- Hashes, tokens, passwords ---------- */

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const sha256 = async (s: string) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
function randomText(bytes: number) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const ITER = 120000;
async function pbkdf2(pw: string, salt: string, iter: number) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: iter }, key, 256));
}
async function hashPassword(pw: string) {
  const salt = randomText(16);
  return 'pbkdf2$' + ITER + '$' + salt + '$' + await pbkdf2(pw, salt, ITER);
}
async function passwordOk(pw: string, stored: string) {
  const [kind, iter, salt, want] = stored.split('$');
  if (kind !== 'pbkdf2' || !want) return false;
  const got = await pbkdf2(pw, salt, Number(iter));
  let diff = got.length ^ want.length;
  for (let i = 0; i < Math.min(got.length, want.length); i++) diff |= got.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}
const checkPassword = (pw: unknown) => {
  const s = String(pw || '');
  if (s.length < 8) throw new Fail('The password needs at least 8 characters.');
  if (s.length > 200) throw new Fail('That password is too long.');
  return s;
};

/* ---------- Rows → what the app and the agents get ---------- */

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;
type User = { id: string; name: string; username: string; kind: string; pages: string[] | 'all'; can: Record<string, boolean>; instructions: string; keyHint: string; hasPassword: boolean; active: boolean };
type FileItem = { id: string; name: string; type: string; path?: string; thumb?: string; url?: string; size?: number; by: string; at: string; src?: string; thumbSrc?: string };
type Card = {
  id: string; pageId: string; kind: string; title: string; platforms: string[]; raw: FileItem[]; output: FileItem[];
  instructions: string; caption: string; publishAt: string; status: string; postLink: string; scratch: boolean;
  createdBy: string; createdAt: string; updatedAt: string; shared: boolean;
};
type Page = { id: string; name: string; color: string; info: string; links: { platform: string; url: string }[]; website: string; needsApproval: boolean };

const userOut = (r: Row): User => ({
  id: r.id, name: r.name, username: r.username, kind: r.kind, pages: r.pages, can: r.can || {}, instructions: r.instructions,
  keyHint: r.key_hint || '', hasPassword: !!r.pass_hash, active: r.active
});
const pageOut = (r: Row): Page => ({
  id: r.id, name: r.name, color: r.color, info: r.info, links: r.links || [], website: r.website, needsApproval: r.needs_approval
});
const cardOut = (r: Row): Card => ({
  id: r.id, pageId: r.page_id, kind: r.kind, title: r.title, platforms: r.platforms || [], raw: r.raw || [], output: r.output || [],
  instructions: r.instructions, caption: r.caption, publishAt: r.publish_at, status: r.status, postLink: r.post_link,
  scratch: r.scratch, createdBy: r.created_by, createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString(),
  shared: !!r.share_token
});

/** Adds a link to every file kept in the bucket (src, and thumbSrc for its small picture). */
async function signFiles(cards: Card[]) {
  const paths: string[] = [];
  for (const c of cards) for (const f of c.raw.concat(c.output)) {
    if (f.path) paths.push(f.path);
    if (f.thumb) paths.push(f.thumb);
  }
  if (!paths.length) return cards;
  const links: Record<string, string> = {};
  for (let i = 0; i < paths.length; i += 500) {
    const { data, error } = await storage.from(BUCKET).createSignedUrls(paths.slice(i, i + 500), SIGN_SECONDS);
    if (error) throw error;
    for (const d of data || []) if (d.path && d.signedUrl) links[d.path] = d.signedUrl;
  }
  for (const c of cards) for (const f of c.raw.concat(c.output)) {
    if (f.path) f.src = links[f.path] || '';
    if (f.thumb) f.thumbSrc = links[f.thumb] || '';
  }
  return cards;
}

/** Now, as Dubai time 'YYYY-MM-DD HH:MM' (publish times are Dubai time). */
const dubaiNow = () => new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');

/* ---------- Who is asking ---------- */

async function whoIs(req: Request, db: Db): Promise<{ user: User; session: string } | null> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') || '');
  if (!m) return null;
  const token = m[1];
  if (!/^pm[sk]_[A-Za-z0-9_-]{20,}$/.test(token)) return null;
  const h = await sha256(token);
  if (token.startsWith('pms_')) {
    const [r] = await db`select u.*, s.seen_at from pm.sessions s join pm.users u on u.id = s.user_id
      where s.token_hash = ${h} and u.active and s.seen_at > now() - interval '90 days'`;
    if (!r) return null;
    if (Date.now() - new Date(r.seen_at).getTime() > 3600e3) await db`update pm.sessions set seen_at = now() where token_hash = ${h}`;
    return { user: userOut(r), session: h };
  }
  const [r] = await db`select * from pm.users where key_hash = ${h} and active`;
  return r ? { user: userOut(r), session: '' } : null;
}

/* ---------- Small helpers ---------- */

const text = (v: unknown, max: number) => String(v ?? '').replace(/\r\n/g, '\n').slice(0, max);
const nextNumber = async (tx: Db, name: string) => {
  const [r] = await tx`update pm.counters set n = n + 1 where name = ${name} returning n`;
  return Number(r.n);
};
const pad = (n: number) => String(n).padStart(3, '0');
const safeName = (s: string) => (String(s || 'file').normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(-80) || 'file');
const typeOf = (mime: string, name: string) =>
  /^image\//.test(mime) || /\.(png|jpe?g|webp|gif|heic|avif)$/i.test(name) ? 'image'
    : /^video\//.test(mime) || /\.(mp4|mov|m4v|webm)$/i.test(name) ? 'video' : 'file';

/** A line in the card's history. merge: the same person doing the same thing again soon only moves the time. */
async function addLog(tx: Db, c: { id: string; pageId: string }, u: User, what: string, merge = false) {
  if (merge) {
    const done = await tx`update pm.log set at = now() where id = (select id from pm.log where card_id = ${c.id} order by id desc limit 1)
      and user_id = ${u.id} and what = ${what} and at > now() - interval '20 minutes' returning id`;
    if (done.length) return;
  }
  await tx`insert into pm.log (card_id, page_id, user_id, who, what) values (${c.id}, ${c.pageId}, ${u.id}, ${u.name}, ${what})`;
}

async function loadPage(db: Db, id: string): Promise<Page | null> {
  const [r] = await db`select * from pm.pages where id = ${id}`;
  return r ? pageOut(r) : null;
}

/** Locks the card, checks the user may see it, lets fn change it, saves it. Answers the saved card. */
async function changeCard(tx: Db, u: User, id: unknown, fn: (c: Card, page: Page) => Promise<void> | void) {
  const [r] = await tx`select * from pm.cards where id = ${String(id || '')} for update`;
  if (!r) throw new Fail('This card is not there any more.', 404);
  const c = cardOut(r);
  need(R.seesPage(u, c.pageId), 'This card is not on one of your pages.');
  const page = (await loadPage(tx, c.pageId))!;
  await fn(c, page);
  await tx`update pm.cards set title = ${c.title}, platforms = ${tx.json(c.platforms)}, raw = ${tx.json(c.raw)},
    output = ${tx.json(c.output)}, instructions = ${c.instructions}, caption = ${c.caption}, publish_at = ${c.publishAt},
    status = ${c.status}, post_link = ${c.postLink}, scratch = ${c.scratch}, updated_at = now() where id = ${c.id}`;
  c.updatedAt = new Date().toISOString();
  return c;
}

/** What goes out changed after the approval: back to Orwah. */
async function maybeReset(tx: Db, u: User, c: Card, page: Page) {
  if (!R.resetsApproval(u, c, page)) return;
  c.status = 'draft';
  await addLog(tx, c, u, 'changed it after the approval: it needs approval again');
}

const LABEL: Record<string, string> = {
  title: 'changed the title', instructions: 'changed the instructions', platforms: 'changed the platforms',
  caption: 'changed the caption', publishAt: 'set the publish time', postLink: 'changed the post link'
};

/** Sets the fields given (only those this user may change). */
async function setFields(tx: Db, u: User, c: Card, page: Page, p: Row) {
  for (const field of ['title', 'instructions', 'platforms', 'caption', 'publishAt', 'postLink']) {
    if (!(field in p)) continue;
    let v: unknown = p[field];
    if (field === 'title') v = text(v, 200).replace(/\n/g, ' ');
    else if (field === 'instructions') v = text(v, 20000);
    else if (field === 'caption') v = text(v, 10000);
    else if (field === 'platforms') {
      if (!Array.isArray(v)) throw new Fail('platforms: a list, like ["Instagram", "TikTok"].');
      v = R.PLATFORMS.filter((x) => (v as unknown[]).indexOf(x) >= 0);
    } else if (field === 'publishAt') {
      v = R.cleanTime(v);
      if (v === null) throw new Fail('publishAt: a Dubai time like "2026-12-31 18:00", or "" for none.');
    } else if (field === 'postLink') {
      v = R.cleanUrl(v);
      if (v === null) throw new Fail('The post link has to start with https://');
    }
    // deno-lint-ignore no-explicit-any
    const before = (c as any)[field];
    if (JSON.stringify(before) === JSON.stringify(v)) continue;
    const why = R.fieldBlock(u, c, field);
    if (why) throw new Fail(why);
    // deno-lint-ignore no-explicit-any
    (c as any)[field] = v;
    const what = field === 'publishAt' ? (v ? 'set the publish time: ' + v : 'took the publish time off')
      : field === 'caption' && !before ? 'wrote the caption' : field === 'postLink' && !before ? 'added the post link' : LABEL[field];
    await addLog(tx, c, u, what, field !== 'publishAt');
    if (field === 'caption') await maybeReset(tx, u, c, page);
  }
}

/** The files a card keeps in the bucket. */
const pathsOf = (cards: Card[]) => {
  const out: string[] = [];
  for (const c of cards) for (const f of c.raw.concat(c.output)) {
    if (f.path) out.push(f.path);
    if (f.thumb) out.push(f.thumb);
  }
  return out;
};
async function removeFiles(paths: string[]) {
  for (let i = 0; i < paths.length; i += 500) {
    const { error } = await storage.from(BUCKET).remove(paths.slice(i, i + 500));
    if (error) console.error('remove files', error.message);
  }
}

const COLS: Record<string, string> = { raw: 'raw data', output: 'output' };
function checkFileKey(u: User, c: Card, key: unknown) {
  if (key !== 'raw' && key !== 'output') throw new Fail('key: "raw" or "output".');
  if (key === 'raw') need(R.canRaw(u, c), c.status === 'posted' ? 'This card is posted: only the admin changes it now.'
    : c.scratch ? 'This card was made from scratch: it has no raw data.' : 'You can\'t add raw data to this card.');
  else need(R.canOutput(u, c), c.status === 'posted' ? 'This card is posted: only the admin changes it now.' : 'You can\'t upload output.');
  return key as 'raw' | 'output';
}

/** After files were added to a column. */
async function filesAdded(tx: Db, u: User, c: Card, page: Page, key: 'raw' | 'output', added: FileItem[]) {
  if (c[key].length + added.length > 40) throw new Fail('Up to 40 files in one box.');
  c[key] = c[key].concat(added);
  const links = added.filter((f) => f.type === 'link').length;
  const files = added.length - links;
  const parts = [];
  if (files) parts.push(key === 'output' ? 'uploaded ' + files + ' output file' + (files > 1 ? 's' : '') : 'added ' + files + ' raw file' + (files > 1 ? 's' : ''));
  if (links) parts.push('added ' + (links > 1 ? links + ' links' : 'a link') + ' to the ' + COLS[key]);
  await addLog(tx, c, u, parts.join(', '));
  if (key === 'raw' && c.scratch) c.scratch = false; // the admin added raw data to a card made from scratch
  if (key === 'output') await maybeReset(tx, u, c, page);
}

const fileId = () => 'F' + randomText(6);

/* ---------- The actions ---------- */

// deno-lint-ignore no-explicit-any
type Ctx = { user: User; session: string; p: any };
// deno-lint-ignore no-explicit-any
const actions: Record<string, (ctx: Ctx) => Promise<any>> = {
  /** Everything the app shows: me, my pages, the people, the cards of my pages. */
  async boot({ user }) {
    return await withDb(async (db) => {
      const pages = (await db`select * from pm.pages order by lower(name)`).map(pageOut).filter((p) => R.seesPage(user, p.id));
      const ids = pages.map((p) => p.id);
      const cards = ids.length ? (await db`select * from pm.cards where page_id in ${db(ids)} order by id desc`).map(cardOut) : [];
      const users = (await db`select * from pm.users where active order by kind, lower(name)`).map(userOut)
        // Others' instructions and settings are the admin's business.
        .map((x) => R.isAdmin(user) || x.id === user.id ? x : { id: x.id, name: x.name, kind: x.kind, pages: x.pages, can: x.can });
      return { me: user, pages, users, cards: await signFiles(cards), now: dubaiNow() };
    });
  },

  /** For agents: who I am, my instructions, my pages and their info. */
  async me({ user }) {
    return await withDb(async (db) => {
      const pages = (await db`select * from pm.pages order by lower(name)`).map(pageOut).filter((p) => R.seesPage(user, p.id));
      return { me: user, pages, now: dubaiNow() };
    });
  },

  /** One card, with its page and its history. */
  async 'card.get'({ user, p }) {
    return await withDb(async (db) => {
      const [r] = await db`select * from pm.cards where id = ${String(p.id || '')}`;
      if (!r) throw new Fail('This card is not there any more.', 404);
      const c = cardOut(r);
      need(R.seesPage(user, c.pageId), 'This card is not on one of your pages.');
      const log = await db`select who, what, at from pm.log where card_id = ${c.id} order by id desc limit 300`;
      return { card: (await signFiles([c]))[0], page: await loadPage(db, c.pageId), log: log.map((l) => ({ who: l.who, what: l.what, at: new Date(l.at).toISOString() })) };
    });
  },

  /**
   * Cards for an agent: { page?, kind?, state? }. state: "work" (not approved yet), "approved", "due" (approved, not
   * posted, publish time reached), "todo" (what this user can do now). Newest first, up to 200.
   * Each card also has lastEdit: { at, by, who, what } (the last line of its history).
   */
  async 'cards.list'({ user, p }) {
    return await withDb(async (db) => {
      const pages = (await db`select * from pm.pages`).map(pageOut).filter((x) => R.seesPage(user, x.id) && (!p.page || x.id === p.page));
      const byId: Record<string, Page> = {};
      for (const x of pages) byId[x.id] = x;
      if (!pages.length) return { cards: [], pages: [], now: dubaiNow() };
      let cards = (await db`select * from pm.cards where page_id in ${db(pages.map((x) => x.id))} order by id desc`).map(cardOut);
      if (p.kind) cards = cards.filter((c) => c.kind === p.kind);
      const now = dubaiNow();
      const due = (c: Card) => c.status !== 'posted' && R.isApproved(c, byId[c.pageId]) && !!c.publishAt && c.publishAt <= now;
      const state = String(p.state || '');
      if (state === 'work') cards = cards.filter((c) => !R.isApproved(c, byId[c.pageId]));
      else if (state === 'approved') cards = cards.filter((c) => R.isApproved(c, byId[c.pageId]));
      else if (state === 'due') cards = cards.filter(due);
      else if (state === 'todo') {
        cards = cards.filter((c) => (R.canOutput(user, c) && !c.output.length) ||
          (R.canCaption(user, c) && !c.caption.trim()) || (R.can(user, 'posted') && due(c)) ||
          (R.canApprove(user, c, byId[c.pageId])));
      } else if (state) throw new Fail('state: work, approved, due or todo.');
      cards = cards.slice(0, 200);
      // The last line of each card's history: who did what, when.
      const last: Record<string, Row> = {};
      if (cards.length) {
        for (const l of await db`select distinct on (card_id) card_id, user_id, who, what, at from pm.log
          where card_id in ${db(cards.map((c) => c.id))} order by card_id, id desc`) last[l.card_id] = l;
      }
      const out = (await signFiles(cards)).map((c) => {
        const l = last[c.id];
        return Object.assign(c, { lastEdit: l ? { at: new Date(l.at).toISOString(), by: l.user_id, who: l.who, what: l.what } : null });
      });
      return { cards: out, pages, now };
    });
  },

  async 'card.create'({ user, p }) {
    const kind = String(p.kind || 'post');
    if (R.KINDS.indexOf(kind) < 0) throw new Fail('kind: post, story or campaign.');
    const scratch = p.scratch === true;
    need(R.canCreate(user, scratch), scratch ? 'You can\'t create cards from scratch.' : 'You can\'t create cards with raw data.');
    return await withDb((db) => db.begin(async (tx) => {
      const page = await loadPage(tx, String(p.pageId || ''));
      if (!page) throw new Fail('That page is not there.', 404);
      need(R.seesPage(user, page.id), 'That page is not one of yours.');
      const id = 'POM' + pad(await nextNumber(tx, 'POM'));
      const c: Card = {
        id, pageId: page.id, kind, title: '', platforms: R.PLATFORMS.filter((x) => page.links.some((l) => l.platform === x)),
        raw: [], output: [], instructions: '', caption: '', publishAt: '', status: 'draft', postLink: '', scratch, createdBy: user.id,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      };
      await tx`insert into pm.cards (id, page_id, kind, platforms, scratch, created_by) values (${id}, ${page.id}, ${kind}, ${tx.json(c.platforms)}, ${scratch}, ${user.id})`;
      await addLog(tx, c, user, scratch ? 'made it (from scratch)' : 'made it');
      const extra: Row = {};
      for (const k of ['title', 'instructions', 'platforms', 'caption', 'publishAt']) if (k in p) extra[k] = p[k];
      if (Object.keys(extra).length) return await changeCard(tx, user, id, (cc, pg) => setFields(tx, user, cc, pg, extra));
      return c;
    }));
  },

  /** { id, title?, instructions?, platforms?, caption?, publishAt?, postLink? } */
  async 'card.update'({ user, p }) {
    const c = await withDb((db) => db.begin((tx) => changeCard(tx, user, p.id, (cc, page) => setFields(tx, user, cc, page, p))));
    return (await signFiles([c]))[0];
  },

  /** Before an upload from the app: { id, key, name, size, type, thumb } → links to send the file (and its small picture) to. */
  async 'file.upload'({ user, p }) {
    const size = Number(p.size) || 0;
    if (size > MAX_FILE) throw new Fail('Files up to 50 MB. For a bigger one (a long video), add a link to it instead (Drive, WeTransfer…).');
    return await withDb(async (db) => {
      const [r] = await db`select * from pm.cards where id = ${String(p.id || '')}`;
      if (!r) throw new Fail('This card is not there any more.', 404);
      const c = cardOut(r);
      need(R.seesPage(user, c.pageId), 'This card is not on one of your pages.');
      const key = checkFileKey(user, c, p.key);
      const path = c.pageId + '/' + c.id + '/' + key + '/' + randomText(6) + '-' + safeName(p.name);
      const up = await storage.from(BUCKET).createSignedUploadUrl(path);
      if (up.error) throw up.error;
      const out: Row = { path, url: up.data.signedUrl };
      if (p.thumb) {
        const t = await storage.from(BUCKET).createSignedUploadUrl(path + '.thumb.jpg');
        if (t.error) throw t.error;
        out.thumbPath = path + '.thumb.jpg';
        out.thumbUrl = t.data.signedUrl;
      }
      return out;
    });
  },

  /**
   * Puts files on the card: { id, key, files: [{ path, thumb?, name } | { url, name? }] } — path: uploaded with
   * file.upload; url: a link (Drive, a reference…).
   */
  async 'file.add'({ user, p }) {
    const list: Row[] = Array.isArray(p.files) ? p.files : [p];
    if (!list.length || list.length > 40) throw new Fail('files: 1 to 40 files.');
    const c = await withDb((db) => db.begin((tx) => changeCard(tx, user, p.id, async (c, page) => {
      const key = checkFileKey(user, c, p.key);
      const prefix = c.pageId + '/' + c.id + '/' + key + '/';
      const added: FileItem[] = [];
      for (const f of list) {
        if (f.url) {
          const url = R.cleanUrl(f.url);
          if (!url) throw new Fail('A link has to start with https://');
          added.push({ id: fileId(), name: text(f.name || '', 120) || new URL(url).hostname.replace(/^www\./, ''), type: 'link', url, by: user.id, at: new Date().toISOString() });
          continue;
        }
        const path = String(f.path || '');
        if (!path.startsWith(prefix) || path.indexOf('..') >= 0) throw new Fail('That file was not uploaded for this card.');
        const [o] = await tx`select metadata->>'size' as size, metadata->>'mimetype' as mime from storage.objects where bucket_id = ${BUCKET} and name = ${path}`;
        if (!o) throw new Fail('The upload did not finish. Try again.');
        const item: FileItem = { id: fileId(), name: text(f.name || path.split('/').pop()!.replace(/^[^-]+-/, ''), 120), type: typeOf(o.mime || '', path), path, size: Number(o.size) || 0, by: user.id, at: new Date().toISOString() };
        if (f.thumb && f.thumb === path + '.thumb.jpg') {
          const [t] = await tx`select 1 from storage.objects where bucket_id = ${BUCKET} and name = ${f.thumb}`;
          if (t) item.thumb = f.thumb;
        }
        added.push(item);
      }
      await filesAdded(tx, user, c, page, key, added);
    })));
    return (await signFiles([c]))[0];
  },

  /** For agents: a file inside the request. { id, key, name, data: base64 } (up to 12 MB). */
  async 'file.put'({ user, p }) {
    const data = String(p.data || '').replace(/^data:[^,]*,/, '');
    if (!data) throw new Fail('data: the file as base64.');
    if (data.length * 0.75 > MAX_PUT) throw new Fail('file.put takes files up to 12 MB: use file.upload for bigger ones.');
    let bytes: Uint8Array;
    try { bytes = Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0)); } catch (_e) { throw new Fail('data is not base64.'); }
    const name = String(p.name || 'file');
    const mime = String(p.type || '') || (/\.png$/i.test(name) ? 'image/png' : /\.jpe?g$/i.test(name) ? 'image/jpeg' : /\.webp$/i.test(name) ? 'image/webp'
      : /\.mp4$/i.test(name) ? 'video/mp4' : /\.mov$/i.test(name) ? 'video/quicktime' : 'application/octet-stream');
    const { path } = await actions['file.upload']({ user, session: '', p: { id: p.id, key: p.key, name, size: bytes.length } });
    const up = await storage.from(BUCKET).upload(path, bytes, { contentType: mime, cacheControl: '31536000', upsert: false });
    if (up.error) throw up.error;
    return await actions['file.add']({ user, session: '', p: { id: p.id, key: p.key, files: [{ path, name }] } });
  },

  /** A new order for a box's files: { id, key, order: [every file id of that box, once each] }. */
  async 'file.order'({ user, p }) {
    const c = await withDb((db) => db.begin((tx) => changeCard(tx, user, p.id, async (c, page) => {
      const key = checkFileKey(user, c, p.key);
      const ids = c[key].map((f) => f.id);
      const order = Array.isArray(p.order) ? p.order.map(String) : [];
      if (order.length !== ids.length || new Set(order).size !== order.length || order.some((x: string) => ids.indexOf(x) < 0)) {
        throw new Fail('order: every file id of the ' + COLS[key] + ' (' + ids.join(', ') + '), once each, in the new order.');
      }
      if (order.join() === ids.join()) return;
      c[key] = order.map((x: string) => c[key].find((f) => f.id === x)!);
      await addLog(tx, c, user, 'changed the order of the ' + COLS[key]);
      if (key === 'output') await maybeReset(tx, user, c, page);
    })));
    return (await signFiles([c]))[0];
  },

  /** { id, key, fileId } */
  async 'file.remove'({ user, p }) {
    let gone: string[] = [];
    const c = await withDb((db) => db.begin((tx) => changeCard(tx, user, p.id, async (c, page) => {
      const key = checkFileKey(user, c, p.key);
      const f = c[key].find((x) => x.id === p.fileId);
      if (!f) throw new Fail('That file is not on the card any more.', 404);
      c[key] = c[key].filter((x) => x !== f);
      gone = [f.path, f.thumb].filter(Boolean) as string[];
      await addLog(tx, c, user, 'took ' + (f.type === 'link' ? 'a link' : 'a file') + ' off the ' + COLS[key]);
      if (key === 'output') await maybeReset(tx, user, c, page);
    })));
    await removeFiles(gone);
    return (await signFiles([c]))[0];
  },

  async 'card.approve'({ user, p }) {
    const c = await withDb((db) => db.begin((tx) => changeCard(tx, user, p.id, async (c, page) => {
      if (!R.canApprove(user, c, page)) {
        throw new Fail(!R.can(user, 'approve') ? 'You can\'t approve.' : !R.needsOk(page) ? 'This page needs no approval.'
          : c.status !== 'draft' ? 'It is approved already.' : 'Upload the output' + (c.kind === 'post' ? ' and write the caption' : '') + ' first.');
      }
      c.status = 'approved';
      await addLog(tx, c, user, 'approved it');
    })));
    return (await signFiles([c]))[0];
  },

  async 'card.unapprove'({ user, p }) {
    const c = await withDb((db) => db.begin((tx) => changeCard(tx, user, p.id, async (c, page) => {
      need(R.canUnapprove(user, c, page), c.status === 'posted' ? 'It is posted already.' : 'You can\'t take the approval back.');
      c.status = 'draft';
      await addLog(tx, c, user, 'took the approval back');
    })));
    return (await signFiles([c]))[0];
  },

  /** { id, postLink? } */
  async 'card.posted'({ user, p }) {
    const c = await withDb((db) => db.begin((tx) => changeCard(tx, user, p.id, async (c, page) => {
      if (!R.canPost(user, c, page)) {
        throw new Fail(!R.can(user, 'posted') ? 'You can\'t mark cards as posted.' : c.status === 'posted' ? 'It is posted already.' : 'It is not approved yet.');
      }
      c.status = 'posted';
      if (p.postLink) {
        const link = R.cleanUrl(p.postLink);
        if (!link) throw new Fail('The post link has to start with https://');
        c.postLink = link;
      }
      await addLog(tx, c, user, 'marked it posted');
    })));
    return (await signFiles([c]))[0];
  },

  async 'card.unposted'({ user, p }) {
    const c = await withDb((db) => db.begin((tx) => changeCard(tx, user, p.id, async (c, page) => {
      need(R.canUnpost(user, c), c.status !== 'posted' ? 'It is not posted.' : 'You can\'t change that.');
      c.status = R.needsOk(page) ? 'approved' : 'draft';
      await addLog(tx, c, user, 'took "posted" back');
    })));
    return (await signFiles([c]))[0];
  },

  async 'card.delete'({ user, p }) {
    need(R.canDelete(user), 'Only the admin deletes cards.');
    const c = await withDb((db) => db.begin(async (tx) => {
      const [r] = await tx`delete from pm.cards where id = ${String(p.id || '')} returning *`;
      if (!r) throw new Fail('This card is not there any more.', 404);
      const c = cardOut(r);
      await addLog(tx, c, user, 'deleted it');
      return c;
    }));
    await removeFiles(pathsOf([c]));
    return { id: c.id };
  },

  /** The card's share link (made once, the same after): whoever has it sees the output and the caption. The admin only. */
  async 'card.share'({ user, p }) {
    need(R.isAdmin(user), 'Only the admin shares cards.');
    return await withDb((db) => db.begin(async (tx) => {
      const [r] = await tx`select id, page_id, share_token from pm.cards where id = ${String(p.id || '')} for update`;
      if (!r) throw new Fail('This card is not there any more.', 404);
      if (r.share_token) return { token: r.share_token };
      const token = randomText(24);
      await tx`update pm.cards set share_token = ${token} where id = ${r.id}`;
      await addLog(tx, { id: r.id, pageId: r.page_id }, user, 'made a share link');
      return { token };
    }));
  },

  /** Turns the share link off (the old link stops working). */
  async 'card.unshare'({ user, p }) {
    need(R.isAdmin(user), 'Only the admin shares cards.');
    return await withDb((db) => db.begin(async (tx) => {
      const [r] = await tx`update pm.cards set share_token = '' where id = ${String(p.id || '')} and share_token <> '' returning id, page_id`;
      if (r) await addLog(tx, { id: r.id, pageId: r.page_id }, user, 'turned the share link off');
      return { ok: true };
    }));
  },

  /* ----- Settings: the admin only ----- */

  /** { id?, name, color, info, links: [{ platform, url }], website, needsApproval } */
  async 'page.save'({ user, p }) {
    need(R.isAdmin(user), 'Only the admin changes pages.');
    const name = text(p.name, 80).trim();
    if (!name) throw new Fail('Write the page\'s name.');
    const color = /^#[0-9a-f]{6}$/i.test(String(p.color || '')) ? String(p.color) : '#b39463';
    const links = (Array.isArray(p.links) ? p.links : []).filter((l: Row) => l && String(l.url || '').trim()).slice(0, 20).map((l: Row) => {
      const url = R.cleanUrl(l.url);
      if (!url) throw new Fail('Each page link has to start with https://');
      return { platform: text(l.platform || 'Other', 30), url };
    });
    const website = R.cleanUrl(p.website);
    if (website === null) throw new Fail('The website has to start with https://');
    const info = text(p.info, 20000);
    const needsApproval = p.needsApproval !== false;
    return await withDb((db) => db.begin(async (tx) => {
      if (p.id) {
        const [r] = await tx`update pm.pages set name = ${name}, color = ${color}, info = ${info}, links = ${tx.json(links)}, website = ${website},
          needs_approval = ${needsApproval} where id = ${String(p.id)} returning *`;
        if (!r) throw new Fail('That page is not there.', 404);
        return pageOut(r);
      }
      const id = 'P' + pad(await nextNumber(tx, 'P'));
      const [r] = await tx`insert into pm.pages (id, name, color, info, links, website, needs_approval)
        values (${id}, ${name}, ${color}, ${info}, ${tx.json(links)}, ${website}, ${needsApproval}) returning *`;
      return pageOut(r);
    }));
  },

  /** Deletes a page with all its cards and files. */
  async 'page.delete'({ user, p }) {
    need(R.isAdmin(user), 'Only the admin deletes pages.');
    const id = String(p.id || '');
    const cards = await withDb((db) => db.begin(async (tx) => {
      const cards = (await tx`select * from pm.cards where page_id = ${id}`).map(cardOut);
      const [r] = await tx`delete from pm.pages where id = ${id} returning id`;
      if (!r) throw new Fail('That page is not there.', 404);
      // Off the agents' lists too.
      await tx`update pm.users set pages = pages - ${id}::text where jsonb_typeof(pages) = 'array'`;
      await tx`insert into pm.log (page_id, user_id, who, what) values (${id}, ${user.id}, ${user.name}, ${'deleted the page and its ' + cards.length + ' cards'})`;
      return cards;
    }));
    await removeFiles(pathsOf(cards));
    return { id };
  },

  /**
   * { id?, name, username, pages: [ids] | "all", can: {…}, instructions, password? }. A new user is an agent and
   * gets an API key at once: the answer's "key", shown only this once.
   */
  async 'user.save'({ user, p }) {
    need(R.isAdmin(user), 'Only the admin changes users.');
    const name = text(p.name, 60).trim();
    const username = String(p.username || '').trim().toLowerCase();
    if (!name) throw new Fail('Write the name.');
    if (!/^[a-z0-9._-]{2,30}$/.test(username)) throw new Fail('The username: 2 to 30 letters, numbers, dots or dashes (no spaces).');
    const can: Record<string, boolean> = {};
    for (const [k] of R.CAN) can[k] = !!(p.can && p.can[k] === true);
    const instructions = text(p.instructions, 20000);
    const password = p.password ? await hashPassword(checkPassword(p.password)) : '';
    return await withDb((db) => db.begin(async (tx) => {
      const allPages = (await tx`select id from pm.pages`).map((r) => r.id as string);
      const pages = p.pages === 'all' ? 'all' : (Array.isArray(p.pages) ? p.pages : []).filter((x: string) => allPages.indexOf(x) >= 0);
      const [taken] = await tx`select id from pm.users where username = ${username} and id <> ${String(p.id || '')}`;
      if (taken) throw new Fail('That username is taken.');
      if (p.id) {
        const [old] = await tx`select * from pm.users where id = ${String(p.id)} for update`;
        if (!old) throw new Fail('That user is not there.', 404);
        const admin = old.kind === 'admin';
        const [r] = await tx`update pm.users set name = ${name}, username = ${username},
          pages = ${tx.json(admin ? 'all' : pages)}, can = ${tx.json(admin ? {} : can)}, instructions = ${instructions},
          pass_hash = ${password || old.pass_hash} where id = ${old.id} returning *`;
        // A new password signs them out everywhere else.
        if (password) await tx`delete from pm.sessions where user_id = ${old.id}`;
        return { user: userOut(r) };
      }
      const id = 'U' + pad(await nextNumber(tx, 'U'));
      const key = 'pmk_' + randomText(24);
      const [r] = await tx`insert into pm.users (id, name, username, kind, pages, can, instructions, pass_hash, key_hash, key_hint)
        values (${id}, ${name}, ${username}, 'agent', ${tx.json(pages)}, ${tx.json(can)}, ${instructions}, ${password},
        ${await sha256(key)}, ${key.slice(-4)}) returning *`;
      return { user: userOut(r), key };
    }));
  },

  /** A new API key for a user (the old one stops working). Shown only this once. */
  async 'user.key'({ user, p }) {
    need(R.isAdmin(user), 'Only the admin makes keys.');
    const key = 'pmk_' + randomText(24);
    const hash = await sha256(key);
    const [r] = await withDb((db) => db`update pm.users set key_hash = ${hash}, key_hint = ${key.slice(-4)} where id = ${String(p.id || '')} returning *`);
    if (!r) throw new Fail('That user is not there.', 404);
    return { user: userOut(r), key };
  },

  async 'user.delete'({ user, p }) {
    need(R.isAdmin(user), 'Only the admin removes users.');
    const id = String(p.id || '');
    if (id === user.id) throw new Fail('You can\'t remove yourself.');
    const [r] = await withDb((db) => db`delete from pm.users where id = ${id} and kind <> 'admin' returning id`);
    if (!r) throw new Fail('That user is not there.', 404);
    return { id };
  },

  /**
   * Files in the bucket that no card has (an upload that was never put on its card): removed once they are a day
   * old ({ hours } to change that). The admin only.
   */
  async 'files.sweep'({ user, p }) {
    need(R.isAdmin(user), 'Only the admin does that.');
    const hours = Math.max(0, Number(p.hours ?? 24) || 0);
    const rows = await withDb((db) => db`select o.name from storage.objects o where o.bucket_id = ${BUCKET}
      and o.created_at < now() - ${hours + ' hours'}::interval
      and not exists (select 1 from pm.cards c, jsonb_array_elements(c.raw || c.output) f where f->>'path' = o.name or f->>'thumb' = o.name)`);
    await removeFiles(rows.map((r) => r.name as string));
    return { removed: rows.length };
  },

  /** { old, new } */
  async 'me.password'({ user, session, p }) {
    need(session, 'Sign in with your password to change it.');
    const next = checkPassword(p.new);
    return await withDb(async (db) => {
      const [r] = await db`select pass_hash from pm.users where id = ${user.id}`;
      if (!r || !await passwordOk(String(p.old || ''), r.pass_hash)) throw new Fail('The current password is not right.');
      await db`update pm.users set pass_hash = ${await hashPassword(next)} where id = ${user.id}`;
      await db`delete from pm.sessions where user_id = ${user.id} and token_hash <> ${session}`;
      return { ok: true };
    });
  },

  async logout({ session }) {
    if (session) await withDb((db) => db`delete from pm.sessions where token_hash = ${session}`);
    return { ok: true };
  }
};

/**
 * A shared card, for anyone with its link (no sign-in): the output (with download links) and the caption, the title,
 * the number, the platforms and the publish time. Never the raw data or the instructions.
 */
async function shareGet(p: Row) {
  const token = String(p.token || '');
  const gone = new Fail('This link is off, or the card is not there any more.', 404);
  if (!/^[A-Za-z0-9_-]{24,64}$/.test(token)) throw gone;
  const [r] = await withDb((db) => db`select c.*, g.name as page_name, g.color as page_color from pm.cards c join pm.pages g on g.id = c.page_id
    where c.share_token = ${token}`);
  if (!r) throw gone;
  const c = cardOut(r);
  c.raw = [];
  await signFiles([c]);
  const paths = c.output.filter((f) => f.path).map((f) => f.path!);
  const dl: Record<string, string> = {};
  if (paths.length) {
    const { data, error } = await storage.from(BUCKET).createSignedUrls(paths, SIGN_SECONDS, { download: true });
    if (error) throw error;
    for (const d of data || []) if (d.path && d.signedUrl) dl[d.path] = d.signedUrl;
  }
  return {
    id: c.id, kind: c.kind, title: c.title, platforms: c.platforms, publishAt: c.publishAt,
    caption: c.kind === 'post' ? c.caption : '',
    page: { name: r.page_name, color: r.page_color },
    files: c.output.map((f) => ({ name: f.name, type: f.type, src: f.src || '', thumbSrc: f.thumbSrc || '', url: f.url || '', download: f.path ? dl[f.path] || '' : '' }))
  };
}

/** Sign-in: { username, password } → { token }. After 8 wrong tries, that user waits 15 minutes. */
async function login(p: Row) {
  const username = String(p.username || '').trim().toLowerCase();
  const password = String(p.password || '');
  const wrong = new Fail('Wrong username or password.', 401);
  if (!username || !password || password.length > 200) throw wrong;
  return await withDb(async (db) => {
    const [u] = await db`select * from pm.users where username = ${username}`;
    if (!u || !u.active || !u.pass_hash) {
      await new Promise((r) => setTimeout(r, 400));
      throw wrong;
    }
    if (u.locked_until && new Date(u.locked_until).getTime() > Date.now()) throw new Fail('Too many wrong tries. Wait 15 minutes.', 429);
    if (!await passwordOk(password, u.pass_hash)) {
      await db`update pm.users set fails = fails + 1, locked_until = case when fails + 1 >= 8 then now() + interval '15 minutes' end where id = ${u.id}`;
      throw wrong;
    }
    await db`update pm.users set fails = 0, locked_until = null where id = ${u.id}`;
    const token = 'pms_' + randomText(32);
    await db`insert into pm.sessions (token_hash, user_id) values (${await sha256(token)}, ${u.id})`;
    // Old sign-ins nobody used for a long time go away.
    await db`delete from pm.sessions where seen_at < now() - interval '90 days'`;
    return { token };
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return reply({ ok: false, error: 'POST { action, payload }.' }, 405);
  let body: Row;
  try { body = await req.json(); } catch (_e) { return reply({ ok: false, error: 'Bad request: send JSON { action, payload }.' }, 400); }
  const action = String(body?.action || '');
  const p = body?.payload && typeof body.payload === 'object' ? body.payload : {};
  try {
    if (action === 'login') return reply({ ok: true, data: await login(p) });
    if (action === 'share.get') return reply({ ok: true, data: await shareGet(p) });
    const fn = actions[action];
    if (!fn) return reply({ ok: false, error: 'Unknown action: ' + action }, 400);
    const who = await withDb((db) => whoIs(req, db));
    if (!who) return reply({ ok: false, error: 'Please sign in.', code: 'AUTH' }, 401);
    return reply({ ok: true, data: await fn({ user: who.user, session: who.session, p }) });
  } catch (e) {
    if (e instanceof Fail) return reply({ ok: false, error: e.message, code: e.code }, e.status);
    console.error(action, e);
    return reply({ ok: false, error: 'Something went wrong: ' + (e instanceof Error ? e.message : String(e)) }, 500);
  }
});
