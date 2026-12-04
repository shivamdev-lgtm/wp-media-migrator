const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../lib/core.js');

const spec = C.createSpec('https://preprod.example.com/');

test('createSpec normalises input', () => {
  assert.equal(C.createSpec('preprod.example.com').origin, 'https://preprod.example.com');
  const local = C.createSpec('http://localhost:8888/mysite/wp-admin/post.php?post=1');
  assert.equal(local.host, 'localhost:8888');
  assert.equal(local.basePath, '/mysite');
  assert.equal(local.base, 'http://localhost:8888/mysite');
  assert.throws(() => C.createSpec(''));
  assert.throws(() => C.createSpec('ftp://x.com'));
});

test('findUrls: variants and boundaries', () => {
  const s = [
    '<img src="https://preprod.example.com/wp-content/uploads/2024/05/hero-1024x768.jpg"',
    'srcset="https://preprod.example.com/wp-content/uploads/2024/05/hero-300x200.jpg 300w, https://preprod.example.com/wp-content/uploads/2024/05/hero.jpg 2000w"',
    'style="background-image:url(//preprod.example.com/wp-content/uploads/2024/05/bg.png)"',
    '{"u":"https:\\/\\/preprod.example.com\\/wp-content\\/uploads\\/2024\\/05\\/a.webp"}',
    '<a href="http://preprod.example.com/about/">about</a>',
    'Visit https://preprod.example.com.',
    'evil https://preprod.example.com.evil.com/x.jpg',
    'other https://prod.example.com/wp-content/uploads/x.jpg',
  ].join('\n');
  const found = C.findUrls(s, spec);
  assert.deepEqual(
    found.map((f) => [f.url, f.kind]),
    [
      ['https://preprod.example.com/wp-content/uploads/2024/05/hero-1024x768.jpg', 'media'],
      ['https://preprod.example.com/wp-content/uploads/2024/05/hero-300x200.jpg', 'media'],
      ['https://preprod.example.com/wp-content/uploads/2024/05/hero.jpg', 'media'],
      ['https://preprod.example.com/wp-content/uploads/2024/05/bg.png', 'media'],
      ['https://preprod.example.com/wp-content/uploads/2024/05/a.webp', 'media'],
      ['https://preprod.example.com/about/', 'link'],
      ['https://preprod.example.com', 'link'],
    ]
  );
});

test('findUrls: port and sub-directory installs', () => {
  const local = C.createSpec('http://localhost:8888/mysite');
  const s =
    'http://localhost:8888/mysite/wp-content/uploads/a.jpg http://localhost:88889/mysite/b.jpg ' +
    'http://localhost:8888/other/wp-content/uploads/c.jpg http://localhost:8888/mysite2/d.jpg';
  assert.deepEqual(
    C.findUrls(s, local).map((f) => f.url),
    ['http://localhost:8888/mysite/wp-content/uploads/a.jpg']
  );
});

test('isMediaUrl / originals / dims', () => {
  assert.ok(C.isMediaUrl('https://x.com/wp-content/uploads/2024/01/a.pdf'));
  assert.ok(C.isMediaUrl('https://x.com/app/uploads/sites/3/2024/01/a.mp4?v=2'));
  assert.ok(!C.isMediaUrl('https://x.com/wp-content/themes/t/logo.png'));
  assert.ok(!C.isMediaUrl('https://x.com/uploads-page/'));
  assert.equal(C.guessOriginalUrl('https://x.com/wp-content/uploads/a-b-300x200.jpg?x=1'), 'https://x.com/wp-content/uploads/a-b.jpg');
  assert.deepEqual(C.parseDims('https://x.com/u/a-1024x768.webp'), { width: 1024, height: 768 });
  assert.equal(C.fileStem('https://x.com/u/hero-scaled.jpg'), 'hero');
});

