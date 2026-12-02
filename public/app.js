'use strict';

// MyStash, slice 1d: list the stash, add a link or note, and set up the Shortcut. Every write is JSON from this page
// (the household gate checks its origin). All text goes in with textContent: nothing from the stash is ever HTML.
(function () {
  const $ = (id) => document.getElementById(id);
  const PRIORITY = { today: 'Today', week: 'This week', someday: 'Someday' };

  // A random key, in secure contexts and plain-http development alike.
  function randomKey() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function banner(text, ok = false) {
    const el = $('banner');
    el.textContent = text;
    el.classList.toggle('ok', ok);
    el.hidden = !text;
  }

  async function api(method, path, body, headers = {}) {
    const init = { method, headers: { accept: 'application/json', ...headers }, credentials: 'same-origin' };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res;
    try { res = await fetch(path, init); } catch { throw new Error("MyStash can't be reached. Check you're on the home network."); }
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) {
      // The household gate answers with { error: code, message }, MyStash itself with { error: message, code }.
      const error = new Error((data && (data.message || data.error)) || `Something went wrong (${res.status}).`);
      error.code = data && data.code;
      throw error;
    }
    return data;
  }

  function ago(iso) {
    const s = (Date.now() - Date.parse(iso)) / 1000;
    if (!(s >= 0)) return '';
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    const d = Math.floor(s / 86400);
    if (d < 14) return d === 1 ? 'yesterday' : `${d} days ago`;
    return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d > 300 ? 'numeric' : undefined });
  }

  function site(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
  }

  function heading(item) {
    if (item.title) return item.title;
    if (item.kind === 'note') return item.sharedText || '(empty note)';
    if (item.sharedText) return item.sharedText;
    try { const u = new URL(item.url); return `${u.hostname.replace(/^www\./, '')}${u.pathname === '/' ? '' : u.pathname}`; } catch { return item.url || ''; }
  }

  function chip(text, cls) {
    const span = document.createElement('span');
    span.className = `chip${cls ? ` ${cls}` : ''}`;
    span.textContent = text;
    return span;
  }

  function row(item) {
    const li = document.createElement('li');
    li.className = 'item';
    const isLink = item.kind === 'link' && /^https?:\/\//i.test(item.url || '');
    const body = document.createElement(isLink ? 'a' : 'div');
    if (isLink) {
      body.href = item.url;
      body.target = '_blank';
      body.rel = 'noopener noreferrer';
    } else {
      body.className = 'note';
    }
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = heading(item);
    body.append(title);
    if (item.description && item.kind === 'link') {
      const desc = document.createElement('span');
      desc.className = 'desc';
      desc.textContent = item.description;
      body.append(desc);
    }
    const meta = document.createElement('span');
    meta.className = 'meta';
    // Always the real host: a site's own name is set by the page and could claim anything.
    const bits = [isLink ? site(item.url) : 'Note', ago(item.capturedAt)].filter(Boolean);
    meta.append(document.createTextNode(bits.join(' · ')));
    if (item.priority) meta.append(chip(PRIORITY[item.priority] || item.priority, 'prio'));
    if (item.category && item.category !== 'unsorted') meta.append(chip(item.category));
    if (item.reshares) meta.append(chip(`shared ${item.reshares + 1}×`));
    body.append(meta);
    li.append(body);
    return li;
  }

  // null until the stash has loaded: the token button does nothing before then.
  let hasToken = null;

  async function load() {
    try {
      const data = await api('GET', 'api/items');
      $('items').replaceChildren(...data.items.map(row));
      $('empty').hidden = data.items.length > 0;
      $('count').textContent = data.items.length ? `${data.items.length} stashed` : '';
      hasToken = Boolean(data.token);
      $('setupStatus').textContent = hasToken
        ? `Your Shortcut's token was made ${ago(data.token.issuedAt)}. Make a new one only if you lost it: the old one stops working.`
        : 'MyStash shows up in the share sheet through a Shortcut that knows your stash token.';
      $('tokenButton').textContent = hasToken ? 'Make a new token' : 'Set up the Shortcut';
      $('tokenButton').disabled = false;
    } catch (error) {
      banner(error.message);
    }
  }

  // The add sheet: a modal dialog. One key per sheet session, so retrying after a lost answer never adds twice.
  const sheet = $('addSheet');
  let addKey = null;
  const sheetError = (text) => { $('addError').textContent = text; $('addError').hidden = !text; };
  $('addOpen').addEventListener('click', () => {
    addKey = `page-${randomKey()}`;
    sheetError('');
    sheet.showModal();
    $('addText').focus();
  });
  function closeSheet() {
    sheet.close();
    $('addForm').reset();
    addKey = null;
    $('addOpen').focus();
  }
  $('addCancel').addEventListener('click', closeSheet);
  sheet.addEventListener('cancel', (e) => { e.preventDefault(); closeSheet(); });
  sheet.addEventListener('click', (e) => { if (e.target === sheet) closeSheet(); });
  // A changed text is a different capture: it gets a new key.
  $('addText').addEventListener('input', () => { addKey = `page-${randomKey()}`; });
  $('addForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('addText').value.trim();
    if (!text) return;
    const chosen = document.querySelector('input[name="priority"]:checked');
    const priority = chosen ? chosen.value : '';
    const submit = $('addSubmit');
    submit.disabled = true;
    sheetError('');
    try {
      const looksLikeUrl = /^https?:\/\/\S+$/i.test(text);
      const result = await api('POST', 'api/items', looksLikeUrl ? { url: text, priority } : { text, priority }, { 'idempotency-key': addKey });
      closeSheet();
      banner(result.outcome === 'added' ? 'Stashed.' : result.outcome === 'restored' ? 'Back in your stash.' : 'You stashed this again.', true);
      await load();
    } catch (error) {
      sheetError(error.message);
    } finally {
      submit.disabled = false;
    }
  });

  // The Shortcut's token: shown once. Replacing a working one takes a second tap, and the server also refuses a
  // replacement it wasn't explicitly asked for.
  let confirmArmed = false;
  $('tokenButton').addEventListener('click', async () => {
    if (hasToken === null) return;
    if (hasToken && !confirmArmed) {
      confirmArmed = true;
      $('tokenButton').textContent = 'Tap again to replace it';
      setTimeout(() => { if (confirmArmed) { confirmArmed = false; $('tokenButton').textContent = 'Make a new token'; } }, 5000);
      return;
    }
    const replace = hasToken;
    confirmArmed = false;
    $('tokenButton').disabled = true;
    try {
      const { token, intakeUrl } = await api('POST', 'api/token', replace ? { replace: true } : {});
      $('intakeUrl').value = new URL(intakeUrl, location.href).href;
      $('makeCommand').value = `node scripts/make-shortcut.js --url '${$('intakeUrl').value.replace(/'/g, '')}'`;
      $('tokenValue').value = token;
      $('tokenBox').hidden = false;
      hasToken = true;
      $('tokenButton').textContent = 'Make a new token';
      banner('');
      $('tokenWarn').focus();
    } catch (error) {
      banner(error.code === 'token_exists' ? 'You already have a token. Tap "Make a new token" twice to replace it.' : error.message);
      if (error.code === 'token_exists') { hasToken = true; $('tokenButton').textContent = 'Make a new token'; }
    } finally {
      $('tokenButton').disabled = false;
    }
  });
  document.querySelectorAll('[data-copy]').forEach((button) => {
    button.addEventListener('click', async () => {
      const input = $(button.dataset.copy);
      try { await navigator.clipboard.writeText(input.value); button.textContent = 'Copied'; } catch { input.select(); }
      setTimeout(() => { button.textContent = 'Copy'; }, 1500);
    });
  });

  load();
})();
