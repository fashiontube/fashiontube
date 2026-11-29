#!/usr/bin/env python3
"""Audit the channel list for wrong or off-topic channels, using only what is already in data/fashiontube.db.
No network, no paid calls; the DB is opened read-only (exclusions go through exclude_channels.py).

Per channel:
  1. handle-only name (name starts with "@") and name vs api_title (normalized: NFKC, case, spaces and
     punctuation dropped; flagged when neither contains the other's first 6 characters).
  2. api_country vs the seed region (region "global" never flags).
  3. channels with >= 10 pulled videos: multilingual keyword screen over the video titles →
     fashion_ratio / offtopic_ratio = share of titles with at least one fashion·beauty / off-topic term.
  4. very large channels (api or seed video count > 5000) outside the media tiers D/H/J.
  → a suspicion score; data/channel_audit.md (sorted, 5 sample titles each) + data/channel_audit.json.

Auto-exclude (only the clear cases; everything else flagged is "borderline" for a human):
  A1  >= 20 pulled videos, offtopic_ratio >= 0.4 and fashion_ratio <= 0.1
  A2  handle-only name whose api_title or api_country disagrees with the seed (seed name / region),
      unless the titles look like fashion (fashion_ratio >= 0.3)

Usage:
  python3 pipeline/channel_audit.py            # report only (prints what A1/A2 would exclude)
  python3 pipeline/channel_audit.py --apply    # also exclude A1/A2 via exclude_channels.exclude() + re-merge
  options: --borderline-min 10 (suspicion threshold for the borderline list) · --top N (md borderline rows)
Re-run it as the puller fills more channels: only channels with pulled videos get the keyword screen.
"""
from __future__ import annotations

import argparse
import collections
import json
import re
import sqlite3
import sys
import unicodedata
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import exclude_channels as exc  # noqa: E402

OUT_MD = db.DATA / "channel_audit.md"
OUT_JSON = db.DATA / "channel_audit.json"
MEDIA_TIERS = set("DHJ")
LARGE = 5000

