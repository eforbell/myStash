'use strict';

// MyStash: the Heat list, item actions, adding, and the Shortcut setup. Every write is JSON from this page
// (the household gate checks its origin). All text goes in with textContent: nothing from the stash is ever HTML.
(function () {
  const $ = (id) => document.getElementById(id);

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

  const BANDS = [
    { id: 'hot', name: 'Hot', open: true },
    { id: 'warm', name: 'Warm', open: true },
    { id: 'cool', name: 'Cooling', open: false },
    { id: 'adrift', name: 'Adrift', open: false },
  ];
  const bandOpen = Object.fromEntries(BANDS.map((b) => [b.id, b.open]));
  bandOpen.new = true;
  const BAND_NAME = Object.fromEntries(BANDS.map((b) => [b.id, b.name]));
  // The four answers to "when?", in the words the Shortcut's menu uses. No rush is no priority, chosen on purpose.
  const WHEN = [['today', 'Today'], ['week', 'This week'], ['someday', 'Someday'], ['', 'No rush']];
  // Items whose "when" is being saved. Kept across renders, so a refresh can't let a second choice race the first.
  const pendingWhen = new Set();
  let current = { items: [], locker: [], categories: [] };
  // The category filter: null for everything, else a category id ('unsorted' included).
  let filter = null;
  const categoryName = (id) => (current.categories || []).find((c) => c.id === id)?.name || 'Unsorted';
  let flashId = null;

  const isLink = (item) => item.kind === 'link' && /^https?:\/\//i.test(item.url || '');
  const why = (item) => String(item.reason || '').split(' — ').slice(1).join(' — ');

  // One row: heat stripe, title, a line of description, then site · reason and chips. Swipe left for Done or
  // Overboard, right to pin; ⋯ opens every action. Tapping opens the link (or the sheet, for a note).
  function row(item, next = null) {
    const wrap = document.createElement('li');
    wrap.className = 'rowwrap';
    const pinback = document.createElement('div');
    pinback.className = 'pinback';
    pinback.setAttribute('aria-hidden', 'true');
    pinback.textContent = item.pinned ? 'Unpin' : 'Pin';
    const tray = document.createElement('div');
    tray.className = 'tray';
    const done = document.createElement('button');
    done.type = 'button'; done.className = 't-done'; done.textContent = 'Done'; done.tabIndex = -1;
    const over = document.createElement('button');
    over.type = 'button'; over.className = 't-over'; over.textContent = 'Overboard'; over.tabIndex = -1;
    tray.append(done, over);

    const rowEl = document.createElement('div');
    rowEl.className = `row b-${item.band}${item.id === flashId ? ' flash' : ''}`;
    const stripe = document.createElement('span');
    stripe.className = 'stripe';
    const main = document.createElement(isLink(item) ? 'a' : 'div');
    main.className = 'row-main';
    if (isLink(item)) { main.href = item.url; main.target = '_blank'; main.rel = 'noopener noreferrer'; main.draggable = false; }
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = heading(item);
    main.append(title);
    if (item.description && item.kind === 'link') {
      const desc = document.createElement('span');
      desc.className = 'desc';
      desc.textContent = item.description;
      main.append(desc);
    }
    const meta = document.createElement('span');
    meta.className = 'meta';
    // Always the real host: a site's own name is set by the page and could claim anything.
    const where = isLink(item) ? site(item.url) : 'Note';
    const reason = document.createElement('span');
    reason.className = 'reason';
    // Until you say when, the heat's "no rush" would put words in your mouth: say when it came instead.
    reason.textContent = `${where} · ${item.whenChosen ? why(item) : `stashed ${ago(item.capturedAt)}`}`;
    meta.append(reason);
    if (item.category && item.category !== 'unsorted') meta.append(chip(categoryName(item.category), 'cat'));
    if (item.pinned) meta.append(chip('pinned', 'pin'));
    if (item.reshares) meta.append(chip(`shared ${item.reshares + 1}×`));
    main.append(meta);
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'more';
    more.textContent = '⋯';
    more.setAttribute('aria-label', `More for ${heading(item)}`);
    more.dataset.id = item.id;
    rowEl.append(stripe, main, more);
    // Not sorted yet: one tap says when, and the item moves to its heat band.
    if (!item.whenChosen) {
      rowEl.classList.add('unsorted');
      const bar = document.createElement('div');
      bar.className = 'when';
      bar.setAttribute('role', 'group');
      bar.setAttribute('aria-label', `When for ${heading(item)}`);
      if (pendingWhen.has(item.id)) bar.setAttribute('aria-busy', 'true');
      for (const [value, label] of WHEN) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.addEventListener('click', () => { if (!pendingWhen.has(item.id)) chooseWhen(item, value, next); });
        bar.append(b);
      }
      rowEl.append(bar);
    }
    wrap.append(pinback, tray, rowEl);

    more.addEventListener('click', () => openItem(item));
    if (!isLink(item)) main.addEventListener('click', () => openItem(item));
    done.addEventListener('click', () => jettison(item, 'done'));
    over.addEventListener('click', () => jettison(item, 'overboard'));
    swipe(rowEl, main, item);
    return wrap;
  }

  // Swipe gestures (touch or pen; a mouse uses ⋯). A tap stays a tap.
  function swipe(rowEl, main, item) {
    let x0 = 0; let y0 = 0; let dx = 0; let dragging = false; let down = false; let open = false;
    const set = (px) => { rowEl.style.transform = px ? `translateX(${px}px)` : ''; };
    rowEl.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' || e.target.closest('button')) return;
      down = true; dragging = false; x0 = e.clientX; y0 = e.clientY; dx = 0;
    });
    rowEl.addEventListener('pointermove', (e) => {
      if (!down) return;
      const mx = e.clientX - x0; const my = e.clientY - y0;
      if (!dragging && Math.abs(mx) > 10 && Math.abs(mx) > Math.abs(my)) { dragging = true; rowEl.classList.add('dragging'); try { rowEl.setPointerCapture(e.pointerId); } catch { /* fine */ } }
      if (dragging) { dx = mx; set(Math.max(-178, Math.min(110, (open ? -168 : 0) + dx))); }
    });
    const end = () => {
      if (!down) return;
      down = false;
      rowEl.classList.remove('dragging');
      if (!dragging) return;
      const pos = (open ? -168 : 0) + dx;
      if (pos < -70) { open = true; set(-168); } else { open = false; set(0); if (pos > 80) pinToggle(item); }
      rowEl.parentElement.classList.toggle('swiped', open);
      setTimeout(() => { dragging = false; }, 0);
    };
    rowEl.addEventListener('pointerup', end);
    // Tabbing into the when buttons of a swiped-open row closes it, so focus never sits on a clipped button.
    rowEl.addEventListener('focusin', (e) => {
      if (open && e.target.closest('.when')) { open = false; set(0); rowEl.parentElement.classList.remove('swiped'); }
    });
    rowEl.addEventListener('pointercancel', () => { down = false; dragging = false; open = false; rowEl.classList.remove('dragging'); set(0); });
    // A drag must not also follow the link (or open a note's sheet); a tap on an open row only closes it.
    main.addEventListener('click', (e) => {
      if (dragging) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (open) { e.preventDefault(); e.stopImmediatePropagation(); open = false; set(0); rowEl.parentElement.classList.remove('swiped'); }
    }, true);
  }

  // After a re-render, keyboard focus goes back to the item's ⋯, or to the next row's if it left the list.
  let focusAfter = null;
  function restoreFocus(order) {
    if (!focusAfter) return;
    const want = focusAfter;
    focusAfter = null;
    const ids = order.map((i) => i.id);
    let target = document.querySelector(`.more[data-id="${CSS.escape(want.id)}"]`);
    if (!target && want.index >= 0) {
      const next = ids[Math.min(want.index, ids.length - 1)];
      if (next) target = document.querySelector(`.more[data-id="${CSS.escape(next)}"]`);
    }
    if (target) target.focus();
  }

  // Category chips over the list: All, then each category that has items (Unsorted last). Tapping one filters
  // the list; tapping it again, or All, shows everything.
  function renderFilters(all) {
    const counts = new Map();
    for (const item of all) counts.set(item.category || 'unsorted', (counts.get(item.category || 'unsorted') || 0) + 1);
    if (filter && !counts.has(filter)) filter = null;
    const bar = $('filters');
    const choices = [...(current.categories || []).filter((c) => counts.has(c.id)).map((c) => [c.id, c.name]),
      ...(counts.has('unsorted') ? [['unsorted', 'Unsorted']] : [])];
    bar.hidden = choices.length === 0 || (choices.length === 1 && choices[0][0] === 'unsorted');
    const button = (id, label, count) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'filter';
      b.dataset.filter = id || '';
      b.setAttribute('aria-pressed', String(filter === id));
      b.textContent = count === undefined ? label : `${label} · ${count}`;
      b.addEventListener('click', () => {
        filter = filter === id || id === null ? null : id;
        render();
        const again = document.querySelector(`.filter[data-filter="${CSS.escape(id || '')}"]`);
        if (again) again.focus();
      });
      return b;
    };
    bar.replaceChildren(button(null, 'All'), ...choices.map(([id, label]) => button(id, label, counts.get(id))));
    bar.firstChild.setAttribute('aria-pressed', String(filter === null));
  }

  function render() {
    const { locker, month } = current;
    // Something you just added, restored or sorted is never hidden by the filter.
    if (filter && flashId && current.items.some((i) => i.id === flashId && (i.category || 'unsorted') !== filter)) filter = null;
    renderFilters(current.items);
    const items = filter ? current.items.filter((i) => (i.category || 'unsorted') === filter) : current.items;
    renderCategories();
    // A new or restored item's band opens, so it isn't hidden in a collapsed one.
    const shown = flashId && items.find((i) => i.id === flashId);
    if (shown) bandOpen[shown.whenChosen ? shown.band : 'new'] = true;
    const host = $('bands');
    host.replaceChildren();
    // Items you haven't said "when" for come first, newest first, until you sort them.
    const toSort = items.filter((i) => !i.whenChosen).sort((a, b) => (a.capturedAt < b.capturedAt ? 1 : -1));
    const groups = [];
    if (toSort.length) groups.push({ id: 'new', name: 'To sort', list: toSort });
    for (const band of BANDS) groups.push({ id: band.id, name: band.name, list: items.filter((i) => i.whenChosen && i.band === band.id) });
    for (const band of groups) {
      const inBand = band.list;
      if (!inBand.length) continue;
      const details = document.createElement('details');
      details.className = `band b-${band.id}`;
      details.open = bandOpen[band.id];
      details.addEventListener('toggle', () => { bandOpen[band.id] = details.open; });
      const summary = document.createElement('summary');
      const dot = document.createElement('span');
      dot.className = 'bdot';
      const name = document.createElement('span');
      name.textContent = band.name;
      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = `· ${inBand.length}`;
      const chev = document.createElement('span');
      chev.className = 'chev';
      chev.setAttribute('aria-hidden', 'true');
      chev.textContent = '›';
      summary.append(dot, name, count, chev);
      const list = document.createElement('ul');
      list.setAttribute('role', 'list');
      list.append(...inBand.map((item, i) => row(item, band.id === 'new' ? (inBand[i + 1] || inBand[i - 1] || null) : null)));
      if (band.id === 'new') {
        const note = document.createElement('p');
        note.className = 'band-note';
        note.textContent = 'Say when for each one. It then moves to its heat band.';
        details.append(summary, note, list);
      } else details.append(summary, list);
      host.append(details);
    }
    $('empty').hidden = items.length > 0;
    $('hint').hidden = items.length === 0;
    $('month').textContent = month && (month.added || month.done || month.overboard)
      ? `This month: ${month.done} done · ${month.overboard} overboard · ${month.added} new` : '';
    $('lockerBox').hidden = !locker.length;
    $('lockerTitle').textContent = `Locker · ${current.lockerTotal ?? locker.length}`;
    $('locker').replaceChildren(...locker.map((item) => {
      const li = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = `${item.how === 'done' ? '✓' : '⚓'} ${heading(item)}`;
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'link';
      back.textContent = 'Restore';
      back.addEventListener('click', () => act(item, 'restore', {}, 'Back in your stash.'));
      li.append(label, back);
      return li;
    }));
    flashId = null;
    restoreFocus(items);
  }

  // Item actions.
  let toastTimer = null;
  function toast(text, undo) {
    $('toastText').textContent = text;
    $('toastUndo').hidden = !undo;
    $('toastUndo').onclick = undo ? () => { $('toast').hidden = true; undo(); } : null;
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
  }
  async function act(item, action, body, done) {
    const order = current.items.map((i) => i.id);
    const sheetOpen = $('itemSheet').open;
    try {
      const { item: changed } = await api('POST', `api/items/${encodeURIComponent(item.id)}/${action}`, body);
      flashId = action === 'restore' ? changed.id : null;
      if (document.activeElement && document.activeElement !== document.body) focusAfter = { id: item.id, index: order.indexOf(item.id) };
      if (done) toast(done);
      await load();
      return changed;
    } catch (error) {
      // Behind an open sheet the toast can't be seen: the error goes in the sheet.
      if (sheetOpen && $('itemSheet').open) { $('itemError').textContent = error.message; $('itemError').hidden = false; } else toast(error.message);
      return null;
    }
  }
  async function jettison(item, how) {
    if ($('itemSheet').open) $('itemSheet').close();
    const changed = await act(item, 'jettison', { how });
    if (changed) toast(how === 'done' ? 'Done. In the Locker for 30 days.' : 'Overboard. In the Locker for 30 days.', () => act(item, 'restore', {}, 'Back in your stash.'));
  }
  async function pinToggle(item) {
    await act(item, 'pin', { pinned: !item.pinned }, item.pinned ? 'Unpinned.' : 'Pinned: it stays warm.');
  }
  // Sorting from To sort: keyboard focus goes on to the next item still to sort, and the toast says where it went.
  // The item's band opens and the row flashes, so you see where it went.
  // The saved item is shown at once from the POST's answer (so a failed refresh can't leave it stuck), then the
  // list is refreshed; load() drops any answer a newer refresh has overtaken.
  async function chooseWhen(item, value, next) {
    const keyboard = document.activeElement && document.activeElement !== document.body;
    const indexOf = (id) => current.items.findIndex((i) => i.id === id);
    pendingWhen.add(item.id); // one choice per item at a time: a double tap, or a tap after a refresh, waits
    let changed;
    try {
      ({ item: changed } = await api('POST', `api/items/${encodeURIComponent(item.id)}/priority`, { priority: value || null }));
    } catch (error) {
      pendingWhen.delete(item.id);
      toast(error.message);
      if (document.activeElement === document.body) {
        const back = document.querySelector(`.more[data-id="${CSS.escape(item.id)}"]`);
        if (back) back.focus();
      }
      return;
    }
    pendingWhen.delete(item.id);
    const said = (WHEN.find(([v]) => v === value) || [])[1];
    toast(`${said}: now in ${BAND_NAME[changed.band] || 'your stash'}.`);
    bandOpen[changed.band] = true;
    if (keyboard) focusAfter = next ? { id: next.id, index: indexOf(next.id) } : { id: item.id, index: indexOf(item.id) };
    current = { ...current, items: current.items.map((i) => (i.id === changed.id ? changed : i)) };
    flashId = changed.id;
    render();
    flashId = changed.id;
    await load();
  }

  // The item sheet: every action, plus priority.
  let sheetItem = null;
  function openItem(item) {
    sheetItem = item;
    const sheet = $('itemSheet');
    sheet.className = `sheet b-${item.band}`;
    $('itemTitle').textContent = heading(item);
    $('itemReason').textContent = item.whenChosen ? item.reason || '' : `To sort — stashed ${ago(item.capturedAt)}`;
    $('itemOpen').hidden = !isLink(item);
    if (isLink(item)) $('itemOpen').href = item.url;
    $('itemPin').textContent = item.pinned ? 'Unpin' : 'Pin';
    $('itemPin').setAttribute('aria-pressed', String(Boolean(item.pinned)));
    for (const radio of document.querySelectorAll('input[name="itemPrio"]')) radio.checked = item.whenChosen && radio.value === (item.priority || '');
    $('itemError').hidden = true;
    sheetCategories(item);
    focusAfter = { id: item.id, index: current.items.findIndex((i) => i.id === item.id) };
    sheet.showModal();
  }
  // The sheet's category choices: the ones not hidden, the item's own (even if hidden), and Unsorted.
  function sheetCategories(item) {
    const own = item.category || 'unsorted';
    const offered = (current.categories || []).filter((c) => !c.hidden || c.id === own).map((c) => [c.id, c.name]);
    $('itemCats').replaceChildren(...[...offered, ['unsorted', 'Unsorted']].map(([id, name]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = name;
      // Yours is pressed; one a rule or the model chose is marked, and tapping it makes it yours.
      b.setAttribute('aria-pressed', String(id === own && item.categorySource === 'you'));
      if (id === own && item.categorySource !== 'you' && id !== 'unsorted') b.classList.add('auto');
      b.addEventListener('click', () => chooseCategory(item, id));
      return b;
    }));
  }
  // Sorting by hand. The toast says what MyStash learned from it.
  let sorting = false;   // one sort at a time: a double tap sends one request
  async function chooseCategory(item, id) {
    if (sorting) return;
    if (id === (item.category || 'unsorted') && item.categorySource === 'you') { $('itemSheet').close(); return; }
    sorting = true;
    try {
      const { item: changed, site, alsoSorted } = await api('POST', `api/items/${encodeURIComponent(item.id)}/category`, { category: id });
      // Only this item's sheet: one opened for another item meanwhile stays open.
      if (sheetItem === item) $('itemSheet').close();
      // Shown at once from the answer, so a failed refresh can't leave the old category on screen.
      current = { ...current, items: current.items.map((i) => (i.id === changed.id ? changed : i)) };
      flashId = item.id;
      render();
      flashId = item.id;
      if (id === 'unsorted') toast(site ? `Back in Unsorted. ${site} won't be sorted for you.` : 'Back in Unsorted.');
      else if (alsoSorted) toast(`Sorted into ${categoryName(id)}, with ${alsoSorted} more from ${site}.`);
      else if (site) toast(`Sorted into ${categoryName(id)}. ${site} goes there from now on.`);
      else toast(`Sorted into ${categoryName(id)}.`);
      await load();
      // The sheet's close event (dispatched later) already refocused the old ⋯, which the reload replaced.
      if (document.activeElement === document.body) {
        const again = document.querySelector(`.more[data-id="${CSS.escape(item.id)}"]`);
        if (again) again.focus();
      }
    } catch (error) {
      $('itemError').textContent = error.message;
      $('itemError').hidden = false;
    } finally {
      sorting = false;
    }
  }

  // The Categories box: the list (with how many items each has), Add, and a sheet to edit one.
  function renderCategories() {
    const counts = new Map();
    for (const item of current.items) counts.set(item.category, (counts.get(item.category) || 0) + 1);
    const cats = current.categories || [];
    $('catsTitle').textContent = `Categories · ${cats.length}`;
    $('catList').replaceChildren(...cats.map((c) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'catrow';
      b.dataset.id = c.id;
      const name = document.createElement('span');
      name.className = 'catname';
      name.textContent = c.name;
      const info = document.createElement('span');
      info.className = 'catinfo';
      info.textContent = [counts.get(c.id) ? `${counts.get(c.id)}` : '', c.hidden ? 'hidden' : ''].filter(Boolean).join(' · ');
      b.append(name, info);
      b.addEventListener('click', () => openCategory(c));
      li.append(b);
      return li;
    }));
    $('catAdd').disabled = cats.length >= 30;
  }
  let editing = null;   // the category being edited, or null when adding
  let catBusy = false;  // a save or merge is on its way: the sheet stays open and its buttons wait
  let mergeArmed = false;
  let mergeTimer = null;
  // Merging takes a second tap within 4 s, on the same category; anything else disarms it.
  function disarm() {
    clearTimeout(mergeTimer);
    mergeArmed = false;
    $('catMerge').textContent = 'Merge and remove';
  }
  function setCatBusy(busy) {
    catBusy = busy;
    for (const id of ['catSave', 'catMerge', 'catCancel']) $(id).disabled = busy;
  }
  // After the list re-renders, focus goes back to the category's row (or to Add if it's gone).
  function focusCategory(id) {
    const row = id && document.querySelector(`.catrow[data-id="${CSS.escape(id)}"]`);
    (row || $('catAdd')).focus();
  }
  function openCategory(category) {
    disarm();
    editing = category;
    $('catTitle').textContent = category ? 'Edit category' : 'New category';
    $('catName').value = category ? category.name : '';
    $('catDesc').value = category ? category.description : '';
    $('catHidden').checked = Boolean(category && category.hidden);
    $('catHiddenRow').hidden = !category;
    $('catMergeBox').hidden = !category;
    $('catError').hidden = true;
    if (category) {
      const into = $('catInto');
      into.replaceChildren(...(current.categories || []).filter((c) => c.id !== category.id).map((c) => new Option(c.name, c.id)),
        new Option('Nowhere: remove it (its items go back to Unsorted)', 'unsorted'));
      const n = current.items.filter((i) => i.category === category.id).length;
      $('catMergeNote').textContent = n ? `Its ${n} item${n === 1 ? '' : 's'} (and any in the Locker) move there, then this category is removed.` : 'This category is removed.';
    }
    $('catSheet').showModal();
    $('catName').focus();
  }
  const catError = (text) => { $('catError').textContent = text; $('catError').hidden = !text; };
  $('catAdd').addEventListener('click', () => openCategory(null));
  $('catCancel').addEventListener('click', () => { if (!catBusy) $('catSheet').close(); });
  $('catSheet').addEventListener('click', (e) => { if (e.target === $('catSheet') && !catBusy) $('catSheet').close(); });
  $('catSheet').addEventListener('cancel', (e) => { if (catBusy) e.preventDefault(); });
  $('catSheet').addEventListener('close', disarm);
  $('catInto').addEventListener('change', disarm);
  $('catForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (catBusy) return;
    const target = editing;   // fixed for this request, whatever the sheet does meanwhile
    const body = { name: $('catName').value, description: $('catDesc').value };
    if (target) body.hidden = $('catHidden').checked;
    disarm();
    setCatBusy(true);
    try {
      const { category, categories: list } = target
        ? await api('POST', `api/categories/${encodeURIComponent(target.id)}/edit`, body)
        : await api('POST', 'api/categories', body);
      setCatBusy(false);
      $('catSheet').close();
      current = { ...current, categories: list };
      render();
      toast(target ? 'Saved.' : `Added ${category.name}.`);
      await load();
      focusCategory(category.id);
    } catch (error) {
      catError(error.message);
    } finally {
      setCatBusy(false);
    }
  });
  $('catMerge').addEventListener('click', async () => {
    if (!editing || catBusy) return;
    if (!mergeArmed) {
      mergeArmed = true;
      $('catMerge').textContent = 'Tap again to merge';
      clearTimeout(mergeTimer);
      mergeTimer = setTimeout(disarm, 4000);
      return;
    }
    const target = editing;
    const into = $('catInto').value;
    disarm();
    setCatBusy(true);
    try {
      const { moved, categories: list } = await api('POST', `api/categories/${encodeURIComponent(target.id)}/merge`, { into });
      setCatBusy(false);
      $('catSheet').close();
      current = { ...current, categories: list, items: current.items.map((i) => (i.category === target.id ? { ...i, category: into } : i)) };
      render();
      toast(into === 'unsorted' ? `Removed ${target.name}.${moved ? ` ${moved} back in Unsorted.` : ''}` : `Merged into ${categoryName(into)}: ${moved} moved.`);
      await load();
      focusCategory(into === 'unsorted' ? null : into);
    } catch (error) {
      catError(error.message);
    } finally {
      setCatBusy(false);
    }
  });
  $('itemClose').addEventListener('click', () => $('itemSheet').close());
  $('itemSheet').addEventListener('close', () => { if (focusAfter) restoreFocus(current.items); });
  $('itemSheet').addEventListener('click', (e) => { if (e.target === $('itemSheet')) $('itemSheet').close(); });
  $('itemDone').addEventListener('click', () => jettison(sheetItem, 'done'));
  $('itemOver').addEventListener('click', () => jettison(sheetItem, 'overboard'));
  $('itemPin').addEventListener('click', async () => { $('itemSheet').close(); await pinToggle(sheetItem); });
  // A priority is saved on a click or Enter, never on arrow keys alone (moving through the choices saves nothing).
  async function choosePriority(radio) {
    const previous = sheetItem.priority || '';
    if (sheetItem.whenChosen && radio.value === previous) { $('itemSheet').close(); return; }
    const changed = await act(sheetItem, 'priority', { priority: radio.value || null }, 'Priority set.');
    if (changed) $('itemSheet').close();
    else for (const r of document.querySelectorAll('input[name="itemPrio"]')) r.checked = sheetItem.whenChosen && r.value === previous;
  }
  // Arrow keys move the checked radio (and fire change): that is browsing, not choosing. A tap, a click, Space or
  // Enter chooses.
  let arrowing = false;
  for (const radio of document.querySelectorAll('input[name="itemPrio"]')) {
    radio.addEventListener('keydown', (e) => {
      if (e.key.startsWith('Arrow')) arrowing = true;
      if (e.key === 'Enter') { e.preventDefault(); radio.checked = true; choosePriority(radio); }
    });
    radio.addEventListener('keyup', (e) => { if (e.key.startsWith('Arrow')) setTimeout(() => { arrowing = false; }, 0); });
    radio.addEventListener('change', () => { if (!arrowing) choosePriority(radio); });
  }

  // null until the stash has loaded: the token button does nothing before then.
  let hasToken = null;
  let setupDecided = false;

  let loadSeq = 0;
  async function load() {
    const seq = ++loadSeq;
    try {
      const data = await api('GET', 'api/items');
      if (seq !== loadSeq) return; // a newer refresh started since: this answer may be older than a save
      current = data;
      render();
      hasToken = Boolean(data.token);
      // Open on the first load only when there is no Shortcut yet; after that it stays as the member left it.
      if (!setupDecided) { $('setupBox').open = !hasToken; setupDecided = true; }
      $('setupStatus').textContent = hasToken
        ? `Your Shortcut's token was made ${ago(data.token.issuedAt)}. Make a new one only if you lost it: the old one stops working.`
        : 'MyStash shows up in the share sheet through a Shortcut that knows your stash token.';
      $('tokenButton').textContent = hasToken ? 'Make a new token' : 'Set up the Shortcut';
      $('tokenButton').disabled = false;
    } catch (error) {
      if (seq === loadSeq) banner(error.message);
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
      flashId = result.itemId || null;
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
