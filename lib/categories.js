'use strict';

// Categories and learned site rules (docs/plan.md, "Categories", "Precedence"), as changes to a member's state
// inside store.change().
//
// Each member has their own list, starting from the defaults below. "Unsorted" is built in: it isn't in the list
// and can't be changed. A category's id never changes, so renaming it changes nothing an item or a rule points at.
// The list and the rules live in state.settings, so a member who never edits anything stores nothing.
//
// Learned rules: when you put a link in a category, MyStash remembers site → category for you, and sorts the next
// link from that site (and any unsorted ones already here) the same way. Broad sites (x.com, youtube.com, …) carry
// everything, so no rule is learned for them.

const crypto = require('node:crypto');

const UNSORTED = 'unsorted';
const MAX_CATEGORIES = 30;
const MAX_RULES = 500;
const NAME_MAX = 40;
const DESCRIPTION_MAX = 200;
const ID = /^[a-z][a-z0-9_]{0,23}$/;

// The description is what a model will read (slice 11), so it says what belongs there.
const DEFAULTS = [
  ['read', 'Read later', 'Articles and essays to read in full'],
  ['watch', 'Watch', 'Videos, talks, podcasts'],
  ['learn', 'Learn', 'Tutorials, courses, papers, documentation, how-tos'],
  ['tech', 'Tech & tools', 'Software, gadgets, apps, services worth trying'],
  ['money', 'Money', 'Investing, markets, personal finance, taxes'],
  ['health', 'Health', 'Health, fitness, food science, medicine'],
  ['home', 'Home & family', 'House, kids, school, family logistics'],
  ['food', 'Food', 'Recipes and restaurants'],
  ['shopping', 'Shopping', 'Things to buy or gift, deals'],
  ['travel', 'Travel', 'Places, trips, things to do somewhere'],
  ['events', 'Events', 'Things with a date: shows, sign-ups, deadlines'],
  ['ideas', 'Ideas', 'Inspiration, design, things to think about'],
  ['fun', 'Fun', 'Humor, games, entertainment'],
].map(([id, name, description]) => ({ id, name, description, hidden: false }));

// Sites that carry everything: a rule learned from one post would sort the next post wrongly. A listed site
// covers its subdomains (m.youtube.com, old.reddit.com), except where only the bare site is broad: a Substack or
// Medium subdomain is one publication, so it can have a rule.
const BROAD = new Set([
  'x.com', 'twitter.com', 't.co', 'youtube.com', 'youtu.be', 'reddit.com', 'redd.it', 'facebook.com', 'fb.com',
  'instagram.com', 'threads.net', 'bsky.app', 'tiktok.com', 'linkedin.com', 'pinterest.com', 'tumblr.com',
  'news.ycombinator.com', 'news.google.com', 'apple.news', 'flipboard.com', 'bit.ly', 'buff.ly', 'lnkd.in',
  'archive.org', 'archive.ph', 'archive.today', 'google.com', 'share.google', 'goo.gl', 'tinyurl.com', 'ow.ly',
  'pin.it', 'amzn.to', 'a.co', 'is.gd', 'shorturl.at', 'rebrand.ly', 'dlvr.it', 'ift.tt',
]);
const BROAD_BARE_ONLY = new Set(['medium.com', 'substack.com']);
// Subdomains of those that still carry every publication (app shares, short links).
const BROAD_SUBDOMAINS = new Set(['open.substack.com', 'link.medium.com']);

class CategoryError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const settingsOf = (state) => (state.settings && typeof state.settings === 'object' ? state.settings : (state.settings = {}));

const validCategory = (c) => Boolean(c) && typeof c === 'object' && typeof c.id === 'string' && ID.test(c.id) && c.id !== UNSORTED
  && typeof c.name === 'string' && typeof c.description === 'string';

// The member's list (a copy of the defaults until they change something). Anything malformed in a saved list (a
// hand-edited or restored file) is skipped rather than trusted.
function list(state) {
  const saved = state.settings && Array.isArray(state.settings.categories) ? state.settings.categories : null;
  return (saved ? saved.filter(validCategory) : DEFAULTS).map((c) => ({ id: c.id, name: c.name, description: c.description, hidden: c.hidden === true }));
}