# ───────────────────────── vocab ─────────────────────────
# Latin/Cyrillic fragments match as whole words (a CJK neighbour still counts as a boundary);
# CJK / kana / hangul / Thai / Arabic / Devanagari terms match as substrings. "_" inside a term = a space.
# Bare "show" and "watch" are left out on purpose ("talk show", "WATCH: …", "must watch"): only fashion
# phrases count (fashion show, luxury watch, watches, wristwatch …).
FASHION_W = r"""
fashion(?:s|able|ista|istas)? runway(?:s)? catwalk(?:s)? couture haute_couture ready-to-wear rtw pr[eê]t-[aà]-porter
menswear womenswear streetwear collection(?:s)? look_?book(?:s)? campaign(?:s)? styl(?:e|es|ed|ing|ist|ists|ish)
outfit(?:s)? ootd wardrobe capsule dress(?:es)? gown(?:s)? bag(?:s)? handbag(?:s)? purse(?:s)? tote(?:s)? clutch
shoe(?:s)? sneaker(?:s)? heels boot(?:s)? sandal(?:s)? loafer(?:s)? jewel(?:ry|lery|s)? necklace(?:s)? earring(?:s)?
bracelet(?:s)? diamond(?:s)? watches wristwatch(?:es)? timepiece(?:s)? horology watchmaking chronograph
luxury_watch(?:es)? watch_review(?:s)? watch_collection rolex omega patek audemars cartier tudor seiko
tag_heuer breitling hublot vacheron jaeger-lecoultre denim jeans selvedge tailor(?:s|ing|ed)? bespoke suit(?:s|ing)?
blazer(?:s)? jacket(?:s)? coat(?:s)? knit(?:s|wear|ting)? sweater(?:s)? cardigan(?:s)? t-shirt(?:s)? hoodie(?:s)?
skirt(?:s)? trousers lingerie swimwear bikini(?:s)? vintage thrift(?:ing|ed)? second-?hand resale haul(?:s)?
try[-_]?on(?:s)? designer(?:s)? atelier sew(?:ing)? pattern_?making draping embroider(?:y|ed)? fabric(?:s)?
textile(?:s)? leather accessor(?:y|ies) luxury supermodel(?:s)? top_model red_carpet met_gala fashion_week
(?:ss|aw|fw|pf)_?\d{2} (?:spring|summer|fall|autumn|winter|resort|cruise|pre-fall)(?:[_/-]+(?:summer|winter))?_+\d{4}
(?:fashion|runway|couture|bridal|menswear|womenswear)_shows? bridal wedding_dress(?:es)?
make-?up skin_?care lipstick(?:s)? lip_?(?:gloss|balm|liner|tint)s? perfume(?:s)? fragrance(?:s)? cologne(?:s)?
parfum(?:s)? beauty cosmetic(?:s)? mascara eyeliner eye_?shadow(?:s)? concealer serum(?:s)? moisturi[sz]er(?:s)?
sunscreen retinol nail(?:s)? nail_art manicure hair(?:style|styles|cut|cuts|color|colour)? balayage wig(?:s)? grwm
get_ready_with_me glam contour highlighter
chanel dior gucci prada louis_vuitton vuitton herm[eè]s balenciaga saint_laurent ysl valentino versace fendi armani
givenchy burberry loewe c[eé]line miu_miu bottega(?:_veneta)? mcqueen jacquemus zara h&m uniqlo nike adidas
off-white moncler max_mara sephora fenty glossier est[eé]e_lauder l'or[eé]al loreal lanc[oô]me clinique shiseido sk-ii
tiffany bulgari bvlgari van_cleef chopard swarovski michael_kors ralph_lauren tommy_hilfiger calvin_klein
dolce_?&_?gabbana d&g marc_jacobs vogue elle bazaar gq esquire hypebeast highsnobiety
mode d[ée]fil[ée]s? tenue(?:s)? tendance(?:s)? v[êe]tement(?:s)? maquillage beaut[ée] sac(?:s)? chaussure(?:s)?
bijou(?:x)? cr[ée]ateur(?:s)? couturi[eè]re? styliste(?:s)? garde-robe
moda sfilat[ae] trucco bellezza profum[oi] abit[oi] borsa borse scarpe gioiell[io] stilista sartoria collezion[ei] vestit[oi]
desfile(?:s)? pasarela passarela maquillaje maquiagem belleza beleza vestido(?:s)? bolso(?:s)? bolsa(?:s)? zapato(?:s)?
sapato(?:s)? joyer[ií]a joyas joias ropa roupa(?:s)? tendencia(?:s)? tend[eê]ncia(?:s)? colecci[oó]n cole[cç][aã]o estilo
cabello cabelo u[ñn]as unhas
schmuck kleid(?:er)? tasche(?:n)? schuh(?:e)? modenschau kosmetik parf[üu]m laufsteg kollektion stil frisur kleding
makyaj kombin elbise ayakkab[ıi] [çc]anta makija[żz] stylizacj[ae] baju sepatu riasan gaun hijab kebaya batik
th[ờo]i_trang trang_[đd]i[ểe]m ph[ốo]i_[đd][ồo]
мод[аыуе] стил[ьяюе]? макияж макіяж образ(?:ы)? одежд[аыу] плать[ея] сукн[яі] косметик[аи] обувь сумк[аи] показ
models modeling modelling model_look model_casting oris swatch casio g-shock hamilton fossil longines tissot
richard_mille zenith panerai iwc grand_seiko bulova breguet blancpain tourbillon(?:s)? chrono(?:graph)?s? dial(?:s)? pendant(?:s)? bangle(?:s)?
gemstone(?:s)? engagement_ring(?:s)? jewell?er(?:s)? saree(?:s)? sari lehenga(?:s)? kurta(?:s)? kurti(?:s)? sherwani
salwar ethnic glasses sunglasses spectacles contact_lens(?:es)? apparel clothing clothes garment(?:s)? boutique shopping
(?:active|sports?|outer|eye|foot|lounge|under|knit|rain|street|mens|womens|kids|ethnic)wear colorway(?:s)?
shampoo(?:s)? conditioner haircare hair_care skin acne pores toner(?:s)? cleanser(?:s)? scent(?:s)? eau_de lotion(?:s)?
body_care barber(?:s|ing)? pomade grooming beard(?:s)? shav(?:e|ing) curls
pele batom r[íi]mel hidratante(?:s)? esmalte(?:s)? cachos soin(?:s)? peau cheveux rouge_[àa]_l[èe]vres haut haare pflege
lippenstift brille(?:n)? uhr(?:en)? pelle capelli orolog[io] occhiali kulit rambut jilbab kerudung gamis
m[ỹy]_ph[ẩa]m ch[ăa]m_s[óo]c_da
"""
FASHION_S = """
时尚 時尚 穿搭 秀场 秀場 时装 時裝 高定 美妆 美妝 化妆 化妝 彩妆 彩妝 护肤 護膚 保养 保養 口红 口紅 唇膏 香水 服装 服裝 服饰 服飾
衣服 搭配 造型 包包 手袋 包款 鏈條包 链条包 托特包 鞋 珠宝 珠寶 首饰 首飾 腕表 腕錶 手表 手錶 名表 名錶 发型 髮型 美发 美髮 美甲
底妆 底妝 眼妆 眼妝 面膜 精品 奢侈 外套 裙 裤 褲 皮衣 牛仔 古着 古著 西装 西裝 洋装 洋裝 大衣 毛衣 衬衫 襯衫 香氛 粉底 遮瑕
眼影 睫毛 面料 裁缝 裁縫 设计师 設計師 模特 走秀 时装周 時裝週 红毯 紅毯 婚纱 婚紗 旗袍 汉服 漢服 球鞋 名牌
ファッション コーデ コーディネート メイク スキンケア コスメ 化粧 ブランド 洋服 私服 秋服 冬服 春服 夏服 着回し スーツ
バッグ 靴 スニーカー 時計 ジュエリー ヘア ネイル リップ アイシャドウ ファンデ 購入品 プチプラ デパコス ランウェイ コレクション
パリコレ 着物 浴衣 デニム ジーンズ レザー ニット コート ジャケット ワンピース スカート 帽子 メガネ サングラス 美容 骨格
パーソナルカラー 垢抜け
패션 코디 뷰티 메이크업 화장 스킨케어 옷 룩북 하울 브랜드 명품 가방 신발 향수 립 쿠션 네일 헤어 스타일 데일리룩 패션위크
컬렉션 착용 런웨이 쇼핑 코트 자켓 니트 원피스 청바지 데님 액세서리 주얼리 시계 피부 화장품 모델
แฟชั่น แต่งหน้า สกินแคร์ เครื่องสำอาง น้ำหอม เสื้อผ้า ชุด ลุค กระเป๋า รองเท้า
موضة أزياء ازياء مكياج عطر عطور ستايل فستان مجوهرات بشرة فیشن میک_اپ ملبوسات
फैशन मेकअप स्टाइल साड़ी लहंगा कपड़े
妆 妝 眼镜 眼鏡 洗发 洗髮 头发 頭髮 防晒 防曬 精华液 精華液 乳液 卸妆 卸妝 美白 毛孔 皮肤 皮膚 肌肤 肌膚 保湿 保濕
シャンプー 香り 日焼け止め 毛穴 クレンジング 下地 アクセサリー 指輪 ネックレス ピアス
선크림 토너 세럼 앰플 클렌징 샴푸 안경 선글라스 반지 목걸이 귀걸이 ผิว ลิป ครีม
"""
OFFTOPIC_W = r"""
football fútbol futbol soccer la_?liga premier_league champions_league bundesliga serie_a ligue_1 uefa fifa
full_match match(?:es)? match_?day goal(?:s)? golazo gol(?:es)? highlights? nba nfl mlb nhl ufc wwe mma boxing
basketball baseball cricket ipl f1 formula_1 rugby partido(?:s)? partita jornada resumen fc cf
recipe(?:s)? cooking cook(?:s|ed)? food(?:s|ie)? mukbang receta(?:s)? ricett[ae] recette(?:s)? rezept(?:e)?
restaurant(?:s)? street_food baking
gaming gameplay gamer(?:s)? minecraft fortnite roblox gta let'?s_play playthrough walkthrough speedrun pubg valorant
league_of_legends e-?sports?
crypto(?:currency|currencies)? bitcoin btc ethereum nft(?:s)? forex stock_market
politic(?:s|al)? election(?:s)? senate congress parliament trump biden news_?hour breaking_news live_news newscast
prank(?:s)? comedy funny drama_episode(?:s)? k-?drama c-?drama full_episode(?:s)? music_video(?:s)? lyric(?:s)?
lyric_video official_audio mv concert karaoke anime cartoon(?:s)? nursery_rhymes? kids_songs?
talk_show game_show reality_show variety_show tv_show
iphone smartphone(?:s)? android laptop(?:s)? gpu pc_build tech_review car_review test_drive supercar(?:s)?
noticias telediario not[ií]cias notizie actualit[ée]s journal_t[ée]l[ée]vis[ée]
maç [öo]zet tarif haberler(?:i)? dizi b[óo]ng_[đd][áa] n[ấa]u_[ăa]n tin_t[ứu]c
футбол матч гол новости политик[аи] рецепт игр[аыу]
paranormal ghost(?:s)? haunted horror occult exorcis(?:m|t)
"""
OFFTOPIC_S = """
综艺 綜藝 完整版 美食 料理 食谱 食譜 做菜 好吃 吃播 电视剧 電視劇 连续剧 連續劇 剧集 劇集 搞笑 恶搞 惡搞 游戏 遊戲 足球 篮球 籃球
比赛 比賽 进球 進球 政治 选举 選舉 新闻 新聞 股票 比特币 比特幣 加密货币
ゲーム実況 実況 ゲーム レシピ ドラマ アニメ バラエティ サッカー 野球 選挙 ニュース 爆笑 ドッキリ 歌ってみた 弾いてみた 競馬
예능 먹방 요리 레시피 드라마 축구 야구 게임 정치 뉴스 몰카 웃긴 뮤직비디오 노래 애니
كرة_القدم مباراة أهداف اهداف ملخص طبخ وصفة أخبار مسلسل
ฟุตบอล ไฮไลท์ ทำอาหาร ข่าว ละคร
क्रिकेट समाचार रेसिपी खाना
心霊 怪談 都市伝説 霊視 呪い オカルト 灵异 靈異 鬼故事 공포 괴담
"""
# YouTube categoryId (already in videos.category_id): Autos, Music, Pets, Sports, Gaming, Comedy, News & Politics, Shows.
# Brand channels mostly use 24 Entertainment / 26 Howto & Style / 22 People & Blogs, so only these count as off-topic.
OFF_CATEGORIES = {2: "Autos", 10: "Music", 15: "Pets", 17: "Sports", 20: "Gaming", 23: "Comedy", 25: "News", 43: "Shows"}
B = r"A-Za-z0-9À-ɏЀ-ӿ"     # Latin + Cyrillic letters: a match must not touch these


