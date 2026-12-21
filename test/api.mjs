// Tries the live server (pm-api) end to end, as the admin, an agent in the app, and agents with API keys:
//   PM_ADMIN=<username> PM_PASS=<password> node test/api.mjs
// It makes a test page "ZZ Test", test users and cards, and deletes them at the end (the card numbers it used
// are not given back: run it only before real use, or put the POM counter back by hand).
import assert from 'assert/strict';

const FN = process.env.PM_FN || 'https://gsalqgczyoekswljfemz.supabase.co/functions/v1/pm-api';
let failed = 0;
async function call(token, action, payload = {}) {
  const r = await fetch(FN, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify({ action, payload })
  });
  const d = await r.json();
  return { status: r.status, ...d };
}
const ok = async (token, action, payload) => {
  const d = await call(token, action, payload);
  if (!d.ok) throw new Error(action + ': ' + d.error);
  return d.data;
};
const no = async (token, action, payload, re) => {
  const d = await call(token, action, payload);
  assert.equal(d.ok, false, action + ' should be refused');
  if (re) assert.match(d.error, re);
  return d;
};
async function step(name, fn) {
  try { await fn(); console.log('✓ ' + name); } catch (e) { failed++; console.log('✗ ' + name + '\n   ' + (e && e.message)); }
}

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const admin = (await ok('', 'login', { username: process.env.PM_ADMIN, password: process.env.PM_PASS })).token;
let page, page2, gem, gemKey, muse, museKey, maker, makerKey, card, scratchCard;

await step('no token / bad token / unknown action', async () => {
  assert.equal((await call('', 'boot')).status, 401);
  assert.equal((await call('pms_' + 'x'.repeat(40), 'boot')).status, 401);
  assert.equal((await call(admin, 'nope')).status, 400);
});

await step('admin adds pages', async () => {
  page = await ok(admin, 'page.save', { name: 'ZZ Test', info: 'Test info', links: [{ platform: 'Instagram', url: 'https://instagram.com/zz' }, { platform: 'TikTok', url: 'https://tiktok.com/@zz' }], website: 'https://zz.test', needsApproval: true });
  assert.match(page.id, /^P\d{3}$/);
  page2 = await ok(admin, 'page.save', { name: 'ZZ Test 2', needsApproval: false });
  await no(admin, 'page.save', { name: '' }, /name/);
  await no(admin, 'page.save', { name: 'x', website: 'javascript:alert(1)' }, /https/);
});

await step('admin adds agents (keys shown once)', async () => {
  let r = await ok(admin, 'user.save', { name: 'ZZ Gemini', username: 'zz-gemini', pages: [page.id], can: { create: true, output: true, caption: true }, instructions: 'Design.' });
  gem = r.user; gemKey = r.key;
  assert.match(gemKey, /^pmk_/);
  r = await ok(admin, 'user.save', { name: 'ZZ Muse', username: 'zz-muse', pages: [page.id, page2.id], can: { posted: true } });
  muse = r.user; museKey = r.key;
  r = await ok(admin, 'user.save', { name: 'ZZ Maker', username: 'zz-maker', pages: 'all', can: { createRaw: true }, password: 'maker-pass-123' });
  maker = r.user; makerKey = r.key;
  await no(admin, 'user.save', { name: 'Dup', username: 'zz-gemini' }, /taken/);
  await no(admin, 'user.save', { name: 'Bad', username: 'a b' }, /username/);
  await no(gemKey, 'user.save', { name: 'Hack', username: 'zz-hack' }, /admin/);
  await no(gemKey, 'page.save', { name: 'Hack' }, /admin/);
});

await step('agents see only their pages', async () => {
  const b = await ok(gemKey, 'boot');
  assert.deepEqual(b.pages.map((p) => p.id), [page.id]);
  assert.equal(b.me.instructions, 'Design.');
  assert.equal(b.users.find((u) => u.id === muse.id).instructions, undefined);
  const m = await ok(gemKey, 'me');
  assert.equal(m.pages.length, 1);
  await no(gemKey, 'card.create', { pageId: page2.id, scratch: true }, /not one of yours/);
});

await step('who may create what', async () => {
  await no(gemKey, 'card.create', { pageId: page.id, scratch: false }, /with raw data/);
  scratchCard = await ok(gemKey, 'card.create', { pageId: page.id, kind: 'post', scratch: true, title: 'Gemini idea', instructions: 'My plan' });
  assert.match(scratchCard.id, /^POM\d{3,}$/);
  assert.equal(scratchCard.scratch, true);
  assert.deepEqual(scratchCard.platforms, ['Instagram', 'TikTok']);
  await no(makerKey, 'card.create', { pageId: page.id, scratch: true }, /from scratch/);
  card = await ok(makerKey, 'card.create', { pageId: page.id, kind: 'post', scratch: false, title: 'With raw' });
  await no(museKey, 'card.create', { pageId: page.id, scratch: true });
  await no(admin, 'card.create', { pageId: page.id, kind: 'reel' }, /kind/);
});

