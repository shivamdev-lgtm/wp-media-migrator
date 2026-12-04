/* global WPMMCore, chrome */
'use strict';

const Core = WPMMCore;
const CHUNK_BYTES = 2 * 1024 * 1024; // binary bytes sent to the page per message
const IMAGE_RE = /\.(jpe?g|png|gif|webp|avif|svg|bmp|ico)$/i;

const $ = (sel) => document.querySelector(sel);
const els = {
  ctx: $('#ctx'),
  source: $('#source'),
  recent: $('#recent'),
  hint: $('#sourceHint'),
  scanBtn: $('#scanBtn'),
  migrateBtn: $('#migrateBtn'),
  status: $('#status'),
  results: $('#results'),
  linkTarget: $('#linkTarget'),
  optReuse: $('#optReuse'),
  optMeta: $('#optMeta'),
  optAttach: $('#optAttach'),
  optLinks: $('#optLinks'),
};

const state = {
  tab: null,
  context: null,
  scan: null,
  filter: 'all',
  busy: false,
  settings: { sourceUrl: '', recent: [], sourceFor: {}, targetFor: {}, opts: {} },
};

/* ------------------------------------------------------------------ *
 * Small DOM helper (never uses innerHTML with page data)
 * ------------------------------------------------------------------ */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.appendChild(typeof kid === 'string' || typeof kid === 'number' ? document.createTextNode(String(kid)) : kid);
  }
  return el;
}

function setStatus(msg, kind) {
  if (!msg) {
    els.status.hidden = true;
    return;
  }
  els.status.hidden = false;
  els.status.className = 'status' + (kind ? ' ' + kind : '');
  els.status.textContent = msg;
}

function setBusy(b) {
  state.busy = b;
  els.scanBtn.disabled = b;
  els.migrateBtn.disabled = b || !(state.context && state.context.mode === 'editor');
  els.source.disabled = b;
}

/* ------------------------------------------------------------------ *
 * Settings
 * ------------------------------------------------------------------ */
async function loadSettings() {
  const s = await chrome.storage.local.get(['sourceUrl', 'recent', 'sourceFor', 'targetFor', 'opts']);
  Object.assign(state.settings, {
    sourceUrl: s.sourceUrl || '',
    recent: s.recent || [],
    sourceFor: s.sourceFor || {},
    targetFor: s.targetFor || {},
    opts: s.opts || {},
  });
  els.source.value = state.settings.sourceUrl;
  // `updateLinks` replaced the old opt-in `links` flag, so it starts on for everyone.
  for (const [k, el] of Object.entries({ reuse: els.optReuse, meta: els.optMeta, attach: els.optAttach, updateLinks: els.optLinks })) {
    if (typeof state.settings.opts[k] === 'boolean') el.checked = state.settings.opts[k];
  }
  els.linkTarget.disabled = !els.optLinks.checked;
  renderRecent();
}

function renderRecent() {
  els.recent.replaceChildren(...state.settings.recent.map((u) => h('option', { value: u })));
}

async function rememberSource(spec) {
  const s = state.settings;
  s.sourceUrl = els.source.value.trim();
  s.recent = [spec.base].concat(s.recent.filter((u) => u !== spec.base)).slice(0, 8);
  const tabOrigin = originOf(state.tab && state.tab.url);
  if (tabOrigin && tabOrigin !== spec.origin) s.sourceFor[tabOrigin] = s.sourceUrl;
  await chrome.storage.local.set({ sourceUrl: s.sourceUrl, recent: s.recent, sourceFor: s.sourceFor });
  renderRecent();
}

function readOpts() {
  const o = {
    reuse: els.optReuse.checked,
    meta: els.optMeta.checked,
    attach: els.optAttach.checked,
    updateLinks: els.optLinks.checked,
  };
  state.settings.opts = o;
  chrome.storage.local.set({ opts: o });
  return o;
}

/** The base URL source links get rewritten to (user override per target site, else derived). */
function resolveLinkTarget(spec) {
  const typed = els.linkTarget.value.trim();
  if (typed) return Core.cleanTargetBase(typed);
  return Core.defaultLinkTarget(spec, state.tab.url, state.context && state.context.homeUrl);
}

function updateLinkTargetPlaceholder() {
  const spec = (() => {
    try {
      return Core.createSpec(els.source.value);
    } catch (e) {
      return null;
    }
  })();
  const origin = originOf(state.tab && state.tab.url);
  els.linkTarget.placeholder = spec && state.tab
    ? Core.defaultLinkTarget(spec, state.tab.url, state.context && state.context.homeUrl)
    : origin || 'https://this-site.com';
}

