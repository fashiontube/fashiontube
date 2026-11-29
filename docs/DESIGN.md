# FashionTube UI v2 design (2026-11-03)

Goal: the product should feel close to native YouTube, fit fashion people's habits and taste, follow HackerTube (hackertube.org, whose layout this project follows for fashion; no code was taken), use Liquid Glass in the normal way, and feel like a native iOS app on phones.

Sources: hackertube.org studied headless on 11-03 (home, watch, categories, browse filters, later, history, dark, 390 px); YouTube desktop and iOS app conventions.

## 1. What HackerTube does (and FashionTube follows)

- **Shell = YouTube's.** 56 px top bar: hamburger + wordmark left, pill search (input + square button) centered at 640 px max, two icon buttons right. Fixed 240 px left rail (Home, Longs, Liked, History, Watch later, Categories, Playlists, Settings) that collapses to a 72 px mini rail; under 800 px it becomes a drawer with a scrim.
- **Home above the fold:** one "Filters" chip, then the grid. Nothing else. Filters expand into a five-column panel (upload date, type, duration, features, sort), not a modal.
- **Grid:** `minmax(300px, 1fr)`, gap 40 px × 16 px, so 3 columns at 1440 with the rail. Calm, large thumbnails.
- **Card anatomy:** 16:9 thumb, radius 12, duration badge bottom-right (black .8, 12 px/500), watch-later square appears on hover top-right; title 16/22 weight 500, 2 lines; channel line; "views • age" line. No avatar.
- **Watch:** player radius 12 left, 402 px related column right (168 px thumbs). Title 20/28 bold; owner line with pill actions (Like/Dislike segment, Watch later, YouTube); a grey description box holding meta, AI summary, "why HN likes it", and tag chips; then the comment threads. Under 1100 px the related column drops below; under 800 px the player goes full-bleed and the page pads 16 px.
- **Categories page:** grey area cards, each a list of sub-categories with counts. Search results use a list layout (360 px thumb + text).
- **Keyboard:** `/` search, `j`/`k`, `Enter`, `l` like, `w` later, `p` play, `h` home, `?` help, `Esc`. Toast bottom-left.
- **Local state:** likes, later, history, seen in localStorage. Dark mode via `prefers-color-scheme` plus a `[data-theme]` override; palette is YouTube's (#0f0f0f, #272727, #aaa).
- **390 px:** bar squeezes (hamburger, wordmark, short search, two icons), single column of rounded cards inset 16 px, no bottom tab bar. It reads as a responsive website, not an app. This is where we go further.

## 2. What we adopt

From HackerTube: the whole information architecture (curated front page, no accounts, local later/history/for-you, export/import), the calm 3-column grid with 300 px minimum, the description box that holds summary + tag chips, the related column at 402 px, the shortcut set and help overlay, and the YouTube colour palette.

From YouTube: centered pill search; left rail (full 240 / mini 72) with a hamburger toggle; a sticky **chips row** of filters under the header; 16:9 cards with duration badge, **channel avatar** left of the title, and the action button in the meta row on touch; the channel header (big avatar, name, handle, stats, one button); the watch page with the mini rail so the player gets the width; on phones the **player pinned at the top** while the page scrolls under it, a **bottom tab bar**, edge-to-edge thumbnails, and big touch targets.

Not followed: comments, likes/dislikes, the mini player that survives navigation (we are a multi-page app; the pinned player covers the main need), and YouTube's red accent. (Shorts are covered in §6.)

## 3. What we change for fashion

- **Imagery first.** Thumbnails are the content: edge-to-edge on phones, large on desktop, no frames or card backgrounds. Browse tiles ("Runway", "Houses" …) carry a real cover image (newest video of the tier) instead of grey boxes. Text sits under images, never on top, except a small duration badge.
- **Editorial typography.** One system family (`-apple-system` / SF Pro), used like a magazine: large titles 34/41 bold with tight tracking, small letter-spaced uppercase kickers ("TIER P · RUNWAY"), short tier names instead of letters on cards ("Luxury houses · 3 weeks ago"). No decorative serif in the UI chrome.
- **Browse by house, designer, season and era.** The chips row and the rail browse by our classification (26 tiers with short names, fashion-first order: Runway, Luxury houses, Beauty creators, Criticism, Fashion history, Craft, Magazines, Menswear, Street, Documentaries, Vintage, Tailoring …). Entity sections (houses, designers, seasons, eras) render as chips as soon as labels land.
- **Runway shows are first-class.** "Runway" is the first item after Home in the rail and the first chip; the home page has a dedicated Runway shelf (horizontal row of larger 16:9 cards) above the tier index.
- **Calmer density.** 3 columns at 1440, 40 px row gap, one accent colour (ink black), monochrome chips, no badges stacked on thumbnails, no view counts on cards (we do not rank by views).

