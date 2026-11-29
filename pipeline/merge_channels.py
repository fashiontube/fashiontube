#!/usr/bin/env python3
"""Merge the per-group v3 lists into channels/channels-v3.{jsonl,md,html}.

Input: one pair of files per group in GROUPS, as verify_channels.py writes them from that group's seed file
(channels/seed-v3-<group>.txt): channels/channels-v3-<group>.jsonl (one verified channel per line, the same fields as
channels-v3.jsonl) and channels/channels-v3-<group>.md (its unsure table and the date the pages were read). These
working files are kept by the maintainers and are not in the public repository, where channels-v3.jsonl is the
published result; without every group file the script stops and writes nothing.
Dedup by channel_id; a channel claimed by two groups in different tiers is reported
in data/merge_conflicts.txt and the first group in GROUPS wins unless OVERRIDE says otherwise.
Every `why` goes through export_d1.clean_why, so filing remarks written for the people who built
the list (which filing rule put a channel in a tier, which gate it failed) never reach the merged files,
whatever the group files hold. The outputs are the maintainers' working files and are written in Chinese, like
the group files; the public repository gets channels-v3.jsonl and channels-v3.md in English.
Usage: python3 -I pipeline/merge_channels.py
"""
import json, html, pathlib, collections, sys, re
ROOT = pathlib.Path(__file__).resolve().parent.parent
CH = ROOT / "channels"
sys.path.insert(0, str(ROOT / "pipeline"))
from verify_channels import TIERS, score  # noqa: E402
from export_d1 import clean_why  # noqa: E402
REMAP = {"I": "H", "Y": "X"}   # older group files: local media of each country is H, industry creatives are X; I and Y are beauty

GROUPS = ["k", "lm", "no", "uvw", "pqr", "defj", "ghi", "xyz", "st", "abc", "i", "y", "extra"]  # earlier wins on conflict
BAND_RANK = {"主推": 0, "收录": 1, "候补": 2, "不收": 3}
UNSURE_HEADINGS = ("## 待定", "## 我拿不准")   # the unsure table in a group .md; the second is verify_channels.py's heading before 2026-11-17
BAND_CAP = {"Miami Swim Week TV": "收录"}   # name -> highest band allowed, set by hand (swimwear runway channels are not featured)
OVERRIDE = {   # name -> tier, cross-group conflicts decided by hand
    "White Mountaineering": "L", "Dickies": "V", "Woolrich": "V", "Barbour": "V", "Lucky Brand": "V",
    "B.R.CHANNEL Fashion College": "W", "Textile Society of America": "Z", "Redress": "Z", "Fashion One": "P",
    "Lilian Pacce": "S", "Gloria Kalil": "T", "FASHINNOVATION": "S", "Menswear Style": "F", "My Green Closet": "Z",
    "Videofashion": "P", "FashionTV": "P", "Loic Prigent": "S", "HauteLeMode": "A", "Kristen Leo": "Z",
    "Carl Murawski": "V", "Vintage Fashions": "B", "Micarah Tewers": "C", "Justine Leconte officiel": "C",
    "The Honest Watch Dealer": "A", "Bob's Watches - Buy & Sell Rolex": "U", "Andrea Cheong": "Z",
    "Kのファッション部屋": "T", "Dolly Jain": "C", "Back Row with Amy Odell": "A",
    "Kalpana Shah- The Sari Draping Artist": "C", "LVMH": "K", "Pat McGrath": "Y", "Puig": "I"}
TARGET = dict(A=150, B=100, C=150, D=400, E=200, F=200, G=150, H=300, I=300, J=100, K=700, L=300, M=300, N=250, O=80,
              P=120, Q=200, R=150, S=150, T=300, U=100, V=120, W=150, X=350, Y=300, Z=80)