await step('raw data: maker (own card) yes, gemini no, scratch card no', async () => {
  await ok(makerKey, 'file.put', { id: card.id, key: 'raw', name: 'raw.png', data: PNG });
  await ok(makerKey, 'file.add', { id: card.id, key: 'raw', files: [{ url: 'https://example.com/ref' }] });
  await no(gemKey, 'file.put', { id: card.id, key: 'raw', name: 'x.png', data: PNG }, /raw data/);
  await no(makerKey, 'file.add', { id: card.id, key: 'raw', files: [{ url: 'javascript:1' }] }, /https/);
  await no(makerKey, 'file.add', { id: card.id, key: 'raw', files: [{ path: page.id + '/OTHER/raw/x.png' }] }, /not uploaded for this card/);
  await no(gemKey, 'file.add', { id: scratchCard.id, key: 'raw', files: [{ url: 'https://example.com' }] }, /from scratch/);
  const ids = (await ok(admin, 'card.get', { id: card.id })).card.raw.map((f) => f.id);
  await no(makerKey, 'file.order', { id: card.id, key: 'raw', order: [ids[0]] }, /every file id/);
  await no(gemKey, 'file.order', { id: card.id, key: 'raw', order: ids }, /raw data/);
  const c = await ok(makerKey, 'file.order', { id: card.id, key: 'raw', order: ids.slice().reverse() });
  assert.deepEqual(c.raw.map((f) => f.id), ids.slice().reverse());
});

await step('brief: maker edits own title, gemini cannot', async () => {
  await ok(makerKey, 'card.update', { id: card.id, instructions: 'Make it bright' });
  await no(gemKey, 'card.update', { id: card.id, title: 'x' }, /title/);
  await no(makerKey, 'card.update', { id: card.id, caption: 'x' }, /caption/);
  await no(makerKey, 'card.update', { id: card.id, publishAt: '2026-12-31 18:00' }, /publish time/);
});

await step('output + caption by gemini; approve only when ready, only admin', async () => {
  await no(admin, 'card.approve', { id: card.id }, /output/);
  const up = await ok(gemKey, 'file.upload', { id: card.id, key: 'output', name: 'design.png', size: 70, thumb: true });
  const bytes = Buffer.from(PNG, 'base64');
  for (const u of [up.url, up.thumbUrl]) {
    const fd = new FormData();
    fd.append('cacheControl', '31536000');
    fd.append('', new Blob([bytes], { type: 'image/png' }), 'design.png');
    const r = await fetch(u, { method: 'PUT', body: fd });
    assert.ok(r.ok, 'upload to the signed link: ' + r.status + ' ' + await r.text());
  }
  let c = await ok(gemKey, 'file.add', { id: card.id, key: 'output', files: [{ path: up.path, thumb: up.thumbPath, name: 'design.png' }] });
  assert.equal(c.output.length, 1);
  assert.equal(c.output[0].type, 'image');
  assert.ok(c.output[0].src && c.output[0].thumbSrc, 'signed links');
  assert.equal((await fetch(c.output[0].src)).status, 200);
  await no(admin, 'card.approve', { id: card.id }, /caption/);
  c = await ok(gemKey, 'card.update', { id: card.id, caption: 'Hello caption' });
  assert.equal(c.caption, 'Hello caption');
  const w = (await ok(museKey, 'cards.list', { state: 'work' })).cards.find((x) => x.id === card.id);
  assert.equal(w.lastEdit.by, gem.id);
  assert.equal(w.lastEdit.what, 'wrote the caption');
  await no(gemKey, 'card.approve', { id: card.id }, /approve/);
  await no(museKey, 'card.posted', { id: card.id }, /not approved/);
  c = await ok(admin, 'card.approve', { id: card.id });
  assert.equal(c.status, 'approved');
});

await step('changing the caption after approval sends it back (agent), not when the admin does', async () => {
  let c = await ok(gemKey, 'card.update', { id: card.id, caption: 'Changed caption' });
  assert.equal(c.status, 'draft');
  c = await ok(admin, 'card.approve', { id: card.id });
  c = await ok(admin, 'card.update', { id: card.id, caption: 'Admin fix', publishAt: '2020-01-01 10:00' });
  assert.equal(c.status, 'approved');
  await no(admin, 'card.update', { id: card.id, publishAt: '2026-02-30 10:00' }, /Dubai time/);
});