test('collectIdPairs + planAssets group size variants', () => {
  const attrs = {
    id: 12,
    url: 'https://preprod.example.com/wp-content/uploads/2024/05/hero-1024x768.jpg',
    images: [{ id: '40', url: 'https://preprod.example.com/wp-content/uploads/g1.jpg' }],
    content:
      '<p><img class="wp-image-77" src="https://preprod.example.com/wp-content/uploads/inline-150x150.png"></p>',
  };
  const pairs = C.collectIdPairs(attrs, spec);
  assert.deepEqual(pairs.map((p) => p.id).sort(), [12, 40, 77]);
  const findings = C.scanValue(attrs, spec, '').concat(
    C.scanValue('https://preprod.example.com/wp-content/uploads/2024/05/hero.jpg', spec, 'x')
  );
  const assets = C.planAssets(findings, pairs);
  assert.equal(assets.length, 3);
  const hero = assets.find((a) => a.key.endsWith('hero.jpg'));
  assert.equal(hero.refs.length, 2);
  assert.deepEqual(hero.oldIds, [12]);
});

function fakeMedia(id, base, sizes) {
  return {
    id,
    source_url: base + '.jpg',
    link: 'https://prod.example.com/?attachment_id=' + id,
    media_details: {
      width: 2000,
      height: 1500,
      sizes: Object.fromEntries(
        Object.entries(sizes).map(([n, [w, h]]) => [n, { width: w, height: h, source_url: base + '-' + w + 'x' + h + '.jpg' }])
      ),
    },
  };
}

test('pickTargetUrl keeps the image size', () => {
  const prod = fakeMedia(501, 'https://prod.example.com/wp-content/uploads/2026/12/hero', {
    medium: [300, 225],
    large: [1024, 768],
  });
  assert.equal(
    C.pickTargetUrl('https://preprod.example.com/wp-content/uploads/2024/05/hero-1024x768.jpg', prod),
    'https://prod.example.com/wp-content/uploads/2026/12/hero-1024x768.jpg'
  );
  assert.equal(
    C.pickTargetUrl('https://preprod.example.com/wp-content/uploads/2024/05/hero.jpg', prod),
    'https://prod.example.com/wp-content/uploads/2026/12/hero.jpg'
  );
  // Unknown size -> full image
  assert.equal(
    C.pickTargetUrl('https://preprod.example.com/wp-content/uploads/2024/05/hero-640x480.jpg', prod),
    'https://prod.example.com/wp-content/uploads/2026/12/hero.jpg'
  );
});

function ctxFor(assets, extra) {
  const urlMap = {};
  for (const a of assets) for (const r of a.refs) urlMap[r] = a.map[r];
  return C.makeRewriteContext(Object.assign({ spec, urlMap, assets }, extra || {}));
}

test('rewriteValue: image block url + id, leaves other ids alone', () => {
  const src = 'https://preprod.example.com/wp-content/uploads/2024/05/hero-1024x768.jpg';
  const to = 'https://prod.example.com/wp-content/uploads/2026/12/hero-1024x768.jpg';
  const ctx = ctxFor([{ refs: [src], oldIds: [12], newId: 501, map: { [src]: to } }]);
  const attrs = { id: 12, url: src, sizeSlug: 'large', anchor: 'x' };
  const changes = [];
  const out = C.rewriteValue(attrs, ctx, '', changes);
  assert.deepEqual(out, { id: 501, url: to, sizeSlug: 'large', anchor: 'x' });
  assert.equal(changes.length, 2);

  // Untouched object keeps identity.
  const other = { id: 12, url: 'https://elsewhere.com/a.jpg' };
  assert.equal(C.rewriteValue(other, ctx, ''), other);
});

