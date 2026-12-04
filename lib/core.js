/**
 * WP Media Migrator — pure logic shared by the side panel and the in-page agent.
 *
 * No DOM, no `wp`, no chrome.* in here, so it runs in the page (MAIN world),
 * in the extension side panel and in Node (unit tests).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WPMMCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERSION = '1.0.0';

  /* ------------------------------------------------------------------ *
   * Source-site matcher
   * ------------------------------------------------------------------ */

  /**
   * Turn user input ("preprod.example.com", "http://mysite.local/", "http://localhost:8888/wp")
   * into a serialisable spec.
   */
  function createSpec(input) {
    let raw = String(input || '').trim();
    if (!raw) throw new Error('Enter the source (preprod/local) site URL.');
    if (raw.startsWith('//')) raw = 'https:' + raw;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = 'https://' + raw;
    let u;
    try {
      u = new URL(raw);
    } catch (e) {
      throw new Error('"' + input + '" is not a valid URL.');
    }
    if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) source sites are supported.');
    let basePath = u.pathname.replace(/\/+$/, '');
    // People often paste a deep link to a file or wp-admin. Keep only the install root.
    const cut = basePath.search(/\/(wp-content|wp-admin|wp-json|wp-includes|app\/uploads)(\/|$)/);
    if (cut >= 0) basePath = basePath.slice(0, cut);
    return {
      protocol: u.protocol, // "https:"
      host: u.host.toLowerCase(), // includes port when present
      hostname: u.hostname.toLowerCase(),
      basePath, // "" or "/subdir"
      origin: u.protocol + '//' + u.host.toLowerCase(),
      base: u.protocol + '//' + u.host.toLowerCase() + basePath,
    };
  }

  function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
  }

  // "/" or the JSON-escaped "\/".
  const SLASH = '(?:\\\\/|/)';
  // URL body characters. Stops at whitespace, quotes, angle brackets, parens (CSS url()),
  // commas (srcset) and backslashes that aren't part of an escaped slash.
  const BODY = '(?:\\\\/|[^\\s"\'<>()\\\\,`])*';

  const reCache = new Map();
  function urlRegex(spec) {
    const key = spec.host + spec.basePath;
    let src = reCache.get(key);
    if (!src) {
      const pathPart = spec.basePath
        ? spec.basePath.split('/').filter(Boolean).map((p) => SLASH + escapeRe(p)).join('')
        : '';
      src =
        '(?:https?:)?' + SLASH + SLASH + escapeRe(spec.host) + pathPart +
        // the host/path must end here: no "preprod.example.com.evil.com", no ":80801"
        '(?=$|[/\\\\?#"\'\\s<>(),`]|[.;:!](?![a-z0-9-])|&(?:amp|quot|#0?39);)' +
        '(?:(?:' + SLASH + '|\\?|#)' + BODY + ')?';
      reCache.set(key, src);
    }
    return new RegExp(src, 'gi');
  }

  /** Make a matched URL absolute, unescaped and comparable. */
  function normalizeUrl(raw, spec) {
    let u = raw.replace(/\\\//g, '/').replace(/&amp;/g, '&').replace(/&#0?38;/g, '&');
    if (u.startsWith('//')) u = spec.protocol + u;
    // Treat http/https variants of the source host as the same thing.
    u = u.replace(/^https?:/i, spec.protocol);
    const hash = u.indexOf('#');
    if (hash >= 0) u = u.slice(0, hash);
    // Lowercase only the scheme + host part.
    const m = /^(https?:\/\/[^/?#]+)(.*)$/i.exec(u);
    if (m) u = m[1].toLowerCase() + m[2];
    return u;
  }

  const TRAILING_PUNCT = /[.;:!?]+$/;

  /** Find every source-site URL inside a string. */
  function findUrls(str, spec) {
    if (typeof str !== 'string' || !str) return [];
    const needle = spec.hostname;
    if (str.toLowerCase().indexOf(needle) === -1) return [];
    const re = urlRegex(spec);
    const out = [];
    let m;
    while ((m = re.exec(str))) {
      let raw = m[0];
      const trail = TRAILING_PUNCT.exec(raw);
      if (trail) raw = raw.slice(0, -trail[0].length);
      // Strip HTML-escaped closing quote that slipped in ("...jpg&quot;").
      raw = raw.replace(/&(quot|#0?39);.*$/, '');
      if (!raw) continue;
      const url = normalizeUrl(raw, spec);
      out.push({ raw, url, index: m.index, kind: isMediaUrl(url) ? 'media' : 'link' });
      if (m[0].length === 0) re.lastIndex++;
    }
    return out;
  }

  function pathname(url) {
    const m = /^[a-z]+:\/\/[^/?#]*([^?#]*)/i.exec(url);
    return m ? m[1] : url.split(/[?#]/)[0];
  }

  /** A file in an uploads dir (wp-content/uploads, Bedrock app/uploads, multisite uploads/sites/N). */
  function isMediaUrl(url) {
    return /\/uploads\/.+\.[a-z0-9]{2,5}$/i.test(pathname(url));
  }

  function basename(url) {
    const p = pathname(url);
    const name = p.slice(p.lastIndexOf('/') + 1);
    try {
      return decodeURIComponent(name);
    } catch (e) {
      return name;
    }
  }

  function stripQuery(url) {
    return url.split(/[?#]/)[0];
  }

  const DIMS_RE = /-(\d{1,5})x(\d{1,5})(\.[a-z0-9]{2,5})$/i;

  /** "hero-1024x768.jpg" -> {width:1024, height:768} */
  function parseDims(url) {
    const m = DIMS_RE.exec(stripQuery(url));
    return m ? { width: +m[1], height: +m[2] } : null;
  }

  /** Best guess at the full-size file for a WP size variant. */
  function guessOriginalUrl(url) {
    return stripQuery(url).replace(DIMS_RE, '$3');
  }

  /** "hero-1024x768.jpg" / "hero-scaled.jpg" / "hero.jpg" -> "hero" */
  function fileStem(url) {
    return basename(guessOriginalUrl(url))
      .replace(/\.[a-z0-9]{2,5}$/i, '')
      .replace(/-(scaled|rotated)$/i, '');
  }

  /* ------------------------------------------------------------------ *
   * Value walking (block attributes)
   * ------------------------------------------------------------------ */

  function isRichText(v) {
    return !!v && typeof v === 'object' && typeof v.toHTMLString === 'function';
  }

  function isPlainObject(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v) || isRichText(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === null || proto === Object.prototype;
  }

  function asString(v) {
    if (typeof v === 'string') return v;
    if (isRichText(v)) {
      try {
        return v.toHTMLString();
      } catch (e) {
        return null;
      }
    }
    return null;
  }

  function fromString(orig, s) {
    if (typeof orig === 'string') return s;
    const C = orig && orig.constructor;
    if (C && typeof C.fromHTMLString === 'function') return C.fromHTMLString(s);
    return s;
  }

  const ID_KEYS = [
    'id', 'mediaId', 'imageId', 'attachmentId', 'attachment_id', 'image_id', 'media_id',
    'videoId', 'audioId', 'fileId', 'backgroundImageId', 'bgImageId',
  ];

  // Keys that hold "the" media URL of an object, in order of preference.
  const PRIMARY_URL_KEYS = [
    'url', 'src', 'mediaUrl', 'imageUrl', 'image_url', 'source_url', 'backgroundImage', 'image', 'poster', 'href',
  ];

  /**
   * The media URL(s) an id key next to them most likely refers to.
   * HTML strings are ignored (their <img> tags carry their own wp-image-N ids).
   * Returns [] when ambiguous.
   */
  function pairableMediaUrls(obj, spec) {
    const direct = [];
    for (const k of Object.keys(obj)) {
      const s = asString(obj[k]);
      if (s === null || s.indexOf('<') >= 0) continue;
      for (const f of findUrls(s, spec)) if (f.kind === 'media') direct.push({ key: k, url: f.url });
    }
    if (!direct.length) return [];
    const groups = new Set(direct.map((d) => guessOriginalUrl(d.url)));
    if (groups.size === 1) return direct.map((d) => d.url);
    for (const k of PRIMARY_URL_KEYS) {
      const hit = direct.find((d) => d.key === k);
      if (hit) {
        const g = guessOriginalUrl(hit.url);
        return direct.filter((d) => guessOriginalUrl(d.url) === g).map((d) => d.url);
      }
    }
    return [];
  }

  function toId(v) {
    if (typeof v === 'number' && v > 0 && Number.isInteger(v)) return v;
    if (typeof v === 'string' && /^\d+$/.test(v) && +v > 0) return +v;
    return null;
  }

  /**
   * Collect every source URL in a (possibly nested) value.
   * Returns [{path, raw, url, kind}]
   */
  function scanValue(value, spec, path, out) {
    out = out || [];
    const s = asString(value);
    if (s !== null) {
      for (const f of findUrls(s, spec)) out.push({ path, raw: f.raw, url: f.url, kind: f.kind });
      return out;
    }
    if (Array.isArray(value)) {
      value.forEach((v, i) => scanValue(v, spec, path + '[' + i + ']', out));
    } else if (isPlainObject(value)) {
      for (const k of Object.keys(value)) scanValue(value[k], spec, path ? path + '.' + k : k, out);
    }
    return out;
  }

  /**
   * Find (sourceAttachmentId, mediaUrl) pairs: objects that carry an id key next to a source
   * media URL (image/cover/media-text/gallery images/background images/…) and
   * <img class="wp-image-N" src="…"> tags inside HTML strings.
   */
  function collectIdPairs(value, spec, out) {
    out = out || [];
    const s = asString(value);
    if (s !== null) {
      if (s.indexOf('<img') >= 0) {
        const tagRe = /<img\b[^>]*>/gi;
        let m;
        while ((m = tagRe.exec(s))) {
          const tag = m[0];
          const idm = /\bwp-image-(\d+)\b/.exec(tag) || /\bdata-id=["']?(\d+)/.exec(tag);
          if (!idm) continue;
          const media = findUrls(tag, spec).filter((f) => f.kind === 'media');
          for (const f of media) out.push({ id: +idm[1], url: f.url });
        }
      }
      return out;
    }
    if (Array.isArray(value)) {
      value.forEach((v) => collectIdPairs(v, spec, out));
    } else if (isPlainObject(value)) {
      const direct = pairableMediaUrls(value, spec);
      if (direct.length) {
        for (const k of ID_KEYS) {
          const id = toId(value[k]);
          if (id) for (const u of direct) out.push({ id, url: u });
        }
      }
      for (const k of Object.keys(value)) collectIdPairs(value[k], spec, out);
    }
    return out;
  }

  /* ------------------------------------------------------------------ *
   * Planning
   * ------------------------------------------------------------------ */

  /**
   * Group media references into "assets": one asset per original file, so
   * hero.jpg, hero-300x200.jpg and hero-1024x768.jpg become a single upload.
   */
  function planAssets(findings, pairs) {
    const byKey = new Map();
    for (const f of findings) {
      if (f.kind !== 'media') continue;
      const key = guessOriginalUrl(f.url);
      let a = byKey.get(key);
      if (!a) {
        a = { key, refs: [], oldIds: [], usage: 0 };
        byKey.set(key, a);
      }
      if (a.refs.indexOf(f.url) === -1) a.refs.push(f.url);
      a.usage++;
    }
    for (const p of pairs || []) {
      const a = byKey.get(guessOriginalUrl(p.url));
      if (a && a.oldIds.indexOf(p.id) === -1) a.oldIds.push(p.id);
    }
    return Array.from(byKey.values());
  }

  /** URLs to try, best first, when downloading an asset's file from the source. */
  function downloadCandidates(asset, meta) {
    const list = [];
    const push = (u) => {
      if (u && list.indexOf(u) === -1) list.push(u);
    };
    if (meta && meta.source_url) {
      const full = stripQuery(meta.source_url);
      // The untouched original upload (WP keeps it next to the "-scaled" copy).
      const orig = meta.media_details && meta.media_details.original_image;
      if (orig) push(full.slice(0, full.lastIndexOf('/') + 1) + encodeURIComponent(orig));
      push(full);
    }
    push(asset.key);
    // Fall back to the biggest referenced variant.
    const refs = asset.refs.slice().sort((a, b) => area(parseDims(b)) - area(parseDims(a)));
    refs.forEach((r) => push(stripQuery(r)));
    return list;
  }

  function area(d) {
    return d ? d.width * d.height : Infinity;
  }

  /** Does a source REST media object describe this asset? */
  function metaMatchesAsset(meta, asset) {
    if (!meta || !meta.source_url) return false;
    const names = new Set();
    names.add(basename(meta.source_url));
    const md = meta.media_details || {};
    if (md.original_image) names.add(md.original_image);
    for (const s of Object.values(md.sizes || {})) if (s && s.source_url) names.add(basename(s.source_url));
    if (asset.refs.some((r) => names.has(basename(r)))) return true;
    const stem = fileStem(meta.source_url);
    return asset.refs.some((r) => fileStem(r) === stem && dirOf(r) === dirOf(meta.source_url));
  }

  function dirOf(url) {
    const p = pathname(url);
    return p.slice(0, p.lastIndexOf('/'));
  }

  /**
   * Is a media item already in the target library the same file?
   * info: {filename, filesize?, width?, height?}
   */
  function isSameMedia(item, info) {
    if (!item || !item.source_url || !info || !info.filename) return false;
    const want = info.filename.toLowerCase();
    const wantStem = want.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/-(scaled|rotated)$/i, '');
    const md = item.media_details || {};
    const have = basename(item.source_url).toLowerCase();
    const haveOriginal = (md.original_image || '').toLowerCase();
    const haveStem = have.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/-(scaled|rotated)$/i, '');
    const ext = (s) => (/\.([a-z0-9]{2,5})$/i.exec(s) || [])[1];
    const nameOk = have === want || haveOriginal === want || (haveStem === wantStem && ext(have) === ext(want));
    if (!nameOk) return false;
    if (info.filesize && md.filesize && (have === want || haveOriginal === want)) {
      if (+md.filesize === +info.filesize) return true;
    }
    if (info.width && md.width && info.height && md.height) {
      // A big image gets "-scaled" to 2560px, so compare aspect ratio rather than exact size.
      const r1 = info.width / info.height;
      const r2 = md.width / md.height;
      return Math.abs(r1 - r2) < 0.01;
    }
    if (info.filesize && md.filesize && !/-scaled\./i.test(have)) return +md.filesize === +info.filesize;
    return true;
  }

  /**
   * Choose the target URL for one source reference, keeping the same image size
   * (hero-1024x768.jpg -> the 1024x768 size generated on the target site).
   */
  function pickTargetUrl(ref, prodMedia, sourceMeta) {
    const full = prodMedia.source_url;
    const sizes = (prodMedia.media_details && prodMedia.media_details.sizes) || {};
    const refName = basename(ref);

    // 1. Same registered size name as on the source.
    if (sourceMeta && sourceMeta.media_details && sourceMeta.media_details.sizes) {
      for (const [name, s] of Object.entries(sourceMeta.media_details.sizes)) {
        if (s && s.source_url && basename(s.source_url) === refName && sizes[name] && sizes[name].source_url) {
          return sizes[name].source_url;
        }
      }
      if (basename(sourceMeta.source_url) === refName) return full;
    }
    // 2. Same pixel dimensions.
    const d = parseDims(ref);
    if (d) {
      for (const s of Object.values(sizes)) {
        if (s && s.source_url && +s.width === d.width && +s.height === d.height) return s.source_url;
      }
      // Same width (heights can differ by a pixel after a re-crop).
      for (const s of Object.values(sizes)) {
        if (s && s.source_url && +s.width === d.width && Math.abs(+s.height - d.height) <= 2) return s.source_url;
      }
    }
    return full;
  }

  /* ------------------------------------------------------------------ *
   * Rewriting
   * ------------------------------------------------------------------ */

  /**
   * ctx = {
   *   spec,
   *   urlMap: { normalizedSourceUrl: targetUrl },
   *   assets: [{ refs: [url], oldIds: [id], newId }],
   *   rewriteLinks: bool,   // also move non-media source links to targetBase
   *   targetBase: 'https://prod.example.com'
   * }
   */
  function makeRewriteContext(opts) {
    const assetOf = Object.create(null);
    const idMap = Object.create(null);
    (opts.assets || []).forEach((a) => {
      if (!a.newId) return;
      a.refs.forEach((r) => (assetOf[r] = a));
      a.oldIds.forEach((id) => (idMap[id] = a.newId));
    });
    return {
      spec: opts.spec,
      urlMap: opts.urlMap || {},
      assetOf,
      idMap,
      rewriteLinks: !!opts.rewriteLinks,
      targetBase: (opts.targetBase || '').replace(/\/+$/, ''),
    };
  }

  function formatLike(raw, target) {
    let out = target;
    if (raw.startsWith('//') || raw.startsWith('\\/\\/')) out = out.replace(/^https?:/i, '');
    if (raw.indexOf('&amp;') >= 0) out = out.replace(/&(?!amp;)/g, '&amp;');
    if (raw.indexOf('\\/') >= 0) out = out.replace(/\//g, '\\/');
    return out;
  }

  /**
   * Where source-site links should point by default. Only the domain changes:
   * http://dealer.local/us/demo/ -> https://dealer.com/us/demo/.
   * A source entered with a path (http://dealer.local/us, http://localhost/mysite) maps to the
   * target's home URL.
   */
  function defaultLinkTarget(spec, tabUrl, homeUrl) {
    let origin = '';
    try {
      origin = new URL(tabUrl).origin;
    } catch (e) {
      /* ignore */
    }
    if (spec.basePath && homeUrl) return homeUrl.replace(/\/+$/, '');
    return origin;
  }

  /** Normalise a user-typed target base ("dealer.com/" -> "https://dealer.com"). */
  function cleanTargetBase(input) {
    let raw = String(input || '').trim();
    if (!raw) return '';
    if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw.replace(/^\/+/, '');
    const u = new URL(raw);
    return (u.origin + u.pathname).replace(/\/+$/, '');
  }

  /** The rewritten form of a non-media source link, or null. */
  function linkTarget(url, spec, targetBase) {
    if (!targetBase || isMediaUrl(url)) return null;
    const base = spec.base;
    const lower = url.toLowerCase();
    const b = base.toLowerCase();
    if (lower === b || lower.startsWith(b + '/') || lower.startsWith(b + '?') || lower.startsWith(b + '#')) {
      return targetBase.replace(/\/+$/, '') + url.slice(base.length);
    }
    return null;
  }

  function targetFor(url, ctx) {
    if (ctx.urlMap[url]) return ctx.urlMap[url];
    if (ctx.rewriteLinks) return linkTarget(url, ctx.spec, ctx.targetBase);
    return null;
  }

  function rewriteString(str, ctx, path, changes) {
    if (str.toLowerCase().indexOf(ctx.spec.hostname) === -1) return str;
    let out = str;

    // Attachment ids inside HTML: <img class="wp-image-12" data-id="12" src="…source…">
    if (out.indexOf('<img') >= 0) {
      out = out.replace(/<img\b[^>]*>/gi, (tag) => {
        const assets = uniq(findUrls(tag, ctx.spec).map((f) => ctx.assetOf[f.url]).filter(Boolean));
        if (!assets.length) return tag;
        const swap = (old) => {
          const a = assets.find((x) => x.oldIds.indexOf(+old) >= 0) || (assets.length === 1 ? assets[0] : null);
          return a ? a.newId : null;
        };
        return tag
          .replace(/\bwp-image-(\d+)\b/, (m, old) => {
            const n = swap(old);
            return n ? 'wp-image-' + n : m;
          })
          .replace(/\bdata-id=(["']?)(\d+)\1/, (m, q, old) => {
            const n = swap(old);
            return n ? 'data-id=' + q + n + q : m;
          });
      });
    }

    const re = urlRegex(ctx.spec);
    out = out.replace(re, (match) => {
      let raw = match;
      let tail = '';
      const trail = TRAILING_PUNCT.exec(raw);
      if (trail) {
        tail = trail[0];
        raw = raw.slice(0, -tail.length);
      }
      const ent = /&(quot|#0?39);.*$/.exec(raw);
      if (ent) {
        tail = ent[0] + tail;
        raw = raw.slice(0, ent.index);
      }
      const url = normalizeUrl(raw, ctx.spec);
      const to = targetFor(url, ctx);
      if (!to) return match;
      if (changes) changes.push({ path, from: url, to });
      return formatLike(raw, to) + tail;
    });
    return out;
  }

  function uniq(arr) {
    return Array.from(new Set(arr));
  }

  /**
   * Return a rewritten copy of `value` (same reference when nothing changed).
   * `changes` collects {path, from, to}.
   */
  function rewriteValue(value, ctx, path, changes) {
    path = path || '';
    if (typeof value === 'string') return rewriteString(value, ctx, path, changes);
    if (isRichText(value)) {
      const s = asString(value);
      if (s === null) return value;
      const r = rewriteString(s, ctx, path, changes);
      return r === s ? value : fromString(value, r);
    }
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((v, i) => {
        const n = rewriteValue(v, ctx, path + '[' + i + ']', changes);
        if (n !== v) changed = true;
        return n;
      });
      return changed ? out : value;
    }
    if (!isPlainObject(value)) return value;

    // Which migrated assets do this object's own string fields point at?
    const here = [];
    for (const u of pairableMediaUrls(value, ctx.spec)) {
      const a = ctx.assetOf[u];
      if (a && here.indexOf(a) === -1) here.push(a);
    }

    let changed = false;
    const out = {};
    for (const k of Object.keys(value)) {
      const v = value[k];
      let n = rewriteValue(v, ctx, path ? path + '.' + k : k, changes);

      if (here.length && ID_KEYS.indexOf(k) >= 0) {
        const old = toId(v);
        if (old) {
          const a = here.find((x) => x.oldIds.indexOf(old) >= 0) || (here.length === 1 ? here[0] : null);
          if (a && a.newId && a.newId !== old) {
            n = typeof v === 'string' ? String(a.newId) : a.newId;
            if (changes) changes.push({ path: path ? path + '.' + k : k, from: old, to: a.newId });
          }
        }
      }
      // Legacy gallery: { ids: [12, 13], images: [{ id, url }] }
      if (k === 'ids' && Array.isArray(v) && v.length && hasMigratedDescendant(value, ctx)) {
        let idsChanged = false;
        const ids = v.map((x) => {
          const old = toId(x);
          const nid = old && ctx.idMap[old];
          if (nid && nid !== old) {
            idsChanged = true;
            return typeof x === 'string' ? String(nid) : nid;
          }
          return x;
        });
        if (idsChanged) {
          n = ids;
          if (changes) changes.push({ path: path ? path + '.' + k : k, from: v.join(','), to: ids.join(',') });
        }
      }
      if (n !== v) changed = true;
      out[k] = n;
    }
    return changed ? out : value;
  }

  function hasMigratedDescendant(value, ctx) {
    return scanValue(value, ctx.spec, '').some((f) => ctx.assetOf[f.url]);
  }

  /* ------------------------------------------------------------------ *
   * Report
   * ------------------------------------------------------------------ */

  function markdownReport(r) {
    const lines = [];
    lines.push('# Media migration report', '');
    lines.push('- **Page:** ' + (r.pageTitle ? r.pageTitle + ' — ' : '') + r.pageUrl);
    lines.push('- **From:** ' + r.source + '  →  **To:** ' + r.target);
    lines.push('- **When:** ' + r.when);
    const c = r.counts;
    lines.push(
      '- **Files:** ' + c.uploaded + ' uploaded, ' + c.reused + ' reused, ' + c.failed + ' failed' +
        ' · **Blocks updated:** ' + r.blocks.length +
        ' · **Still pointing at source:** ' + r.remaining.length,
      ''
    );
    lines.push('## Files', '', '| File | Status | New ID | New URL |', '|---|---|---|---|');
    for (const f of r.files) {
      lines.push(
        '| ' + f.name + ' | ' + f.status + (f.error ? ' — ' + f.error.replace(/\|/g, '/') : '') + ' | ' +
          (f.newId || '') + ' | ' + (f.newUrl || '') + ' |'
      );
    }
    lines.push('', '## Blocks updated', '');
    if (!r.blocks.length) lines.push('_None_');
    for (const b of r.blocks) {
      lines.push('- **' + b.title + '**' + (b.trail ? ' (' + b.trail + ')' : ''));
      for (const ch of b.changes) lines.push('  - `' + ch.path + '`: ' + ch.from + ' → ' + ch.to);
    }
    if (r.remaining.length) {
      lines.push('', '## Still pointing at the source site', '');
      for (const x of r.remaining) lines.push('- ' + x.title + ' — `' + x.path + '`: ' + x.url);
    }
    return lines.join('\n') + '\n';
  }

  return {
    VERSION,
    createSpec,
    findUrls,
    normalizeUrl,
    isMediaUrl,
    basename,
    fileStem,
    parseDims,
    guessOriginalUrl,
    stripQuery,
    isRichText,
    scanValue,
    collectIdPairs,
    planAssets,
    downloadCandidates,
    metaMatchesAsset,
    isSameMedia,
    pickTargetUrl,
    makeRewriteContext,
    defaultLinkTarget,
    cleanTargetBase,
    linkTarget,
    rewriteValue,
    markdownReport,
  };
});