REGION = {"global": "全球", "us": "美国", "gb": "英国", "fr": "法国", "it": "意大利", "jp": "日本", "kr": "韩国", "cn": "中国大陆",
          "tw": "台湾", "hk": "香港", "de": "德国", "es": "西班牙", "pt": "葡萄牙", "br": "巴西", "mx": "墨西哥", "in": "印度",
          "au": "澳大利亚", "nz": "新西兰", "ca": "加拿大", "nl": "荷兰", "be": "比利时", "se": "瑞典", "dk": "丹麦", "no": "挪威",
          "fi": "芬兰", "ch": "瑞士", "at": "奥地利", "ru": "俄罗斯", "ua": "乌克兰", "pl": "波兰", "cz": "捷克", "gr": "希腊",
          "tr": "土耳其", "ae": "阿联酋", "sa": "沙特", "sg": "新加坡", "th": "泰国", "vn": "越南", "id": "印尼", "my": "马来西亚",
          "ph": "菲律宾", "za": "南非", "ng": "尼日利亚", "ar": "阿根廷", "co": "哥伦比亚", "cl": "智利", "il": "以色列", "ie": "爱尔兰"}

missing = [f"channels-v3-{g}.jsonl" for g in GROUPS if not (CH / f"channels-v3-{g}.jsonl").exists()]
if missing:   # a merge of some groups would overwrite the full list with part of it
    sys.exit(f"missing group files ({', '.join(missing)}); nothing written. They are the maintainers' working files "
             "(see the top of this file); channels/channels-v3.jsonl is the published list.")
CAPTURED_RE = re.compile(r"抓自 YouTube 页面（(\d{4}-\d\d-\d\d)）")   # verify_channels.py's header line in each group .md
captured = set()

rows, conflicts, unsure = {}, [], []
for g in GROUPS:
    p = CH / f"channels-v3-{g}.jsonl"
    for line in p.read_text().splitlines():
        if not line.strip():
            continue
        r = json.loads(line)
        if not r.get("verified") or not r.get("channel_id"):
            continue
        r["group"] = g
        r["why"] = clean_why(r.get("why") or "")
        if g not in ("i", "y"):           # files written before the tiers were re-lettered
            r["tier"] = REMAP.get(r["tier"], r["tier"])
            if r["tier"] == "O" and re.search(r"fragrance|perfume|香水", r.get("category", "") + r.get("why", "")):
                r["tier"] = "I"
        r["score"], r["band"], r["gates"] = score(r)   # always recompute under the current STANDARD
        if r.get("name") in BAND_CAP and BAND_RANK.get(r["band"], 9) < BAND_RANK[BAND_CAP[r["name"]]]: r["band"] = BAND_CAP[r["name"]]
        cid = r["channel_id"]
        want = OVERRIDE.get(r["name"])
        if cid in rows:
            old = rows[cid]
            if old["tier"] != r["tier"]:
                conflicts.append(f"{r['name']} {r['handle']}: {old['group']}→{old['tier']} vs {g}→{r['tier']}")
                if want and r["tier"] == want:
                    rows[cid] = r
            continue
        if want and r["tier"] != want:
            continue
        rows[cid] = r
    md = (CH / f"channels-v3-{g}.md")
    captured.update(CAPTURED_RE.findall(md.read_text()) if md.exists() else [])
    head = next((h for h in UNSURE_HEADINGS if h in md.read_text()), None) if md.exists() else None
    if head:
        for line in md.read_text().split(head)[1].splitlines():
            if line.startswith("|") and not line.startswith("|---") and "候选" not in line:
                c = [x.strip() for x in line.strip("|").split("|")]
                if len(c) >= 4:
                    unsure.append((c[0], c[1], c[2], c[-1]))

rows = [r for r in rows.values() if r.get("band") != "不收"]
dropped = sum(1 for g in GROUPS for l in (CH / f"channels-v3-{g}.jsonl").read_text().splitlines() if l.strip() and json.loads(l).get("band") == "不收")
(ROOT / "data").mkdir(exist_ok=True)
(ROOT / "data/merge_conflicts.txt").write_text("\n".join(conflicts) + "\n")

def human(n):
    if not n: return "—"
    return f"{n/1e6:.1f}M".replace(".0M", "M") if n >= 1e6 else (f"{n/1e3:.0f}K" if n >= 1e3 else str(n))
def ago(d):
    if d is None: return "—"
    return "本月" if d <= 30 else f"{d//30}个月前" if d < 365 else f"{d//365}年前"

