# FashionTube channel standard v1 (2026-11-01)

The numbers here are the ones the scripts use (`score()` in `pipeline/verify_channels.py`, the tier rules in `pipeline/merge_channels.py`).

Last revised 2026-11-17, to match the list as it is since the tiers were re-lettered on 2026-11-02: filing rules 4 and 5 (local media from every country go to H; I holds the beauty brands, fragrance included) and the description of the reserve band.

In one sentence: **a channel first passes five hard gates, then gets a score out of 100 from five parts, and the score decides its band: featured, listed or reserve.** The A–Z tiers file a channel by who it is. Country, language, gender and subcategory are recorded as fields, not as extra tiers.

Two terms used throughout: a **tier** is one of the 26 shelves A–Z (the site shows the tiers as channel categories; its agent API keeps the word tier); a **band** says how strongly a channel is recommended. There are four bands: featured, listed, reserve and not included; the published list holds the first three, stored as `featured`, `listed` and `reserve`. The site's agent API returns them as `featured`, `included` and `candidate`.

## 1. Hard gates (failing any one keeps the channel out)

| Gate | Rule |
|---|---|
| G1 Real channel | The channel id has been checked. An official channel must be the real one (handle, name and description agree). Same-name small accounts, reupload channels, clip channels, fan channels and squatted empty accounts are never included. |
| G2 Share of fashion and beauty | At least half of the videos are about fashion or beauty: clothing, accessories, shoes and bags, watches and jewelry, eyewear, textiles, making, runway, style, the fashion industry; makeup, skincare, hair, fragrance, nails. Channels mainly about general lifestyle, music or games are not included. |
| G3 Enough videos | At least 10 videos (exception: official channels of independent magazines in tier E are taken as archives). |
| G4 Active, or worth keeping as an archive | An upload in the last 24 months; or, for a channel that has stopped, at least 100 videos and either an official, institutional or professional media channel or a creator with at least 10,000 subscribers (archive value). Exception: official channels of independent magazines in tier E. Official brand channels in tier K that have stopped but have at least 20 videos pass, but go no higher than reserve (dormant or discontinued designer labels). |
| G5 Minimum size | Creators (kind = creator or creator-pro) need at least 1,000 subscribers. Official, institutional and professional media channels have no minimum. |

## 2. Score (out of 100)

| Part | Points | How they are given |
|---|---|---|
| Authority (`kind`) | 40 | official 40: the official channel of a brand, magazine, institution, fashion week, museum, school or award · pro 32: industry media, people who work in fashion (designers, models, photographers, stylists, tailors, editors), critics quoted by mainstream media · creator-pro 24: creators with a professional background or steady high-quality output who are cited by their peers · creator 12: other creators |
| Fashion share (`fashion`) | 20 | core 20: over 90% fashion or beauty · major 14: 70 to 90% · half 8: about half |
| Activity | 15 | last upload within 30 days 15 · 90 days 12 · 12 months 9 · 24 months 5 · stopped but with archive value 2 |
| Size | 15 | subscribers 1 million or more 15 · 100,000 12 · 10,000 9 · 1,000 6 · fewer 3 |
| Depth | 10 | videos 500 or more 10 · 100 8 · 30 5 · 10 2 |

A person judges `kind` and `fashion` and writes them into the seed line. A script computes activity, size and depth from the public channel page.

| Total | Band | What it means |
|---|---|---|
| 85 or more, and at least 10,000 subscribers | featured | First on the home page and in recommendations. A channel with enough points but fewer than 10,000 subscribers is listed instead, so that a small official channel cannot reach featured on authority points alone. |
| 60–84 | listed | The regular list |
| 45–59 | reserve | Kept for observation: on the list, and its videos are on the site; the home page ranking counts the channel score, so they usually rank lower |
| below 45, or a gate failed | not included | |

## 3. Tiers A–Z