async function rememberLinkTarget() {
  const origin = originOf(state.tab && state.tab.url);
  if (!origin) return;
  const v = els.linkTarget.value.trim();
  if (v) state.settings.targetFor[origin] = v;
  else delete state.settings.targetFor[origin];
  await chrome.storage.local.set({ targetFor: state.settings.targetFor });
}

/* ------------------------------------------------------------------ *
 * Tab + page agent plumbing
 * ------------------------------------------------------------------ */
function originOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin : null;
  } catch (e) {
    return null;
  }
}

function matchPattern(url) {
  const u = new URL(url);
  return u.protocol + '//' + u.hostname + '/*';
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

async function ensureAgent(tabId) {
  const [probe] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => (window.__WPMM__ && window.__WPMM__.version) || null,
  });
  if (!probe || probe.result !== Core.VERSION) {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      files: ['lib/core.js', 'injected/agent.js'],
    });
  }
}

async function page(method, ...args) {
  const tabId = state.tab && state.tab.id;
  if (!tabId) throw new Error('No active tab.');
  await ensureAgent(tabId);
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: (m, a) => window.__WPMM__.call(m, a),
    args: [method, args],
  });
  const r = res && res.result;
  if (!r) throw new Error('The page did not respond. Reload it and try again.');
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

async function agentAlive(tabId) {
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: () => !!window.__WPMM__ });
    return !!(r && r.result);
  } catch (e) {
    return false;
  }
}

async function refreshTab(reloaded) {
  if (state.busy) return;
  const tab = await activeTab();
  // A full page load wipes the injected agent (and every block clientId we listed).
  if (!reloaded && state.scan && tab && state.tab && tab.id === state.tab.id && !(await agentAlive(tab.id))) {
    reloaded = true;
  }
  // Keep results across in-editor URL changes (post-new.php -> post.php after the first save);
  // reset on a different tab, a different site or a full page load.
  const changed =
    reloaded || !state.tab || !tab || state.tab.id !== tab.id || originOf(state.tab.url) !== originOf(tab.url);
  state.tab = tab;
  if (changed) {
    state.context = null;
    state.scan = null;
    els.results.replaceChildren();
    setStatus('');
  }
  const origin = originOf(tab && tab.url);
  if (!origin) {
    els.ctx.replaceChildren('Open a WordPress page to get started.');
    setBusy(false);
    return;
  }
  // Pre-fill the source that was last used with this target site.
  const remembered = state.settings.sourceFor[origin];
  if (changed && remembered && remembered !== els.source.value) els.source.value = remembered;
  if (changed) els.linkTarget.value = state.settings.targetFor[origin] || '';

  els.ctx.replaceChildren(h('b', { text: new URL(tab.url).host }));
  let granted = false;
  try {
    granted = await chrome.permissions.contains({ origins: [matchPattern(tab.url)] });
  } catch (e) {
    /* ignore */
  }
  if (granted) {
    try {
      state.context = await page('context');
    } catch (e) {
      state.context = null;
    }
  }
  renderContext();
  validateSource();
  setBusy(false);
}

function renderContext() {
  const tab = state.tab;
  if (!tab) return;
  const host = new URL(tab.url).host;
  const c = state.context;
  const parts = [h('b', { text: host })];
  if (!c) parts.push(' · click Scan to connect');
  else if (c.mode === 'editor') {
    parts.push(' · Block editor');
    if (c.postTitle) parts.push(' · “' + c.postTitle + '”');
  } else parts.push(' · Page view (scan only)');
  els.ctx.replaceChildren(...parts);
  updateLinkTargetPlaceholder();
  els.migrateBtn.title = c && c.mode === 'editor' ? '' : 'Open a post in the block editor to migrate';
}