by = collections.defaultdict(list)
for r in rows: by[r["tier"]].append(r)
for t in by: by[t].sort(key=lambda r: (-r.get("score", 0), -(r.get("subscribers") or 0)))
bands = collections.Counter(r.get("band") for r in rows)
regions = collections.Counter(r.get("region", "global") for r in rows)
genders = collections.Counter(r.get("gender", "u") for r in rows)
cats = collections.Counter(r.get("category", "") for r in rows)

with (CH / "channels-v3.jsonl").open("w") as f:
    for t in TIERS:
        for r in by[t]: f.write(json.dumps({k: v for k, v in r.items() if k != "group"}, ensure_ascii=False) + "\n")

# the date the channel pages were read (by verify_channels.py), not the date of this merge
read_on = " – ".join(sorted({min(captured), max(captured)})) if captured else "—"
L = ["# FashionTube 频道名单 v3", "", f"共 **{len(rows)}** 个（十组并行核实，按 channel_id 去重，去掉「不收」{dropped} 个），拿不准 {len(unsure)} 个另列。",
     f"主推 {bands['主推']} · 收录 {bands['收录']} · 候补 {bands['候补']}。标准见 docs/STANDARD.md。", "",
     "各档：" + " · ".join(f"{t} {len(by[t])}/{TARGET[t]}" for t in TIERS), ""]
for t, label in TIERS.items():
    L += [f"## {t} {label}（{len(by[t])}）", "", "| 名字 | handle | 国家 | 订阅 | 视频 | 最近更新 | 分 | 档 | 为什么信它 |", "|---|---|---|---|---|---|---|---|---|"]
    L += [f"| {r['name']} | {r['handle']} | {r.get('region','')} | {human(r.get('subscribers'))} | {r.get('videos') if r.get('videos') is not None else '—'} | {ago(r.get('last_upload_days'))} | {r.get('score')} | {r.get('band')} | {r['why']} |" for r in by[t]]
    L.append("")
L += ["## 待定（不在总数里）", "", "| 候选 | handle | 订阅 | 拿不准在哪 |", "|---|---|---|---|"]
L += [f"| {c[0]} | {c[1]} | {c[2]} | {c[3]} |" for c in unsure]
(CH / "channels-v3.md").write_text("\n".join(L) + "\n")

e = html.escape
sections = []
for t, label in TIERS.items():
    trs = "".join(
        f'<tr data-t="{t}" data-r="{e(r.get("region","global"))}" data-g="{e(r.get("gender","u"))}" data-b="{e(r.get("band",""))}" data-c="{e(r.get("category",""))}" data-q="{e((r["name"]+" "+r["handle"]+" "+r["why"]+" "+r.get("category","")).lower())}">'
        f'<td><a href="https://www.youtube.com/{e(r["handle"])}" target="_blank" rel="noopener">{e(r["name"])}</a><span class="h">{e(r["handle"])} · {e(r.get("category",""))} · {e(r.get("language") or "")}</span></td>'
        f'<td class="n">{e(REGION.get(r.get("region","global"), r.get("region","")))}</td><td class="n">{human(r.get("subscribers"))}</td><td class="n">{r.get("videos") if r.get("videos") is not None else "—"}</td><td class="n">{ago(r.get("last_upload_days"))}</td>'
        f'<td class="n s"><b>{r.get("score")}</b> <i class="b{ {"主推":1,"收录":2,"候补":3}.get(r.get("band"),0)}">{e(r.get("band",""))}</i></td><td class="w">{e(r["why"])}</td></tr>'
        for r in by[t])
    sections.append(f'<section id="t{t}" data-t="{t}"><h2><span class="k">{t}</span>{label}<span class="c">{len(by[t])} / 目标 {TARGET[t]}</span></h2><table><thead><tr><th>频道</th><th>国家</th><th>订阅</th><th>视频</th><th>更新</th><th>分·档</th><th>为什么信它</th></tr></thead><tbody>{trs}</tbody></table></section>')