await step('due list for Muse, posted, locked after posting', async () => {
  const due = await ok(museKey, 'cards.list', { state: 'due' });
  assert.ok(due.cards.some((x) => x.id === card.id), 'the card is due');
  assert.ok(due.cards.every((x) => x.pageId === page.id || x.pageId === page2.id));
  const todo = await ok(museKey, 'cards.list', { state: 'todo' });
  assert.ok(todo.cards.some((x) => x.id === card.id));
  let c = await ok(museKey, 'card.posted', { id: card.id, postLink: 'https://instagram.com/p/zz' });
  assert.equal(c.status, 'posted');
  assert.equal(c.postLink, 'https://instagram.com/p/zz');
  await no(gemKey, 'card.update', { id: card.id, caption: 'late' }, /posted/);
  await no(gemKey, 'file.put', { id: card.id, key: 'output', name: 'x.png', data: PNG }, /posted/);
  c = await ok(museKey, 'card.update', { id: card.id, postLink: 'https://instagram.com/p/zz2' });
  c = await ok(museKey, 'card.unposted', { id: card.id });
  assert.equal(c.status, 'approved');
});

await step('page with no approval: ready = approved', async () => {
  let c = await ok(admin, 'card.create', { pageId: page2.id, kind: 'story', scratch: true });
  await no(museKey, 'card.posted', { id: c.id }, /not approved/);
  c = await ok(admin, 'file.put', { id: c.id, key: 'output', name: 's.png', data: PNG });
  await no(admin, 'card.approve', { id: c.id }, /no approval/);
  c = await ok(museKey, 'card.posted', { id: c.id });
  assert.equal(c.status, 'posted');
  await no(admin, 'card.update', { id: c.id, caption: 'x' }, /Only posts/);
});

await step('admin adds raw data to a scratch card (then it is not from scratch)', async () => {
  const c = await ok(admin, 'file.add', { id: scratchCard.id, key: 'raw', files: [{ url: 'https://example.com/a' }] });
  assert.equal(c.scratch, false);
});

await step('share link: admin only; anyone with it sees the output and caption, not raw or instructions', async () => {
  await no(gemKey, 'card.share', { id: card.id }, /admin/);
  const { token } = await ok(admin, 'card.share', { id: card.id });
  assert.equal((await ok(admin, 'card.share', { id: card.id })).token, token, 'the same link again');
  const d = await ok('', 'share.get', { token });
  assert.equal(d.id, card.id);
  assert.equal(d.caption, 'Admin fix');
  assert.equal(d.files.length, 1);
  assert.ok(d.files[0].src && d.files[0].download, 'links to see and download');
  assert.equal((await fetch(d.files[0].download)).status, 200);
  const all = JSON.stringify(d);
  assert.ok(!/Make it bright|example\.com\/ref|raw\.png/.test(all), 'no instructions or raw data');
  assert.equal((await ok(admin, 'boot')).cards.find((x) => x.id === card.id).shared, true);
  await no('', 'share.get', { token: 'x'.repeat(32) }, /link is off/);
  await no(gemKey, 'card.unshare', { id: card.id }, /admin/);
  await ok(admin, 'card.unshare', { id: card.id });
  await no('', 'share.get', { token }, /link is off/);
});

await step('history, remove a file, delete', async () => {
  const g = await ok(admin, 'card.get', { id: card.id });
  assert.ok(g.log.length >= 8, 'history has the steps');
  assert.ok(g.log.some((l) => /approval again/.test(l.what)));
  const f = g.card.raw[0];
  await no(gemKey, 'file.remove', { id: card.id, key: 'raw', fileId: f.id });
  const c = await ok(admin, 'file.remove', { id: card.id, key: 'raw', fileId: f.id });
  assert.equal(c.raw.length, g.card.raw.length - 1);
  await no(gemKey, 'card.delete', { id: scratchCard.id }, /admin/);
  await ok(admin, 'card.delete', { id: scratchCard.id });
  await no(admin, 'card.get', { id: scratchCard.id }, /not there/);
});

await step('passwords and keys', async () => {
  const s = (await ok('', 'login', { username: 'zz-maker', password: 'maker-pass-123' })).token;
  await ok(s, 'boot');
  await no(s, 'me.password', { old: 'wrong-pass', new: 'another-pass-1' }, /current password/);
  await ok(s, 'me.password', { old: 'maker-pass-123', new: 'another-pass-1' });
  await no('', 'login', { username: 'zz-maker', password: 'maker-pass-123' }, /Wrong/);
  const r = await ok(admin, 'user.key', { id: maker.id });
  await no(makerKey, 'boot', {}, /sign in/);
  await ok(r.key, 'me');
  await ok(s, 'logout');
  await no(s, 'boot', {}, /sign in/);
});

await step('clean up', async () => {
  for (const u of [gem, muse, maker]) if (u) await ok(admin, 'user.delete', { id: u.id });
  for (const p of [page, page2]) if (p) await ok(admin, 'page.delete', { id: p.id });
  await no(gemKey, 'boot', {}, /sign in/);
});

console.log(failed ? failed + ' failed' : 'all passed');
process.exit(failed ? 1 : 0);
