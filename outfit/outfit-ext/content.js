(() => {
  try { chrome.runtime.sendMessage('page-visit').catch(() => {}); } catch (e) {} // update check
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const base = location.pathname;
  const hit = url => fetch(url, { credentials: 'same-origin' });

  // current and last page from the site's pager ("First Previous 1 Next Last"; the old "Page 1 of 4" text still works)
  const pagerInfo = pager => {
    if (!pager) return { n: 1, last: 1 };
    const old = (pager.textContent || '').match(/Page\s+(\d+)\s+of\s+(\d+)/i);
    if (old) return { n: +old[1], last: +old[2] };
    const n = parseInt(pager.querySelector('span')?.textContent, 10) || 1;
    let last = n;
    pager.querySelectorAll('a[href]').forEach(a => {
      try { last = Math.max(last, +new URL(a.getAttribute('href'), location.href).searchParams.get('p') || 0); } catch (e) {}
    });
    return { n, last };
  };

  // the avatar img disappears while the site is redrawing it, so never depend on it
  const findAvatar = () =>
    document.getElementById('ctl00_cphRoblox_AvatarImage') || document.querySelector('.CharacterViewer img[src*="Avatar"]');
  const getUid = () =>
    (document.querySelector('a[href*="Friends.aspx?UserID="]')?.href.match(/UserID=(\d+)/) || [])[1] ||
    (findAvatar()?.src.match(/userId=(\d+)/) || [])[1] ||
    'me';

  const store = {
    get: async () => { const k = 'outfits_' + getUid(); return (await chrome.storage.local.get(k))[k] || []; },
    set: list => chrome.storage.local.set({ ['outfits_' + getUid()]: list }),
  };

  // ---- reading the page ----

  const readWorn = (doc = document) =>
    [...doc.querySelectorAll('.Accoutrements .Asset')]
      .map(el => {
        const href = el.querySelector('a[href*="remove="]')?.getAttribute('href') || '';
        const m = href.match(/remove=(\d+)/);
        return m && { id: m[1], name: el.querySelector('.AssetName')?.textContent.trim() || m[1] };
      })
      .filter(Boolean);

  // fetched pages aren't attached, so there's no computed style: read the inline colour instead
  const readColors = (doc = document) =>
    Object.fromEntries(
      [...doc.querySelectorAll('.ColorChooserFrame a[title]')].map(a => [
        a.title,
        doc === document ? getComputedStyle(a).backgroundColor : norm(a.style.backgroundColor),
      ])
    );

  async function grabImage() {
    const avatar = findAvatar();
    if (!avatar) throw new Error('avatar is still redrawing, try again in a sec');
    const res = await fetch(avatar.src, { credentials: 'same-origin', cache: 'reload' });
    if (!res.ok) throw new Error('avatar fetch ' + res.status);
    const blob = await res.blob();
    return new Promise((ok, no) => {
      const r = new FileReader();
      r.onload = () => ok(r.result);
      r.onerror = no;
      r.readAsDataURL(blob);
    });
  }

  // ---- changing the character ----

  const norm = c => {
    const d = document.createElement('div');
    d.style.backgroundColor = c;
    return d.style.backgroundColor;
  };

  // best effort: opens the picker for a body part and follows the swatch with the matching colour
  async function setColor(part, rgb) {
    const res = await hit(`${base}?c=Hats&p=1&pick=${part}`);
    if (!res.ok) return false;
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    const want = norm(rgb);
    const swatch = [...doc.querySelectorAll('a[href]')].find(
      a => !a.closest('.ColorChooserFrame') && a.style.backgroundColor && norm(a.style.backgroundColor) === want
    );
    const href = swatch && swatch.getAttribute('href');
    if (!href || href.startsWith('javascript:')) return false;
    return (await hit(new URL(href, location.href))).ok;
  }

  // ---- which items are still available (in the wardrobe or currently worn) ----

  const categories = () => {
    const seen = new Set();
    return [...document.querySelectorAll('.AttireChooser .AttireCategory a[href*="c="]')]
      .map(a => { try { return new URL(a.href, location.href).searchParams.get('c'); } catch (e) { return null; } })
      .filter(c => c && !seen.has(c) && seen.add(c));
  };

  // null means the request failed, so we never mistake a network error for a removed item
  async function pageIds(c, p) {
    try {
      const res = await hit(`${base}?${new URLSearchParams({ c, p })}`);
      if (!res.ok) return null;
      const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
      const ids = [...doc.querySelectorAll('.AttireChooser > .AttireOptions .Asset a[href]')]
        .map(a => (a.getAttribute('href').match(/(?:wear|remove)=(\d+)/) || [])[1])
        .filter(Boolean);
      return { ids, pages: Math.min(pagerInfo(doc.querySelector('.AttireChooser > .FooterPager')).last, 200) };
    } catch (e) {
      return null;
    }
  }

  let wardrobe = null; // { at, ids, complete }
  async function loadWardrobe(onProgress, force) {
    if (!force && wardrobe && Date.now() - wardrobe.at < 60000) return wardrobe;
    const queue = categories();
    const total = queue.length;
    const ids = new Set();
    let complete = total > 0;
    let done = 0;

    async function worker() {
      while (queue.length) {
        const c = queue.shift();
        const first = await pageIds(c, 1);
        if (!first) { complete = false; continue; }
        first.ids.forEach(id => ids.add(id));
        for (let p = 2; p <= first.pages; p++) {
          const r = await pageIds(c, p);
          if (!r) { complete = false; break; }
          r.ids.forEach(id => ids.add(id));
        }
        onProgress(`checking items… ${++done}/${total}`);
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker));

    readWorn().forEach(i => ids.add(i.id));
    return (wardrobe = { at: Date.now(), ids, complete });
  }

  // the wardrobe crawl can miss things you do own, so anything it didn't list is double checked on its own item page
  async function confirmOwned(items, w) {
    if (!w.complete) return;
    w.checked = w.checked || new Set();
    const todo = items.filter(i => !w.ids.has(i.id) && !w.checked.has(i.id));
    for (let n = 0; n < todo.length; n += 4) {
      await Promise.all(todo.slice(n, n + 4).map(async i => {
        w.checked.add(i.id);
        if ((await itemInfo(i.id)).owned) w.ids.add(i.id);
      }));
    }
  }

  const goneFrom = (o, w) => (w.complete ? o.items.filter(i => !w.ids.has(i.id)) : []);

  const parseHtml = t => new DOMParser().parseFromString(t, 'text/html');

  // what the character is wearing right now, read from the server (the open page goes stale as soon as we change anything)
  async function fetchState() {
    const res = await hit(`${base}?c=Hats&p=1`);
    if (!res.ok) throw new Error(`couldn't read your character (${res.status})`);
    const doc = parseHtml(await res.text());
    return { items: readWorn(doc), colors: readColors(doc) };
  }

  // puts the outfit on (items, colours, redraw) without touching the page; returns what didn't work out
  async function applyOutfit(o, setMsg, w) {
    await confirmOwned(o.items, w);
    const gone = goneFrom(o, w);
    const goneIds = new Set(gone.map(i => i.id));

    const cur = await fetchState();
    const have = cur.items.map(i => i.id);
    const want = o.items.map(i => i.id).filter(id => !goneIds.has(id));

    for (const id of have.filter(id => !want.includes(id))) {
      setMsg('removing…');
      await hit(`${base}?c=Hats&p=1&remove=${id}`);
      await wait(120);
    }
    for (const id of want.filter(id => !have.includes(id))) {
      setMsg('wearing…');
      await hit(`${base}?c=Hats&p=1&wear=${id}`);
      await wait(120);
    }

    let colorMiss = 0;
    for (const [part, rgb] of Object.entries(o.colors || {})) {
      if (cur.colors[part] && norm(cur.colors[part]) === norm(rgb)) continue;
      setMsg('colours…');
      if (!(await setColor(part, rgb))) colorMiss++;
    }

    await hit(`${base}?c=Hats&p=1&redraw=1`);

    // check what actually ended up on the character
    const worn = (await fetchState()).items.map(i => i.id);
    const failed = o.items.filter(i => !goneIds.has(i.id) && !worn.includes(i.id));
    return {
      gone,
      unowned: failed.filter(i => !w.ids.has(i.id)),
      blocked: failed.filter(i => w.ids.has(i.id)), // owned but refused, e.g. the hat limit
      colorMiss,
    };
  }

  async function wear(o, setMsg) {
    const w = await loadWardrobe(setMsg);
    const { gone, unowned, blocked, colorMiss } = await applyOutfit(o, setMsg, w);

    const notes = [];
    if (blocked.length) notes.push(`couldn't be worn (hat limit?): ${blocked.map(i => i.name).join(', ')}`);
    if (colorMiss) notes.push(`${colorMiss} colour${colorMiss > 1 ? 's' : ''} not applied`);
    try {
      sessionStorage.setItem('ox_msg', `wearing "${o.name}"` + (notes.length ? ` (${notes.join(', ')})` : ''));
      if (gone.length || unowned.length) sessionStorage.setItem('ox_missing', JSON.stringify({ id: o.id, name: o.name, items: gone.concat(unowned) }));
    } catch (e) {}
    location.hash = '#outfits';
    location.reload();
  }

  // ---- item prices and buying ----

  const num = t => { const m = (t || '').replace(/,/g, '').match(/\d+/); return m ? +m[0] : null; };

  // robux / tix are numbers, or null when that currency isn't offered
  async function itemInfo(id) {
    try {
      const res = await hit(`/Item.aspx?ID=${id}`);
      if (!res.ok) return { id, robux: null, tix: null, owned: false };
      const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
      const owned = /you own this item/i.test(doc.body.textContent || '');
      const robux = doc.getElementById('ctl00_cphRoblox_PurchaseWithRobuxButton') ? num(doc.getElementById('PriceInRobux')?.textContent) : null;
      const tix = doc.getElementById('ctl00_cphRoblox_PurchaseWithTicketsButton') ? num(doc.getElementById('PriceInTickets')?.textContent) : null;
      return { id, robux, tix, owned };
    } catch (e) {
      return { id, robux: null, tix: null, owned: false };
    }
  }

  const isFree = i => i.robux === 0 || i.tix === 0;

  async function purchase(id, kind) {
    const url = `/Item.aspx?ID=${id}`;
    const res = await hit(url);
    if (!res.ok) return false;
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    const form = doc.querySelector('form');
    if (!form) return false;
    const body = new URLSearchParams();
    form.querySelectorAll('input[name], select[name], textarea[name]').forEach(el => {
      const t = (el.type || '').toLowerCase();
      if (['submit', 'button', 'image', 'file'].includes(t)) return;
      if ((t === 'checkbox' || t === 'radio') && !el.checked) return;
      body.set(el.name, el.value);
    });
    body.set('__EVENTTARGET', kind === 'tix' ? 'ctl00$cphRoblox$PurchaseWithTicketsButton' : 'ctl00$cphRoblox$PurchaseWithRobuxButton');
    body.set('__EVENTARGUMENT', '');
    const post = await fetch(new URL(form.getAttribute('action') || url, location.origin + url), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    return post.ok;
  }

  // ---- popup (same look as the site's modalPopup) ----

  const pop = document.createElement('div');
  pop.id = 'ox-pop';
  pop.hidden = true;
  pop.innerHTML = '<div class="modalPopup"><div class="ox-pop-body"></div></div>';
  const popBody = pop.querySelector('.ox-pop-body');
  document.documentElement.append(pop);
  const closePop = () => { pop.hidden = true; popBody.innerHTML = ''; };
  const openPop = html => { popBody.innerHTML = html; pop.hidden = false; };
  pop.addEventListener('click', e => {
    if (job.running) return;
    if (e.target === pop || e.target.closest('[data-pop="cancel"]')) closePop();
  });

  const itemLink = i => `<a href="/Item.aspx?ID=${esc(i.id)}" target="_blank">${esc(i.name)}</a>`;

  const buyAll = async (picks, setLine) => {
    let ok = 0;
    const bad = [];
    for (const p of picks) {
      setLine(`buying ${ok + bad.length + 1}/${picks.length}…`);
      let done = false;
      try { done = await purchase(p.id, p.kind); } catch (e) {}
      (done ? (ok++, null) : bad.push(p.name));
    }
    // trust the wardrobe, not the response
    const w = await loadWardrobe(() => {}, true);
    const owned = picks.filter(p => w.ids.has(p.id));
    const failed = picks.filter(p => !w.ids.has(p.id));
    return { owned, failed };
  };

  const resultPop = ({ owned, failed }) => {
    openPop(`
      <div>${owned.length ? `Bought ${owned.length} item${owned.length === 1 ? '' : 's'}.` : 'Nothing was bought.'}</div>
      ${failed.length ? `<div>Couldn't buy:<br />${failed.map(i => esc(i.name)).join('<br />')}</div>` : ''}
      <div class="ox-pop-btns"><input type="button" class="Button" value="OK" data-pop="cancel" /></div>`);
  };

  // free items found while importing: one click to get them
  function freePop(free, paidCount) {
    openPop(`
      <div>You have ${free.length} free hat${free.length === 1 ? '' : 's'} missing</div>
      <div class="ox-pop-list">${free.map(i => `<div class="ox-row"><label><input type="checkbox" data-id="${esc(i.id)}" checked /> ${itemLink(i)}</label></div>`).join('')}</div>
      ${paidCount ? `<div>${paidCount} more cost${paidCount === 1 ? 's' : ''} money, you'll be told when you wear the outfit.</div>` : ''}
      <div class="ox-pop-btns">
        <input type="button" class="Button" value="buy" data-pop="buy" />
        <input type="button" class="Button" value="Cancel" data-pop="cancel" />
      </div>`);
    popBody.querySelector('[data-pop="buy"]').addEventListener('click', async () => {
      const keep = new Set([...popBody.querySelectorAll('input[type=checkbox]:checked')].map(c => c.dataset.id));
      const picks = free.filter(i => keep.has(i.id)).map(i => ({ id: i.id, name: i.name, kind: i.robux === 0 ? 'robux' : 'tix' }));
      if (!picks.length) return; // nothing ticked
      const line = popBody.querySelector('.ox-pop-btns');
      line.textContent = 'buying…';
      resultPop(await buyAll(picks, t => { line.textContent = t; }));
    });
  }

  // missing items after wearing: pick what to buy and with what
  function missingPop(name, rows, outfitId) {
    // the site's own currency icons (sprite classes from its stylesheet)
    const icon = k => `<div class="icons ${k === 'robux' ? 'robux_icon' : 'tickets_icon'}"></div>`;
    const price = (i, k, label) => i[k] === null ? '' :
      `<label title="buy with ${label}"><input type="checkbox" data-id="${esc(i.id)}" data-kind="${k}" />${icon(k)}</label>`;
    openPop(`
      <div>You have ${rows.length} hat${rows.length === 1 ? '' : 's'} missing${name ? ` for "${esc(name)}"` : ''}</div>
      <div class="ox-total"></div>
      <div class="ox-pop-list">${rows.map(i => `
        <div class="ox-row" data-id="${esc(i.id)}">
          ${price(i, 'robux', 'robux')} ${price(i, 'tix', 'tix')}
          ${itemLink(i)}
          <span class="ox-price">${i.robux === null && i.tix === null ? '(not for sale)' : [i.robux !== null ? `${icon('robux')}${i.robux}` : '', i.tix !== null ? `${icon('tix')}${i.tix}` : ''].filter(Boolean).join(' ')}</span>
        </div>`).join('')}</div>
      <div class="ox-pop-btns">
        <input type="button" class="Button" value="buy" data-pop="buy" />
        <input type="button" class="Button" value="cancel" data-pop="cancel" />
      </div>`);
    // balance left after the ticked purchases (balances come from the site's header)
    const bal = sel => num(document.querySelector(sel)?.textContent);
    const have = { robux: bal('.RobuxAlertCaption'), tix: bal('.TicketsAlertCaption') };
    const totalEl = popBody.querySelector('.ox-total');
    const updateTotal = () => {
      if (have.robux === null && have.tix === null) { totalEl.hidden = true; return; }
      const spent = { robux: 0, tix: 0 };
      popBody.querySelectorAll('input[type=checkbox]:checked').forEach(c => {
        const i = rows.find(r => r.id === c.dataset.id);
        if (i && i[c.dataset.kind] !== null) spent[c.dataset.kind] += i[c.dataset.kind];
      });
      const part = (k, cls) => have[k] === null ? '' :
        `<span class="${cls}${have[k] - spent[k] < 0 ? ' ox-neg' : ''}">${icon(k)}${have[k] - spent[k]}</span>`;
      totalEl.innerHTML = `Total after purchases: ${part('robux', 'ox-robux')} ${part('tix', 'ox-tix')}`;
    };
    updateTotal();

    // one currency per item
    popBody.addEventListener('change', e => {
      const c = e.target;
      if (c.checked) c.closest('.ox-row')?.querySelectorAll('input[type=checkbox]').forEach(x => { if (x !== c) x.checked = false; });
      updateTotal();
    });
    popBody.querySelector('[data-pop="buy"]').addEventListener('click', async () => {
      const picks = [...popBody.querySelectorAll('input[type=checkbox]:checked')].map(c => {
        const i = rows.find(r => r.id === c.dataset.id);
        return { id: i.id, name: i.name, kind: c.dataset.kind };
      });
      if (!picks.length) return;
      const line = popBody.querySelector('.ox-pop-btns');
      line.textContent = 'buying…';
      const res = await buyAll(picks, t => { line.textContent = t; });
      // bought something: put the outfit on again, now with the new items
      const o = res.owned.length && outfitId ? (await store.get()).find(x => x.id === outfitId) : null;
      if (!o) { resultPop(res); return; }
      line.textContent = 'wearing…';
      try { await wear(o, t => { line.textContent = t; }); }
      catch (err) { resultPop(res); }
    });
  }

  async function showMissing(name, items, outfitId) {
    const info = await Promise.all(items.map(i => itemInfo(i.id)));
    const rows = items.map((i, n) => ({ ...i, ...info[n] })).filter(r => !r.owned);
    if (rows.length) missingPop(name, rows, outfitId);
  }

  // ---- save to site (the site keeps its own outfits, max 50 per account) ----

  // the site's save only snapshots what is worn right now, so each local outfit is worn, saved, and the original look is put back after.
  // outfits with items you no longer own (or can't wear) are skipped rather than burning one of the limited slots on a half outfit.
  const SKIP_INCOMPLETE = true;
  const sameName = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

  // names on the site + "N of M outfits saved"
  async function siteOutfits() {
    const names = [];
    const list = []; // { id, name }
    let used = null, limit = 50, pages = 1;
    for (let p = 1; p <= pages && p <= 20; p++) {
      const res = await hit(`${base}?c=Outfits&p=${p}`);
      if (!res.ok) throw new Error(`couldn't read the site's outfits (${res.status})`);
      const doc = parseHtml(await res.text());
      doc.querySelectorAll('.AttireChooser > .AttireOptions .Asset').forEach(el => {
        const a = el.querySelector('.AssetName a');
        if (!a) return;
        const name = a.textContent.trim();
        const id = (a.getAttribute('href') || '').match(/owear=(\d+)/)?.[1];
        names.push(name);
        if (id) list.push({ id, name });
      });
      const m = (doc.body.textContent || '').match(/(\d+)\s+of\s+(\d+)\s+outfits saved/i);
      if (m) { used = +m[1]; limit = +m[2]; }
      pages = pagerInfo(doc.querySelector('.AttireChooser > .FooterPager')).last;
    }
    if (used === null) throw new Error("couldn't find the site's outfit count (are site outfits turned on?)");
    return { names, list, used, limit };
  }

  // what each site outfit contains. The site only shows a name and a 110px picture (zoomed to fit the items, so
  // pictures of the same look differ); the only way to read the items is to wear it, so that's done once and remembered.
  const SITE_KEY = () => 'ox_site_' + getUid();
  const loadSiteCache = async () => (await chrome.storage.local.get(SITE_KEY()))[SITE_KEY()] || {};
  const saveSiteCache = c => chrome.storage.local.set({ [SITE_KEY()]: c });
  const itemKey = items => items.map(i => String(i.id)).sort().join(',');

  async function makePlan() {
    const site = await siteOutfits();
    const all = await store.get();
    const cache = await loadSiteCache();
    const onSite = all.filter(o => site.names.some(n => sameName(n, o.name)));
    // look-alikes: same set of items as an outfit that is on the site right now
    const sameAs = o => {
      if (!o.items.length) return null;
      const k = itemKey(o.items);
      const hit = site.list.find(x => cache[x.id] && cache[x.id].key === k);
      return hit ? hit.name : null;
    };
    return {
      used: site.used,
      limit: site.limit,
      free: Math.max(0, site.limit - site.used),
      total: all.length,
      skipped: onSite.length, // same name already on the site
      unread: site.list.filter(x => !cache[x.id]), // site outfits whose items we haven't read yet
      outfits: all.filter(o => !onSite.includes(o)).map(o => ({ id: o.id, name: o.name, items: o.items.length, same: sameAs(o) })),
    };
  }

  const RESTORE = () => 'ox_restore_' + getUid();
  const job = { running: false, text: '', done: 0, total: 0, error: '' };
  const guard = e => { e.preventDefault(); e.returnValue = ''; };
  const jobLine = t => {
    job.text = t;
    const el = popBody.querySelector('.ox-job');
    if (el) el.textContent = t;
  };

  async function runJob(ids) {
    job.running = true;
    job.error = '';
    job.done = 0;
    job.total = 0;
    let restore = null;
    let w = null;
    let siteCache = {};
    const saved = [], skipped = [], failed = [];
    let notRun = 0;
    try {
      const list = await store.get();
      const picks = ids.map(id => list.find(o => o.id === id)).filter(Boolean);
      job.total = picks.length;
      if (!picks.length) throw new Error('nothing picked');
      const start = await siteOutfits();
      if (picks.length > start.limit - start.used) {
        throw new Error(`only ${Math.max(0, start.limit - start.used)} site slot(s) free, you picked ${picks.length}`);
      }

      openPop(`<div><b>Saving to the site…</b></div><div class="ox-job"></div><div>Keep this tab open. Your avatar will change while this runs; your current look is put back at the end.</div>`);
      window.addEventListener('beforeunload', guard);

      // remember the current look first, and keep it on disk in case this tab dies half way
      const cur = await fetchState();
      restore = { id: 'orig', name: 'your look before saving', items: cur.items, colors: cur.colors };
      await chrome.storage.local.set({ [RESTORE()]: restore });

      jobLine('checking which items you own…');
      w = await loadWardrobe(jobLine, true);

      let used = start.used;
      const known = new Set(start.list.map(x => x.id));
      siteCache = await loadSiteCache();
      for (let n = 0; n < picks.length; n++) {
        const o = picks[n];
        const label = `${n + 1}/${picks.length}: ${o.name}`;
        jobLine(`${label}`);
        const r = await applyOutfit(o, t => jobLine(`${label} (${t})`), w);
        const missing = [...new Map(r.gone.concat(r.unowned, r.blocked).map(i => [i.id, i])).values()];
        if (missing.length && SKIP_INCOMPLETE) {
          skipped.push({ name: o.name, items: missing.map(i => i.name) });
          job.done++;
          continue;
        }
        jobLine(`${label} (saving)`);
        await hit(`${base}?c=Outfits&p=1&osave=1&oname=${encodeURIComponent(o.name)}&ajax=1`);
        // trust the site's own counter, not the response
        const after = await siteOutfits();
        if (after.used > used) {
          used = after.used;
          saved.push(o.name);
          job.done++;
          const fresh = after.list.find(x => !known.has(x.id));
          if (fresh) siteCache[fresh.id] = { key: itemKey(o.items) };
        }
        else { failed.push(o.name); notRun = picks.length - n - 1; break; }
        after.list.forEach(x => known.add(x.id));
        await wait(250);
      }
    } catch (err) {
      job.error = err.message || String(err);
    }

    // put the original look back whatever happened
    if (restore) {
      try {
        jobLine('putting your look back…');
        await applyOutfit(restore, jobLine, w || { ids: new Set(), complete: false });
        await chrome.storage.local.remove(RESTORE());
      } catch (err) {
        job.error = (job.error ? job.error + '; ' : '') + "couldn't put your look back, reload and use the restore prompt";
      }
    }
    try { await saveSiteCache(siteCache); } catch (e) {}
    window.removeEventListener('beforeunload', guard);
    job.running = false;
    try { sessionStorage.setItem('ox_result', JSON.stringify({ saved, skipped, failed, notRun, error: job.error })); } catch (e) {}
    location.reload();
  }

  function saveResultPop(r) {
    const line = (n, what) => n.length ? `<div>${what} ${n.length}:<br />${n.map(esc).join('<br />')}</div>` : '';
    openPop(`
      <div><b>${r.saved.length ? `Saved ${r.saved.length} outfit${r.saved.length === 1 ? '' : 's'} to the site.` : 'Nothing was saved to the site.'}</b></div>
      ${r.error ? `<div>Stopped: ${esc(r.error)}</div>` : ''}
      ${r.skipped.length ? `<div>Skipped (missing items), kept local only:<br />${r.skipped.map(s => `${esc(s.name)} <span class="ox-price">${esc(s.items.join(', '))}</span>`).join('<br />')}</div>` : ''}
      ${line(r.failed, "Couldn't save")}
      ${r.notRun ? `<div>${r.notRun} more weren't tried.</div>` : ''}
      <div class="ox-pop-btns"><input type="button" class="Button" value="OK" data-pop="cancel" /></div>`);
  }

  // a run that died half way leaves the avatar in somebody's outfit; offer to put the old look back
  async function offerRestore() {
    const k = RESTORE();
    const o = (await chrome.storage.local.get(k))[k];
    if (!o || job.running) return;
    openPop(`
      <div>A save to the site didn't finish. Put your previous look back on?</div>
      <div class="ox-pop-btns">
        <input type="button" class="Button" value="restore" data-pop="restore" />
        <input type="button" class="Button" value="dismiss" data-pop="dismiss" />
      </div>`);
    popBody.querySelector('[data-pop="dismiss"]').addEventListener('click', async () => { await chrome.storage.local.remove(k); closePop(); });
    popBody.querySelector('[data-pop="restore"]').addEventListener('click', async e => {
      e.target.parentNode.textContent = 'restoring…';
      try {
        const w = await loadWardrobe(() => {}, true);
        await applyOutfit(o, () => {}, w);
        await chrome.storage.local.remove(k);
      } catch (err) {}
      location.reload();
    });
  }

  // reads the items of site outfits by wearing each one for a moment (2 requests each), then puts the current look back
  async function scanSite(list) {
    job.running = true;
    job.error = '';
    let restore = null;
    window.addEventListener('beforeunload', guard);
    try {
      openPop(`<div><b>Reading your site outfits…</b></div><div class="ox-job"></div><div>Keep this tab open. Your avatar changes for a moment; your current look is put back at the end.</div>`);
      const cur = await fetchState();
      restore = { id: 'orig', name: 'your look before comparing', items: cur.items, colors: cur.colors };
      await chrome.storage.local.set({ [RESTORE()]: restore });
      const cache = await loadSiteCache();
      for (let n = 0; n < list.length; n++) {
        jobLine(`${n + 1}/${list.length}: ${list[n].name}`);
        await hit(`${base}?c=Outfits&p=1&owear=${list[n].id}`);
        await wait(150);
        cache[list[n].id] = { key: itemKey((await fetchState()).items) };
        await saveSiteCache(cache);
      }
    } catch (err) {
      job.error = err.message || String(err);
    }
    if (restore) {
      try {
        jobLine('putting your look back…');
        await applyOutfit(restore, jobLine, { ids: new Set(restore.items.map(i => i.id)), complete: false });
        await chrome.storage.local.remove(RESTORE());
      } catch (err) {
        job.error = (job.error ? job.error + '; ' : '') + "couldn't put your look back, reload and use the restore prompt";
      }
    }
    window.removeEventListener('beforeunload', guard);
    job.running = false;
    try { sessionStorage.setItem('ox_reopen', job.error || '1'); } catch (e) {}
    location.reload();
  }

  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

  // the confirmation: same site-style popup as everything else here, with the numbers and a tick list
  async function confirmPop() {
    const plan = await makePlan();
    const ok = html => openPop(`${html}<div class="ox-pop-btns"><input type="button" class="Button" value="OK" data-pop="cancel" /></div>`);
    if (!plan.total) { ok('<div>No local outfits yet.</div>'); return; }
    if (!plan.outfits.length) { ok(`<div>Nothing to save: all ${plural(plan.skipped, 'local outfit')} are already on the site by name.</div>`); return; }
    if (!plan.free) { ok(`<div>The site is full (${plan.used} of ${plan.limit}). Delete one on the site first.</div>`); return; }

    // tick the first ones that fit, but not the look-alikes of something already on the site
    let room = plan.free;
    plan.outfits.forEach(o => { o.pre = !o.same && room > 0; if (o.pre) room--; });
    openPop(`
      <div><b>Save local outfits to the site?</b></div>
      ${plan.skipped ? `<div>${plural(plan.skipped, 'outfit')} skipped, same name already on the site.</div>` : ''}
      <div class="ox-pop-list">${plan.outfits.map((o, i) => `
        <div class="ox-row"><label><input type="checkbox" data-id="${esc(o.id)}"${o.pre ? ' checked' : ''} /> ${esc(o.name)} <span class="ox-price">(${plural(o.items, 'item')})</span></label>${o.same ? ` <span class="ox-price">same items as "${esc(o.same)}" on the site</span>` : ''}</div>`).join('')}
      </div>
      ${plan.unread.length ? `<div><a data-pop="scan" style="cursor:pointer;">Compare items with ${plural(plan.unread.length, 'site outfit')}</a> <span class="ox-price">(wears each for a second, then puts your look back)</span></div>` : ''}
      <div class="ox-total"></div>
      <div class="ox-pop-btns">
        <input type="button" class="Button" value="Save" data-pop="go" />
        <input type="button" class="Button" value="Cancel" data-pop="cancel" />
      </div>`);
    const totalEl = popBody.querySelector('.ox-total');
    const go = popBody.querySelector('[data-pop="go"]');
    const update = () => {
      const picked = popBody.querySelectorAll('input[type=checkbox]:checked').length;
      const after = plan.used + picked;
      const over = picked > plan.free;
      totalEl.innerHTML =
        `Saving ${plural(picked, 'outfit')}<br />Site outfits: ${plan.used} of ${plan.limit} now, ${after} of ${plan.limit} after<br />` +
        (over ? `<span class="ox-neg">Too many ticked: only ${plan.free} slot${plan.free === 1 ? '' : 's'} free, untick ${picked - plan.free}</span>`
              : `${plural(plan.limit - after, 'save')} left afterwards`);
      go.disabled = over || !picked;
      go.value = picked ? `Save ${picked}` : 'Save';
    };
    popBody.onchange = update;
    update();
    popBody.querySelector('[data-pop="scan"]')?.addEventListener('click', () => scanSite(plan.unread));
    go.addEventListener('click', () => {
      const ids = [...popBody.querySelectorAll('input[type=checkbox]:checked')].map(c => c.dataset.id);
      if (ids.length) runJob(ids);
    });
  }

  // the toolbar popup's "Save to site" button lands here
  chrome.runtime.onMessage.addListener((msg, _s, send) => {
    if (!msg || msg.ox !== 'confirm') return;
    if (job.running) { send({ ok: false, error: 'already saving, see the page' }); return; }
    confirmPop().then(() => send({ ok: true }), err => send({ ok: false, error: err.message }));
    return true;
  });

  // ---- ui (nodes are created once and re-attached whenever the site rebuilds the page) ----

  const panel = document.createElement('div');
  panel.id = 'ox-panel';
  panel.className = 'AttireOptions';
  panel.dataset.oxHid = '1';
  panel.style.setProperty('display', 'none', 'important');
  panel.innerHTML = `
    <div class="Asset ox-bar">
      <label for="ox-name">Name / search:</label><br />
      <input id="ox-name" type="text" maxlength="40" placeholder="outfit name / search" /><br />
      <a href="#" data-act="save">[ save current outfit ]</a><br />
      <a href="#" data-act="export">[ export outfits ]</a><br />
      <a href="#" data-act="import">[ import outfits ]</a>
      <input id="ox-file" type="file" accept=".json,application/json" hidden />
      <div id="ox-msg"></div>
    </div>
    <div style="clear:both;"></div>`;

  const bar = panel.querySelector('.ox-bar');
  const nameInput = panel.querySelector('#ox-name');
  const msgEl = panel.querySelector('#ox-msg');
  const setMsg = t => { msgEl.textContent = t || ''; };

  const tab = document.createElement('a');
  tab.id = 'ox-tab';
  tab.className = 'AttireCategorySelector';
  tab.href = '#outfits';
  tab.textContent = 'Local outfits';
  const sep = document.createTextNode(' | ');

  // the site's css sets display:grid !important on every wardrobe list, so a plain display:none never wins: hide with !important
  const hide = el => { el.style.setProperty('display', 'none', 'important'); el.dataset.oxHid = '1'; };
  const unhide = el => { el.style.removeProperty('display'); delete el.dataset.oxHid; };

  // everything the site puts in the wardrobe box besides its header, its category links and our panel
  // (its own list, the Create link, the "N of 50 saved" line, the search bar, pagers...)
  const stock = () => {
    const chooser = document.querySelector('.AttireChooser');
    if (!chooser) return [];
    const pager = chooser.querySelector('.AttireCategory > .FooterPager'); // the search ext keeps its pager in the category box
    return [...chooser.children].filter(el => el !== panel && !el.matches('.StandardBoxHeader, .AttireCategory')).concat(pager || []);
  };

  // the site swaps the wardrobe over ajax and never clears #outfits, so the hash can't be the state:
  // the local tab is open only until the user goes anywhere else
  let localOpen = location.hash === '#outfits';
  try { if (sessionStorage.getItem('ox_keep')) { sessionStorage.removeItem('ox_keep'); localOpen = true; } } catch (e) {}
  let openedAt = location.search;
  const clearHash = () => { try { if (location.hash === '#outfits') history.replaceState(null, '', location.pathname + location.search); } catch (e) {} };

  // makes the page match localOpen; safe to call any number of times
  const deselected = new Set();
  function sync() {
    const chooser = document.querySelector('.AttireChooser');
    if (!chooser) return;
    const cats = chooser.querySelector('.AttireCategory');
    if (localOpen) {
      stock().forEach(el => { if (!el.dataset.oxHid) hide(el); });
      if (cats) cats.querySelectorAll('a.AttireCategorySelector_Selected').forEach(a => { if (a !== tab) { deselected.add(a); a.className = 'AttireCategorySelector'; } });
      tab.className = 'AttireCategorySelector_Selected';
      if (panel.dataset.oxHid) unhide(panel);
    } else {
      chooser.querySelectorAll('[data-ox-hid]').forEach(el => { if (el !== panel) unhide(el); });
      deselected.forEach(a => { if (a.isConnected) a.className = 'AttireCategorySelector_Selected'; });
      deselected.clear();
      tab.className = 'AttireCategorySelector';
      if (!panel.dataset.oxHid) hide(panel);
    }
  }

  function close() {
    localOpen = false;
    clearHash();
    sync();
  }

  function open() {
    localOpen = true;
    openedAt = location.search;
    sync();
    render();
  }

  tab.addEventListener('click', e => {
    e.preventDefault();
    open();
  });

  function mount() {
    const chooser = document.querySelector('.AttireChooser');
    const cats = chooser && chooser.querySelector('.AttireCategory');
    if (!cats) return;
    let changed = false;

    if (tab.parentNode !== cats) {
      const pg = cats.querySelector(':scope > .FooterPager'); // tab goes before it
      pg ? pg.before(sep, tab) : cats.append(sep, tab);
      changed = true;
    }
    if (panel.parentNode !== chooser) {
      const options = chooser.querySelector(':scope > .AttireOptions:not(#ox-panel)');
      (options || cats).after(panel);
      changed = true;
    }

    if (localOpen && location.search !== openedAt) localOpen = false; // the site went somewhere else
    sync(); // every time: the site can re-render its list under us without removing our nodes
    if (changed && localOpen) render();
  }

  // any other category, pager or search click leaves the local tab (capture: before the site's own handler swaps the page)
  document.addEventListener('click', e => {
    const a = e.target.closest && e.target.closest('.AttireChooser a, .AttireChooser input[type=submit]');
    if (!a || a === tab || panel.contains(a) || !localOpen) return;
    if (a.closest('.AttireCategory, .FooterPager') || a.matches('input[type=submit]')) close();
  }, true);

  async function render() {
    const all = await store.get();
    const terms = nameInput.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const list = terms.length
      ? all.filter(o => { const hay = o.name.toLowerCase(); return terms.every(t => hay.includes(t)); })
      : all;
    panel.querySelectorAll('.ox-card, .ox-empty').forEach(n => n.remove());
    if (!list.length) {
      bar.insertAdjacentHTML('afterend', `<div class="ox-empty">${all.length ? 'No outfits match that. Hit save to keep it as a new name.' : 'No outfits yet. Put something on, name it and hit save.'}</div>`);
      return;
    }
    bar.insertAdjacentHTML('afterend', list.map(o => `
      <div class="Asset ox-card" data-id="${esc(o.id)}">
        <div class="AssetThumbnail">
          <a data-act="wear" title="${esc(o.items.map(i => i.name).join(', ') || 'nothing worn')}" style="display:inline-block;cursor:pointer;"><img src="${esc(o.image)}" width="110" height="110" border="0" alt="${esc(o.name)}" /></a>
          <div class="ox-tag"><a data-act="wear">[ wear ]</a></div>
        </div>
        <div class="AssetDetails">
          <div class="AssetName"><a data-act="wear" style="cursor:pointer;">${esc(o.name)}</a></div>
          <div class="AssetCreator"><span class="Label">Items:</span> <span class="Detail">${o.items.length}</span></div>
          <div class="ox-links"><a data-act="update">update</a> | <a data-act="rename">rename</a> | <a data-act="delete">delete</a></div>
        </div>
      </div>`).join(''));
  }

  async function busy(fn) {
    panel.classList.add('ox-busy');
    try { await fn(); }
    catch (err) { setMsg('failed: ' + err.message); }
    finally { panel.classList.remove('ox-busy'); }
  }

  function download(list) {
    const data = { version: 1, exported: new Date().toISOString(), outfits: list };
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `outfits-${getUid()}-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const snapshot = async () => ({ items: readWorn(), colors: readColors(), image: await grabImage() });

  panel.addEventListener('click', e => {
    const a = e.target.closest('[data-act]');
    if (!a) return;
    e.preventDefault();
    const act = a.dataset.act;
    const id = a.closest('.Asset')?.dataset.id;

    if (act === 'import') { fileInput.click(); return; } // must happen inside the click, before any await

    busy(async () => {
      const list = await store.get();
      const o = list.find(x => x.id === id);

      if (act === 'export') {
        if (!list.length) { setMsg('nothing to export yet'); return; }
        download(list);
        setMsg(`exported ${list.length} outfit${list.length === 1 ? '' : 's'}`);
        return;
      }

      if (act === 'save') {
        setMsg('saving…');
        const name = nameInput.value.trim() || `outfit ${list.length + 1}`;
        const now = Date.now();
        list.push({ id: now.toString(36), name, created: now, updated: now, ...(await snapshot()) });
        await store.set(list);
        nameInput.value = '';
        setMsg(`saved "${name}"`);
      } else if (act === 'wear' && o) {
        await wear(o, setMsg);
      } else if (act === 'update' && o) {
        if (!confirm(`Overwrite "${o.name}" with what you're wearing now?`)) return;
        setMsg('updating…');
        Object.assign(o, await snapshot(), { updated: Date.now() });
        await store.set(list);
        setMsg(`updated "${o.name}"`);
      } else if (act === 'rename' && o) {
        const n = prompt('New name:', o.name);
        if (!n || !n.trim()) return;
        o.name = n.trim().slice(0, 40);
        await store.set(list);
      } else if (act === 'delete' && o) {
        if (!confirm(`Delete "${o.name}"?`)) return;
        await store.set(list.filter(x => x.id !== id));
        setMsg('deleted');
      }
      await render();
    });
  });

  // imported files are untrusted: keep only known fields in known shapes
  function clean(r) {
    if (!r || typeof r !== 'object' || !Array.isArray(r.items)) return null;
    if (typeof r.image !== 'string' || !/^data:(image\/[a-z0-9.+-]+|application\/octet-stream);base64,[A-Za-z0-9+/=]+$/.test(r.image)) return null;
    const items = r.items
      .filter(i => i && /^\d+$/.test(String(i.id)))
      .map(i => ({ id: String(i.id), name: String(i.name || i.id).slice(0, 120) }));
    const colors = {};
    if (r.colors && typeof r.colors === 'object') {
      for (const [k, v] of Object.entries(r.colors)) {
        if (typeof v === 'string' && v.length < 40) colors[String(k).slice(0, 20)] = v;
      }
    }
    const now = Date.now();
    return {
      id: String(r.id || '').replace(/[^a-z0-9]/gi, '').slice(0, 24) || now.toString(36),
      name: String(r.name || 'outfit').slice(0, 40),
      created: +r.created || now,
      updated: +r.updated || now,
      items,
      colors,
      image: r.image,
    };
  }

  const fileInput = panel.querySelector('#ox-file');
  fileInput.addEventListener('change', () => busy(async () => {
    const file = fileInput.files[0];
    fileInput.value = ''; // so the same file can be picked again
    if (!file) return;
    if (file.size > 50e6) throw new Error('file is too big');

    let data;
    try { data = JSON.parse(await file.text()); } catch (e) { throw new Error('that is not a valid json file'); }
    const incoming = Array.isArray(data) ? data : data && data.outfits;
    if (!Array.isArray(incoming)) throw new Error('no outfits found in that file');

    const list = await store.get();
    const have = new Set(list.map(o => o.id));
    let added = 0, skipped = 0;
    const order = [];
    const seen = [];
    for (const raw of incoming) {
      const o = clean(raw);
      if (!o) { skipped++; continue; }
      order.push(o.id);
      seen.push(o);
      if (have.has(o.id)) { skipped++; continue; }
      have.add(o.id);
      list.push(o);
      added++;
    }

    // follow the file's order; anything not in the file keeps its place after those
    const byId = new Map(list.map(o => [o.id, o]));
    const ordered = [];
    for (const id of order) {
      if (byId.has(id)) { ordered.push(byId.get(id)); byId.delete(id); }
    }
    await store.set(ordered.concat(list.filter(o => byId.has(o.id))));
    setMsg(`imported ${added}` + (skipped ? `, skipped ${skipped} (already here or invalid)` : ''));
    await render();

    // look for items the imported outfits use that aren't owned (every valid outfit in the file, even ones already here)
    if (!seen.length) return;
    const done = msgEl.textContent;
    setMsg('checking which items you own…');
    const w = await loadWardrobe(setMsg, true);
    if (!w.complete) { setMsg(done + ' (couldn\'t check your wardrobe for missing items)'); return; }
    setMsg(done + ', double checking items…');
    for (const o of seen) await confirmOwned(o.items, w);
    const miss = new Map();
    seen.forEach(o => goneFrom(o, w).forEach(i => miss.set(i.id, i)));
    if (!miss.size) { setMsg(done + ', no missing items'); return; }
    setMsg(done + `, ${miss.size} missing item${miss.size === 1 ? '' : 's'}`);
    const info = await Promise.all([...miss.keys()].map(itemInfo));
    const free = info.filter(isFree).map(i => ({ ...miss.get(i.id), ...i }));
    if (free.length) freePop(free, miss.size - free.length);
    else openPop(`
      <div>You have ${miss.size} hat${miss.size === 1 ? '' : 's'} missing</div>
      <div class="ox-pop-list">${info.map(i => itemLink(miss.get(i.id))).join('<br />')}</div>
      <div>None are free. You'll be able to buy them when you wear an outfit that uses them.</div>
      <div class="ox-pop-btns"><input type="button" class="Button" value="OK" data-pop="cancel" /></div>`);
  }));

  nameInput.addEventListener('input', () => render());
  nameInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      panel.querySelector('[data-act="save"]').click();
    }
  });

  // removing a worn item while on the outfits tab shouldn't kick you off it (capture so the site's own handler doesn't run)
  document.addEventListener('click', e => {
    const a = e.target.closest && e.target.closest('.Accoutrements a[href*="remove="]');
    if (!a || !panel.isConnected || !localOpen) return;
    e.preventDefault();
    e.stopPropagation();
    try { sessionStorage.setItem('ox_keep', '1'); } catch (err) {}
    hit(a.href).finally(() => location.reload());
  }, true);

  // the site rebuilds the wardrobe after wear/remove, which wipes the tab; put it back whenever that happens
  let queued = 0;
  new MutationObserver(() => {
    if (queued) return;
    queued = setTimeout(() => { queued = 0; mount(); }, 0);
  }).observe(document, { childList: true, subtree: true });

  mount();
  clearHash();
  offerRestore().catch(() => {});
  try {
    const re = sessionStorage.getItem('ox_reopen');
    if (re) { sessionStorage.removeItem('ox_reopen'); confirmPop().catch(() => {}); }
  } catch (e) {}
  try {
    const r = sessionStorage.getItem('ox_result');
    if (r) { sessionStorage.removeItem('ox_result'); saveResultPop(JSON.parse(r)); }
  } catch (e) {}
  if (localOpen) {
    try {
      const m = sessionStorage.getItem('ox_msg');
      if (m) { setMsg(m); sessionStorage.removeItem('ox_msg'); }
      const mi = sessionStorage.getItem('ox_missing');
      if (mi) {
        sessionStorage.removeItem('ox_missing');
        const d = JSON.parse(mi);
        if (Array.isArray(d.items) && d.items.length) showMissing(String(d.name || ''), d.items.filter(i => /^\d+$/.test(String(i.id))), String(d.id || ''));
      }
    } catch (e) {}
  }
})();