undrows = "".join(f'<tr><td><a href="https://www.youtube.com/{e(c[1])}" target="_blank" rel="noopener">{e(c[0])}</a><span class="h">{e(c[1])}</span></td><td class="n">{e(c[2])}</td><td class="w">{e(c[3])}</td></tr>' for c in unsure)
chips = "".join(f'<a href="#t{t}"><b>{t}</b> {label} <i>{len(by[t])}</i></a>' for t, label in TIERS.items())
ropts = "".join(f'<option value="{e(k)}">{e(REGION.get(k, k))} {v}</option>' for k, v in regions.most_common())
copts = "".join(f'<option value="{e(k)}">{e(k)} {v}</option>' for k, v in cats.most_common() if v >= 3)
media = sum(len(by[t]) for t in "DEFGHIJ"); brands = sum(len(by[t]) for t in "KLMNO"); inst = sum(len(by[t]) for t in "PQRS"); creators = sum(len(by[t]) for t in "ABCTUVWXYZ")
page = f'''<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FashionTube 频道名单 v3</title>
<style>
:root{{--bg:#fafafa;--fg:#111;--mut:#666;--line:#e5e5e5;--card:#fff;--acc:#1a1a1a;--chip:#f0f0f0;--b1:#0a7f3f;--b2:#1f5fbf;--b3:#9a6700}}
@media (prefers-color-scheme:dark){{:root:not([data-theme="light"]){{--bg:#111;--fg:#eee;--mut:#9a9a9a;--line:#2a2a2a;--card:#181818;--acc:#eee;--chip:#222;--b1:#4ade80;--b2:#7fb0ff;--b3:#e3b341}}}}
:root[data-theme="dark"]{{--bg:#111;--fg:#eee;--mut:#9a9a9a;--line:#2a2a2a;--card:#181818;--acc:#eee;--chip:#222;--b1:#4ade80;--b2:#7fb0ff;--b3:#e3b341}}
*{{box-sizing:border-box}}body{{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 -apple-system,"PingFang SC","Helvetica Neue",sans-serif}}
main{{max-width:1180px;margin:0 auto;padding:32px 16px 80px}}
h1{{font-size:28px;margin:0 0 6px;letter-spacing:-.02em}}.sub{{color:var(--mut);margin:0 0 18px}}
.stats{{display:flex;gap:10px;flex-wrap:wrap;margin:0 0 14px}}.stats div{{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px;min-width:110px}}.stats b{{font-size:22px;display:block}}.stats span{{color:var(--mut);font-size:13px}}
.chips{{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 14px;position:sticky;top:0;background:var(--bg);padding:10px 0;z-index:2}}.chips a{{background:var(--chip);color:var(--fg);text-decoration:none;border-radius:999px;padding:4px 10px;font-size:12.5px}}.chips a b{{margin-right:3px}}.chips a i{{font-style:normal;color:var(--mut);margin-left:3px}}
.bar{{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 20px}}.bar input,.bar select{{padding:10px 12px;font-size:14px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--fg)}}.bar input{{flex:1;min-width:220px}}
.note{{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 18px;margin:0 0 24px}}.note h3{{margin:0 0 8px;font-size:15px}}.note p,.note ol,.note ul{{margin:4px 0;padding-left:20px}}.note p{{padding:0}}.note li{{margin:3px 0}}
section{{margin:0 0 34px}}h2{{font-size:18px;margin:0 0 10px;display:flex;align-items:center;gap:10px}}h2 .k{{background:var(--acc);color:var(--bg);border-radius:6px;padding:1px 8px;font-size:13px}}h2 .c{{color:var(--mut);font-weight:400;font-size:14px}}
table{{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}}th{{text-align:left;font-weight:500;color:var(--mut);font-size:12px;padding:8px 10px;border-bottom:1px solid var(--line)}}td{{padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}}tr:last-child td{{border-bottom:0}}
td a{{color:var(--fg);font-weight:600;text-decoration:none}}td a:hover{{text-decoration:underline}}.h{{display:block;color:var(--mut);font-size:12px}}.n{{white-space:nowrap;font-variant-numeric:tabular-nums;font-size:13.5px}}.w{{color:var(--mut);font-size:13.5px}}
.s i{{font-style:normal;font-size:12px;margin-left:3px}}.b1{{color:var(--b1)}}.b2{{color:var(--b2)}}.b3{{color:var(--b3)}}
tr.hide,section.hide{{display:none}}@media(max-width:720px){{.w{{font-size:13px}}th:nth-child(4),td:nth-child(4),th:nth-child(5),td:nth-child(5){{display:none}}}}
</style></head><body><main>
<h1>FashionTube 频道名单 v3</h1><p class="sub">A–Z 二十六档，十组并行核实、按 channel id 去重。订阅、视频数、最近更新抓自 YouTube 频道页（{read_on}），分数按 docs/STANDARD.md 自动算。点名字开频道。</p>
<div class="stats"><div><b>{len(rows)}</b><span>频道总数</span></div><div><b>{media}</b><span>媒体 D–J</span></div><div><b>{brands}</b><span>品牌 K–O</span></div><div><b>{inst}</b><span>机构与影像 P–S</span></div><div><b>{creators}</b><span>创作者与其他</span></div><div><b>{bands['主推']}</b><span>主推 ≥85 分</span></div><div><b>{bands['收录']}</b><span>收录 60–84</span></div><div><b>{bands['候补']}</b><span>候补 45–59</span></div><div><b>{len(regions)}</b><span>国家与地区</span></div></div>
<div class="chips">{chips}<a href="#und"><b>?</b> 拿不准 <i>{len(unsure)}</i></a></div>
<div class="bar"><input id="q" placeholder="搜频道名、handle、小类或理由…"><select id="r"><option value="">所有国家</option>{ropts}</select><select id="g"><option value="">男女不限</option><option value="w">女装为主 {genders['w']}</option><option value="m">男装为主 {genders['m']}</option><option value="u">不分 {genders['u']}</option></select><select id="c"><option value="">所有小类</option>{copts}</select><select id="b"><option value="">所有档位</option><option value="主推">只看主推</option><option value="收录">只看收录</option><option value="候补">只看候补</option></select></div>
<div class="note"><h3>评估标准（全文 docs/STANDARD.md）</h3>
<p>五道硬门槛：真号本尊 · 时尚占比过半 · 视频 ≥10 条 · 两年内有更新（或 ≥100 条的官方档案）· 创作者订阅 ≥1000。</p>
<p>五项打分：权威 40（官方 40 / 行业专业 32 / 专业创作者 24 / 一般 12）· 时尚相关 20 · 活跃 15 · 规模 15 · 深度 10。≥85 主推，60–84 收录，45–59 候补，其余不收。</p>
<p>归档：一个频道只进一档。官方按主体身份归 K–R，媒体按刊物性质归 D–J，个人按内容归其余档；国际刊各国版跟母刊走（Vogue 各版→D，GQ 各版→F，Hypebeast 各版→G）；日本本土刊和其他非欧美本土刊→H；香水品牌→I；测评类不论品类都→A。</p></div>
{"".join(sections)}
<section id="und"><h2><span class="k">?</span>待定<span class="c">不在总数里</span></h2><table><thead><tr><th>候选</th><th>订阅</th><th>拿不准在哪</th></tr></thead><tbody>{undrows}</tbody></table></section>
</main><script>
const q=document.getElementById('q'),r=document.getElementById('r'),g=document.getElementById('g'),b=document.getElementById('b'),c=document.getElementById('c');
function f(){{const v=q.value.trim().toLowerCase(),rv=r.value,gv=g.value,bv=b.value,cv=c.value;
document.querySelectorAll('tr[data-q]').forEach(tr=>tr.classList.toggle('hide',(!!v&&!tr.dataset.q.includes(v))||(!!rv&&tr.dataset.r!==rv)||(!!gv&&tr.dataset.g!==gv)||(!!bv&&tr.dataset.b!==bv)||(!!cv&&tr.dataset.c!==cv)));
document.querySelectorAll('section[data-t]').forEach(s=>{{const n=s.querySelectorAll('tr[data-q]:not(.hide)').length;s.classList.toggle('hide',n===0);s.querySelector('h2 .c').textContent=n+' / 目标 '+{json.dumps(TARGET)}[s.dataset.t];}});}}
[q,r,g,b,c].forEach(x=>x.addEventListener('input',f));
</script></body></html>'''
(CH / "channels-v3.html").write_text(page)
print("total", len(rows), "dropped (not included)", dropped, "unsure", len(unsure), "conflicts", len(conflicts))
print(" ".join(f"{t}={len(by[t])}" for t in TIERS))
print("bands", dict(bands), "regions", len(regions))