| Tier | Name | What goes in |
|---|---|---|
| A | Criticism & video essays | Fashion criticism, reviews, breakdowns, red carpet commentary, trend analysis; reviews and commentary on sneakers, watches and bags also go here |
| B | Fashion & costume history | Fashion history, costume history, historical sewing and reconstruction, theatre costume history, history of traditional dress |
| C | Craft, pattern making & design teaching | Sewing, pattern making, draping, tailoring craft, shoes, leather goods, knitting and embroidery, CLO/3D, creators who teach design |
| D | International magazines | Vogue, Elle, Harper's Bazaar, Marie Claire, Cosmopolitan, L'Officiel, Grazia, Numéro, InStyle, Glamour, Vanity Fair, W, Tatler, Madame Figaro and others, with their national editions |
| E | Independent & culture magazines | Dazed, i-D, The Face, AnOther, LOVE, 10, Wonderland, Fucking Young!, King Kong, 032c, Purple, Self Service, System, Document, Interview, Paper, V, Hunger, Hero, Perfect, Buffalo, CR, Garage, Schön!, Kaltblut, Metal and others (with their national editions) |
| F | Menswear magazines & media | GQ and Esquire editions, Arena Homme+, 10 Men, Fantastic Man, Man About Town, L'Uomo Vogue, Numéro Homme, Monsieur, The Rake, Men's Folio, August Man, Gentleman's Journal, Robb Report, Permanent Style and others |
| G | Street, sneaker & hype media | Hypebeast editions, Highsnobiety, Complex, Sneaker Freaker, Sole Collector, Nice Kicks, Hypebae, Sneaker News, Footwear News, Kicks on Fire, YOHO!, Milk and others |
| H | Japanese & local media | Magazines and media founded in Japan: Popeye, Brutus, Casa Brutus, &Premium, Fudge, men's Fudge, Ginza, Spur, Men's Non-no, Non-no, Safari, Leon, Uomo, Oceans, Lightning, 2nd, Begin, Clutch, Ollie, Grind, Eyescream, Warp, Street/Fruits, Houyhnhnm, Fashionsnap, WWD Japan, Senken and others |
| | (also H) | Local fashion media outside Japan that are not licensed editions of an international magazine also go to H: Korea, mainland China, Hong Kong and Taiwan, Southeast Asia, South Asia, the Middle East, Latin America, Africa, Eastern Europe, Australia and New Zealand, and others |
| I | Beauty & personal care brands | Official channels of makeup, skincare, hair, fragrance and nail brands and groups: L'Oréal, Estée Lauder, Shiseido, LVMH beauty lines (Dior Beauty, Guerlain, Fenty), Chanel Beauty, YSL Beauty, MAC, NARS, Charlotte Tilbury, Glossier, Rare Beauty, Pat McGrath Labs, Byredo, Le Labo, Aesop, Lush, The Ordinary, SK-II, Sulwhasoo, Laneige, Innisfree, Fwee, Shu Uemura, Kanebo, Pola and others |
| J | Industry & business media | BoF, WWD, Fashionista, FashionNetwork, Vogue Business, Drapers, Glossy, Jing Daily, FashionUnited, WGSN, Launchmetrics, Lyst, Sourcing Journal, The Impression and other industry, trend, data and fashion-law media |
| K | Luxury & designer houses | Luxury houses, haute couture, designer labels, avant-garde and emerging designers, bridal couture |
| L | Street, sport, outdoor brands | Supreme, Stüssy, Palace, Bape, Nike, adidas, Jordan, New Balance, Carhartt WIP, Fear of God, Kith, Stone Island, Arc'teryx, The North Face, Salomon, Lululemon and others |
| M | High street, fast fashion & retail | Zara, H&M, Uniqlo, COS, Arket, Mango, Gap, J.Crew, ASOS, Primark and others; SSENSE, Farfetch, Net-a-Porter, Mr Porter, Mytheresa, End, Selfridges, Harrods, Nordstrom, Saks, Galeries Lafayette, Isetan, Beams, United Arrows, Musinsa, Zalando and other multi-brand stores, department stores and online retailers |
| N | Watches, jewelry, shoes, bags & eyewear | Official channels of watch, jewelry, footwear, bag and eyewear brands, and of accessory brands (hats, scarves, gloves and the like) |
| O | Lingerie, swim & intimates | Official channels of lingerie, swimwear, hosiery and loungewear brands (fragrance goes to I) |
| P | Runway archives, fashion weeks, fairs & awards | Runway archive channels, fashion weeks and industry councils (CFDA, BFC, CNMI, FHCM), trade fairs (Pitti, Première Vision, Who's Next, Lineapelle), awards (LVMH Prize, ANDAM, Hyères, Woolmark, Fashion Awards) |
| Q | Museums, archives & foundations | Costume museums, fashion departments of museums, brand foundations and archives (Fondazione Prada, Fondation LV, Armani/Silos, Musée YSL, Palais Galliera, the Met's Costume Institute, V&A, Kyoto Costume Institute and others) |
| R | Schools & education | CSM, LCF, RCA, Parsons, FIT, Polimoda, Marangoni, IFM, ESMOD, Antwerp, Bunka, SCAD and others, and the official channels of their fashion schools |
| S | Documentaries, interviews, podcasts & film | Documentary and interview channels, fashion podcasts, fashion film platforms (SHOWstudio, Nowness, M2M, fashion film festivals) |
| T | Outfits, styling & wardrobe | Outfits, styling, capsule wardrobes, methods for personal style (womenswear and menswear) |
| U | Vintage, resale & archive fashion | Vintage and archive fashion creators, vintage shops, resale platforms (Vestiaire, The RealReal, Grailed, Depop, Vinted, StockX, GOAT) |
| V | Workwear, denim & heritage | Denim and reproduction brands (Japanese denim, Levi's Vintage, Real McCoy's, Buzz Rickson's, Iron Heart, Red Wing, Filson, Nigel Cabourn, RRL, Engineered Garments), denim media and creators (Heddels, Denimhunters, Self Edge) |
| W | Tailoring & classic menswear | Savile Row and Italian tailoring houses, classic menswear brands (Drake's, The Armoury, Brioni, Kiton, Ring Jacket), classic menswear creators (Kirby Allison, Gentleman's Gazette, Sartorial Talks) |
| X | Celebrities, top creators & industry creatives | Personal channels of people who are their own brand: celebrities and top creators whose channels are mainly fashion and beauty (Kylie Jenner, Hailey Bieber, Wisdom Kaye, Alexa Chung and others), and personal channels of people who work in fashion: models, photographers, stylists, editors, casting directors, illustrators, show producers |
| Y | Beauty media, makeup artists & creators | Beauty media (Allure editions, Byrdie, Into The Gloss, Beauty Independent, beauty trade media), personal channels of makeup artists and hairstylists (Lisa Eldridge, Wayne Goss, Pat McGrath, Sam Visser, Pony, Hung Vanngo), beauty tutorial and review creators (NikkieTutorials, Jackie Aina, Hyram, Mikayla, Robert Welsh, Tati, Lab Muffin, Dr Dray and others; skincare science channels that are mainly about beauty are included too) |
| Z | Sustainability, textiles & supply chain | Sustainability organizations and creators (Fashion Revolution, Remake, Good On You, Fashion for Good, Textile Exchange), textile and fiber companies (Woolmark, Lenzing, Cotton Inc, VBC, Albini, Candiani), material innovation |

### Filing rules (each channel goes into one tier only)

1. Official channels are filed by who runs them, in K–R; media by the kind of publication, in D–J; people and creators by their content, in A, B, C, T, U, V, W, X, Y or Z.
2. When a channel fits several tiers, the order is: official and institutional (K–R) before media (D–J) before creators. Among creators: X (people who are their own brand, with at least 500,000 subscribers) before Y (professional role) before the subject tiers.
3. National editions of an international magazine follow the parent magazine: Vogue, Elle and Bazaar editions → D; GQ and Esquire editions → F; Hypebeast and Highsnobiety editions → G; Dazed and i-D editions → E.
4. Magazines and media founded in Japan → H; local magazines and media outside Japan that are not licensed editions of an international magazine → H as well (since 2026-11-02; I now holds beauty brands); independent magazines from Europe and North America → E or F.
5. Brands by their main business: luxury and designer → K; street, sport and outdoor → L; high street, fast fashion and retail → M; watches, jewelry, shoes, bags, eyewear and accessories → N; lingerie, swimwear, hosiery and loungewear → O; fragrance → I (with the other beauty brands); workwear, denim and reproductions → V; tailoring, suits and classic menswear → W.
6. Reviews of and commentary on watches, sneakers and bags → A, not N or G.
7. When a brand has several official channels (by country or by line), only the main one is listed, unless a secondary channel's content is clearly different (for example, Nike and Nike Football differ; only Nike is listed).
8. Beauty: official beauty brand channels → I; beauty media, makeup artists and beauty creators → Y; beauty celebrities and top creators who are their own brand, with at least 500,000 subscribers → X; beauty channels of fashion magazines (Vogue Beauty and the like) follow the parent magazine into D.

## 4. Fields of each record

| Field | Value |
|---|---|
| tier | A–Z |
| category | a free subcategory in English, words joined by hyphens (magazine / house / sneaker-review / museum …) |
| language | main language, ISO code (en ja ko zh fr it de es pt …) |
| region | country, two-letter ISO code (us gb fr it jp kr cn tw hk …); `global` for channels with no single country |
| gender | w mostly womenswear · m mostly menswear · u both |
| kind | official · pro · creator-pro · creator |
| fashion | core · major · half |
| subscribers / videos / last_upload_days | read from the channel page by the script; kept in the working list and left out of the published one (they are YouTube's figures and go stale) |
| score / band / gates | computed by the script |
| why | one line: why the channel can be trusted |

## 5. Target numbers (v3)

A 150 · B 100 · C 150 · D 400 · E 200 · F 200 · G 150 · H 300 · I 300 · J 100 · K 700 · L 300 · M 300 · N 250 · O 80 · P 120 · Q 200 · R 150 · S 150 · T 300 · U 100 · V 120 · W 150 · X 350 · Y 300 · Z 80. A target is a ceiling, not a quota: when no real channel can be found, or none passes the gates, the tier stays smaller.

## 6. How a channel is verified

This is the maintainers' procedure. The seed lines are kept in the working repository; the public repository holds the resulting list. To suggest a channel, see `CONTRIBUTING.md`.

1. Write the seed line in the v3 format (see the top of `pipeline/verify_channels.py`). If you are not sure of the handle, leave it empty and give a search query. If you are sure it is the real channel but the names do not match, put `!` before the handle to accept it anyway.
2. Run `verify_channels.py` and read every output line: do the subscriber count, the video count and the last upload match what you expect? Open the channel page and check by eye every `??` line and every line where the name matches but the numbers look wrong.
3. Delete the seed lines of squatted empty accounts and reupload channels. For a real channel whose name does not match, change the handle to `!handle` and run again (the cache means a re-run only fetches what is new).
4. When you are not sure about a channel, put `?` before its tier and say what you are unsure about. Such lines are not counted.
5. Merge: `python3 -I pipeline/merge_channels.py` recomputes every channel's score and band under this standard, removes duplicates by channel_id and writes the list (`channels/channels-v3.jsonl`) and its tables.

## Licence

<!-- LICENCE-STATEMENT: the only place this file states its licence. The data licence is LICENSE-DATA. -->
This standard and the channel list it produces are licensed under CC BY 4.0 ([`LICENSE-DATA`](../LICENSE-DATA)). The licence covers FashionTube's selection, tiers, scores and written reasons, not YouTube's data and not the FashionTube name or logo. Credit: FashionTube (https://fashiontube.org).
<!-- /LICENCE-STATEMENT -->