def _rx(words: str, subs: str) -> re.Pattern:
    w = sorted({x.replace("_", r"\s") for x in words.split()}, key=len, reverse=True)
    s = sorted({x.replace("_", " ") for x in subs.split()}, key=len, reverse=True)
    pat = rf"(?<![{B}])(?:{'|'.join(w)})(?![{B}])|(?:{'|'.join(map(re.escape, s))})"
    return re.compile(pat, re.I)


FASHION_RX = _rx(FASHION_W, FASHION_S)
OFFTOPIC_RX = _rx(OFFTOPIC_W, OFFTOPIC_S)


# ───────────────────────── helpers ─────────────────────────

def norm(s: str | None) -> str:
    return re.sub(r"[\W_]+", "", unicodedata.normalize("NFKC", s or "").casefold())


def name_mismatch(a: str | None, b: str | None) -> bool | None:
    """True when neither normalized string contains the other's first 6 characters; None if one is empty."""
    x, y = norm(a), norm(b)
    if not x or not y:
        return None
    return x[:6] not in y and y[:6] not in x


def seed_labels() -> dict[str, str]:
    """handle (normalized) → seed name, from the group .md tables written by verify_channels.py."""
    out = {}
    for g in exc.groups():
        p = exc.CH / f"channels-v3-{g}.md"
        if not p.exists():
            continue
        for line in p.read_text(encoding="utf-8").splitlines():
            if not line.startswith("|"):
                continue
            c = [x.strip() for x in line.strip().strip("|").split("|")]
            if len(c) >= 2 and c[1].startswith("@"):
                out.setdefault(exc.hnorm(c[1]), c[0].replace(exc.UNVERIFIED, ""))
    return out


