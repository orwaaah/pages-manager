// npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../supabase/functions/pm-api/rules.js';

const admin = { id: 'U001', kind: 'admin', pages: 'all', can: {} };
const gemini = { id: 'U002', kind: 'agent', pages: ['P001'], can: { create: true, output: true, caption: true } };
const maker = { id: 'U003', kind: 'agent', pages: 'all', can: { createRaw: true } };
const muse = { id: 'U004', kind: 'agent', pages: ['P001'], can: { posted: true } };
const page = { id: 'P001', needsApproval: true };
const free = { id: 'P002', needsApproval: false };
const card = (o = {}) => ({ kind: 'post', status: 'draft', scratch: false, createdBy: 'U003', output: [], caption: '', ...o });

test('pages', () => {
  assert.ok(R.seesPage(admin, 'P009'));
  assert.ok(R.seesPage(gemini, 'P001'));
  assert.ok(!R.seesPage(gemini, 'P002'));
  assert.ok(R.seesPage(maker, 'P002'));
  assert.ok(!R.seesPage({ kind: 'agent', pages: [] }, 'P001'));
});

test('create: from scratch vs with raw data', () => {
  assert.ok(R.canCreate(gemini, true) && !R.canCreate(gemini, false));
  assert.ok(!R.canCreate(maker, true) && R.canCreate(maker, false));
  assert.ok(R.canCreate(admin, true) && R.canCreate(admin, false));
  assert.ok(!R.canCreateAny(muse));
});

test('raw data and the brief', () => {
  assert.ok(R.canRaw(maker, card()), 'maker: on his own card');
  assert.ok(!R.canRaw(maker, card({ createdBy: 'U001' })), 'maker: not on others');
  assert.ok(!R.canRaw(gemini, card({ scratch: true, createdBy: 'U002' })), 'scratch: no raw data');
  assert.ok(R.canRaw(admin, card({ scratch: true })), 'the admin can');
  assert.ok(R.canBrief(gemini, card({ createdBy: 'U002' })));
  assert.ok(!R.canBrief(gemini, card()));
  assert.ok(R.canBrief({ kind: 'agent', can: { raw: true } }, card()));
});

test('ready, approved, approve', () => {
  const c = card({ output: [{}] });
  assert.ok(!R.isReady(c), 'a post needs a caption');
  assert.ok(R.isReady(card({ kind: 'story', output: [{}] })), 'a story does not');
  c.caption = 'Hi';
  assert.ok(R.isReady(c));
  assert.ok(!R.isApproved(c, page));
  assert.ok(R.isApproved(c, free), 'no approval needed: ready is approved');
  assert.ok(R.canApprove(admin, c, page));
  assert.ok(!R.canApprove(gemini, c, page));
  assert.ok(!R.canApprove(admin, c, free));
  assert.ok(!R.canApprove(admin, card(), page), 'not before it is ready');
  assert.ok(R.canApprove({ kind: 'agent', can: { approve: true } }, c, page), 'an agent given approve');
});

test('posting', () => {
  const c = card({ output: [{}], caption: 'Hi', status: 'approved' });
  assert.ok(R.canPost(muse, c, page));
  assert.ok(!R.canPost(gemini, c, page));
  assert.ok(!R.canPost(muse, card({ output: [{}], caption: 'Hi' }), page), 'not approved yet');
  c.status = 'posted';
  assert.ok(!R.canPost(muse, c, page));
  assert.ok(R.canUnpost(muse, c) && R.canPostLink(muse, c));
  assert.ok(!R.canCaption(gemini, c), 'posted: closed for agents');
  assert.ok(!R.canOutput(gemini, c));
  assert.ok(R.canCaption(admin, c), 'the admin still can');
});

test('fields', () => {
  const c = card({ createdBy: 'U002' });
  assert.equal(R.fieldBlock(gemini, c, 'title'), '');
  assert.equal(R.fieldBlock(gemini, c, 'caption'), '');
  assert.match(R.fieldBlock(gemini, c, 'publishAt'), /publish time/);
  assert.match(R.fieldBlock(admin, card({ kind: 'story' }), 'caption'), /Only posts/);
  assert.match(R.fieldBlock(admin, c, 'nope'), /Unknown/);
  assert.equal(R.fieldBlock(gemini, c, 'platforms'), '');
  assert.match(R.fieldBlock(gemini, card(), 'platforms'), /platforms/);
});

test('approval comes back when an agent changes what goes out', () => {
  const c = card({ status: 'approved' });
  assert.ok(R.resetsApproval(gemini, c, page));
  assert.ok(!R.resetsApproval(admin, c, page));
  assert.ok(!R.resetsApproval(gemini, c, free));
  assert.ok(!R.resetsApproval(gemini, card(), page));
});

test('times and links', () => {
  assert.equal(R.cleanTime('2026-12-31 18:00'), '2026-12-31 18:00');
  assert.equal(R.cleanTime('2026-12-31T18:00'), '2026-12-31 18:00');
  assert.equal(R.cleanTime(''), '');
  assert.equal(R.cleanTime('2026-02-30 10:00'), null);
  assert.equal(R.cleanTime('2026-12-31 24:00'), null);
  assert.equal(R.cleanTime('tomorrow'), null);
  assert.equal(R.cleanUrl('https://a.com/x'), 'https://a.com/x');
  assert.equal(R.cleanUrl('javascript:alert(1)'), null);
  assert.equal(R.cleanUrl('a.com'), null);
  assert.equal(R.cleanUrl(''), '');
});