function validateSource() {
  const v = els.source.value.trim();
  els.source.removeAttribute('aria-invalid');
  els.hint.className = 'hint';
  if (!v) {
    els.hint.textContent = 'Anything on this page that still points at this site gets listed.';
    return null;
  }
  try {
    const spec = Core.createSpec(v);
    const tabOrigin = originOf(state.tab && state.tab.url);
    if (tabOrigin && tabOrigin.replace(/^https?:/, '') === spec.origin.replace(/^https?:/, '')) {
      els.hint.className = 'hint warn';
      els.hint.textContent = 'This tab is the source site itself. Open the target (prod) site to scan or migrate.';
    } else {
      els.hint.textContent = 'Looking for: ' + spec.base.replace(/^https?:\/\//, '') + '/…';
    }
    return spec;
  } catch (e) {
    els.source.setAttribute('aria-invalid', 'true');
    els.hint.className = 'hint error';
    els.hint.textContent = e.message;
    return null;
  }
}

/**
 * Must be the first await of a click handler: permissions.request needs the user gesture.
 * Resolves immediately (no prompt) when access is already granted.
 */
async function requestAccess(spec) {
  const origins = [matchPattern(state.tab.url), spec.origin + '/*'].map((o) => o.replace(/:\d+\/\*$/, '/*'));
  const ok = await chrome.permissions.request({ origins: Array.from(new Set(origins)) });
  if (!ok) throw new Error('Access to the page and the source site is needed to scan.');
}

/* ------------------------------------------------------------------ *
 * Scan
 * ------------------------------------------------------------------ */
async function onScan() {
  if (!state.tab || !originOf(state.tab.url)) return setStatus('Open a WordPress page first.', 'error');
  const spec = validateSource();
  if (!spec) {
    els.source.focus();
    return setStatus(els.source.value.trim() ? 'Fix the source URL first.' : 'Enter the source site URL first.', 'error');
  }
  try {
    await requestAccess(spec);
  } catch (e) {
    return setStatus(e.message, 'error');
  }
  setBusy(true);
  setStatus('Scanning…');
  try {
    await rememberSource(spec);
    const scan = await page('scan', spec);
    state.scan = Object.assign(scan, { spec });
    state.context = scan.context;
    renderContext();
    state.filter = 'all';
    renderScan();
    setStatus('');
    if (scan.mode === 'editor' && scan.blocks.length) await page('highlightBlocks', scan.blocks.map((b) => b.clientId));
  } catch (e) {
    setStatus(friendly(e), 'error');
  } finally {
    setBusy(false);
  }
}

function friendly(e) {
  const m = (e && e.message) || String(e);
  if (/Cannot access|cannot be scripted|chrome:\/\/|Missing host permission/i.test(m)) {
    return 'Chrome does not allow access to this page. Open the WordPress site in a normal tab.';
  }
  return m;
}

function counts(findings) {
  const media = findings.filter((f) => f.kind === 'media');
  return {
    media: media.length,
    files: new Set(media.map((f) => Core.guessOriginalUrl(f.url))).size,
    links: findings.length - media.length,
  };
}

function renderScan() {
  const s = state.scan;
  const groups = s.mode === 'editor' ? s.blocks : s.elements;
  const c = counts(s.findings);
  const out = [];

  if (!groups.length) {
    out.push(
      h('div', { class: 'empty' },
        h('div', { class: 'big', text: 'All clear' }),
        h('div', { text: 'Nothing on this ' + (s.mode === 'editor' ? 'post' : 'page') + ' points at ' + s.spec.base.replace(/^https?:\/\//, '') + '.' })
      )
    );
    els.results.replaceChildren(...out);
    return;
  }

  out.push(
    h('div', { class: 'summary' },
      stat(c.media, 'media refs'),
      stat(c.files, c.files === 1 ? 'file' : 'files'),
      stat(c.links, c.links === 1 ? 'other link' : 'other links'),
      stat(groups.length, s.mode === 'editor' ? (groups.length === 1 ? 'block' : 'blocks') : 'elements')
    )
  );

  const tabs = h('div', { class: 'tabs', role: 'group', 'aria-label': 'Filter' });
  for (const [key, label] of [['all', 'All'], ['media', 'Media'], ['link', 'Links']]) {
    tabs.appendChild(
      h('button', {
        type: 'button',
        'aria-pressed': String(state.filter === key),
        onclick: () => {
          state.filter = key;
          renderScan();
        },
        text: label,
      })
    );
  }
  out.push(
    h('div', { class: 'toolbar' }, tabs,
      h('button', { class: 'btn link', type: 'button', onclick: clearHighlights, text: 'Clear highlights' }))
  );

  if (s.mode === 'dom') {
    out.push(h('div', { class: 'callout', text: 'This is the rendered page. To fix block content, open the post in the block editor and use Migrate media.' }));
  }

  for (const g of groups) {
    const hits = g.hits.filter((x) => state.filter === 'all' || x.kind === state.filter);
    if (!hits.length) continue;
    out.push(s.mode === 'editor' ? blockGroup(g, hits) : elementGroup(g, hits));
  }
  els.results.replaceChildren(...out);
}

function stat(n, label) {
  return h('span', { class: 'stat' }, h('b', { text: String(n) }), label);
}

function blockGroup(b, hits) {
  return h('div', { class: 'group' },
    h('div', { class: 'group-head' },
      h('div', null,
        h('div', { class: 'group-title' }, b.title, !b.valid ? h('span', { class: 'badge bad', style: 'margin-left:6px', text: 'invalid' }) : null),
        b.trail ? h('div', { class: 'group-sub', text: b.trail }) : null
      ),
      h('button', { class: 'btn small', type: 'button', onclick: () => locate('block', b.clientId), text: 'Locate' })
    ),
    hits.map(hitRow)
  );
}

function elementGroup(e, hits) {
  return h('div', { class: 'group' },
    h('div', { class: 'group-head' },
      h('div', null,
        h('div', { class: 'group-title', text: '<' + e.tag + '>' + (e.label ? ' ' + e.label : '') }),
        h('div', { class: 'group-sub', text: e.selector + (e.inFrame ? ' · in iframe' : '') })
      ),
      e.visible
        ? h('button', { class: 'btn small', type: 'button', onclick: () => locate('element', e.id), text: 'Locate' })
        : h('span', { class: 'badge dim', text: e.tag === 'meta' || e.tag === 'link' || e.tag === 'script' || e.tag === 'style' ? 'in <head>' : 'hidden' })
    ),
    hits.map(hitRow)
  );
}

function hitRow(x) {
  const isImg = x.kind === 'media' && IMAGE_RE.test(Core.stripQuery(x.url));
  const thumb = isImg
    ? h('img', { class: 'thumb', src: x.url, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer', onerror: (ev) => ev.target.remove() })
    : null;
  return h('div', { class: 'hit' },
    thumb,
    h('div', { class: 'hit-body' },
      h('div', { class: 'hit-file' },
        h('span', { class: 'badge ' + x.kind, text: x.kind === 'media' ? 'media' : 'link' }),
        x.kind === 'media' ? Core.basename(x.url) : shortUrl(x.url)
      ),
      x.kind === 'media' ? h('div', { class: 'hit-url', text: shortUrl(x.url) }) : null,
      h('div', { class: 'hit-path', text: x.path })
    )
  );
}

function shortUrl(u) {
  return u.replace(/^https?:\/\//, '');
}

async function locate(kind, id) {
  try {
    const ok = await page(kind === 'block' ? 'locateBlock' : 'locateElement', id);
    if (!ok) setStatus('Could not find that on the page any more. Scan again.', 'warn');
  } catch (e) {
    setStatus(friendly(e), 'error');
  }
}

async function clearHighlights() {
  try {
    await page('clearHighlights');
  } catch (e) {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ *
 * Migrate
 * ------------------------------------------------------------------ */
async function onMigrate() {
  const spec = validateSource();
  if (!spec) return setStatus('Enter the source site URL first.', 'error');
  try {
    await requestAccess(spec);
  } catch (e) {
    return setStatus(e.message, 'error');
  }
  setBusy(true);
  setStatus('Looking for media to migrate…');
  try {
    await rememberSource(spec);
    const scan = await page('scan', spec);
    state.scan = Object.assign(scan, { spec });
    state.context = scan.context;
    renderContext();
    if (scan.mode !== 'editor') throw new Error('Migration works in the block editor. Open this post or page for editing and try again.');
    if (!scan.context.canUpload) throw new Error('This editor screen has no REST API access (wp.apiFetch), so files cannot be uploaded.');

    const assets = Core.planAssets(scan.findings, scan.pairs);
    const linkCount = scan.findings.filter((f) => f.kind === 'link').length;
    const opts = readOpts();
    let linkBase = '';
    if (opts.updateLinks) {
      try {
        linkBase = resolveLinkTarget(spec);
      } catch (e) {
        throw new Error('The “update page links to” URL is not valid.');
      }
      if (linkBase && Core.createSpec(linkBase).origin === spec.origin) {
        throw new Error('Page links would point back at the source site. Check the “update page links to” URL.');
      }
    }
    const links = opts.updateLinks ? linkPreview(scan, spec, linkBase) : [];
    if (!assets.length && !links.length) {
      setStatus('');
      renderScan();
      if (!scan.findings.length) return;
      return setStatus(
        'No media files to migrate. ' + linkCount + ' page link' + (linkCount === 1 ? '' : 's') +
          ' found: tick “Also update page links” to rewrite them.',
        'warn'
      );
    }
    setStatus('');
    renderPlan(spec, scan, assets, opts, links, linkBase);
  } catch (e) {
    setStatus(friendly(e), 'error');
  } finally {
    setBusy(false);
  }
}

/** Unique link rewrites with the blocks they appear in. */
function linkPreview(scan, spec, base) {
  const byUrl = new Map();
  for (const b of scan.blocks) {
    for (const x of b.hits) {
      if (x.kind !== 'link') continue;
      const to = Core.linkTarget(x.url, spec, base);
      if (!to) continue;
      if (!byUrl.has(x.url)) byUrl.set(x.url, { from: x.url, to, where: [] });
      const w = byUrl.get(x.url).where;
      const label = b.title + ' · ' + x.path;
      if (w.indexOf(label) === -1) w.push(label);
    }
  }
  return Array.from(byUrl.values());
}

function renderPlan(spec, scan, assets, opts, links, linkBase) {
  const target = (scan.context.homeUrl || state.tab.url).replace(/^https?:\/\//, '').replace(/\/$/, '');
  const blocks = scan.blocks.length;
  const start = h('button', { class: 'btn primary', type: 'button', text: 'Start migration' });
  const cancel = h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => renderScan() });
  start.addEventListener('click', () => runMigration(spec, scan, assets, Object.assign({}, opts, { linkBase })));
  const linkCount = links.length;

  const lines = [];
  lines.push(
    assets.length
      ? 'Up to ' + assets.length + ' file' + (assets.length === 1 ? '' : 's') + ' will be copied from ' +
          spec.base.replace(/^https?:\/\//, '') + ' into the media library of ' + target + '.'
      : 'No files to copy.'
  );
  lines.push(
    'Then ' + blocks + ' block' + (blocks === 1 ? '' : 's') + ' in this editor will be updated to use them' +
      (linkCount ? ', and ' + linkCount + ' page link' + (linkCount === 1 ? '' : 's') + ' will point at ' + linkBase.replace(/^https?:\/\//, '') : '') +
      '. Nothing is saved until you save the post.'
  );

  els.results.replaceChildren(
    h('div', { class: 'card' },
      h('div', { class: 'group-title', style: 'margin-bottom:6px', text: 'Ready to migrate' }),
      lines.map((t) => h('p', { class: 'note', style: 'margin:0 0 6px;font-size:12px', text: t })),
      h('div', { class: 'row-actions', style: 'margin-top:10px' }, start, cancel)
    ),
    assets.length ? h('div', { class: 'section-title', text: 'Files' }) : null,
    assets.length
      ? h('div', { class: 'group' },
          assets.map((a) =>
            h('div', { class: 'file-row' },
              IMAGE_RE.test(a.key) ? h('img', { class: 'thumb', src: a.refs[0], alt: '', onerror: (ev) => ev.target.remove() }) : null,
              h('div', { class: 'hit-body' },
                h('div', { class: 'hit-file', text: Core.basename(a.key) }),
                h('div', { class: 'note', text: 'used ' + a.usage + '×' + (a.refs.length > 1 ? ' · ' + a.refs.length + ' sizes' : '') })
              )
            )
          )
        )
      : null,
    links.length ? h('div', { class: 'section-title', text: 'Page links' }) : null,
    links.length
      ? h('div', { class: 'group' },
          links.map((l) =>
            h('div', { class: 'file-row' },
              h('div', { class: 'hit-body' },
                h('div', { class: 'hit-file' }, h('span', { class: 'badge link', text: 'link' }), shortUrl(l.from)),
                h('div', { class: 'hit-url' }, '→ ', h('span', { class: 'to-url', text: shortUrl(l.to) })),
                h('div', { class: 'hit-path', text: l.where.join(', ') })
              )
            )
          )
        )
      : null
  );
  start.focus();
}

async function runMigration(spec, scan, assets, opts) {
  setBusy(true);
  const ctx = scan.context;
  const targetOrigin = originOf(state.tab.url);
  const cacheKey = 'cache:' + targetOrigin + '|' + spec.base;
  const cache = (await chrome.storage.local.get(cacheKey))[cacheKey] || {};

  // Progress UI
  const bar = h('div');
  const rows = assets.map((a) => {
    const stateEl = h('span', { class: 'state pending', text: 'Waiting' });
    const noteEl = h('div', { class: 'note' });
    const row = h('div', { class: 'file-row' },
      h('div', { class: 'hit-body' }, h('div', { class: 'hit-file', text: Core.basename(a.key) }), noteEl),
      stateEl
    );
    return { row, stateEl, noteEl };
  });
  els.results.replaceChildren(
    h('div', { class: 'card' },
      h('div', { class: 'group-title', style: 'margin-bottom:8px', text: 'Migrating…' }),
      h('div', { class: 'progress' }, bar)
    ),
    assets.length ? h('div', { class: 'group' }, rows.map((r) => r.row)) : null
  );

  const urlMap = {};
  const files = [];
  for (let i = 0; i < assets.length; i++) {
    const a = assets[i];
    const ui = rows[i];
    const setRow = (cls, text, note) => {
      ui.stateEl.className = 'state ' + cls;
      ui.stateEl.textContent = text;
      if (note != null) ui.noteEl.textContent = note;
    };
    setRow('working', 'Working', 'Reading source…');
    setStatus('Migrating ' + (i + 1) + ' of ' + assets.length + ': ' + Core.basename(a.key));
    const file = { name: Core.basename(a.key), status: 'failed', refs: a.refs };
    try {
      const r = await migrateAsset(a, spec, opts, ctx, cache, (n) => setRow('working', 'Working', n));
      a.newId = r.media.id;
      for (const ref of a.refs) urlMap[ref] = Core.pickTargetUrl(ref, r.media, r.meta);
      if (r.meta && r.meta.link && r.media.link) {
        const key = Core.normalizeUrl(r.meta.link, spec);
        if (Core.findUrls(r.meta.link, spec).length) urlMap[key] = r.media.link;
      }
      Object.assign(file, { status: r.status, newId: r.media.id, newUrl: r.media.source_url, note: r.note });
      setRow(r.status, r.status === 'uploaded' ? 'Uploaded' : 'Reused', r.note || '#' + r.media.id);
      await chrome.storage.local.set({ [cacheKey]: cache });
    } catch (e) {
      file.error = (e && e.message) || String(e);
      setRow('failed', 'Failed', '');
      ui.noteEl.replaceChildren(h('span', { class: 'err', text: file.error }));
    }
    files.push(file);
    bar.style.width = Math.round(((i + 1) / Math.max(assets.length, 1)) * 100) + '%';
  }

  setStatus('Updating blocks…');
  let applied = { blocks: [] };
  let remaining = [];
  try {
    applied = await page('apply', {
      spec,
      urlMap,
      assets: assets.filter((a) => a.newId).map((a) => ({ refs: a.refs, oldIds: a.oldIds, newId: a.newId })),
      rewriteLinks: !!(opts.updateLinks && opts.linkBase),
      targetBase: opts.linkBase || '',
    });
    const after = await page('scan', spec);
    remaining = after.blocks.flatMap((b) => b.hits.map((x) => ({ title: b.title, clientId: b.clientId, path: x.path, url: x.url, kind: x.kind })));
    await page('highlightBlocks', applied.blocks.map((b) => b.clientId));
    state.scan = Object.assign(after, { spec });
  } catch (e) {
    setStatus('Files were handled, but updating blocks failed: ' + friendly(e), 'error');
  }

  const report = {
    pageTitle: ctx.postTitle || ctx.title,
    pageUrl: state.tab.url,
    source: spec.base,
    target: ctx.homeUrl || targetOrigin,
    when: new Date().toLocaleString(),
    counts: {
      uploaded: files.filter((f) => f.status === 'uploaded').length,
      reused: files.filter((f) => f.status === 'reused').length,
      failed: files.filter((f) => f.status === 'failed').length,
    },
    files,
    blocks: applied.blocks,
    remaining,
  };
  await chrome.storage.local.set({ lastReport: report });
  renderReport(report);
  setBusy(false);
}

async function migrateAsset(asset, spec, opts, ctx, cache, progress) {
  // 1. What does the source site know about this file? (original file, sizes, alt, caption)
  let meta = null;
  try {
    meta = await fetchSourceMeta(asset, spec);
  } catch (e) {
    /* REST API may be off or private; we fall back to the URL */
  }
  if (meta && meta.id && asset.oldIds.indexOf(meta.id) === -1) asset.oldIds.push(meta.id);

  // 2. Already migrated by an earlier run?
  const key = Core.stripQuery((meta && meta.source_url) || asset.key);
  if (cache[key]) {
    progress('Checking earlier upload…');
    const media = await page('getMedia', cache[key]);
    if (media) return { media, meta, status: 'reused', note: 'From an earlier run · #' + media.id };
  }

  // 3. Download from the source.
  progress('Downloading…');
  const file = await downloadSource(Core.downloadCandidates(asset, meta));

  // 4. Same file already in the target library?
  if (opts.reuse) {
    progress('Checking media library…');
    try {
      const list = await page('searchMedia', Core.fileStem(file.url));
      const info = { filename: file.filename, filesize: file.blob.size, width: file.width, height: file.height };
      const hit = list.find((m) => Core.isSameMedia(m, info));
      if (hit) {
        cache[key] = hit.id;
        return { media: hit, meta, status: 'reused', note: 'Already in media library · #' + hit.id };
      }
    } catch (e) {
      /* search failing shouldn't block the upload */
    }
  }

  // 5. Upload.
  progress('Uploading ' + formatBytes(file.blob.size) + '…');
  const fields = opts.meta && meta ? metaFields(meta) : {};
  const media = await uploadToPage(file, fields, opts.attach ? ctx.postId : null, progress);
  cache[key] = media.id;
  return { media, meta, status: 'uploaded', note: '#' + media.id + ' · ' + formatBytes(file.blob.size) };
}

function restUrl(spec, route, query) {
  return spec.base + '/?rest_route=' + encodeURIComponent(route) + (query ? '&' + query : '');
}

async function sourceJson(url) {
  const r = await fetch(url, { credentials: 'include', cache: 'no-store' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  if (!/json/i.test(r.headers.get('content-type') || '')) throw new Error('Not JSON');
  return r.json();
}

async function fetchSourceMeta(asset, spec) {
  for (const id of asset.oldIds) {
    try {
      const m = await sourceJson(restUrl(spec, '/wp/v2/media/' + id));
      if (Core.metaMatchesAsset(m, asset)) return m;
    } catch (e) {
      /* try the next one */
    }
  }
  const list = await sourceJson(restUrl(spec, '/wp/v2/media', 'per_page=20&search=' + encodeURIComponent(Core.fileStem(asset.key))));
  return (Array.isArray(list) && list.find((m) => Core.metaMatchesAsset(m, asset))) || null;
}

function htmlToText(html) {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  return (doc.body.textContent || '').trim();
}

function metaFields(meta) {
  return {
    title: htmlToText(meta.title && (meta.title.raw || meta.title.rendered)),
    alt_text: meta.alt_text || '',
    caption: htmlToText(meta.caption && (meta.caption.raw || meta.caption.rendered)),
  };
}

const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  svg: 'image/svg+xml', ico: 'image/x-icon', pdf: 'application/pdf', mp4: 'video/mp4', webm: 'video/webm',
  mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
  zip: 'application/zip', json: 'application/json', txt: 'text/plain', csv: 'text/csv',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

async function downloadSource(candidates) {
  const errors = [];
  for (const url of candidates) {
    try {
      const r = await fetch(url, { credentials: 'include', cache: 'no-store' });
      if (!r.ok) {
        errors.push(Core.basename(url) + ': HTTP ' + r.status);
        continue;
      }
      const ct = (r.headers.get('content-type') || '').split(';')[0].trim();
      if (/^text\/html$/i.test(ct)) {
        errors.push(Core.basename(url) + ': got a web page instead of a file (login wall?)');
        continue;
      }
      let blob = await r.blob();
      const ext = (/\.([a-z0-9]+)$/i.exec(Core.basename(url)) || [])[1] || '';
      const type = ct && ct !== 'application/octet-stream' ? ct : MIME_BY_EXT[ext.toLowerCase()] || ct;
      if (type && blob.type !== type) blob = new Blob([blob], { type });
      let width = null;
      let height = null;
      if (/^image\//.test(type) && !/svg/.test(type)) {
        try {
          const bmp = await createImageBitmap(blob);
          width = bmp.width;
          height = bmp.height;
          bmp.close();
        } catch (e) {
          /* not decodable here; fine */
        }
      }
      // Upload the original under its clean name: WordPress re-creates "-scaled" itself.
      const filename = Core.basename(url).replace(/-scaled(\.[a-z0-9]+)$/i, '$1');
      return { url, blob, filename, width, height };
    } catch (e) {
      errors.push(Core.basename(url) + ': ' + (e.message || 'network error'));
    }
  }
  throw new Error('Could not download from source. ' + errors.join(' · '));
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

async function uploadToPage(file, fields, postId, progress) {
  const id = 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const bytes = new Uint8Array(await file.blob.arrayBuffer());
  const total = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
  for (let i = 0; i < total; i++) {
    if (total > 1) progress('Sending ' + Math.round((i / total) * 100) + '%…');
    await page('putChunk', id, i, bytesToBase64(bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES)));
  }
  progress('Uploading ' + formatBytes(bytes.length) + ' (the site is creating image sizes)…');
  return page('uploadChunks', { id, filename: file.filename, type: file.blob.type, fields, postId });
}

function formatBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

/* ------------------------------------------------------------------ *
 * Report
 * ------------------------------------------------------------------ */
function renderReport(r) {
  const c = r.counts;
  const failed = c.failed > 0;
  const remainingMedia = r.remaining.filter((x) => x.kind === 'media').length;
  setStatus(
    r.blocks.length
      ? 'Done. ' + r.blocks.length + ' block' + (r.blocks.length === 1 ? '' : 's') + ' updated. Review the post, then save it.'
      : failed
        ? 'Some files failed, so no blocks were changed.'
        : 'Done. No block needed changes.',
    failed || remainingMedia ? 'warn' : 'ok'
  );

  const copyBtn = h('button', { class: 'btn', type: 'button', text: 'Copy report' });
  copyBtn.addEventListener('click', async () => {
    await navigator.clipboard.writeText(Core.markdownReport(r));
    copyBtn.textContent = 'Copied ✓';
    setTimeout(() => (copyBtn.textContent = 'Copy report'), 1500);
  });
  const saveBtn = h('button', { class: 'btn primary', type: 'button', text: 'Save post' });
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';
    try {
      await page('savePost');
      saveBtn.textContent = 'Saved ✓';
    } catch (e) {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save post';
      setStatus(friendly(e), 'error');
    }
  });

  const out = [
    h('div', { class: 'summary' },
      stat(c.uploaded, 'uploaded'),
      stat(c.reused, 'reused'),
      c.failed ? stat(c.failed, 'failed') : null,
      stat(r.blocks.length, r.blocks.length === 1 ? 'block updated' : 'blocks updated'),
      stat(r.remaining.length, 'still on source')
    ),
    h('div', { class: 'row-actions' },
      r.blocks.length ? saveBtn : null,
      copyBtn,
      h('button', { class: 'btn', type: 'button', text: 'Scan again', onclick: onScan })
    ),
    r.blocks.length
      ? h('p', { class: 'note', style: 'margin:0', text: 'Changes are in the editor only until you save. Undo (⌘/Ctrl+Z) reverts the block changes; uploaded files stay in the media library.' })
      : null,
  ];

  if (r.files.length) {
    out.push(h('div', { class: 'section-title', text: 'Files' }));
    out.push(
      h('div', { class: 'group' },
        r.files.map((f) =>
          h('div', { class: 'file-row' },
            f.newUrl && IMAGE_RE.test(f.newUrl) ? h('img', { class: 'thumb', src: f.newUrl, alt: '', onerror: (ev) => ev.target.remove() }) : null,
            h('div', { class: 'hit-body' },
              h('div', { class: 'hit-file', text: f.name }),
              f.error ? h('div', { class: 'err', text: f.error }) : h('div', { class: 'hit-url', text: f.newUrl ? shortUrl(f.newUrl) : '' }),
              f.note && !f.error ? h('div', { class: 'note', text: f.note }) : null
            ),
            h('span', { class: 'state ' + f.status, text: f.status === 'uploaded' ? 'Uploaded' : f.status === 'reused' ? 'Reused' : 'Failed' })
          )
        )
      )
    );
  }

  if (r.blocks.length) {
    out.push(h('div', { class: 'section-title', text: 'Blocks updated' }));
    for (const b of r.blocks) {
      out.push(
        h('div', { class: 'group' },
          h('div', { class: 'group-head' },
            h('div', null,
              h('div', { class: 'group-title', text: b.title }),
              b.trail ? h('div', { class: 'group-sub', text: b.trail }) : null
            ),
            h('button', { class: 'btn small', type: 'button', onclick: () => locate('block', b.clientId), text: 'Locate' })
          ),
          dedupeChanges(b.changes).map((ch) =>
            h('div', { class: 'change' },
              h('span', { text: ch.path + ': ' }),
              h('span', { text: shortVal(ch.from) + ' → ' }),
              h('span', { class: 'to', text: shortVal(ch.to) })
            )
          )
        )
      );
    }
  }

  if (r.remaining.length) {
    out.push(h('div', { class: 'section-title', text: 'Still pointing at the source' }));
    const byBlock = new Map();
    for (const x of r.remaining) {
      if (!byBlock.has(x.clientId)) byBlock.set(x.clientId, { title: x.title, clientId: x.clientId, valid: true, hits: [] });
      byBlock.get(x.clientId).hits.push(x);
    }
    for (const g of byBlock.values()) out.push(blockGroup(g, g.hits));
  }

  els.results.replaceChildren(...out.filter(Boolean));
}

function dedupeChanges(changes) {
  const seen = new Set();
  return changes.filter((c) => {
    const k = c.path + '|' + c.from + '|' + c.to;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function shortVal(v) {
  const s = String(v);
  if (/^https?:\/\//.test(s)) {
    const name = Core.basename(s);
    return name || shortUrl(s);
  }
  return s;
}

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */
els.scanBtn.addEventListener('click', onScan);
els.migrateBtn.addEventListener('click', onMigrate);
els.source.addEventListener('input', validateSource);
els.source.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') onScan();
});
[els.optReuse, els.optMeta, els.optAttach, els.optLinks].forEach((el) => el.addEventListener('change', readOpts));
els.optLinks.addEventListener('change', () => (els.linkTarget.disabled = !els.optLinks.checked));
els.linkTarget.addEventListener('change', rememberLinkTarget);
els.source.addEventListener('input', updateLinkTargetPlaceholder);

chrome.tabs.onActivated.addListener(() => refreshTab(false));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (state.tab && tabId === state.tab.id && info.status === 'complete') refreshTab(false);
});
chrome.windows.onFocusChanged.addListener(() => refreshTab(false));

loadSettings().then(() => refreshTab(true));