## 4. Layout spec

Breakpoints: phone `< 768`, tablet `768–1279` (mini rail), desktop `≥ 1280` (full rail, toggle to mini).

Desktop / tablet
- Glass header, sticky, 56 px: hamburger, logo slot (28 px tall), search (max 640, pill, `/` hint), language button (translate glyph; a small menu of the languages with strings, each named in its own script; plain `?lang=` links), `?` help (hidden on touch screens). The phone "More" tab lists the same languages.
- Chips row (home and tier pages) is part of the same glass header block, 48 px, aligned with the content column, horizontal scroll with edge fade and arrow buttons on hover devices.
- Rail (solid page colour, not glass): Home, Runway, For You, Watch later, History; "Browse" with the 26 tiers (letter tile + short name); About. Mini rail = icon + 10 px label. The watch page always uses the mini rail.
- Content max width 1760, gutter 24 (16 on phones).

Phone (iOS spec)
- **Top bar** (glass, 44 px + `env(safe-area-inset-top)`): logo slot 24 px left. Home adds the chips row inside the same block. Other pages show an iOS **large title** (34/41 bold) at the top of the content; when it scrolls away the logo fades out and a 17 px semibold compact title fades in at the center of the bar.
- **Bottom tab bar** (glass, floating capsule like iOS 26): Home / For You / Later / Search / More. 16 px side inset, 8 px above `env(safe-area-inset-bottom)`, 62 px tall, each tab ≥ 44 × 44, icon 24 + label 10/12 semibold, the selected tab ink-coloured with a faint pill behind it. Content gets bottom padding = bar + safe area.
- **More** opens a sheet: History, Runway, all tiers, About, language.
- **Before playback (11-27, every layout):** the player's box shows the video's own picture, as large as YouTube has it, filling the box exactly as the player does (same box, corners, no shift), and one centred round play button of ours: dark clear glass (`rgb(20 20 22 / .62)`, 12 px blur, a soft shadow), a white rounded triangle, 68 px on phones and 76 px from 768 px, the site's hover, press and focus ring; never the brand's red. Nothing else on it: no title, channel or YouTube mark. The whole picture plays. YouTube's player is made on the press and nothing of ours is drawn over it from then on (`site/README.md`, Watch page, before playback).
- **Watch:** top bar hidden; player + subtitle strip are one pinned stage at the top (black behind the status bar); the page scrolls under the strip. A video without subtitles has no strip (11-29), only the player. The strip keeps 14 px between YouTube's control bar and its language picker. Pinned only in a window taller than about 9/8 of its width and at least 480 px tall: in a wider or shorter one (a desktop at 200 % zoom is 640 × 400) player and strip would cover the page, so they scroll with it.
- **Landscape (short, wide, touch: `orientation: landscape`, height ≤ 540, coarse pointer):** the watch page and `/shorts` are immersive: header, rail and tab bar hidden, the player fills the screen inside the safe area (black around it), not pinned, so scrolling reaches the rest of the page. Other pages keep the tablet layout, inset from the notch and home indicator, with the phone's 44 px touch sizes. YouTube draws its own settings menu inside the iframe; we can only give the iframe room.
- **Wide phones (iPhone Duo and other folding phones, small tablets in portrait, small phones on their side):** below 768 px but 560 px or wider, or from 440 px when the screen is not tall (width ≥ 3/5 of the height; the Duo folded is about 466 × 678, open about 626 × 890). Still the phone layout (tab bar, pinned player, sheets from the bottom), but logo and search share one 52 px header row (no compact title), feeds and related videos come two across with inset rounded thumbnails and no avatar, search results are rows with the thumbnail on the left, the Runway shelf shows about 1.7 cards and the Shorts row 3.4, and the tab bar (520 px) and sheets (560 px) stop growing and centre. Open in landscape (about 890 × 626) gets the tablet layout; every touch screen at 768 px and up gets the phone's 44 px touch sizes. Nothing is tied to one device size, and the page survives folding and unfolding while open (the large-title observer re-measures the bar).
- **Search or ask field:** the one expressive element. The box's own 1 px outline (1.5 px on focus) is a closed violet line, and two soft warm lights travel along it at a steady speed, half a lap apart, once every 7 s (`--ai-lap`; the path is the box's own rounded edge, so the lights go round the ends). `app.js` moves the lights with transform keyframes along that edge, which the compositor runs in every engine; a CSS motion path (`offset-distance`) would run on the main thread in Chromium and repaint the header every frame on every page. Nothing is drawn outside the box. The Ask button inside is a quiet grey piece (the system fill, `--ask-fill`), with no rim and no shadow, so it never reads as part of the outline. A soft light sweeps across it every 5 s (11-29, back by request; the same sweep is on the watch page's Ask button and the /ask send button). Still under reduced motion (also when it is switched on while a page is open), without JavaScript and where a pseudo-element cannot be animated.
- **Search tab:** large title, iOS search field (36 px grey rounded rect with magnifier), a Filters button that opens a **sheet** (tier, channel handle); empty state shows browse tiles with cover images, like Apple Music's search tab.
- 44 px minimum targets (chips are 36 px drawn with a 44 px hit area); no hover-only affordance (watch later sits in the card's meta row on touch); `-apple-system` font stack; native overscroll left alone so Safari's own pull-to-refresh and swipe-back keep working.
- **Corners and feedback (11-19):** rounded rectangles (cards, pictures, sheets, panels) use continuous corners where the engine has them (`corner-shape: squircle`, with the radius scaled by `--sq` 1.55 so the corner keeps its visual size); capsules and circles stay round. Safari has no `corner-shape` (27.0), so there the pictures (video and Shorts thumbnails, tiles, the players, AI and guide video cards) draw the same corner as a `clip-path: shape()` path (each sets `--cc-r`; end of `app.css`); pieces with a shadow, an outline that must show, or glass keep quarter circles in Safari, since a clip would cut them. A shape nested in another keeps the same gap all round: its radius is the outer radius minus the gap (`calc(16px * var(--sq) - 6px)`), never both scaled alike. A card never changes its corner radius: with a pointer the picture lifts slightly (scale 1.018 and a soft shadow, no shadow in Safari) and gives like any press when pressed; on touch it gives under a finger that rests on it and springs back. On touch screens every press is `.is-pressed` from `app.js`, not `:active`: it shows once the finger has rested 80 ms (at once on the tab bar; briefly on a quick tap) and ends when the finger moves or anything scrolls. iOS Safari sets `:active` as soon as a finger lands, also when that finger goes on to scroll the page, so with `:active` the picture under the finger shrank as the feed began to move.
- **Motion:** short and spring-like. Press = scale .97 in 120 ms (`--press-scale`, `--dur-press`), one motion for every pressable piece (buttons, chips, tiles, tabs, cards, the Ask and send buttons); sheets slide up 320 ms `cubic-bezier(.32,.72,0,1)`; bar title crossfade 200 ms; cross-document view transition 180 ms crossfade. All of it off under `prefers-reduced-motion: reduce`. Never transition `backdrop-filter`.

## 5. Glass rules (what we follow)

Earlier glass attempts were rejected for looking dark, grey, heavy or muddy; since 11-19 the material is clear rather than frosted, like the newest iOS. The rules below keep it clear and light:

1. **Glass only on floating layers:** the top header, the phone tab bar, the subtitle strip under the player, and sheets/popovers (Filters, keyboard help). Inline toolbars, the rail, cards, chips, the description box and the transcript are solid.
2. **At most 3 glass blocks on screen, never nested.** Desktop: header (+ strip on watch) = 1–2; a sheet makes it 3. Phone: top bar + tab bar = 2, watch = strip + tab bar = 2, a sheet makes 3. The search field inside the header is an inset field, not glass.
3. **Clear, thin, light.** What is behind the glass keeps its shapes: the frosted look comes from blur, not from the wash (the reference is the system's own bars, where a photo stays sharp under the glass and is only lifted towards light). The tab capsule blurs 3 px and lifts the backdrop (contrast .7, brightness 1.2, saturate 160 %) under a white wash of .30; along its edge a 7 px lens band blurs 5 px and is a touch brighter, the way glass bends light at the rim. Bars carry the logo and the field, so they blur 6 px (contrast .7, brightness 1.2, wash .28). These light-theme values are the middle of three compared in Safari on 11-19: with less lift a dark picture under the bar leaves the black logo at about 3:1. Dark: wash .30 / .26 of graphite, brightness .62 / .66. Surfaces that carry reading text (subtitle strip, sheets) stay denser.
4. **Edge-to-edge bars** (header, phone top bar, phone strip) have no side rim and no float shadow, only a bright bottom line over the hairline once content scrolls under them. Floating pieces (tab capsule, sheets, desktop strip) get the full ring (`--glass-ring`) and soft shadow.
5. **Same material everywhere**, one set of variables on `:root`, light and dark tuned separately. Dark glass is a light graphite tint, not a black slab: `rgb(46 46 50 / .30–.34)` on bars, denser only where text is read.
6. **Engines.** The material is pure CSS (`-webkit-backdrop-filter` first, then `backdrop-filter`), so Chromium and WebKit render the same blur + tint + edge. No SVG refraction: on iOS every browser is WebKit, where `backdrop-filter: url()` renders nothing, so the CSS layer must look right on its own. Every gradient uses one colour at two alphas (no `to transparent`, which shows a black band in WebKit). Note for checks: Playwright's headless WebKit does not draw backdrop blur at all (tint only), so its screenshots show the no-blur worst case; Chromium shows the blur.
7. **Fallbacks:** `prefers-reduced-transparency: reduce` and browsers without backdrop-filter get the same colours at .96 opacity and no halos or scrims. `prefers-contrast: more` swaps the edge for a 1 px line.
8. **Text on glass carries a thin halo, nothing else.** Labels and icons have a tight halo in the glass colour right behind each glyph. No pads or pills behind labels (tried 11-19, rejected as "text backgrounds"). The tab bar's 10 px labels carry a denser one (`--glass-halo-label`, out to 12–14 px; 11-20): measured against what is right around the glyphs over the home page's brightest and darkest thumbnails, the worst label went from 2.5:1 to 4.6:1 (light) and from 1.7:1 to 3.7:1 (dark); the label's box is padded so the halo is never cut into a pill shape. The search field and the language picker are a lighter pane of the same glass (`--glass-field`), the selected tab a clear lozenge with a bright rim (`--glass-pick`), not solid fills.

Parameters (all on `:root`, see `site/public/app.css` "glass material"):

| variable | light | dark | used for |
|---|---|---|---|
| `--glass-rgb` | `255 255 255` | `46 46 50` | tint colour |
| `--glass-a-bar` | .28 | .26 | header, phone top bar |
| `--glass-a-tab` | .30 | .30 | phone tab capsule |
| `--glass-a-strip` | .66 | .74 | subtitle strip (reading text) |
| `--glass-a-sheet` | .68 | .70 | sheets, popovers, help |
| `--glass-blur` / `--glass-blur-tab` / `--glass-blur-sheet` | 6 px / 3 px / 14 px | same | |
| `--glass-sat` / `--glass-contrast` / `--glass-bright` (bars); `…-tab` (capsule) | 180 % / .7 / 1.2; 160 % / .7 / 1.2 | 170 % / .82 / .66; 150 % / .8 / .62 | applied to the backdrop |
| `--glass-hi` | white .95 | white .24 | 1 px top edge |
| `--glass-rim` | white .55 | white .13 | 0.5 px bright rim (floating), bottom line of bars |
| `--glass-lo` | black .04 | black .20 | faint bottom inner line |
| `--glass-edge` | black .08 | white .08 | 0.5 px outer hairline |
| `--glass-shadow` | `0 6px 20px` black .08 | `0 8px 28px` black .40 | float shadow |
| `--glass-spec-a` | .42 | .13 | specular sheen (upper-left) |
| `--glass-field` / `--glass-pick` | white .30 / grey `120 120 128` .16 | white .10 / white .10 | search field and language picker / the selected tab |
| `--glass-lens` / `--glass-lens-blur` / `--glass-lens-bright` | 7 px / 5 px / 1.07 | 7 px / 5 px / .9 | the lens band along the tab capsule's edge |
| `--glass-halo-rgb` / `--glass-scrim-a` | white / 0 | `12 12 14` / 0 | halo behind glyphs; the scrim is off |
| `--scrim` | black .18 | black .45 | behind sheets |

## 6. Shorts

Shorts are on the site, kept apart from long videos (a mixed long + short feed is a later, separate project):

- **Home:** one horizontal row of 9:16 cards after the first shelf (6 across on desktop, ~2.4 on phones), "More" opens the player. Card = image, two lines of title, channel · age; no avatar, no duration badge.
- **Player `/shorts`, `/shorts/:id`:** one Short per screen with vertical scroll-snap. Only the Short on screen has a live YouTube player; the others show their poster. Nothing sits on top of the live player (YouTube API terms): on wide screens the text block (channel, title, tag chips that link to entity pages, "Full page", watch later, sound) stands to the right of the player with ↑/↓ buttons on the right edge; in tall boxes (phones, portrait tablets) it sits under a full-width player. Phones hide the top bar and the tab bar here (full screen); a ‹ button in the text block leads back. Keys ↑/↓ (j/k), Space, m.
- **Channel page:** Videos | Shorts segmented control; on Videos a Shorts row after the first row of long videos.
- **Search:** a Shorts row (Shorts icon in the heading) after the first three long results; long videos lead.
- Later / history cards of a Short show a "Shorts" badge instead of a duration and open the player. The watch page of a Short (`/v/:id`, "Full page") uses a 9:16 player.
- No glass beyond the existing header; the player stage is black in both themes, the text block uses the page colours.

## 7. Account, sign-in and the AI limit (11-20)

- **One expressive touch, the same as the ask box:** the AI line's violet-rose-orange gradient marks the usage ring on the account page and the closed ring of the AI limit card. Everything else stays in the site's neutrals; solid content cards (no glass), continuous corners, 44 px targets, logical properties for Arabic.
- **/account:** who (initial in a circle, address, member since), a ring with today's percentage of the AI answers and when they reset, sync, export, and deleting at the calm end of the last card.
- While `/api/me` answers, bones in the sign-in card's size. Sign-in: email, then six code cells drawn over one real input (paste, the phone's suggested code, screen readers), a 30 s wait on "Send a new code", errors on the cells.
- **The AI limit card:** value first. The line saying when answers come back, the closest videos with "See all results" beside them, then one small box: "Use FashionTube in your own AI" as a quiet row. The near-limit notice is one line with a small four-fifths ring. Never a count.

## 8. Brand: the Organza mark (11-23)

The first logo (a red rounded rectangle with a white play) was close to YouTube's own icon. On 11-23 it was replaced by the "Organza" direction, chosen as the one that reads most international, used as drawn in the options (a refined variant with the layers moved apart and a wine app tile was made the same day and not taken: the choice is this drawing). Rule: the mark is never a red rounded rectangle with a white triangle.

- **The idea.** Two sheer layers of fabric, two rounded triangles turned a few degrees either way about one centre; where they overlap the red is dense and forms the play. Flat vector tints, no blur.
- **Wordmark.** The first logo's own letters (11-29, back by request: the 11-23 lockup had redrawn them lighter in Hanken Grotesk 700/300), outlined in the SVG (no font is loaded), scaled to the same cap height. The lockup is 550 × 100 (154 × 28 in the header).
- **Palette** (back layer, front layer, overlap): light blush `#F5A3AF`, rose `#EC7286`, couture red `#D4122D`; on dark backgrounds (logo-dark.svg) wine `#7E2233`, `#A82C42`, red `#F0304A`. Wordmark ink `#111113` (light) and `#F5F5F7` (dark). App icon tile `#111113` with the dark palette (11-29; was `#FFF7F5`), the mark about 57 % of the tile (51 % on the maskable icon), drawn at 1024 and scaled down; no outline and no halo anywhere (the header's glow behind the logo was taken out the same day). The web manifest's `background_color` and `theme_color` are the tile's `#111113`, so the splash of the installed app is the icon's own ground; the pages' `theme-color` (white light, `#0f0f0f` dark) takes over once a page loads.
- **Files** (`site/public/`): `brand/logo.svg`, `brand/logo-dark.svg` (lockups, the header picks one by colour scheme), `brand/icon.svg` (the mark, transparent), `brand/icon-mono.svg` (one colour), `brand/apple-touch-icon.png` (512), `brand/icon-192.png`, `brand/icon-512.png` (also the `Organization` logo in the structured data), `brand/icon-maskable-512.png` (the same tile: the mark already sits inside the central 80 % circle), `brand/share.png` (1200 × 630, the lockup on white: the link preview of every page but video pages), `favicon.svg`, `favicon.ico` (16/32). The URLs carry `BRAND_VERSION` (`src/views/layout.tsx`; also in the two `content: url()` lines of `app.css` and in `manifest.webmanifest`): bump it when a logo file changes, since the files are cached for a week under their own names. Older drafts (among them the red rectangle) are kept in `site/brand-drafts/`, outside the served files, and are not published.
- **Sources.** Generated in the maintainers' `data/logo-2026-11-23/` (`04-organza/`), outside the repository.