def samples(titles: list[str], k: int = 5) -> list[str]:
    if len(titles) <= k:
        return titles
    return [titles[round(i * (len(titles) - 1) / (k - 1))] for i in range(k)]


def screen(titles: list[str], cats: list) -> dict:
    fh = oh = both = none = 0
    fterms, oterms = collections.Counter(), collections.Counter()
    for t in titles:
        f = [m.group(0).lower() for m in FASHION_RX.finditer(t)]
        o = [m.group(0).lower() for m in OFFTOPIC_RX.finditer(t)]
        fterms.update(set(f))
        oterms.update(set(o))
        fh += bool(f)
        oh += bool(o)
        both += bool(f and o)
        none += not (f or o)
    n = len(titles)
    cc = collections.Counter(OFF_CATEGORIES[c] for c in cats if c in OFF_CATEGORIES)
    return {"n": n, "fashion_ratio": round(fh / n, 3), "offtopic_ratio": round(oh / n, 3),
            "category_offtopic_ratio": round(sum(cc.values()) / n, 3), "offtopic_categories": cc.most_common(3),
            "both_ratio": round(both / n, 3), "no_hit_ratio": round(none / n, 3),
            "fashion_terms": fterms.most_common(5), "offtopic_terms": oterms.most_common(5)}


# ───────────────────────── audit ─────────────────────────