// The list to change: the defaults are written out on the first change.
function editable(state) {
  const settings = settingsOf(state);
  settings.categories = list(state);
  return settings.categories;
}

const findIn = (categories, id) => (typeof id === 'string' ? categories.find((c) => c.id === id) : undefined);

// Whether id names a category an item can be put in: unsorted, or one in the list (hidden ones included, so an
// item already there can stay).
const exists = (state, id) => id === UNSORTED || Boolean(findIn(list(state), id));

// Names and descriptions: plain one-line text. Control characters go, spaces collapse, and a URL keeps only
// scheme://host/path (its query or fragment can carry tokens, and this text will reach a model).
function cleanText(value, max, what) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new CategoryError(400, 'bad_category', `The ${what} must be text.`);
  const text = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/(https?:\/\/)[^\s/?#@]*@/gi, '$1')
    .replace(/(https?:\/\/[^\s?#]*)[?#]\S*/gi, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > max) throw new CategoryError(400, 'too_long', `A category ${what} is limited to ${max} characters.`);
  return text;
}

function checkName(categories, name, exceptId = null) {
  if (!name) throw new CategoryError(400, 'bad_category', 'Give the category a name.');
  const folded = name.toLowerCase();
  if (folded === UNSORTED) throw new CategoryError(400, 'name_taken', '"Unsorted" is built in.');
  const clash = categories.find((c) => c.id !== exceptId && c.name.toLowerCase() === folded);
  if (clash) throw new CategoryError(409, 'name_taken', `You already have a category called "${clash.name}".`);
}

function add(state, input, { idFactory = () => `c_${crypto.randomBytes(6).toString('hex')}` } = {}) {
  const body = input && typeof input === 'object' ? input : {};
  const categories = editable(state);
  if (categories.length >= MAX_CATEGORIES) throw new CategoryError(409, 'too_many', `You can have up to ${MAX_CATEGORIES} categories. Merge or remove one first.`);
  const name = cleanText(body.name, NAME_MAX, 'name');
  const description = cleanText(body.description, DESCRIPTION_MAX, 'description');
  checkName(categories, name);
  let id = idFactory();
  while (!ID.test(id) || findIn(categories, id) || id === UNSORTED) id = `c_${crypto.randomBytes(6).toString('hex')}`;
  const category = { id, name, description, hidden: false };
  categories.push(category);
  return { ...category };
}

// Rename, reword, hide or show. Fields left out stay as they are.
function edit(state, id, input) {
  const body = input && typeof input === 'object' ? input : {};
  const categories = editable(state);
  const category = findIn(categories, id);
  if (!category) throw new CategoryError(404, 'no_category', id === UNSORTED ? '"Unsorted" is built in and can\'t be changed.' : 'That category doesn\'t exist.');
  if (Object.hasOwn(body, 'name')) {
    const name = cleanText(body.name, NAME_MAX, 'name');
    checkName(categories, name, category.id);
    category.name = name;
  }
  if (Object.hasOwn(body, 'description')) category.description = cleanText(body.description, DESCRIPTION_MAX, 'description');
  if (Object.hasOwn(body, 'hidden')) {
    if (typeof body.hidden !== 'boolean') throw new CategoryError(400, 'bad_category', 'hidden is true or false.');
    category.hidden = body.hidden;
  }
  return { ...category };
}

// Moves every item (the Locker's too) and every rule from one category into another, then removes it. Merging
// into Unsorted is how a category is removed: its items are unsorted again, as if never sorted, and its rules go.
function merge(state, id, into) {
  const categories = editable(state);
  const from = findIn(categories, id);
  if (!from) throw new CategoryError(404, 'no_category', 'That category doesn\'t exist.');
  if (into === id || !(into === UNSORTED || findIn(categories, into))) throw new CategoryError(400, 'bad_target', 'Choose another category to move its items to.');
  let moved = 0;
  for (const item of state.items) {
    if (item.category !== id) continue;
    item.category = into;
    if (into === UNSORTED) item.categorySource = 'none';
    item.version = (item.version || 0) + 1;
    moved += 1;
  }
  const settings = settingsOf(state);
  if (Array.isArray(settings.siteRules)) {
    const rules = rulesOf(state);
    settings.siteRules = into === UNSORTED
      ? rules.filter((r) => r.category !== id)
      : rules.map((r) => (r.category === id ? { ...r, category: into } : r));
  }
  settings.categories = categories.filter((c) => c.id !== id);
  return { moved };
}

// The site a link comes from, as rules see it: the host, lower case, without www. or m.
function siteOf(item) {
  if (!item || item.kind !== 'link') return null;
  try {
    const host = new URL(item.canonicalUrl || item.url).hostname.toLowerCase().replace(/\.$/, '');
    const site = host.replace(/^(?:www\.)?(?:m\.)?/, '');
    // A bare name left over (a host of just "www.example") isn't a site; IPs (with dots or colons) are.
    return site && (site.includes('.') || site.includes(':')) ? site : null;
  } catch {
    return null;
  }
}

function isBroad(site) {
  if (!site) return true;
  if (BROAD_BARE_ONLY.has(site) || BROAD_SUBDOMAINS.has(site)) return true;
  for (const broad of BROAD) if (site === broad || site.endsWith(`.${broad}`)) return true;
  return false;
}

// Saved rules, skipping anything malformed, so a bad file can't stop a capture.
const rulesOf = (state) => (state.settings && Array.isArray(state.settings.siteRules) ? state.settings.siteRules : [])
  .filter((r) => Boolean(r) && typeof r === 'object' && typeof r.site === 'string' && typeof r.category === 'string');

// The category a learned rule gives this item, or null. Rules for hidden categories don't sort anything new.
function ruleFor(state, item) {
  const site = siteOf(item);
  if (!site || isBroad(site)) return null;
  const rule = rulesOf(state).find((r) => r.site === site);
  if (!rule) return null;
  const category = findIn(list(state), rule.category);
  return category && !category.hidden ? category.id : null;
}

// Precedence (docs/plan.md): you, then rules, then the model. A rule may sort anything you didn't.
const yours = (item) => item.categorySource === 'you';

// For a new or reshared item: the site's rule sorts it unless you sorted it yourself.
function applyRule(state, item) {
  if (yours(item)) return false;
  const category = ruleFor(state, item);
  if (!category) return false;
  item.category = category;
  item.categorySource = 'rule';
  return true;
}

// You put an item in a category. It always wins (categorySource 'you'). For a link from a site that isn't broad,
// the site's rule is learned (or forgotten, if you chose Unsorted), and the site's other active items that you
// didn't sort yourself (unsorted, or sorted by an older rule or the model) follow it. Returns how many moved.
function learnFrom(state, item, category, { now = Date.now() } = {}) {
  const site = siteOf(item);
  if (!site || isBroad(site)) return { site: null, alsoSorted: 0 };
  const settings = settingsOf(state);
  const rules = rulesOf(state).filter((r) => r.site !== site);
  if (category !== UNSORTED) rules.unshift({ site, category, learnedAt: new Date(now).toISOString() });
  settings.siteRules = rules.slice(0, MAX_RULES);
  let alsoSorted = 0;
  if (category !== UNSORTED && !findIn(list(state), category)?.hidden) {
    for (const other of state.items) {
      if (other === item || other.state === 'locker' || yours(other) || siteOf(other) !== site) continue;
      if (other.category === category && other.categorySource === 'rule') continue;
      // Already there (by the model): now held by the rule, but it didn't move, so it isn't counted.
      if (other.category !== category) alsoSorted += 1;
      other.category = category;
      other.categorySource = 'rule';
      other.version = (other.version || 0) + 1;
    }
  }
  return { site, alsoSorted };
}

module.exports = {
  UNSORTED, MAX_CATEGORIES, DEFAULTS, CategoryError,
  list, exists, add, edit, merge, siteOf, isBroad, ruleFor, applyRule, learnFrom,
};