test('rewriteValue: media-text, gallery, inline img, escaped JSON, protocol-relative', () => {
  const a = 'https://preprod.example.com/wp-content/uploads/a.jpg';
  const b = 'https://preprod.example.com/wp-content/uploads/b-300x200.jpg';
  const ctx = ctxFor([
    { refs: [a], oldIds: [10], newId: 110, map: { [a]: 'https://prod.example.com/wp-content/uploads/a.jpg' } },
    { refs: [b], oldIds: [20], newId: 220, map: { [b]: 'https://prod.example.com/wp-content/uploads/b-300x200.jpg' } },
  ]);

  assert.deepEqual(C.rewriteValue({ mediaId: 10, mediaUrl: a, mediaType: 'image' }, ctx), {
    mediaId: 110,
    mediaUrl: 'https://prod.example.com/wp-content/uploads/a.jpg',
    mediaType: 'image',
  });

  const gallery = C.rewriteValue({ ids: [10, 20, 99], images: [{ id: '10', url: a }, { id: 20, url: b }] }, ctx);
  assert.deepEqual(gallery.ids, [110, 220, 99]);
  assert.deepEqual(gallery.images.map((i) => i.id), ['110', 220]);

  const html = '<figure><img class="wp-image-20 x" data-id="20" src="' + b + '" srcset="' + b + ' 300w"></figure>';
  assert.equal(
    C.rewriteValue(html, ctx),
    '<figure><img class="wp-image-220 x" data-id="220" src="https://prod.example.com/wp-content/uploads/b-300x200.jpg" srcset="https://prod.example.com/wp-content/uploads/b-300x200.jpg 300w"></figure>'
  );

  assert.equal(
    C.rewriteValue('{"u":"https:\\/\\/preprod.example.com\\/wp-content\\/uploads\\/a.jpg"}', ctx),
    '{"u":"https:\\/\\/prod.example.com\\/wp-content\\/uploads\\/a.jpg"}'
  );
  assert.equal(
    C.rewriteValue('url(//preprod.example.com/wp-content/uploads/a.jpg)', ctx),
    'url(//prod.example.com/wp-content/uploads/a.jpg)'
  );
});

test('rewriteValue: RichTextData-like values are rebuilt via fromHTMLString', () => {
  class Rich {
    constructor(s) {
      this.s = s;
    }
    toHTMLString() {
      return this.s;
    }
    static fromHTMLString(s) {
      return new Rich(s);
    }
  }
  const a = 'https://preprod.example.com/wp-content/uploads/a.jpg';
  const ctx = ctxFor([{ refs: [a], oldIds: [], newId: 5, map: { [a]: 'https://prod.example.com/x.jpg' } }]);
  const v = new Rich('<a href="' + a + '">pdf</a>');
  const out = C.rewriteValue({ content: v }, ctx);
  assert.ok(out.content instanceof Rich);
  assert.equal(out.content.toHTMLString(), '<a href="https://prod.example.com/x.jpg">pdf</a>');
});

test('rewriteValue: optional link rewrite', () => {
  const ctx = C.makeRewriteContext({ spec, urlMap: {}, assets: [], rewriteLinks: true, targetBase: 'https://prod.example.com/' });
  assert.equal(
    C.rewriteValue('<a href="https://preprod.example.com/contact/?a=1&amp;b=2">x</a>', ctx),
    '<a href="https://prod.example.com/contact/?a=1&amp;b=2">x</a>'
  );
  // Unmigrated media stays put.
  const m = 'https://preprod.example.com/wp-content/uploads/a.jpg';
  assert.equal(C.rewriteValue(m, ctx), m);
});

test('isSameMedia', () => {
  const item = { source_url: 'https://prod.example.com/wp-content/uploads/hero-scaled.jpg', media_details: { width: 2560, height: 1920, original_image: 'hero.jpg' } };
  assert.ok(C.isSameMedia(item, { filename: 'hero.jpg', width: 4000, height: 3000 }));
  assert.ok(!C.isSameMedia(item, { filename: 'hero.jpg', width: 1000, height: 1000 }));
  assert.ok(!C.isSameMedia(item, { filename: 'other.jpg' }));
});