def audit(borderline_min: float) -> tuple[list[dict], list[dict], list[dict]]:
    con = sqlite3.connect(f"file:{db.DB_PATH}?mode=ro", uri=True, timeout=60)
    con.row_factory = sqlite3.Row
    cols = {r[1] for r in con.execute("PRAGMA table_info(channels)")}
    exsel = "excluded, excluded_reason" if "excluded" in cols else "0 AS excluded, NULL AS excluded_reason"
    chans = [dict(r) for r in con.execute(
        f"""SELECT channel_id, handle, name, tier, category, region, kind, band, score, video_count, api_title,
                   api_country, api_video_count, pull_status, pulled_count, {exsel} FROM channels""")]
    titles, cats = collections.defaultdict(list), collections.defaultdict(list)
    for cid, t, cat in con.execute("SELECT channel_id, title, category_id FROM videos WHERE title IS NOT NULL "
                                   "AND title <> '' ORDER BY channel_id, published_at"):
        titles[cid].append(t)
        cats[cid].append(cat)
    con.close()
    labels = seed_labels()

    out = []
    for c in chans:
        r = dict(c)
        r["seed_name"] = labels.get(exc.hnorm(c["handle"]))
        r["handle_only"] = (c["name"] or "").startswith("@")
        r["title_mismatch"] = name_mismatch(c["name"], c["api_title"])
        r["seed_title_mismatch"] = name_mismatch(r["seed_name"], (c["api_title"] or "").lstrip("@")) \
            if r["seed_name"] else None
        reg, ac = (c["region"] or "global").lower(), (c["api_country"] or "").lower()
        reg = "gb" if reg == "uk" else reg
        r["country_mismatch"] = bool(ac and reg not in ("global", "multi", "") and ac != reg)
        vc = c["api_video_count"] if c["api_video_count"] is not None else c["video_count"]
        r["video_count_best"] = vc
        r["large"] = bool(vc and vc > LARGE and c["tier"] not in MEDIA_TIERS)
        ts = titles.get(c["channel_id"], [])
        r["pulled_titles"] = len(ts)
        r["screen"] = screen(ts, cats.get(c["channel_id"], [])) if len(ts) >= 10 else None
        r["sample_titles"] = samples(ts)

        s, why = 0.0, []
        if r["handle_only"]:
            s += 15
            why.append("name is only the handle")
        if r["title_mismatch"]:          # weaker when the seed name still matches (localized / renamed titles)
            s += 5 if r["seed_title_mismatch"] is False else 15
            why.append(f"name ≠ API title \"{c['api_title']}\"" + (" (the seed name matches)" if r["seed_title_mismatch"] is False else ""))
        if r["country_mismatch"]:
            s += 5
            why.append(f"country {reg} ≠ API {ac.upper()}")
        sc = r["screen"]
        if sc:
            off = max(sc["offtopic_ratio"], sc["category_offtopic_ratio"])
            low = 25 if sc["fashion_ratio"] < 0.1 else 15 if sc["fashion_ratio"] < 0.25 else 0
            # low fashion vocabulary alone mostly means titles are product names or an uncovered language;
            # it only adds weight when an off-topic signal is there too
            s += 60 * sc["offtopic_ratio"] + 40 * sc["category_offtopic_ratio"] + low * min(1.0, off / 0.15)
            if off >= 0.1 or (sc["fashion_ratio"] < 0.25 and off >= 0.05):
                why.append(f"fashion {sc['fashion_ratio']:.0%} / off-topic {sc['offtopic_ratio']:.0%}"
                           + (f" ({', '.join(t for t, _ in sc['offtopic_terms'][:3])})" if sc["offtopic_terms"] else "")
                           + (f" / off-topic YouTube categories {sc['category_offtopic_ratio']:.0%} ("
                              + ", ".join(f"{k}×{v}" for k, v in sc["offtopic_categories"]) + ")"
                              if sc["category_offtopic_ratio"] >= 0.05 else "")
                           + (f", {sc['no_hit_ratio']:.0%} of titles match neither list" if sc["no_hit_ratio"] >= 0.5 else ""))
        if r["large"]:
            s += 10 + (5 if vc > 20000 else 0)
            why.append(f"{vc:,} videos (not D/H/J media)")
        r["suspicion"] = round(s, 1)
        r["why"] = "; ".join(why)

        auto = None
        if not c["excluded"]:
            if sc and sc["n"] >= 20 and sc["offtopic_ratio"] >= 0.4 and sc["fashion_ratio"] <= 0.1:
                auto = (f"G2 title screen: of {sc['n']} titles {sc['offtopic_ratio']:.0%} off-topic"
                        f" ({', '.join(t for t, _ in sc['offtopic_terms'][:3])}), fashion and beauty {sc['fashion_ratio']:.0%}"
                        f" (channel_audit, automatic)")
            elif r["handle_only"] and (r["seed_title_mismatch"] or r["country_mismatch"]) \
                    and not (sc and sc["fashion_ratio"] >= 0.3):
                auto = (f"G1 suspected handle clash: the name is only the handle, and the API title \"{c['api_title']}\" /"
                        f" country {ac.upper() or '—'} disagree with the seed \"{r['seed_name']}\" / {reg} (channel_audit, automatic)")
        r["auto_exclude"] = auto
        out.append(r)

    out.sort(key=lambda r: (-r["suspicion"], -(r["pulled_titles"])))
    autos = [r for r in out if r["auto_exclude"]]
    border = [r for r in out if not r["excluded"] and not r["auto_exclude"] and r["suspicion"] >= borderline_min]
    return out, autos, border


