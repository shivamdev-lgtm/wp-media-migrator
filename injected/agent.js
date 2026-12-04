/**
 * WP Media Migrator — in-page agent.
 *
 * Injected into the page's MAIN world (after lib/core.js) so it can use the page's own
 * `wp.data` stores and authenticated `wp.apiFetch`. The side panel drives it via
 * chrome.scripting.executeScript → window.__WPMM__.call(method, args).
 */
(function () {
  'use strict';
  const Core = window.WPMMCore;
  if (!Core) throw new Error('WPMMCore missing');
  if (window.__WPMM__ && window.__WPMM__.version === Core.VERSION) return;

  const HIT_ATTR = 'data-wpmm-hit';
  const STYLE_ID = 'wpmm-highlight-style';
  const chunks = Object.create(null);

  /* ---------------- context ---------------- */

  function wpData() {
    const wp = window.wp;
    return wp && wp.data && typeof wp.data.select === 'function' ? wp.data : null;
  }

  function blockEditor() {
    const data = wpData();
    if (!data) return null;
    try {
      const sel = data.select('core/block-editor');
      if (!sel || typeof sel.getBlocks !== 'function') return null;
      const onEditorScreen = document.querySelector(
        '.block-editor, .edit-post-layout, .edit-site, .editor-styles-wrapper, iframe[name="editor-canvas"], .block-editor-block-list__layout'
      );
      return onEditorScreen ? sel : null;
    } catch (e) {
      return null;
    }
  }

  function wpVersion() {
    const m = /\bbranch-(\d+)-(\d+)\b/.exec(document.body ? document.body.className : '');
    return m ? [+m[1], +m[2]] : null;
  }

  function getContext() {
    const be = blockEditor();
    const ctx = {
      url: location.href,
      origin: location.origin,
      title: document.title,
      mode: be ? 'editor' : 'dom',
      canUpload: !!(be && window.wp && window.wp.apiFetch),
      wpVersion: wpVersion(),
      homeUrl: null,
    };
    if (be) {
      const data = wpData();
      try {
        const ed = data.select('core/editor');
        if (ed && ed.getCurrentPostId) {
          ctx.postId = ed.getCurrentPostId();
          ctx.postType = ed.getCurrentPostType();
          const t = ed.getEditedPostAttribute && ed.getEditedPostAttribute('title');
          ctx.postTitle = typeof t === 'string' ? t : t && t.raw;
          ctx.isDirty = !!(ed.isEditedPostDirty && ed.isEditedPostDirty());
        }
      } catch (e) {
        /* site editor / custom screens */
      }
      try {
        const base = data.select('core').getEntityRecord('root', '__unstableBase');
        if (base && base.home) ctx.homeUrl = base.home;
      } catch (e) {
        /* ignore */
      }
    }
    if (!ctx.homeUrl) {
      const api = document.querySelector('link[rel="https://api.w.org/"]');
      ctx.homeUrl = location.origin;
      if (api && api.href) ctx.homeUrl = api.href.replace(/\/(wp-json\/?|\?rest_route=.*)$/, '').replace(/\/index\.php$/, '');
    }
    return ctx;
  }

  /* ---------------- blocks ---------------- */

  function blockTitle(name) {
    try {
      const t = window.wp.blocks.getBlockType(name);
      if (t && t.title) return t.title;
    } catch (e) {
      /* ignore */
    }
    return name;
  }

  function flatBlocks() {
    const be = blockEditor();
    if (!be) throw new Error('Open this post in the block editor to use this.');
    const out = [];
    const walk = (blocks, trail) => {
      for (const b of blocks || []) {
        out.push({ block: b, trail });
        let inner = b.innerBlocks;
        if ((!inner || !inner.length) && be.getBlocks) {
          // Controlled inner blocks (template parts, synced patterns) aren't always in the tree.
          try {
            inner = be.getBlocks(b.clientId);
          } catch (e) {
            /* ignore */
          }
        }
        walk(inner, trail.concat(blockTitle(b.name)));
      }
    };
    walk(be.getBlocks(), []);
    return out;
  }

  function blockLabel(b) {
    const a = b.attributes || {};
    if (a.metadata && a.metadata.name) return a.metadata.name;
    return blockTitle(b.name);
  }

  function scanBlocks(spec) {
    const findings = [];
    const pairs = [];
    const blocks = [];
    for (const { block, trail } of flatBlocks()) {
      const attrs = block.attributes || {};
      const hits = [];
      for (const k of Object.keys(attrs)) Core.scanValue(attrs[k], spec, k, hits);
      if (!hits.length) continue;
      Core.collectIdPairs(attrs, spec, pairs);
      blocks.push({
        clientId: block.clientId,
        name: block.name,
        title: blockLabel(block),
        trail: trail.join(' › '),
        valid: block.isValid !== false,
        hits: hits.map((h) => ({ path: h.path, url: h.url, kind: h.kind })),
      });
      for (const h of hits) findings.push({ url: h.url, kind: h.kind });
    }
    return { mode: 'editor', context: getContext(), blocks, findings, pairs };
  }

  function applyMigration(opts) {
    const be = blockEditor();
    const ctx = Core.makeRewriteContext(opts);
    const updates = {};
    const report = [];
    for (const { block, trail } of flatBlocks()) {
      const attrs = block.attributes || {};
      const changed = {};
      const changes = [];
      // Rewrite the attributes object as a whole so top-level id keys (image/cover `id`,
      // media-text `mediaId`) are remapped together with the URL next to them.
      const next = Core.rewriteValue(attrs, ctx, '', changes);
      if (next !== attrs) {
        for (const k of Object.keys(next)) if (next[k] !== attrs[k]) changed[k] = next[k];
      }
      if (!Object.keys(changed).length) continue;
      updates[block.clientId] = changed;
      report.push({
        clientId: block.clientId,
        name: block.name,
        title: blockLabel(block),
        trail: trail.join(' › '),
        changes,
      });
    }
    const ids = Object.keys(updates);
    if (ids.length) {
      const dispatch = window.wp.data.dispatch('core/block-editor');
      const v = wpVersion();
      // updateBlockAttributes(ids, map, uniqueByBlock) applies every change as one undo step (WP 6.1+).
      if (v && (v[0] > 6 || (v[0] === 6 && v[1] >= 1))) {
        dispatch.updateBlockAttributes(ids, updates, true);
      } else {
        ids.forEach((id) => dispatch.updateBlockAttributes(id, updates[id]));
      }
      // Sanity check: make sure the batch call wasn't misread as "same attrs for every block".
      const first = be.getBlockAttributes(ids[0]) || {};
      if (Object.prototype.hasOwnProperty.call(first, ids[0])) {
        ids.forEach((id) => dispatch.updateBlockAttributes(id, updates[id]));
      }
    }
    return { blocks: report };
  }

  /* ---------------- DOM (front-end) ---------------- */

  function sameOriginDocs() {
    const docs = [document];
    document.querySelectorAll('iframe').forEach((f) => {
      try {
        if (f.contentDocument && f.contentDocument.documentElement) docs.push(f.contentDocument);
      } catch (e) {
        /* cross-origin */
      }
    });
    return docs;
  }

  function describeEl(el) {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const cls = (typeof el.className === 'string' ? el.className : '')
      .split(/\s+/)
      .filter((c) => c && !c.startsWith('wpmm'))
      .slice(0, 2);
    if (cls.length) s += '.' + cls.join('.');
    const alt = el.getAttribute && (el.getAttribute('alt') || el.getAttribute('aria-label') || el.getAttribute('title'));
    const text = !alt && el.tagName === 'A' ? (el.textContent || '').trim().slice(0, 40) : '';
    return { selector: s, label: alt || text || '' };
  }

  function isVisible(el) {
    if (el.closest && el.closest('head')) return false;
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ checkOpacity: false });
    return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  }

  function scanDom(spec) {
    clearHighlights();
    const elements = [];
    const findings = [];
    let n = 0;
    const docsWithHits = new Set();
    for (const doc of sameOriginDocs()) {
      const all = doc.querySelectorAll('*');
      for (const el of all) {
        const hits = [];
        for (const attr of Array.from(el.attributes || [])) {
          if (attr.name.startsWith('data-wpmm')) continue;
          for (const f of Core.findUrls(attr.value, spec)) hits.push({ path: attr.name, url: f.url, kind: f.kind });
        }
        if (el.tagName === 'STYLE' || el.tagName === 'SCRIPT') {
          for (const f of Core.findUrls(el.textContent, spec)) {
            hits.push({ path: el.tagName === 'STYLE' ? 'inline CSS' : 'inline script', url: f.url, kind: f.kind });
          }
        }
        if (!hits.length) continue;
        const id = String(++n);
        el.setAttribute(HIT_ATTR, id);
        docsWithHits.add(doc);
        const d = describeEl(el);
        elements.push({
          id,
          tag: el.tagName.toLowerCase(),
          selector: d.selector,
          label: d.label,
          visible: isVisible(el),
          inFrame: doc !== document,
          hits,
        });
        for (const h of hits) findings.push({ url: h.url, kind: h.kind });
      }
    }
    docsWithHits.forEach((doc) => addHighlightStyle(doc, '[' + HIT_ATTR + ']'));
    return { mode: 'dom', context: getContext(), elements, findings };
  }

  /* ---------------- highlight / locate ---------------- */

  function canvasDoc() {
    const f = document.querySelector('iframe[name="editor-canvas"]');
    try {
      if (f && f.contentDocument) return f.contentDocument;
    } catch (e) {
      /* ignore */
    }
    return document;
  }

  function addHighlightStyle(doc, selector) {
    let st = doc.getElementById(STYLE_ID);
    if (!st) {
      st = doc.createElement('style');
      st.id = STYLE_ID;
      (doc.head || doc.documentElement).appendChild(st);
    }
    st.textContent =
      selector + '{outline:3px dashed #e5484d !important;outline-offset:2px !important;}' +
      '.wpmm-flash{outline:4px solid #e5484d !important;outline-offset:4px !important;' +
      'box-shadow:0 0 0 9999px rgba(229,72,77,.12) !important;transition:outline-offset .2s;}';
  }

  function clearHighlights() {
    for (const doc of sameOriginDocs().concat(canvasDoc())) {
      const st = doc.getElementById(STYLE_ID);
      if (st) st.remove();
      doc.querySelectorAll('[' + HIT_ATTR + ']').forEach((el) => el.removeAttribute(HIT_ATTR));
      doc.querySelectorAll('.wpmm-flash').forEach((el) => el.classList.remove('wpmm-flash'));
    }
    return true;
  }

  function highlightBlocks(clientIds) {
    const doc = canvasDoc();
    const st = doc.getElementById(STYLE_ID);
    if (st) st.remove();
    if (!clientIds || !clientIds.length) return true;
    addHighlightStyle(doc, clientIds.map((id) => '[data-block="' + id + '"]').join(','));
    return true;
  }

  function flash(el) {
    if (!el) return false;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('wpmm-flash');
    setTimeout(() => el.classList.remove('wpmm-flash'), 1800);
    return true;
  }

  function locateBlock(clientId) {
    try {
      window.wp.data.dispatch('core/block-editor').selectBlock(clientId);
    } catch (e) {
      /* ignore */
    }
    const doc = canvasDoc();
    // Give the editor a frame to expand collapsed parents before scrolling.
    return new Promise((resolve) =>
      setTimeout(() => resolve(flash(doc.querySelector('[data-block="' + clientId + '"]'))), 60)
    );
  }

  function locateElement(id) {
    for (const doc of sameOriginDocs()) {
      const el = doc.querySelector('[' + HIT_ATTR + '="' + id + '"]');
      if (el) return flash(el);
    }
    return false;
  }

  /* ---------------- media (target site REST via wp.apiFetch) ---------------- */

  function slimMedia(m) {
    if (!m || !m.id) return null;
    const md = m.media_details || {};
    const sizes = {};
    for (const [k, s] of Object.entries(md.sizes || {})) {
      if (s && s.source_url) sizes[k] = { source_url: s.source_url, width: s.width, height: s.height };
    }
    return {
      id: m.id,
      source_url: m.source_url,
      link: m.link,
      mime_type: m.mime_type,
      title: m.title && (m.title.raw || m.title.rendered),
      media_details: {
        width: md.width,
        height: md.height,
        filesize: md.filesize,
        original_image: md.original_image,
        sizes,
      },
    };
  }

  function api() {
    if (!window.wp || !window.wp.apiFetch) throw new Error('wp.apiFetch is not available on this page.');
    return window.wp.apiFetch;
  }

  async function getMedia(id) {
    try {
      return slimMedia(await api()({ path: '/wp/v2/media/' + id + '?context=edit' }));
    } catch (e) {
      return null;
    }
  }

  async function searchMedia(term) {
    const list = await api()({
      path: '/wp/v2/media?per_page=50&context=edit&search=' + encodeURIComponent(term),
    });
    return (list || []).map(slimMedia).filter(Boolean);
  }

  function putChunk(id, index, b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    (chunks[id] = chunks[id] || [])[index] = bytes;
    return true;
  }

  async function uploadChunks(opts) {
    const parts = chunks[opts.id];
    delete chunks[opts.id];
    if (!parts || !parts.length) throw new Error('Upload data went missing, please retry.');
    const file = new File(parts, opts.filename, { type: opts.type || 'application/octet-stream' });
    const fd = new FormData();
    fd.append('file', file, opts.filename);
    const f = opts.fields || {};
    if (f.title) fd.append('title', f.title);
    if (f.alt_text) fd.append('alt_text', f.alt_text);
    if (f.caption) fd.append('caption', f.caption);
    if (f.description) fd.append('description', f.description);
    if (opts.postId) fd.append('post', String(opts.postId));
    try {
      const media = await api()({ path: '/wp/v2/media', method: 'POST', body: fd });
      return slimMedia(media);
    } catch (e) {
      throw new Error((e && (e.message || e.code)) || 'Upload failed');
    }
  }

  function savePost() {
    const d = window.wp.data.dispatch('core/editor');
    if (!d || !d.savePost) throw new Error('Nothing to save on this screen.');
    return Promise.resolve(d.savePost()).then(() => true);
  }

  /* ---------------- dispatcher ---------------- */

  const methods = {
    context: getContext,
    scan(spec) {
      return blockEditor() ? scanBlocks(spec) : scanDom(spec);
    },
    apply: applyMigration,
    highlightBlocks,
    clearHighlights,
    locateBlock,
    locateElement,
    getMedia,
    searchMedia,
    putChunk,
    uploadChunks,
    savePost,
  };

  window.__WPMM__ = {
    version: Core.VERSION,
    async call(method, args) {
      try {
        if (!methods[method]) throw new Error('Unknown method ' + method);
        const value = await methods[method].apply(null, args || []);
        return { ok: true, value: value === undefined ? null : value };
      } catch (e) {
        return { ok: false, error: (e && e.message) || String(e) };
      }
    },
  };
})();
