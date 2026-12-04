# WP Media Migrator (Chrome extension)

Finds content on your production WordPress site that still uses media from your preprod/local
site, and moves that media across for you.

Typical flow: build the page on preprod/local → copy the blocks → paste them into the editor on
prod → **Migrate media** → review → Save.

## Install

**From a release (no cloning):**

1. Download `wp-media-migrator-vX.Y.Z.zip` from the repo's **Releases** page and unzip it.
2. Open `chrome://extensions`, turn on **Developer mode**.
3. **Load unpacked** → pick the unzipped folder.
4. Pin the extension; clicking its icon opens the side panel.

To update, unzip the new release over the same folder and click the reload icon on the
extension's card. (Chrome only installs packaged `.crx` files from the Web Store, so a release
ships as a zip you load unpacked.)

**From source:** same steps, but pick this repo's folder.

## Use

### Scan (any page)

1. Open a page on the target (prod) site: a post in the block editor or any front-end page.
2. In the side panel, enter the source site, e.g. `https://preprod.example.com` or `http://mysite.local`
   (sub-directory installs like `http://localhost:8888/mysite` work too).
3. Click **Scan page**. The first time, Chrome asks for access to the two sites.

You get every reference to the source site, split into **media** (files under an `uploads/` folder)
and **other links** (pages, theme files…):

- **Block editor**: grouped per block, with its location (`Group › Columns › Image`) and the
  attribute holding it (`url`, `content`, `style.background.backgroundImage.url`…). Affected blocks
  are outlined in the canvas; **Locate** selects and scrolls to one.
- **Front-end page**: grouped per HTML element (`src`, `srcset`, `href`, `style`, inline CSS,
  `<meta og:image>`…), so theme templates, menus, widgets and Customizer CSS are covered too.
  **Locate** scrolls to and flashes the element.

### Migrate (block editor)

Click **Migrate…** and confirm. For each source file it:

1. Looks the file up in the source site's REST API (`?rest_route=/wp/v2/media/<id>`, so plain
   permalinks work), to get the **original** upload, its sizes, title, alt text and caption.
2. Reuses it if it was migrated before (remembered per target + source pair) or, when **Reuse** is
   on, if the same file is already in the target media library.
3. Otherwise downloads it from the source and uploads it to the target through `wp.apiFetch`,
   using your logged-in session, so the site creates its own image sizes.
4. Rewrites the blocks in place, as **one undo step**:
   - URLs anywhere in block attributes, including HTML/rich text, `srcset`, CSS `url()` and
     JSON-escaped (`https:\/\/…`) strings;
   - **size variants** map to the matching new size (`hero-1024x768.jpg` → the 1024×768 size on prod);
   - **attachment IDs**: `id` / `mediaId` / gallery `images[].id` / background-image `id` and
     `wp-image-N` / `data-id` inside HTML. ID keys are remapped only when they sit next to a
     migrated URL, so unrelated IDs aren't touched;
   - attachment page links (when the source REST API is reachable);
   - **page links** (on by default, "Also update page links"): any other source-site URL in any
     block attribute, e.g. a Button's `url` or a custom block's `blockCtaLink`. Only the domain is
     swapped (`http://dealer.local/us/demo/` → `https://dealer.com/us/demo/`). If the source URL you
     enter has a path (`dealer.local/us`), that part maps to the current site's home URL (e.g. `/main`).
     Type another URL in the field to override it (remembered per site). The confirm screen lists every
     `from → to` before anything changes.

Then it shows a summary: files uploaded / reused / failed, every block changed (old → new),
and anything still pointing at the source. **Copy report** gives you Markdown for a ticket or PR.

Nothing is saved until you click **Save post** (or Save in the editor). Undo reverts the
block changes; uploaded files stay in the media library.

## Limits

- **Blocks only for migration.** Post meta, featured image, ACF/Meta Box fields that store just an
  attachment ID, Customizer settings, widgets and menus aren't rewritten. The front-end scan still
  *finds* them so you know what to fix by hand.
- **Synced patterns / template parts**: their inner blocks are updated, but WordPress saves them as
  separate entities, so confirm them in the multi-entity save dialog.
- The target site's own upload rules apply: max upload size, and SVG needs a plugin that allows it.
- If preprod sits behind a login or basic auth, be logged in to it in the same Chrome profile.
- Thumbnails in the panel for `http://` local sites may not show. This doesn't affect migration.

## Permissions

`sidePanel`, `scripting` (to read the editor's blocks), `storage` (settings and the
"already migrated" map) and `tabs` (to know which site the active tab is on). Site access is
requested per site, only for the target and source you scan.

## Development

```
lib/core.js          pure logic: URL matching, planning, rewriting (unit-tested)
injected/agent.js    runs in the page; talks to wp.data / wp.apiFetch
sidepanel/           UI and the download → upload flow
background.js        opens the side panel from the toolbar icon
```

Run the tests with `npm test` (Node 18+, no dependencies).

## Releasing

1. Bump `version` in `manifest.json` (and `package.json`).
2. Commit, then tag and push: `git tag v1.0.1 && git push origin main v1.0.1`.

The **Release** workflow runs the tests, checks the tag matches the manifest version, zips the
extension and publishes a GitHub release with the zip attached. It can also be run by hand from
the Actions tab with a tag name.