# ───────────────────────── report ─────────────────────────

def fmt_row(r: dict, i: int | None = None) -> list[str]:
    sc = r["screen"] or {}
    head = (f"{'' if i is None else f'{i}. '}**{r['handle']}** · {r['name']} · {r['tier']}/{r['band']} · suspicion {r['suspicion']}"
            f" · pulled {r['pulled_titles']} / API {r['video_count_best'] if r['video_count_best'] is not None else '—'} videos")
    if sc:
        head += (f" · fashion {sc['fashion_ratio']:.2f} · off-topic {sc['offtopic_ratio']:.2f}"
                 f" · off-topic categories {sc['category_offtopic_ratio']:.2f}")
    L = [head, f"   - reason: {r['auto_exclude'] or r['excluded_reason'] or r['why'] or '—'}"]
    if sc:
        L.append(f"   - matched: fashion {', '.join(f'{t}×{n}' for t, n in sc['fashion_terms']) or '—'}"
                 f" | off-topic {', '.join(f'{t}×{n}' for t, n in sc['offtopic_terms']) or '—'}"
                 f" | categories {', '.join(f'{t}×{n}' for t, n in sc['offtopic_categories']) or '—'}")
    L += [f"   - \"{t[:110]}\"" for t in r["sample_titles"]]
    return L


