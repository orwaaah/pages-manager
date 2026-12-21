// Pages Manager — who may do what. One file for the server (pm-api) and the app (app/build.mjs puts it in the
// page), so the buttons the app shows and what the server allows are always the same.
// A user: { id, kind: 'admin' | 'agent', pages: [ids] | 'all', can: { create, createRaw, raw, output, caption,
// schedule, approve, posted } }. A card: { kind, status, scratch, createdBy, output: [], caption }. A page: { needsApproval }.

export const KINDS = ['post', 'story', 'campaign'];
export const PLATFORMS = ['Instagram', 'TikTok', 'Facebook', 'Snapchat', 'YouTube', 'LinkedIn', 'X'];
export const CAN = [
  ['create', 'Create cards from scratch (no raw data)'],
  ['createRaw', 'Create cards with raw data'],
  ['raw', 'Add raw data to any card'],
  ['output', 'Upload output'],
  ['caption', 'Write captions'],
  ['schedule', 'Set the publish time'],
  ['approve', 'Approve'],
  ['posted', 'Mark as posted']
];

export const isAdmin = (u) => !!u && u.kind === 'admin';
export const can = (u, what) => isAdmin(u) || !!(u && u.can && u.can[what] === true);
export const seesPage = (u, pageId) => isAdmin(u) || (!!u && (u.pages === 'all' || (Array.isArray(u.pages) && u.pages.indexOf(pageId) >= 0)));

/** The page wants Orwah's OK before anything goes out (the default). */
export const needsOk = (page) => !page || page.needsApproval !== false;
/** Everything that goes out is there: the output, and for a post its caption. */
export const isReady = (c) => c.output.length > 0 && (c.kind !== 'post' || !!String(c.caption || '').trim());
/** Approved: Orwah's final OK. On a page that needs no approval, ready is enough. */
export const isApproved = (c, page) => c.status !== 'draft' || (!needsOk(page) && isReady(c));
/** Posted cards are closed: only the admin changes them (the post link and "Not posted" stay open to who posts). */
const open = (u, c) => isAdmin(u) || c.status !== 'posted';

export const canCreate = (u, scratch) => can(u, scratch ? 'create' : 'createRaw');
export const canCreateAny = (u) => can(u, 'create') || can(u, 'createRaw');
/** The title and the instructions: whoever may add raw data, and whoever made the card. */
export const canBrief = (u, c) => open(u, c) && (can(u, 'raw') || c.createdBy === u.id);
/** Raw data: not on a card made from scratch (the admin can still add it: then it isn't from scratch any more). */
export const canRaw = (u, c) => open(u, c) && (isAdmin(u) || (!c.scratch && (can(u, 'raw') || (can(u, 'createRaw') && c.createdBy === u.id))));
export const canOutput = (u, c) => open(u, c) && can(u, 'output');
export const canCaption = (u, c) => open(u, c) && c.kind === 'post' && can(u, 'caption');
export const canSchedule = (u, c) => open(u, c) && can(u, 'schedule');
export const canPlatforms = (u, c) => canBrief(u, c) || canSchedule(u, c);
export const canApprove = (u, c, page) => can(u, 'approve') && needsOk(page) && c.status === 'draft' && isReady(c);
export const canUnapprove = (u, c, page) => can(u, 'approve') && needsOk(page) && c.status === 'approved';
export const canPost = (u, c, page) => can(u, 'posted') && c.status !== 'posted' && isApproved(c, page);
export const canUnpost = (u, c) => can(u, 'posted') && c.status === 'posted';
export const canPostLink = (u, c) => can(u, 'posted') && c.status === 'posted';
export const canDelete = (u) => isAdmin(u);

/**
 * May this user change this field of the card? (title, instructions, platforms, caption, publishAt, postLink)
 * '' when allowed, else why not.
 */
export function fieldBlock(u, c, field) {
  const ok = {
    title: canBrief, instructions: canBrief, platforms: canPlatforms, caption: canCaption,
    publishAt: canSchedule, postLink: canPostLink
  }[field];
  if (!ok) return 'Unknown field: ' + field;
  if (ok(u, c)) return '';
  if (field === 'caption' && c.kind !== 'post') return 'Only posts have a caption.';
  if (c.status === 'posted' && field !== 'postLink') return 'This card is posted: only the admin changes it now.';
  return 'You can\'t change the ' + ({ publishAt: 'publish time', postLink: 'post link' }[field] || field) + '.';
}

/**
 * Changing what goes out (the output or the caption) after Orwah approved it: the card needs his OK again.
 * Not when the admin changes it himself.
 */
export const resetsApproval = (u, c, page) => !isAdmin(u) && c.status === 'approved' && needsOk(page);

/** A publish time: 'YYYY-MM-DD HH:MM' (Dubai time) or ''. */
export function cleanTime(s) {
  s = String(s || '').trim().replace('T', ' ');
  if (!s) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
  if (d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3] || +m[4] > 23 || +m[5] > 59) return null;
  return s;
}

/** A web link: http(s) only. */
export const cleanUrl = (s) => {
  s = String(s || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch (_e) {
    return null;
  }
};