test('metaMatchesAsset + downloadCandidates', () => {
  const meta = {
    source_url: 'https://preprod.example.com/wp-content/uploads/hero-scaled.jpg',
    media_details: { original_image: 'hero.jpg', sizes: { large: { source_url: 'https://preprod.example.com/wp-content/uploads/hero-1024x768.jpg' } } },
  };
  const asset = { key: 'https://preprod.example.com/wp-content/uploads/hero.jpg', refs: ['https://preprod.example.com/wp-content/uploads/hero-1024x768.jpg'], oldIds: [] };
  assert.ok(C.metaMatchesAsset(meta, asset));
  assert.deepEqual(C.downloadCandidates(asset, meta), [
    'https://preprod.example.com/wp-content/uploads/hero.jpg',
    'https://preprod.example.com/wp-content/uploads/hero-scaled.jpg',
    'https://preprod.example.com/wp-content/uploads/hero-1024x768.jpg',
  ]);
});

test('image linked to a PDF: id pairs with the image only', () => {
  const img = 'https://preprod.example.com/wp-content/uploads/pic.jpg';
  const pdf = 'https://preprod.example.com/wp-content/uploads/brochure.pdf';
  const pairs = C.collectIdPairs({ id: 12, url: img, href: pdf }, spec);
  assert.deepEqual(pairs, [{ id: 12, url: img }]);
  const ctx = C.makeRewriteContext({
    spec,
    urlMap: { [img]: 'https://prod.example.com/p.jpg', [pdf]: 'https://prod.example.com/b.pdf' },
    assets: [{ refs: [img], oldIds: [12], newId: 90 }, { refs: [pdf], oldIds: [], newId: 91 }],
  });
  assert.deepEqual(C.rewriteValue({ id: 12, url: img, href: pdf }, ctx), {
    id: 90, url: 'https://prod.example.com/p.jpg', href: 'https://prod.example.com/b.pdf',
  });
});

test('link targets swap only the domain', () => {
  const dealer = C.createSpec('http://dealer.local');
  assert.equal(C.defaultLinkTarget(dealer, 'https://dealer.com/wp-admin/post.php?post=3', 'https://dealer.com/us'), 'https://dealer.com');
  // Source entered with a path maps to the target's home URL (local /us -> preprod /main).
  const us = C.createSpec('https://dealer.local/us/');
  const usBase = C.defaultLinkTarget(us, 'https://vip-dealer-com-preprod.go-vip.net/wp-admin/post.php?post=9', 'https://vip-dealer-com-preprod.go-vip.net/main');
  assert.equal(C.linkTarget('https://dealer.local/us/resources/', us, usBase), 'https://vip-dealer-com-preprod.go-vip.net/main/resources/');
  assert.equal(C.linkTarget('http://dealer.local/us/resources/', dealer, 'https://dealer.com'), 'https://dealer.com/us/resources/');
  assert.equal(C.linkTarget('http://dealer.local', dealer, 'https://dealer.com'), 'https://dealer.com');
  assert.equal(C.linkTarget('http://dealer.local/wp-content/uploads/a.jpg', dealer, 'https://dealer.com'), null);
  const sub = C.createSpec('http://localhost:8888/mysite');
  assert.equal(C.defaultLinkTarget(sub, 'https://prod.com/wp-admin/', 'https://prod.com'), 'https://prod.com');
  assert.equal(C.linkTarget('http://localhost:8888/mysite/us/demo/', sub, 'https://prod.com'), 'https://prod.com/us/demo/');
  assert.equal(C.cleanTargetBase('dealer.com/'), 'https://dealer.com');

  // Custom block attributes (Posts Loop blockCtaLink, Button url) are rewritten.
  const ctx = C.makeRewriteContext({ spec: dealer, urlMap: {}, assets: [], rewriteLinks: true, targetBase: 'https://dealer.com' });
  const changes = [];
  assert.deepEqual(C.rewriteValue({ blockCtaLink: 'http://dealer.local/us/resources/', url: 'https://dealer.local/us/demo/' }, ctx, '', changes), {
    blockCtaLink: 'https://dealer.com/us/resources/',
    url: 'https://dealer.com/us/demo/',
  });
  assert.equal(changes.length, 2);
});