def write_reports(rows, autos, border, applied: bool, top: int, borderline_min: float) -> None:
    excluded = [r for r in rows if r["excluded"]]
    screened = [r for r in rows if r["screen"]]
    L = ["# FashionTube channel audit (channel_audit.py)", "",
         f"Generated {db.now_iso()} from the data already in the database: no network, no paid calls. {len(rows)} channels; "
         f"{len(screened)} with at least 10 pulled videos, whose titles were screened; "
         f"{sum(1 for r in rows if r['api_title'])} with an API title and country.", "",
         "Rules: only two clear cases are excluded automatically: A1 at least 20 videos, an off-topic share of 0.4 or more "
         "and a fashion and beauty share of 0.1 or less; A2 the name is only the handle and the API title or country "
         f"disagrees with the seed. Everything else with a suspicion of {borderline_min:g} or more is listed as borderline, "
         "for a person to judge. Suspicion = handle-only name 15 + name ≠ API title 15 (5 when the seed name matches) "
         "+ country mismatch 5 + 60 × off-topic share of the titles + 40 × off-topic share of YouTube categories "
         "(sports, music, gaming, news, autos, comedy, pets) + low fashion share (+25 under 0.1, +15 under 0.25, in "
         "proportion only when there is an off-topic signal) + large channel (over 5000 videos and not D/H/J media: +10, "
         "+5 more over 20,000). A share = the share of titles that match at least one term; a language the term lists "
         "do not cover (long Arabic titles, say) shows as matching neither list, which says the lists miss it, not that "
         "the channel is off-topic.", "",
         f"## Automatic exclusions ({len(autos)}){' — applied' if applied else ' — not applied (add --apply)'}", ""]
    for r in autos:
        L += fmt_row(r)
    L += ["", f"## Excluded (excluded=1 in the database, {len(excluded)})", ""]
    L += [f"- **{r['handle']}** · {r['name']} · {r['tier']}/{r['band']} · {r['excluded_reason']}" for r in excluded]
    L += ["", f"## Borderline ({len(border)}, by suspicion{f', the first {top}' if len(border) > top else ''}; all of them in channel_audit.json)", ""]
    for i, r in enumerate(border[:top], 1):
        L += fmt_row(r, i)
    big = sorted((r for r in rows if r["large"] and not r["excluded"]), key=lambda r: -(r["video_count_best"] or 0))
    L += ["", f"## Large channels to review (over {LARGE} videos and not D/H/J media, {len(big)})", "",
          "| handle | name | tier/band | videos | pulled | fashion | off-topic |", "|---|---|---|---|---|---|---|"]
    for r in big:
        sc = r["screen"] or {}
        L.append(f"| {r['handle']} | {r['name']} | {r['tier']}/{r['band']} | {r['video_count_best']:,} | {r['pulled_titles']} | "
                 f"{sc.get('fashion_ratio', '—')} | {sc.get('offtopic_ratio', '—')} |")
    nm = [r for r in rows if r["title_mismatch"] and not r["excluded"]]
    L += ["", f"## Name and API title disagree ({len(nm)})", "", "| handle | name | API title | seed name | tier/band |", "|---|---|---|---|---|"]
    L += [f"| {r['handle']} | {r['name']} | {r['api_title']} | {r['seed_name'] or '—'} | {r['tier']}/{r['band']} |" for r in nm]
    cm = [r for r in rows if r["country_mismatch"] and not r["excluded"]]
    L += ["", f"## Country and API disagree ({len(cm)}; a weak signal: brands often set the channel's country to their head office or agency)", "",
          "| handle | name | seed | API | tier/band |", "|---|---|---|---|---|"]
    L += [f"| {r['handle']} | {r['name']} | {r['region']} | {r['api_country']} | {r['tier']}/{r['band']} |" for r in cm]
    OUT_MD.write_text("\n".join(L) + "\n", encoding="utf-8")

    keep = ["channel_id", "handle", "name", "seed_name", "api_title", "tier", "category", "band", "kind", "region",
            "api_country", "video_count_best", "pulled_titles", "pull_status", "excluded", "excluded_reason",
            "handle_only", "title_mismatch", "seed_title_mismatch", "country_mismatch", "large", "screen",
            "suspicion", "why", "auto_exclude", "sample_titles"]
    OUT_JSON.write_text(json.dumps({
        "generated_at": db.now_iso(), "applied": applied, "borderline_min": borderline_min,
        "auto_excluded": [r["channel_id"] for r in autos], "borderline": [r["channel_id"] for r in border],
        "channels": [{k: r[k] for k in keep} for r in rows]}, ensure_ascii=False, indent=1), encoding="utf-8")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--apply", action="store_true", help="exclude the A1/A2 cases (DB + seed files + re-merge)")
    ap.add_argument("--borderline-min", type=float, default=10)
    ap.add_argument("--top", type=int, default=150)
    a = ap.parse_args(argv)
    rows, autos, border = audit(a.borderline_min)
    print(f"channels {len(rows)} | screened {sum(1 for r in rows if r['screen'])} | "
          f"already excluded {sum(1 for r in rows if r['excluded'])} | auto-exclude {len(autos)} | borderline {len(border)}")
    for r in autos:
        print(f"  AUTO {r['handle']} | {r['name']} | {r['tier']}/{r['band']} | {r['auto_exclude']}")
    if a.apply and autos:
        exc.exclude([(r["channel_id"], r["auto_exclude"]) for r in autos], source="channel_audit")
        rows, autos2, border = audit(a.borderline_min)    # re-read so the report shows the new state
        done = {r["channel_id"] for r in autos}
        for r in rows:
            if r["channel_id"] in done:
                r["auto_exclude"] = r["excluded_reason"]
        autos = [r for r in rows if r["channel_id"] in done]
    write_reports(rows, autos, border, a.apply, a.top, a.borderline_min)
    print(f"wrote {OUT_MD.relative_to(db.ROOT)} and {OUT_JSON.relative_to(db.ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
