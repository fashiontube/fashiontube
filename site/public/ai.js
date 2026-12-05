// FashionTube AI client. Safe on any page: each part runs only if its hook exists.
//   watch page  [data-companion] -> the companion (src/ai/entry.ts): the video's ready questions and the field for one's
//               own, answered in place (POST /api/ask-video streamed, timestamps seek the player; questions about the
//               video's subject go to the agent); without it (AI_COMPANION "0", or "preview" without the cookie):
//               #ai-panel  -> "Ask about this video"
//               #sub-lang  -> subtitle translation (inside the strip root that carries data-video-id)
//   /ask page   #ai-chat   -> the curator chat (POST /api/agent as an event stream; ?q= prefills and sends once):
//               live steps, the answer as it is written, library cards, web source cards, follow-up chips
// Contracts with watch.js (documented in site/README.md, section AI):
//   seek         window.ftSeek(ms) when watch.js defines it; else click the transcript line; else location.hash = "t=SEC"
//   translation  document 'ft:translation' CustomEvent, detail {video_id, lang, lines:[{s,d,t}] | null, source, partial}
// The free answers used up (429 {error: "limit"}, or "0 left" after an answer): /ask, the search page's answer and "Ask
// about this video" show the card from ai-limit.js (the closest videos, "See all results", "Use FashionTube in your own
// AI"); the browser keeps the limit until it ends, so later questions show the card at once and the ask box says so.
// Translations keep their quiet one-line message.
// All text goes in via textContent (model output is never parsed as HTML). Web sources (POST /api/agent `web`) render
// as cards under "From the web", apart from the video cards: http(s) links only, rel="noopener nofollow", new tab; lead
// images and favicons are https only, hotlinked with no referrer, and dropped when they fail to load.

import { uiLang } from './i18n.js'
import { knownLimit, limitCard, LIMIT_EVENT, LIMIT_KEY, lt as limitText, nearlyNote, noteReply, usageKind } from './ai-limit.js'
import { track as beaconTrack } from './beacon.js'

const LANG = uiLang() // the UI language code: en, zh-Hant, zh (Simplified) … (sent as `lang` to the AI endpoints)
const S = {
  en: {
    ask_label: 'Ask about this video',
    ask_ph: 'What fabric is that? When does the finale start?',
    ask_btn: 'Ask',
    thinking: 'Thinking…',
    no_transcript: 'No transcript for this video, so this answer only uses the title and description.',
    sampled: 'Long video: the answer is based on excerpts of the transcript.',
    moments: 'Moments',
    error: 'Something went wrong. Try again in a moment.',
    unavailable: 'AI is unavailable right now. Try again in a moment.',
    turnstile: 'We could not check this browser. Try again, or reload the page.',
    retry: 'Try again',
    left: '{n} left today · resets {time}',
    limit_ip: 'You have used today’s free {what}. More at {time} ({rel}).',
    limit_global: 'FashionTube AI is at its daily limit. It resets at {time} ({rel}).',
    what_translate: 'translations',
    what_ask: 'questions',
    alt_translate: 'Translations other viewers already made still load, and YouTube’s own auto-translate is under ⚙ in the player.',
    alt_ask: 'The transcript below stays free to read and search.',
    alt_site: 'Search still works without limits.',
    translating: 'Translating…',
    translate_btn: 'Translate subtitles',
    partial: 'Long video: the first part is translated.',
    no_subs: 'No subtitles to translate.',
    site_empty: 'Nothing in the library matches that yet. Try a designer, a house, an era or a technique.',
    site_videos: 'Closest videos',
    step_search: 'Searched “{q}”',
    step_browse: 'Browsed',
    step_in_tier: ' in tier {t}',
    step_since: ' since {s}',
    step_days: ' · last {n} days',
    step_channel: 'Looked up {h}',
    step_tier: 'Browsed tier {t}',
    step_term: 'Looked up “{t}”',
    step_recommend: 'Picked from your taste',
    step_path: 'Built a path for “{t}”',
    step_hot: 'Checked what trusted channels covered · last {n} days',
    web_title: 'From the web',
    step_web: 'Searched the web',
    step_read: 'Read your link',
    writing: "Writing…",
    step_lib_run: "Searching the library for “{q}”",
    step_lib_done: "Searched the library for “{q}”",
    step_web_run: "Checking the web",
    step_web_done_q: "Checked the web for “{q}”",
    step_web_done: "Checked the web",
    step_read_run: "Reading your link",
    found_n: "{n} found",
    sources_n: "{n} sources",
    lib_title: "Watch in the library",
    missing: "Not in the library yet: {list}",
    next_label: "Ask next",
    src_mark: "Source {l}: {site}",
    stopped: "The answer stopped halfway. Try again.",
    play_all: "Play all",
    play_meta: "{n} videos · {m} min",
    shorts_title: "Shorts",
    ent_label: "Explore",
    ent_count: "{n} videos",
    path_title: "Watch in this order",
    more_in_ask: "Ask follow-ups on the Ask page",
    read_more: "Read more",
    read_less: "Show less",
    blk_steps: "Steps",
    blk_list: "List",
    blk_facts: "Quick facts",
    blk_timeline: "Timeline",
    ai_note: "Answered by AI from the library and the web. It can be wrong: check the videos and sources.",
    ai_note_video: "Answered by AI from this video. It can be wrong: check it in the video.",
  },
  zh: {
    ask_label: '问问这条视频',
    ask_ph: '比如：这是什么面料？压轴什么时候出场？',
    ask_btn: '提问',
    thinking: '思考中…',
    no_transcript: '这条视频没有字幕稿，回答只依据标题和简介。',
    sampled: '视频较长，回答依据字幕稿节选。',
    moments: '相关片段',
    error: '出了点问题，稍后再试。',
    unavailable: 'AI 暂时不可用，稍后再试。',
    turnstile: '没能完成对这个浏览器的验证。请再试一次，或刷新页面。',
    retry: '再试一次',
    left: '今天还剩 {n} 次 · {time} 重置',
    limit_ip: '今天的免费{what}用完了，{time}（{rel}）恢复。',
    limit_global: '今天 AI 用量已到上限，{time}（{rel}）恢复。',
    what_translate: '翻译',
    what_ask: '提问',
    alt_translate: '别人已经翻过的字幕照常能看；播放器 ⚙ 里也有 YouTube 自带的自动翻译。',
    alt_ask: '下面的整篇字幕稿随时可看、可搜。',
    alt_site: '搜索不受限制，照常可用。',
    translating: '翻译中…',
    translate_btn: '翻译字幕',
    partial: '长视频，已翻译前面部分。',
    no_subs: '没有可翻译的字幕。',
    site_empty: '片库里还没有对得上的视频。试试设计师、品牌、年代或工艺。',
    site_videos: '最接近的视频',
    step_search: '搜索了「{q}」',
    step_browse: '按条件浏览',
    step_in_tier: '（{t} 档）',
    step_since: '，自 {s}',
    step_days: '，近 {n} 天',
    step_channel: '查看了频道 {h}',
    step_tier: '浏览了 {t} 档',
    step_term: '查了「{t}」',
    step_recommend: '按你的口味挑了',
    step_path: '排了「{t}」的学习路径',
    step_hot: '看了近 {n} 天各频道都在聊什么',
    web_title: '来自网络',
    step_web: '上网查了',
    step_read: '读了你给的链接',
    writing: "正在写…",
    step_lib_run: "正在片库里搜「{q}」",
    step_lib_done: "在片库里搜了「{q}」",
    step_web_run: "正在上网查",
    step_web_done_q: "上网查了「{q}」",
    step_web_done: "上网查了",
    step_read_run: "正在读你给的链接",
    found_n: "找到 {n} 条",
    sources_n: "{n} 个来源",
    lib_title: "片库里可以看",
    missing: "片库里暂时没有：{list}",
    next_label: "接着问",
    src_mark: "来源 {l}：{site}",
    stopped: "回答中断了，再试一次。",
    play_all: "全部播放",
    play_meta: "{n} 条 · {m} 分钟",
    shorts_title: "短视频",
    ent_label: "延伸看看",
    ent_count: "{n} 条视频",
    path_title: "按这个顺序看",
    more_in_ask: "去「问 FashionTube」接着问",
    read_more: "展开全文",
    read_less: "收起",
    blk_steps: "步骤",
    blk_list: "清单",
    blk_facts: "速览",
    blk_timeline: "时间线",
    ai_note: "由 AI 根据片库和网络内容回答，可能出错，请以视频和出处为准。",
    ai_note_video: "由 AI 根据这条视频回答，可能出错，请以视频为准。",
  },
  'zh-Hant': {
    ask_label: '問問這部影片',
    ask_ph: '例如：這是什麼布料？壓軸什麼時候出場？',
    ask_btn: '提問',
    thinking: '思考中…',
    no_transcript: '這部影片沒有逐字稿，回答只根據標題與說明。',
    sampled: '影片較長，回答根據逐字稿節錄。',
    moments: '相關片段',
    error: '出了點問題，請稍後再試。',
    unavailable: 'AI 暫時無法使用，請稍後再試。',
    turnstile: '無法完成這個瀏覽器的驗證。請再試一次，或重新載入頁面。',
    retry: '再試一次',
    left: '今天還剩 {n} 次 · {time} 重設',
    limit_ip: '今天的免費{what}次數已用完，{time}（{rel}）恢復。',
    limit_global: '今天的 AI 用量已達上限，{time}（{rel}）恢復。',
    what_translate: '翻譯',
    what_ask: '提問',
    alt_translate: '別人已翻譯過的字幕照常能看；播放器 ⚙ 裡也有 YouTube 內建的自動翻譯。',
    alt_ask: '下方的完整逐字稿隨時可以閱讀與搜尋。',
    alt_site: '搜尋不受限制，照常可用。',
    translating: '翻譯中…',
    translate_btn: '翻譯字幕',
    partial: '影片較長，已翻譯前面一部分。',
    no_subs: '沒有可翻譯的字幕。',
    site_empty: '片庫裡還沒有符合的影片。試試設計師、品牌、年代或工藝。',
    site_videos: '最接近的影片',
    step_search: '搜尋了「{q}」',
    step_browse: '依條件瀏覽',
    step_in_tier: '（{t} 類）',
    step_since: '，自 {s} 起',
    step_days: '，近 {n} 天',
    step_channel: '查看了頻道 {h}',
    step_tier: '瀏覽了 {t} 類',
    step_term: '查了「{t}」',
    step_recommend: '依你的喜好挑選',
    step_path: '排了「{t}」的學習路徑',
    step_hot: '看了近 {n} 天各頻道都在聊什麼',
    web_title: '來自網路',
    step_web: '上網查了',
    step_read: '讀了你給的連結',
    writing: "正在寫…",
    step_lib_run: "正在片庫裡搜尋「{q}」",
    step_lib_done: "在片庫裡搜尋了「{q}」",
    step_web_run: "正在上網查",
    step_web_done_q: "上網查了「{q}」",
    step_web_done: "上網查了",
    step_read_run: "正在讀你給的連結",
    found_n: "找到 {n} 部",
    sources_n: "{n} 個來源",
    lib_title: "片庫裡可以看",
    missing: "片庫裡暫時沒有：{list}",
    next_label: "接著問",
    src_mark: "來源 {l}：{site}",
    stopped: "回答中斷了，請再試一次。",
    play_all: "全部播放",
    play_meta: "{n} 部 · {m} 分鐘",
    shorts_title: "短影音",
    ent_label: "延伸瀏覽",
    ent_count: "{n} 部影片",
    path_title: "依這個順序看",
    more_in_ask: "到「問 FashionTube」繼續問",
    read_more: "展開全文",
    read_less: "收合",
    blk_steps: "步驟",
    blk_list: "清單",
    blk_facts: "重點速覽",
    blk_timeline: "時間軸",
    ai_note: "由 AI 根據片庫與網路內容回答，可能有誤，請以影片和資料來源為準。",
    ai_note_video: "由 AI 根據這部影片回答，可能有誤，請以影片內容為準。",
  },
  ja: {
    ask_label: 'この動画について質問',
    ask_ph: 'この素材は何？フィナーレはいつ？',
    ask_btn: '質問',
    thinking: '考え中…',
    no_transcript: 'この動画には文字起こしがないため、タイトルと説明文だけをもとに回答しています。',
    sampled: '長い動画のため、文字起こしの抜粋をもとに回答しています。',
    moments: '該当シーン',
    error: '問題が発生しました。少し時間をおいてもう一度お試しください。',
    unavailable: '現在AIをご利用いただけません。少し時間をおいてもう一度お試しください。',
    turnstile: 'このブラウザを確認できませんでした。もう一度試すか、ページを再読み込みしてください。',
    retry: 'もう一度試す',
    left: '本日あと{n}回 · {time}にリセット',
    limit_ip: '本日の無料{what}の上限に達しました。{time}（{rel}）に再開します。',
    limit_global: 'FashionTube AIは本日の上限に達しました。{time}（{rel}）にリセットされます。',
    what_translate: '翻訳',
    what_ask: '質問',
    alt_translate: 'ほかの視聴者がすでに翻訳した字幕は引き続き表示されます。プレーヤーの⚙からYouTubeの自動翻訳も使えます。',
    alt_ask: '下の文字起こしは引き続き自由に読んだり検索したりできます。',
    alt_site: '検索は制限なく使えます。',
    translating: '翻訳中…',
    translate_btn: '字幕を翻訳',
    partial: '長い動画のため、前半部分を翻訳しました。',
    no_subs: '翻訳できる字幕がありません。',
    site_empty: 'ライブラリにはまだ該当する動画がありません。デザイナー、メゾン、年代、技法などで試してみてください。',
    site_videos: '近い動画',
    step_search: '「{q}」を検索',
    step_browse: '条件で絞り込み',
    step_in_tier: '（ジャンル{t}）',
    step_since: '・{s}以降',
    step_days: '・直近{n}日',
    step_channel: '{h}を確認',
    step_tier: 'ジャンル{t}を閲覧',
    step_term: '「{t}」を調査',
    step_recommend: 'あなたの好みから選出',
    step_path: '「{t}」の学習ルートを作成',
    step_hot: '信頼できるチャンネルの話題を確認・直近{n}日',
    web_title: 'ウェブから',
    step_web: 'ウェブで検索',
    step_read: 'リンクを読みました',
    writing: "書いています…",
    step_lib_run: "ライブラリで「{q}」を検索中",
    step_lib_done: "ライブラリで「{q}」を検索",
    step_web_run: "ウェブを確認中",
    step_web_done_q: "ウェブで「{q}」を確認",
    step_web_done: "ウェブを確認",
    step_read_run: "リンクを読んでいます",
    found_n: "{n}件",
    sources_n: "情報源{n}件",
    lib_title: "ライブラリで観る",
    missing: "まだライブラリにありません：{list}",
    next_label: "次に聞く",
    src_mark: "情報源{l}：{site}",
    stopped: "回答が途中で止まりました。もう一度お試しください。",
    play_all: "すべて再生",
    play_meta: "{n}本 · {m}分",
    shorts_title: "ショート",
    ent_label: "もっと見る",
    ent_count: "動画{n}本",
    path_title: "この順番で観る",
    more_in_ask: "質問ページで続けて聞く",
    read_more: "続きを読む",
    read_less: "閉じる",
    blk_steps: "手順",
    blk_list: "リスト",
    blk_facts: "要点",
    blk_timeline: "年表",
    ai_note: "ライブラリとウェブをもとにAIが答えています。間違うこともあるので、動画と出典で確かめてください。",
    ai_note_video: "この動画をもとにAIが答えています。間違うこともあるので、動画で確かめてください。",
  },
  ko: {
    ask_label: '이 동영상에 대해 묻기',
    ask_ph: '이 원단은 뭐예요? 피날레는 언제 나와요?',
    ask_btn: '묻기',
    thinking: '생각하는 중…',
    no_transcript: '이 동영상에는 스크립트가 없어서 제목과 설명만으로 답했어요.',
    sampled: '긴 동영상이라 스크립트 일부를 바탕으로 답했어요.',
    moments: '관련 장면',
    error: '문제가 생겼어요. 잠시 후 다시 시도해 주세요.',
    unavailable: '지금은 AI를 사용할 수 없어요. 잠시 후 다시 시도해 주세요.',
    turnstile: '이 브라우저를 확인하지 못했어요. 다시 시도하거나 페이지를 새로고침해 주세요.',
    retry: '다시 시도',
    left: '오늘 {n}회 남음 · {time}에 초기화',
    limit_ip: '오늘 무료 {what} 횟수를 모두 사용했어요. {time}({rel})에 다시 이용할 수 있어요.',
    limit_global: 'FashionTube AI가 오늘 한도에 도달했어요. {time}({rel})에 초기화돼요.',
    what_translate: '번역',
    what_ask: '질문',
    alt_translate: '다른 시청자가 이미 번역한 자막은 그대로 볼 수 있고, 플레이어의 ⚙에서 YouTube 자동 번역도 쓸 수 있어요.',
    alt_ask: '아래 스크립트는 계속 자유롭게 읽고 검색할 수 있어요.',
    alt_site: '검색은 제한 없이 쓸 수 있어요.',
    translating: '번역하는 중…',
    translate_btn: '자막 번역',
    partial: '긴 동영상이라 앞부분만 번역했어요.',
    no_subs: '번역할 자막이 없어요.',
    site_empty: '아직 라이브러리에 맞는 동영상이 없어요. 디자이너, 하우스, 시대, 기법으로 물어보세요.',
    site_videos: '가장 가까운 동영상',
    step_search: '‘{q}’ 검색',
    step_browse: '조건으로 둘러보기',
    step_in_tier: ' (분야 {t})',
    step_since: ' · {s} 이후',
    step_days: ' · 최근 {n}일',
    step_channel: '{h} 확인',
    step_tier: '분야 {t} 둘러보기',
    step_term: '‘{t}’ 찾아보기',
    step_recommend: '취향에 맞춰 고르기',
    step_path: '‘{t}’ 학습 경로 만들기',
    step_hot: '믿을 수 있는 채널들의 화제 확인 · 최근 {n}일',
    web_title: '웹에서',
    step_web: '웹 검색',
    step_read: '링크를 읽음',
    writing: "작성하는 중…",
    step_lib_run: "라이브러리에서 ‘{q}’ 검색 중",
    step_lib_done: "라이브러리에서 ‘{q}’ 검색",
    step_web_run: "웹 확인 중",
    step_web_done_q: "웹에서 ‘{q}’ 확인",
    step_web_done: "웹 확인",
    step_read_run: "링크를 읽는 중",
    found_n: "{n}개 찾음",
    sources_n: "출처 {n}개",
    lib_title: "라이브러리에서 보기",
    missing: "아직 라이브러리에 없어요: {list}",
    next_label: "이어서 묻기",
    src_mark: "출처 {l}: {site}",
    stopped: "답변이 중간에 멈췄어요. 다시 시도해 주세요.",
    play_all: "모두 재생",
    play_meta: "{n}개 · {m}분",
    shorts_title: "Shorts",
    ent_label: "더 둘러보기",
    ent_count: "동영상 {n}개",
    path_title: "이 순서로 보기",
    more_in_ask: "질문 페이지에서 이어서 묻기",
    read_more: "더 보기",
    read_less: "접기",
    blk_steps: "단계",
    blk_list: "목록",
    blk_facts: "핵심 정리",
    blk_timeline: "연표",
    ai_note: "라이브러리와 웹을 바탕으로 AI가 답했어요. 틀릴 수 있으니 동영상과 출처를 확인해 주세요.",
    ai_note_video: "이 동영상을 바탕으로 AI가 답했어요. 틀릴 수 있으니 동영상에서 확인해 주세요.",
  },
  es: {
    ask_label: 'Pregunta sobre este video',
    ask_ph: '¿Qué tela es esa? ¿Cuándo empieza el final del desfile?',
    ask_btn: 'Preguntar',
    thinking: 'Pensando…',
    no_transcript: 'Este video no tiene transcripción, así que la respuesta solo usa el título y la descripción.',
    sampled: 'Video largo: la respuesta se basa en fragmentos de la transcripción.',
    moments: 'Momentos',
    error: 'Algo salió mal. Vuelve a intentarlo en un momento.',
    unavailable: 'La IA no está disponible ahora. Vuelve a intentarlo en un momento.',
    turnstile: 'No pudimos verificar este navegador. Vuelve a intentarlo o recarga la página.',
    retry: 'Reintentar',
    left: 'Te quedan {n} hoy · se restablece a las {time}',
    limit_ip: 'Ya usaste tus {what} gratis de hoy. Habrá más a las {time} ({rel}).',
    limit_global: 'La IA de FashionTube llegó a su límite diario. Se restablece a las {time} ({rel}).',
    what_translate: 'traducciones',
    what_ask: 'preguntas',
    alt_translate: 'Las traducciones que ya hicieron otros espectadores siguen disponibles, y la traducción automática de YouTube está en ⚙ dentro del reproductor.',
    alt_ask: 'La transcripción de abajo sigue disponible para leer y buscar.',
    alt_site: 'La búsqueda sigue funcionando sin límites.',
    translating: 'Traduciendo…',
    translate_btn: 'Traducir subtítulos',
    partial: 'Video largo: se tradujo la primera parte.',
    no_subs: 'No hay subtítulos para traducir.',
    site_empty: 'Todavía no hay nada en la biblioteca que coincida. Prueba con un diseñador, una firma, una época o una técnica.',
    site_videos: 'Videos más cercanos',
    step_search: 'Buscó «{q}»',
    step_browse: 'Exploró',
    step_in_tier: ' en la sección {t}',
    step_since: ' desde {s}',
    step_days: ' · últimos {n} días',
    step_channel: 'Consultó {h}',
    step_tier: 'Exploró la sección {t}',
    step_term: 'Consultó «{t}»',
    step_recommend: 'Eligió según tus gustos',
    step_path: 'Armó una ruta para «{t}»',
    step_hot: 'Revisó qué cubrieron los canales de confianza · últimos {n} días',
    web_title: 'De la web',
    step_web: 'Buscó en la web',
    step_read: 'Leyó tu enlace',
    writing: "Escribiendo…",
    step_lib_run: "Buscando «{q}» en la biblioteca",
    step_lib_done: "Buscó «{q}» en la biblioteca",
    step_web_run: "Consultando la web",
    step_web_done_q: "Consultó la web: «{q}»",
    step_web_done: "Consultó la web",
    step_read_run: "Leyendo tu enlace",
    found_n: "{n} encontrados",
    sources_n: "{n} fuentes",
    lib_title: "Míralo en la biblioteca",
    missing: "Aún no está en la biblioteca: {list}",
    next_label: "Pregunta después",
    src_mark: "Fuente {l}: {site}",
    stopped: "La respuesta se cortó. Vuelve a intentarlo.",
    play_all: "Reproducir todo",
    play_meta: "{n} videos · {m} min",
    shorts_title: "Shorts",
    ent_label: "Explorar",
    ent_count: "{n} videos",
    path_title: "Míralos en este orden",
    more_in_ask: "Sigue preguntando en la página de preguntas",
    read_more: "Leer más",
    read_less: "Ver menos",
    blk_steps: "Pasos",
    blk_list: "Lista",
    blk_facts: "Datos clave",
    blk_timeline: "Cronología",
    ai_note: "Respuesta de IA basada en la biblioteca y la web. Puede equivocarse: revisa los videos y las fuentes.",
    ai_note_video: "Respuesta de IA basada en este video. Puede equivocarse: compruébalo en el video.",
  },
  pt: {
    ask_label: 'Pergunte sobre este vídeo',
    ask_ph: 'Que tecido é esse? Quando começa o final do desfile?',
    ask_btn: 'Perguntar',
    thinking: 'Pensando…',
    no_transcript: 'Este vídeo não tem transcrição, então a resposta usa só o título e a descrição.',
    sampled: 'Vídeo longo: a resposta se baseia em trechos da transcrição.',
    moments: 'Momentos',
    error: 'Algo deu errado. Tente de novo daqui a pouco.',
    unavailable: 'A IA está indisponível agora. Tente de novo daqui a pouco.',
    turnstile: 'Não conseguimos verificar este navegador. Tente de novo ou recarregue a página.',
    retry: 'Tentar de novo',
    left: 'Restam {n} hoje · renova às {time}',
    limit_ip: 'Você atingiu o limite gratuito de {what} de hoje. Libera de novo às {time} ({rel}).',
    limit_global: 'A IA do FashionTube atingiu o limite diário. Ela volta às {time} ({rel}).',
    what_translate: 'traduções',
    what_ask: 'perguntas',
    alt_translate: 'As traduções que outros espectadores já fizeram continuam disponíveis, e a tradução automática do YouTube fica no ⚙ do player.',
    alt_ask: 'A transcrição abaixo continua livre para ler e pesquisar.',
    alt_site: 'A pesquisa continua funcionando sem limites.',
    translating: 'Traduzindo…',
    translate_btn: 'Traduzir legendas',
    partial: 'Vídeo longo: a primeira parte foi traduzida.',
    no_subs: 'Não há legendas para traduzir.',
    site_empty: 'Ainda não há nada no acervo que corresponda. Tente um estilista, uma grife, uma época ou uma técnica.',
    site_videos: 'Vídeos mais próximos',
    step_search: 'Pesquisou “{q}”',
    step_browse: 'Explorou',
    step_in_tier: ' na seção {t}',
    step_since: ' desde {s}',
    step_days: ' · últimos {n} dias',
    step_channel: 'Consultou {h}',
    step_tier: 'Explorou a seção {t}',
    step_term: 'Consultou “{t}”',
    step_recommend: 'Escolheu pelo seu gosto',
    step_path: 'Montou uma trilha para “{t}”',
    step_hot: 'Viu o que os canais confiáveis cobriram · últimos {n} dias',
    web_title: 'Da web',
    step_web: 'Pesquisou na web',
    step_read: 'Leu seu link',
    writing: "Escrevendo…",
    step_lib_run: "Pesquisando “{q}” no acervo",
    step_lib_done: "Pesquisou “{q}” no acervo",
    step_web_run: "Consultando a web",
    step_web_done_q: "Consultou a web: “{q}”",
    step_web_done: "Consultou a web",
    step_read_run: "Lendo seu link",
    found_n: "{n} encontrados",
    sources_n: "{n} fontes",
    lib_title: "Assista no acervo",
    missing: "Ainda não está no acervo: {list}",
    next_label: "Pergunte em seguida",
    src_mark: "Fonte {l}: {site}",
    stopped: "A resposta parou no meio. Tente de novo.",
    play_all: "Reproduzir tudo",
    play_meta: "{n} vídeos · {m} min",
    shorts_title: "Shorts",
    ent_label: "Explorar",
    ent_count: "{n} vídeos",
    path_title: "Assista nesta ordem",
    more_in_ask: "Continue perguntando na página de perguntas",
    read_more: "Ler mais",
    read_less: "Ver menos",
    blk_steps: "Passos",
    blk_list: "Lista",
    blk_facts: "Fatos rápidos",
    blk_timeline: "Linha do tempo",
    ai_note: "Resposta da IA com base no acervo e na web. Ela pode errar: confira os vídeos e as fontes.",
    ai_note_video: "Resposta da IA com base neste vídeo. Ela pode errar: confira no vídeo.",
  },
  de: {
    ask_label: 'Frag zu diesem Video',
    ask_ph: 'Welcher Stoff ist das? Wann beginnt das Finale?',
    ask_btn: 'Fragen',
    thinking: 'Denkt nach…',
    no_transcript: 'Für dieses Video gibt es kein Transkript. Die Antwort stützt sich nur auf Titel und Beschreibung.',
    sampled: 'Langes Video: Die Antwort beruht auf Auszügen aus dem Transkript.',
    moments: 'Stellen im Video',
    error: 'Da ist etwas schiefgegangen. Versuch es gleich noch einmal.',
    unavailable: 'Die KI ist gerade nicht verfügbar. Versuch es gleich noch einmal.',
    turnstile: 'Wir konnten diesen Browser nicht prüfen. Versuch es noch einmal oder lade die Seite neu.',
    retry: 'Noch einmal versuchen',
    left: 'Heute noch {n} · zurückgesetzt um {time}',
    limit_ip: 'Dein kostenloses Tageskontingent für {what} ist aufgebraucht. Weiter geht’s um {time} ({rel}).',
    limit_global: 'Die KI von FashionTube hat ihr Tageslimit erreicht. Es wird um {time} ({rel}) zurückgesetzt.',
    what_translate: 'Übersetzungen',
    what_ask: 'Fragen',
    alt_translate: 'Übersetzungen, die andere schon erstellt haben, laden weiterhin, und die automatische Übersetzung von YouTube findest du unter ⚙ im Player.',
    alt_ask: 'Das Transkript unten kannst du weiterhin frei lesen und durchsuchen.',
    alt_site: 'Die Suche funktioniert weiterhin ohne Limit.',
    translating: 'Wird übersetzt…',
    translate_btn: 'Untertitel übersetzen',
    partial: 'Langes Video: Der erste Teil ist übersetzt.',
    no_subs: 'Keine Untertitel zum Übersetzen.',
    site_empty: 'Dazu passt in der Mediathek noch nichts. Versuch es mit einem Designer, einem Modehaus, einer Epoche oder einer Technik.',
    site_videos: 'Ähnlichste Videos',
    step_search: 'Gesucht: „{q}“',
    step_browse: 'Gestöbert',
    step_in_tier: ' in Rubrik {t}',
    step_since: ' seit {s}',
    step_days: ' · letzte {n} Tage',
    step_channel: '{h} nachgeschlagen',
    step_tier: 'Rubrik {t} durchgesehen',
    step_term: '„{t}“ nachgeschlagen',
    step_recommend: 'Nach deinem Geschmack ausgewählt',
    step_path: 'Lernpfad zu „{t}“ erstellt',
    step_hot: 'Themen der vertrauenswürdigen Kanäle angesehen · letzte {n} Tage',
    web_title: 'Aus dem Web',
    step_web: 'Im Web gesucht',
    step_read: 'Deinen Link gelesen',
    writing: "Schreibt…",
    step_lib_run: "Sucht in der Mediathek nach „{q}“",
    step_lib_done: "In der Mediathek nach „{q}“ gesucht",
    step_web_run: "Prüft das Web",
    step_web_done_q: "Im Web nachgesehen: „{q}“",
    step_web_done: "Im Web nachgesehen",
    step_read_run: "Liest deinen Link",
    found_n: "{n} gefunden",
    sources_n: "{n} Quellen",
    lib_title: "In der Mediathek ansehen",
    missing: "Noch nicht in der Mediathek: {list}",
    next_label: "Als Nächstes fragen",
    src_mark: "Quelle {l}: {site}",
    stopped: "Die Antwort ist abgebrochen. Versuch es noch einmal.",
    play_all: "Alle abspielen",
    play_meta: "{n} Videos · {m} Min.",
    shorts_title: "Shorts",
    ent_label: "Entdecken",
    ent_count: "{n} Videos",
    path_title: "In dieser Reihenfolge ansehen",
    more_in_ask: "Auf der Fragen-Seite weiterfragen",
    read_more: "Weiterlesen",
    read_less: "Weniger anzeigen",
    blk_steps: "Schritte",
    blk_list: "Liste",
    blk_facts: "Kurz und knapp",
    blk_timeline: "Zeitleiste",
    ai_note: "Von einer KI beantwortet, aus der Mediathek und dem Web. KI kann sich irren: Prüf die Videos und Quellen.",
    ai_note_video: "Von einer KI beantwortet, anhand dieses Videos. KI kann sich irren: Prüf es im Video nach.",
  },
  fr: {
    ask_label: 'Une question sur cette vidéo',
    ask_ph: 'Quelle est cette matière ? Quand commence le final ?',
    ask_btn: 'Demander',
    thinking: 'Réflexion…',
    no_transcript: 'Pas de transcription pour cette vidéo : la réponse ne s’appuie que sur le titre et la description.',
    sampled: 'Vidéo longue : la réponse s’appuie sur des extraits de la transcription.',
    moments: 'Passages',
    error: 'Un problème est survenu. Réessayez dans un instant.',
    unavailable: 'L’IA est indisponible pour le moment. Réessayez dans un instant.',
    turnstile: 'Nous n’avons pas pu vérifier ce navigateur. Réessayez, ou rechargez la page.',
    retry: 'Réessayer',
    left: 'Encore {n} aujourd’hui · remise à zéro à {time}',
    limit_ip: 'Quota gratuit du jour atteint pour les {what}. Retour à {time} ({rel}).',
    limit_global: 'L’IA de FashionTube a atteint sa limite quotidienne. Remise à zéro à {time} ({rel}).',
    what_translate: 'traductions',
    what_ask: 'questions',
    alt_translate: 'Les traductions déjà faites par d’autres spectateurs restent disponibles, et la traduction automatique de YouTube se trouve sous ⚙ dans le lecteur.',
    alt_ask: 'La transcription ci-dessous reste libre à lire et à parcourir.',
    alt_site: 'La recherche reste disponible sans limite.',
    translating: 'Traduction…',
    translate_btn: 'Traduire les sous-titres',
    partial: 'Vidéo longue : la première partie est traduite.',
    no_subs: 'Aucun sous-titre à traduire.',
    site_empty: 'Rien dans le catalogue ne correspond encore. Essayez un créateur, une maison, une époque ou une technique.',
    site_videos: 'Vidéos les plus proches',
    step_search: 'Recherche « {q} »',
    step_browse: 'Exploration',
    step_in_tier: ' dans la rubrique {t}',
    step_since: ' depuis {s}',
    step_days: ' · {n} derniers jours',
    step_channel: 'Consultation de {h}',
    step_tier: 'Exploration de la rubrique {t}',
    step_term: 'Recherche sur « {t} »',
    step_recommend: 'Sélection selon vos goûts',
    step_path: 'Parcours pour « {t} »',
    step_hot: 'Sujets couverts par les chaînes de confiance · {n} derniers jours',
    web_title: 'Sur le web',
    step_web: 'Recherche sur le web',
    step_read: 'Lien lu',
    writing: "Rédaction…",
    step_lib_run: "Recherche dans le catalogue : « {q} »",
    step_lib_done: "Recherche dans le catalogue : « {q} »",
    step_web_run: "Vérification sur le web",
    step_web_done_q: "Vérifié sur le web : « {q} »",
    step_web_done: "Vérifié sur le web",
    step_read_run: "Lecture de votre lien",
    found_n: "{n} trouvées",
    sources_n: "{n} sources",
    lib_title: "À voir dans le catalogue",
    missing: "Pas encore dans le catalogue : {list}",
    next_label: "Question suivante",
    src_mark: "Source {l} : {site}",
    stopped: "La réponse s’est interrompue. Réessayez.",
    play_all: "Tout lire",
    play_meta: "{n} vidéos · {m} min",
    shorts_title: "Shorts",
    ent_label: "Explorer",
    ent_count: "{n} vidéos",
    path_title: "À regarder dans cet ordre",
    more_in_ask: "Poursuivre sur la page des questions",
    read_more: "Lire la suite",
    read_less: "Réduire",
    blk_steps: "Étapes",
    blk_list: "Liste",
    blk_facts: "L’essentiel",
    blk_timeline: "Chronologie",
    ai_note: "Réponse rédigée par une IA à partir du catalogue et du web. Elle peut se tromper : vérifiez les vidéos et les sources.",
    ai_note_video: "Réponse rédigée par une IA à partir de cette vidéo. Elle peut se tromper : vérifiez dans la vidéo.",
  },
  it: {
    ask_label: 'Fai una domanda su questo video',
    ask_ph: 'Che tessuto è? Quando inizia il finale?',
    ask_btn: 'Chiedi',
    thinking: 'Sto pensando…',
    no_transcript: 'Questo video non ha una trascrizione, quindi la risposta usa solo il titolo e la descrizione.',
    sampled: 'Video lungo: la risposta si basa su estratti della trascrizione.',
    moments: 'Momenti',
    error: 'Qualcosa è andato storto. Riprova tra poco.',
    unavailable: 'L’IA non è disponibile al momento. Riprova tra poco.',
    turnstile: 'Non siamo riusciti a verificare questo browser. Riprova o ricarica la pagina.',
    retry: 'Riprova',
    left: 'Ne restano {n} oggi · si azzera alle {time}',
    limit_ip: 'Hai raggiunto il limite gratuito di oggi per {what}. Di nuovo disponibile alle {time} ({rel}).',
    limit_global: 'L’IA di FashionTube ha raggiunto il limite giornaliero. Si azzera alle {time} ({rel}).',
    what_translate: 'le traduzioni',
    what_ask: 'le domande',
    alt_translate: 'Le traduzioni già fatte da altri spettatori si caricano comunque, e la traduzione automatica di YouTube è sotto ⚙ nel player.',
    alt_ask: 'La trascrizione qui sotto resta libera da leggere e cercare.',
    alt_site: 'La ricerca funziona comunque senza limiti.',
    translating: 'Traduzione in corso…',
    translate_btn: 'Traduci i sottotitoli',
    partial: 'Video lungo: è stata tradotta la prima parte.',
    no_subs: 'Nessun sottotitolo da tradurre.',
    site_empty: 'Nel catalogo non c’è ancora niente che corrisponda. Prova con uno stilista, una maison, un’epoca o una tecnica.',
    site_videos: 'Video più vicini',
    step_search: 'Cercato “{q}”',
    step_browse: 'Sfogliato',
    step_in_tier: ' nella sezione {t}',
    step_since: ' dal {s}',
    step_days: ' · ultimi {n} giorni',
    step_channel: 'Consultato {h}',
    step_tier: 'Sfogliata la sezione {t}',
    step_term: 'Cercato “{t}”',
    step_recommend: 'Scelti in base ai tuoi gusti',
    step_path: 'Creato un percorso su “{t}”',
    step_hot: 'Visto di cosa parlano i canali affidabili · ultimi {n} giorni',
    web_title: 'Dal web',
    step_web: 'Cercato sul web',
    step_read: 'Letto il tuo link',
    writing: "Sto scrivendo…",
    step_lib_run: "Cerco “{q}” nel catalogo",
    step_lib_done: "Cercato “{q}” nel catalogo",
    step_web_run: "Controllo sul web",
    step_web_done_q: "Controllato sul web: “{q}”",
    step_web_done: "Controllato sul web",
    step_read_run: "Leggo il tuo link",
    found_n: "{n} trovati",
    sources_n: "{n} fonti",
    lib_title: "Da guardare nel catalogo",
    missing: "Non ancora nel catalogo: {list}",
    next_label: "Chiedi ancora",
    src_mark: "Fonte {l}: {site}",
    stopped: "La risposta si è interrotta. Riprova.",
    play_all: "Riproduci tutto",
    play_meta: "{n} video · {m} min",
    shorts_title: "Shorts",
    ent_label: "Esplora",
    ent_count: "{n} video",
    path_title: "Da guardare in quest’ordine",
    more_in_ask: "Continua a chiedere nella pagina delle domande",
    read_more: "Leggi tutto",
    read_less: "Mostra meno",
    blk_steps: "Passaggi",
    blk_list: "Elenco",
    blk_facts: "In breve",
    blk_timeline: "Cronologia",
    ai_note: "Risposta scritta dall’IA a partire dal catalogo e dal web. Può sbagliare: controlla i video e le fonti.",
    ai_note_video: "Risposta scritta dall’IA a partire da questo video. Può sbagliare: verifica nel video.",
  },
  ar: {
    ask_label: 'اسأل عن هذا الفيديو',
    ask_ph: 'ما هذا القماش؟ متى يبدأ ختام العرض؟',
    ask_btn: 'اسأل',
    thinking: 'جارٍ التفكير…',
    no_transcript: 'لا يتوفر نص لهذا الفيديو، لذا تعتمد الإجابة على العنوان والوصف فقط.',
    sampled: 'فيديو طويل: تعتمد الإجابة على مقتطفات من النص.',
    moments: 'لحظات',
    error: 'حدث خطأ ما. يُرجى المحاولة بعد قليل.',
    unavailable: 'الذكاء الاصطناعي غير متاح الآن. يُرجى المحاولة بعد قليل.',
    turnstile: 'تعذّر علينا التحقق من هذا المتصفح. حاول مرة أخرى، أو أعد تحميل الصفحة.',
    retry: 'حاول مرة أخرى',
    left: 'تبقّى {n} اليوم · يُعاد الضبط الساعة {time}',
    limit_ip: 'استنفدت حصتك المجانية اليوم من {what}. تتجدد الساعة {time} ({rel}).',
    limit_global: 'بلغ الذكاء الاصطناعي في FashionTube حدّه اليومي. يُعاد الضبط الساعة {time} ({rel}).',
    what_translate: 'الترجمات',
    what_ask: 'الأسئلة',
    alt_translate: 'تظل الترجمات التي أعدّها مشاهدون آخرون متاحة، والترجمة التلقائية من YouTube موجودة تحت ⚙ في المشغّل.',
    alt_ask: 'يظل النص أدناه متاحًا للقراءة والبحث.',
    alt_site: 'البحث متاح دون حدود.',
    translating: 'جارٍ الترجمة…',
    translate_btn: 'ترجمة النص',
    partial: 'فيديو طويل: تُرجم الجزء الأول.',
    no_subs: 'لا يوجد نص لترجمته.',
    site_empty: 'لا يوجد في المكتبة بعد ما يطابق ذلك. جرّب مصممًا أو دار أزياء أو حقبة أو تقنية.',
    site_videos: 'أقرب الفيديوهات',
    step_search: 'بحث عن «{q}»',
    step_browse: 'تصفّح',
    step_in_tier: ' في القسم {t}',
    step_since: ' منذ {s}',
    step_days: ' · آخر {n} أيام',
    step_channel: 'اطّلع على {h}',
    step_tier: 'تصفّح القسم {t}',
    step_term: 'بحث عن «{t}»',
    step_recommend: 'اختار وفق ذوقك',
    step_path: 'أعدّ مسارًا لـ«{t}»',
    step_hot: 'راجع ما تناولته القنوات الموثوقة · آخر {n} أيام',
    web_title: 'من الويب',
    step_web: 'بحث في الويب',
    step_read: 'قرأ رابطك',
    writing: "جارٍ الكتابة…",
    step_lib_run: "يبحث في المكتبة عن «{q}»",
    step_lib_done: "بحث في المكتبة عن «{q}»",
    step_web_run: "يتحقق من الويب",
    step_web_done_q: "تحقق من الويب: «{q}»",
    step_web_done: "تحقق من الويب",
    step_read_run: "يقرأ رابطك",
    found_n: "وُجد {n}",
    sources_n: "{n} مصادر",
    lib_title: "شاهد في المكتبة",
    missing: "غير موجود في المكتبة بعد: {list}",
    next_label: "اسأل بعد ذلك",
    src_mark: "المصدر {l}: {site}",
    stopped: "توقفت الإجابة في منتصفها. حاول مجددًا.",
    play_all: "تشغيل الكل",
    play_meta: "{n} فيديو · {m} د",
    shorts_title: "Shorts",
    ent_label: "استكشف",
    ent_count: "{n} فيديو",
    path_title: "شاهدها بهذا الترتيب",
    more_in_ask: "تابع الأسئلة في صفحة الأسئلة",
    read_more: "اقرأ المزيد",
    read_less: "عرض أقل",
    blk_steps: "الخطوات",
    blk_list: "قائمة",
    blk_facts: "حقائق سريعة",
    blk_timeline: "الخط الزمني",
    ai_note: "هذه إجابة من الذكاء الاصطناعي، مأخوذة من المكتبة والويب. وقد تكون خاطئة، فتحقّق من الفيديوهات والمصادر.",
    ai_note_video: "هذه إجابة من الذكاء الاصطناعي، مأخوذة من هذا الفيديو. وقد تكون خاطئة، فتحقّق منها في الفيديو.",
  },
}
const tr = (k, vars) => {
  let s = (S[LANG] || S.en)[k] ?? S.en[k] ?? k
  if (vars) for (const [a, b] of Object.entries(vars)) s = s.split(`{${a}}`).join(String(b))
  return s
}
const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}

/** The answer styles: a <link data-ai-css> in the head (/ask, /guides) or added here (the search page and the watch page
 *  load them only when an answer is shown). Resolves once the stylesheet is there (or failed: the answer shows anyway).
 *  Keep the version in step with AI_CSS_HREF in src/views/layout.tsx. */
let cssReady = null
function ensureCss() {
  if (cssReady) return cssReady
  const have = document.querySelector('link[data-ai-css]')
  const l = have || document.createElement('link')
  cssReady = l.sheet
    ? Promise.resolve()
    : new Promise((resolve) => {
        l.addEventListener('load', resolve, { once: true })
        l.addEventListener('error', resolve, { once: true })
        setTimeout(resolve, 8000) // never hold an answer back for good
      })
  if (!have) {
    l.rel = 'stylesheet'
    l.href = '/ai.css?v=16'
    l.dataset.aiCss = ''
    document.head.append(l)
  }
  return cssReady
}

// ---------------------------------------------------------------- API + Turnstile + soft limits

let siteKey = null
let tsLoad = null
let tsWidget = null
let tsWaiter = null

let tsBox = null

function loadTurnstile() {
  tsLoad ||= new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
    s.async = true
    s.onload = () => resolve(window.turnstile)
    s.onerror = () => {
      s.remove()
      tsLoad = null // a later try (the Retry button) loads it again
      reject(new Error('turnstile_load'))
    }
    document.head.append(s)
  })
  return tsLoad
}

/** A fresh Turnstile token per AI request (tokens are single-use). Only used once the server asked for one. */
async function turnstileToken(host) {
  const ts = await loadTurnstile()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('turnstile_timeout')), 60000)
    tsWaiter = (tok, err) => {
      clearTimeout(timer)
      tsWaiter = null
      err ? reject(err) : resolve(tok)
    }
    // the widget's box left the page (an answer tried again in a new place): a new widget where the answer is now
    if (tsWidget != null && !tsBox?.isConnected) {
      try {
        ts.remove(tsWidget)
      } catch {
        /* already gone */
      }
      tsWidget = null
    }
    if (tsWidget == null) {
      const box = el('div', 'ai-turnstile')
      tsBox = box
      host.append(box)
      tsWidget = ts.render(box, {
        sitekey: siteKey,
        appearance: 'interaction-only',
        execution: 'execute',
        callback: (tok) => tsWaiter?.(tok),
        'error-callback': () => tsWaiter?.(null, new Error('turnstile_error')),
      })
    } else ts.reset(tsWidget)
    ts.execute(tsWidget)
  })
}

async function api(method, url, body, host = document.body) {
  const send = async () => {
    const headers = body ? { 'content-type': 'application/json' } : {}
    if (siteKey) headers['cf-turnstile-response'] = await turnstileToken(host).catch(() => '')
    const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined })
    const data = await r.json().catch(() => ({}))
    return { ok: r.ok, status: r.status, data }
  }
  let res = await send()
  if (res.status === 403 && /^turnstile_/.test(res.data.error || '') && res.data.site_key && !siteKey) {
    siteKey = res.data.site_key
    res = await send()
  }
  return res
}

function resetWords(iso) {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return { time: '', rel: '', date: '' }
  const time = at.toLocaleTimeString(LANG, { hour: 'numeric', minute: '2-digit' })
  const date = at.toLocaleDateString(LANG, { month: 'long', day: 'numeric' }) // a monthly allowance comes back on the 1st
  const mins = Math.max(1, Math.round((at.getTime() - Date.now()) / 60000))
  let rel = ''
  try {
    const rtf = new Intl.RelativeTimeFormat(LANG, { numeric: 'auto' })
    rel = mins < 60 ? rtf.format(mins, 'minute') : rtf.format(Math.round(mins / 60), 'hour')
  } catch {
    rel = `${Math.round(mins / 60)} h`
  }
  return { time, rel, date }
}

/** The browser check (Turnstile) did not pass: the server still says turnstile_* after the check ran. */
const checkFailed = (status, data) => status === 403 && /^turnstile_/.test(data?.error || '')

/** The failed check's line with a "Try again" button that runs the check again (/ask and the search page's answer). */
function retryNote(onRetry) {
  const p = el('p', 'ai-note ai-note--soft ai-retry', tr('turnstile'))
  p.setAttribute('role', 'status')
  const b = el('button', 'ai-btn ai-btn--small ai-retry__btn', tr('retry'))
  b.type = 'button'
  b.dataset.retry = ''
  if (onRetry) b.addEventListener('click', onRetry, { once: true })
  p.append(' ', b)
  return p
}

/** Soft message for an error response; `what` = translate | ask, `alt` = where else to go. */
function errorText(res, what, alt) {
  const d = res.data || {}
  if (res.status === 429 && d.error === 'limit') {
    const w = resetWords(d.resets_at)
    let main = d.scope === 'ip' ? tr('limit_ip', { what: tr(`what_${what}`), ...w }) : tr('limit_global', w)
    return alt ? `${main} ${tr(alt)}` : main
  }
  // over the per-visitor limit of requests a minute (lib/rate.ts, error "rate_limited"), not the day's: the server's
  // own line in the reader's language ("Too many tries. Try again in 1 minute."); no card, nothing kept
  if (res.status === 429) return typeof d.message === 'string' && d.message ? d.message : tr('error')
  if (res.status === 403 && /^turnstile_/.test(d.error || '')) return tr('turnstile')
  if (res.status === 502 || res.status === 503) return tr('unavailable')
  return tr('error')
}

/** A notice once 80% of the daily allowance is used. answers = an answer surface (the agent, the guides, "Ask about this
 *  video"): "almost used up" and, after the last one, "That was your last AI answer today", never how many are left.
 *  Translations and summaries keep "N left". */
function usageText(usage, answers = false) {
  const kind = usageKind(usage)
  if (!kind) return ''
  const time = resetWords(usage.resets_at).time
  if (answers && kind === 'last') return limitText(LANG, 'last', { time })
  if (answers) return limitText(LANG, 'nearly', { time })
  return tr('left', { n: usage.remaining, time })
}

// ---------------------------------------------------------------- the free answers used up (ai-limit.js)
// A limit the browser knows (a 429, or "0 left" after an answer) shows the card at once on the next question, without
// asking the server; the ask box says so in its placeholder until the limit ends.

/** The card for a refused question q; o.search false = without "See all results" and the videos, o.extra = one more line.
 *  The remembered limit goes in whole: whose it is changes the card's words. */
function limitView(lim, q, o = {}) {
  return limitCard({ ...lim, lang: LANG, q, search: o.search !== false, extra: o.extra })
}
/** The ask box's placeholder key for a limit (ai-limit.js limitKey, written out here). */
const phKey = (lim) => {
  return lim.scope !== 'ip' ? 'ph_site' : 'ph_ip'
}
/** A 429 {error: "limit"} as the entry ai-limit.js keeps (null for any other reply). */
const limitOf = (res, bucket) => (res?.status === 429 && res.data?.error === 'limit' ? noteReply(429, res.data, bucket) : null)
/** The ask box's placeholder while a limit holds (its own placeholder back when it ends), and a repaint when it ends. */
function watchLimit(bucket, input, host) {
  const own = input.placeholder
  let timer = null
  const paint = () => {
    const lim = knownLimit(bucket)
    clearTimeout(timer)
    if (!lim) {
      input.placeholder = own
      delete host.dataset.aiLimit
      return
    }
    host.dataset.aiLimit = lim.scope
    input.placeholder = limitText(LANG, phKey(lim), resetWords(lim.resets_at))
    timer = setTimeout(paint, Math.min(lim.until - Date.now() + 500, 2 ** 31 - 1))
  }
  document.addEventListener(LIMIT_EVENT, paint)
  addEventListener('storage', (e) => e.key === LIMIT_KEY && paint()) // another tab hit or cleared it
  paint()
}

// ---------------------------------------------------------------- seeking

function seek(ms, lineIdx) {
  if (typeof window.ftSeek === 'function') {
    window.ftSeek(ms)
    // the player has scrolled away (it is pinned only on phones held upright): it comes back into view, so the moment
    // asked for is seen
    const box = document.querySelector('.player')
    const r = box?.getBoundingClientRect()
    const top = document.getElementById('appbar')?.getBoundingClientRect().bottom ?? 0
    if (r && r.height && Math.min(r.bottom, innerHeight) - Math.max(r.top, Math.max(0, top)) < r.height / 2) box.scrollIntoView({ block: 'center', behavior: reduceMotion() ? 'auto' : 'smooth' })
    return
  }
  const btn = lineIdx != null ? document.querySelector(`#transcript-list [data-i="${lineIdx}"]`) : null
  if (btn) {
    btn.click() // watch.js seeks the player on transcript clicks
  } else {
    location.hash = `t=${Math.floor(ms / 1000)}`
  }
  const player = document.getElementById('yt-player')
  const r = player?.getBoundingClientRect()
  if (r && (r.bottom < 0 || r.top > innerHeight)) player.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

// ---------------------------------------------------------------- answer rendering

const TS_RE = /\[(\d{1,3}(?::\d{1,2}){1,2})(?:\s*[-–~]\s*\d{1,3}(?::\d{1,2}){1,2})?\]/g
const parseTs = (label) => {
  const p = label.split(':').map(Number)
  const [h, m, s] = p.length === 3 ? p : [0, p[0], p[1]]
  return ((h * 60 + m) * 60 + s) * 1000
}

/** Paragraphs of text with inline markers turned into nodes by `mark(match) -> Node | null`. */
function richText(text, re, mark) {
  const frag = document.createDocumentFragment()
  for (const para of text.split(/\n{2,}/)) {
    const p = el('p', 'ai-answer__p')
    p.dir = 'auto' // the answer's own direction (an English answer in an Arabic page, or the reverse)
    para.split('\n').forEach((line, li) => {
      if (li) p.append(document.createElement('br'))
      let last = 0
      for (const m of line.matchAll(re)) {
        p.append(line.slice(last, m.index))
        p.append(mark(m) ?? m[0])
        last = m.index + m[0].length
      }
      p.append(line.slice(last))
    })
    frag.append(p)
  }
  return frag
}

function citeButton(label, ms, i, extra) {
  const b = el('button', 'ai-cite', label)
  b.type = 'button'
  b.addEventListener('click', () => seek(ms, i))
  if (extra) {
    b.classList.add('ai-cite--chip')
    const x = el('span', 'ai-cite__text', extra)
    x.dir = 'auto' // the transcript line's own direction
    b.append(x)
  }
  return b
}

// ---------------------------------------------------------------- watch page

function watchData() {
  try {
    return JSON.parse(document.getElementById('watch-data')?.textContent || '{}')
  } catch {
    return {}
  }
}

function initPanel(panel, videoId) {
  panel.hidden = false
  panel.replaceChildren()

  // ask about this video (the AI summary that could go above it is gone with GET /api/summary, 2026-12-05: the only
  // page with this panel never asked for one, data-auto-summary="off")
  const form = el('form', 'ai-ask')
  const id = 'ai-ask-input'
  const label = el('label', 'ai-ask__label', tr('ask_label'))
  label.htmlFor = id
  const row = el('div', 'ai-ask__row')
  const input = el('input', 'ai-ask__input')
  Object.assign(input, { id, type: 'text', maxLength: 500, placeholder: tr('ask_ph'), autocomplete: 'off', enterKeyHint: 'send', required: true })
  const btn = el('button', 'ai-btn ask-btn', tr('ask_btn'))
  btn.type = 'submit'
  btn.prepend(el('span', 'ask-btn__sheen')) // the Ask buttons' sweeping light (app.css .ask-btn)
  btn.firstChild.setAttribute('aria-hidden', 'true')
  row.append(input, btn)
  const out = el('div', 'ai-out')
  out.setAttribute('aria-live', 'polite')
  form.append(label, row)
  panel.append(form, out)
  watchLimit('ask_video', input, form)
  // the card's extra line: the transcript (when the page has one) stays free to read and search
  const cardFor = (lim, question) => limitView(lim, question, { extra: document.querySelector('#transcript:not([hidden])') ? tr('alt_ask') : '' })

  let busy = false
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    const question = input.value.trim()
    if (!question || busy) return
    const known = knownLimit('ask_video')
    if (known) return out.replaceChildren(cardFor(known, question)) // no round trip: the server would say the same
    busy = true
    btn.disabled = true
    out.replaceChildren(el('p', 'ai-note', tr('thinking')))
    const res = await api('POST', '/api/ask-video', { video_id: videoId, question, lang: LANG }, panel).catch(() => ({ ok: false, status: 0, data: {} }))
    busy = false
    btn.disabled = false
    out.replaceChildren()
    if (!res.ok) {
      const lim = limitOf(res, 'ask_video')
      out.append(lim ? cardFor(lim, question) : el('p', 'ai-note ai-note--soft', errorText(res, 'ask', 'alt_ask')))
      return
    }
    noteReply(res.status, res.data, 'ask_video')
    out.append(videoAnswer(res.data))
  })
}

/** One answer of POST /api/ask-video: its timestamps as buttons that seek the player, the moments it cites, the near-limit
 *  notice, and once it is whole the line that says AI wrote it from this video (EU AI Act Art. 50(1); the companion and
 *  "Ask about this video"). streaming = the text so far (a timestamp is a button as soon as it is written; the cited
 *  moments come last). */
function videoAnswer(d, streaming = false) {
  const cites = Array.isArray(d.cites) ? d.cites : []
  const answer = el('div', 'ai-answer')
  if (d.grounded === 'metadata') answer.append(el('p', 'ai-note', tr('no_transcript')))
  else if (d.sampled) answer.append(el('p', 'ai-note', tr('sampled')))
  answer.append(
    richText(String(d.answer || ''), TS_RE, (m) => {
      if (!streaming && d.grounded !== 'transcript') return null
      const c = cites.find((x) => x.ref === m[1])
      return c ? citeButton(m[1], c.t_ms, c.i) : citeButton(m[1], parseTs(m[1]))
    }),
  )
  if (cites.length) {
    const list = el('div', 'ai-cites')
    list.setAttribute('aria-label', tr('moments'))
    for (const c of cites) list.append(citeButton(c.label, c.t_ms, c.i, c.text))
    answer.append(list)
  }
  const left = usageText(d.usage, true)
  if (left) answer.append(nearlyNote(left))
  if (!streaming) answer.append(el('p', 'ai-note ai-label', tr('ai_note_video')))
  return answer
}

// ---------------------------------------------------------------- the watch page's companion (src/ai/entry.ts)
// The strip [data-companion] is in the page twice (views/pages.tsx: under the title block, and at the top of the side
// column from 1180 px); the layout shows one, and the answer panel goes into that one (again when the layout changes,
// a folding phone opened or closed). A ready question: "video" ones POST /api/ask-video {ready: true} streamed (its
// answer is kept and free once checked, router.ts), "expert" ones the agent (mount below, compact; a kept answer is
// free, so a known limit does not stop the request). One's own question: POST /api/ask-video as the old box did. The
// video keeps playing: nothing navigates, and a timestamp seeks the player (window.ftSeek). The Ask button (app.js)
// hides while the panel is open (event ft:companion) and calls the strip into view on this page (ft:companion-call).
// Counted (anonymous daily totals, beacon.js; only where the page's video is known not to be made for kids): shown
// once it is in view, a ready question tapped, a question of one's own sent.

const CLOSE_PATH = 'M4 4l8 8M12 4l-8 8'

function initCompanion(slots, videoId, data) {
  const counts = data.track === true // Made For Kids (and unknown): nothing is counted on this page
  const count = (k) => counts && beaconTrack({ t: 'a', k })
  const chips = slots.flatMap((s) => [...s.querySelectorAll('[data-q]')])
  const shown = () => slots.find((s) => s.getClientRects().length > 0) || slots[0]
  const panel = el('div', 'companion__panel')
  panel.hidden = true
  const head = el('div', 'companion__head')
  const asked = el('p', 'companion__asked')
  asked.dir = 'auto'
  const x = el('button', 'icon-btn companion__close')
  x.type = 'button'
  x.setAttribute('aria-label', slots[0].dataset.close || 'Close')
  x.append(icon([CLOSE_PATH], 'companion__x'))
  head.append(asked, x)
  const out = el('div', 'ai-out companion__out')
  out.setAttribute('aria-live', 'polite')
  panel.append(head, out)
  const place = () => {
    const s = shown()
    const form = s.querySelector('[data-companion-form]')
    if (panel.parentElement !== s) form ? form.before(panel) : s.append(panel)
  }
  place()
  // the layout changed (a window resized past 1180 px, a folding phone opened): the panel moves to the strip on screen
  matchMedia('(min-width: 1180px)').addEventListener?.('change', place)

  let run = null // the answer being written: aborted when another question is asked or the panel closes
  let openQ = ''
  const tell = (open) => document.dispatchEvent(new CustomEvent('ft:companion', { detail: { open } }))
  // the ring around the Ask button flows while an answer is written (app.js / ask-ring.js): start, then done or end
  let writing = false
  const answerState = (state) => {
    if (state === 'start' ? writing : !writing) return
    writing = state === 'start'
    document.dispatchEvent(new CustomEvent('ft:ai-answer', { detail: { from: 'companion', state } }))
  }
  const mark = (q) => {
    for (const b of chips) {
      const on = !!q && b.dataset.q === q
      b.classList.toggle('is-active', on)
      b.setAttribute('aria-expanded', String(on))
    }
  }
  const openPanel = (q) => {
    place()
    openQ = q
    asked.textContent = q
    panel.hidden = false
    mark(q)
    tell(true)
  }
  const shut = () => {
    run?.abort()
    run = null
    answerState('end')
    openQ = ''
    panel.hidden = true
    out.replaceChildren()
    mark('')
    tell(false)
  }
  x.addEventListener('click', shut)
  // the card's extra line: the transcript (when the page has one) stays free to read and search
  const cardFor = (lim, question) => limitView(lim, question, { extra: document.querySelector('#transcript:not([hidden])') ? tr('alt_ask') : '' })

  /** A question about what the video says (POST /api/ask-video, streamed). ready = one of the strip's own questions. */
  async function askVideo(question, ready) {
    run?.abort()
    const ctrl = new AbortController()
    run = ctrl
    await ensureCss()
    if (ctrl.signal.aborted) return
    const known = ready ? null : knownLimit('ask_video')
    if (known) {
      answerState('end')
      return out.replaceChildren(cardFor(known, question)) // no round trip: the server would say the same
    }
    answerState('start')
    const ok = await askVideoRun(question, ready, ctrl)
    if (!ctrl.signal.aborted) answerState(ok ? 'done' : 'end')
  }
  /** The request and the answer of askVideo; true when an answer was drawn. */
  async function askVideoRun(question, ready, ctrl) {
    out.replaceChildren(el('p', 'ai-note', tr('thinking')))
    let res = null
    try {
      res = await postStream('/api/ask-video', { video_id: videoId, question, lang: LANG, stream: true, ...(ready ? { ready: true } : {}) }, panel, ctrl.signal)
    } catch {
      res = null
    }
    if (ctrl.signal.aborted) return
    const ct = res?.headers.get('content-type') || ''
    if (res?.ok && res.body && /event-stream/.test(ct)) {
      let text = ''
      const got = {}
      let raf = 0
      const paint = () => {
        raf = 0
        if (!ctrl.signal.aborted && text) out.replaceChildren(videoAnswer({ answer: text }, true))
      }
      await readEvents(res, (ev) => {
        if (ctrl.signal.aborted) return
        if (ev.t === 'delta') {
          text += ev.text || ''
          if (!raf) raf = requestAnimationFrame(paint)
        } else if (ev.t === 'done') got.final = ev
        else if (ev.t === 'error') got.error = ev
      }).catch(() => undefined)
      if (ctrl.signal.aborted) return
      if (raf) cancelAnimationFrame(raf)
      if (got.final) {
        noteReply(200, got.final, 'ask_video')
        out.replaceChildren(videoAnswer(got.final))
        return true
      }
      return out.replaceChildren(el('p', 'ai-note ai-note--soft', got.error ? errorText({ status: 502, data: {} }, 'ask', 'alt_ask') : tr('stopped')))
    }
    const d = res ? await res.json().catch(() => ({})) : {}
    if (res?.ok) {
      noteReply(200, d, 'ask_video')
      out.replaceChildren(videoAnswer(d))
      return true
    }
    const r = { ok: false, status: res?.status || 0, data: d }
    const lim = limitOf(r, 'ask_video')
    if (lim) return out.replaceChildren(cardFor(lim, question))
    if (checkFailed(r.status, d)) return out.replaceChildren(retryNote(() => askVideo(question, ready)))
    out.replaceChildren(el('p', 'ai-note ai-note--soft', errorText(r, 'ask', 'alt_ask')))
  }
  /** A question about the video's subject: the agent's answer, compact; its follow-ups are answered here too. */
  function askExpert(question) {
    run?.abort()
    out.replaceChildren()
    let mine = null // (mount may report its first state before it returns)
    mine = run = mount(out, {
      question,
      compact: true,
      tryCached: true,
      limitSearch: true,
      textSources: true,
      onAsk: (q) => {
        openPanel(q)
        askExpert(q)
      },
      onState: (st) => {
        if (mine && run !== mine) return // a later question took over (or the panel closed)
        if (st === 'start') answerState('start')
        else if (st === 'done') answerState('done')
        else if (st !== 'text') answerState('end')
      },
    })
  }
  /** Ask one of the strip's questions (a chip tapped, or the ring's label: that one counts its own tap). */
  function askReady(q, route) {
    openPanel(q)
    if (route === 'video') askVideo(q, true)
    else askExpert(q)
  }

  for (const b of chips) {
    // the answer's styles start loading when a pointer or a finger reaches a question
    for (const ev of ['pointerenter', 'touchstart', 'focus']) b.addEventListener(ev, () => ensureCss(), { once: true, passive: true })
    b.addEventListener('click', () => {
      const q = b.dataset.q
      if (openQ === q) return shut()
      count('cq')
      askReady(q, b.dataset.route)
    })
  }
  for (const s of slots) {
    const form = s.querySelector('[data-companion-form]')
    const input = form?.querySelector('input')
    if (!form || !input) continue
    watchLimit('ask_video', input, form)
    input.addEventListener('focus', () => ensureCss(), { once: true })
    form.addEventListener('submit', (e) => {
      e.preventDefault()
      const q = input.value.trim().slice(0, 500)
      if (!q) return
      count('co')
      input.value = ''
      input.blur() // the phone's keyboard goes: the answer is what the visitor looks at now
      openPanel(q)
      askVideo(q, false)
    })
  }
  // shown: once, when the strip on screen first comes into view
  if (counts && 'IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((en) => en.isIntersecting)) return
      io.disconnect()
      count('cs')
    })
    for (const s of slots) io.observe(s)
  }
  // the Ask button on this page: the strip comes into view with its first question ready to take. The ring's label
  // (detail.q, one of the strip's own questions) asks its question here too, answered in place.
  document.addEventListener('ft:companion-call', (e) => {
    const s = shown()
    s.scrollIntoView({ block: 'center', behavior: reduceMotion() ? 'auto' : 'smooth' })
    s.classList.remove('is-called')
    void s.offsetWidth
    s.classList.add('is-called')
    setTimeout(() => s.classList.remove('is-called'), 1600)
    const q = typeof e.detail?.q === 'string' ? e.detail.q : ''
    if (q && openQ !== q) return askReady(q, chips.find((b) => b.dataset.q === q)?.dataset.route || 'expert')
    ;(s.querySelector('[data-q]') || s.querySelector('input'))?.focus({ preventScroll: true })
  })
}

function initTranslate(sel, videoId, data) {
  const strip = sel.closest('[data-video-id]')
  const status = el('span', 'ai-sub-status')
  status.setAttribute('aria-live', 'polite')
  ;(sel.closest('label') || sel).after(status)
  const base = (l) => (l || '').split('-')[0]
  const orig = base(data.orig || (data.sub_langs || [])[0] || '')
  let seq = 0

  const announce = (detail) => document.dispatchEvent(new CustomEvent('ft:translation', { detail: { video_id: videoId, ...detail } }))
  const setState = (state, text = '', node = null) => {
    if (strip) strip.dataset.trState = state
    status.replaceChildren(...(text ? [text] : []), ...(node ? [node] : []))
  }

  async function translateTo(lang) {
    const my = ++seq
    if (!lang || lang === 'off') {
      setState('off')
      return announce({ lang: '', lines: null, source: 'off' })
    }
    setState('loading', tr('translating'))
    const res = await api('POST', '/api/translate', { video_id: videoId, lang }, strip || document.body).catch(() => ({ ok: false, status: 0, data: {} }))
    if (my !== seq) return // a newer choice won
    if (res.ok && Array.isArray(res.data.lines)) {
      setState('ready', res.data.partial ? tr('partial') : usageText(res.data.usage))
      announce({ lang: res.data.lang || lang, lines: res.data.lines, source: res.data.source, partial: !!res.data.partial })
    } else if (res.status === 404 && res.data.error === 'no_subtitles') setState('none', tr('no_subs'))
    else {
      const lim = limitOf(res, 'translate') // the quiet line stays; a site-wide budget is remembered for the ask boxes
      // a limit only when the day's is used up (429 "limit"); the minute's (429 "rate_limited") is an error that passes
      setState(lim ? 'limit' : 'error', errorText(res, 'translate', 'alt_translate'))
    }
  }

  sel.addEventListener('change', () => translateTo(sel.value))

  // The initial language: if nobody has translated it yet, offer a button instead of spending quota on page load.
  const first = sel.value
  if (first && orig && base(first) !== orig && !(data.sub_langs || []).some((l) => base(l) === base(first))) {
    fetch(`/api/tr/${videoId}/${encodeURIComponent(first)}`)
      .then(async (r) => {
        if (seq) return
        if (r.status === 200) {
          const doc = await r.json().catch(() => null)
          if (Array.isArray(doc?.lines)) announce({ lang: first, lines: doc.lines, source: 'cached', partial: !!doc.partial })
          return
        }
        const b = el('button', 'ai-btn ai-btn--small', tr('translate_btn'))
        b.type = 'button'
        b.addEventListener('click', () => translateTo(sel.value))
        setState('idle', '', b)
      })
      .catch(() => {})
  }
}

// ---------------------------------------------------------------- /ask chat (POST /api/agent, streamed)
// Conversation in sessionStorage (this tab only). The taste profile comes from state.js (browser-local).
// An answer is a composed result (contract v5), filled in as the server's events arrive (router.ts header):
//   progress steps · headline (one-sentence direct answer) · body with marks ([v:ID] numbered videos, [w:A] web sources)
//   · blocks (facts card, steps, list, compare, timeline; marks inside them too) · entity chips (/e/<slug>)
//   · "Watch in the library" (cited video cards: a rail; "Play all" -> play.url) · Shorts (a rail of 9:16 cards)
//   · "From the web" (source cards with lead images) · follow-up chips.
// The layout follows the answer's kind: watch = the videos lead, path = an ordered list to play, brief = the list block
// leads. Every section has a placeholder while it is pending, so the layout does not jump; the final event re-renders
// from the server's own result. Old messages in storage (content + videos + web) render the same way without a headline.
// window.FTAnswer.mount(container, {question, lang?, compact?, onState?}) renders one streamed answer anywhere (the
// search page): no composer, no history, no sessionStorage.

const CHAT_KEY = 'ft:chat:v1'
const CHAT_MAX = 24
let sentMax = 9 // messages sent per turn (the server keeps the last 8 + the question)
/** Messages kept in the tab: at least what the next turn sends, and the question before it. */
const chatKeep = () => Math.max(CHAT_MAX, sentMax + 1)
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches
let msgSeq = 0

/** The stored conversation. A question with no answer after it (the tab closed or reloaded mid-answer) stays as its own
 *  failed turn: marked failed (never sent again as context) and followed by a "stopped" note, so the next question is
 *  never merged with it. */
function loadChat() {
  try {
    const v = JSON.parse(sessionStorage.getItem(CHAT_KEY) || '[]')
    const list = Array.isArray(v) ? v.filter((m) => m && typeof m.content === 'string' && ['user', 'assistant', 'error'].includes(m.role)).slice(-chatKeep()) : []
    const out = []
    list.forEach((m, i) => {
      out.push(m)
      const nextRole = list[i + 1]?.role
      if (m.role === 'user' && nextRole !== 'assistant' && nextRole !== 'error') {
        m.failed = true
        out.push({ role: 'error', content: tr('stopped') })
      }
    })
    return out
  } catch {
    return []
  }
}
function saveChat(convo) {
  try {
    sessionStorage.setItem(CHAT_KEY, JSON.stringify(convo.slice(-chatKeep())))
  } catch {
    /* storage blocked or full: the chat still works for this page view */
  }
}

/** {channels:[{id,w}], entities:[{slug,w}], recent:[id]} from state.js, or undefined when there is nothing yet. */
async function tasteProfile() {
  try {
    const { state } = await import('./state.js')
    const r2 = (w) => Math.round(w * 100) / 100
    const channels = state.topSignals('channels', 8).map(([id, w]) => ({ id, w: r2(w) }))
    const entities = state.topSignals('entities', 8).map(([slug, w]) => ({ slug, w: r2(w) }))
    const recent = state.history().slice(0, 10).map((x) => x.id)
    return channels.length || entities.length || recent.length ? { channels, entities, recent } : undefined
  } catch {
    return undefined
  }
}

const fmtDur = (sec) => {
  if (!(sec > 0)) return ''
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const ss = String(Math.floor(sec % 60)).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}
const fmtDate = (d) => {
  if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return ''
  try {
    return new Intl.DateTimeFormat(LANG, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T12:00:00Z`))
  } catch {
    return d
  }
}
const httpUrl = (u) => typeof u === 'string' && /^https?:\/\//i.test(u)
const httpsUrl = (u) => typeof u === 'string' && /^https:\/\//i.test(u)
/** A lead image: https, or one of the site's own files (the dev mock's sample cards) */
const imageUrl = (u) => httpsUrl(u) || (typeof u === 'string' && /^\/[a-z]/i.test(u))

/** Past-tense line for a finished step (also old stored messages). */
function stepText(st) {
  const a = st.args || {}
  switch (st.tool) {
    case 'search_videos': {
      let t = a.query ? tr('step_lib_done', { q: a.query }) : tr('step_browse')
      if (a.tier) t += tr('step_in_tier', { t: a.tier })
      if (a.channel) t += ` · ${a.channel}`
      if (a.since) {
        const d = /^(\d+)\s*d$/i.exec(String(a.since))
        t += d ? tr('step_days', { n: d[1] }) : tr('step_since', { s: a.since })
      }
      return t
    }
    case 'get_channel':
      return tr('step_channel', { h: a.handle || '' })
    case 'list_tier':
      return tr('step_tier', { t: a.tier || '' })
    case 'explain_term':
      return tr('step_term', { t: a.term || '' })
    case 'recommend':
      return tr('step_recommend')
    case 'learning_path':
      return tr('step_path', { t: a.topic || '' })
    case 'whats_hot':
      return tr('step_hot', { n: a.days || 7 })
    case 'web_search': {
      if (a.url) return tr('step_read')
      const qs = Array.isArray(st.queries) ? st.queries.filter((x) => typeof x === 'string' && x) : []
      return qs.length ? tr('step_web_done_q', { q: qs[0] }) + (qs.length > 1 ? ` +${qs.length - 1}` : '') : tr('step_web_done')
    }
    default:
      return st.tool
  }
}
/** The line for a running step. */
function runningText(st) {
  const a = st.args || {}
  if (st.tool === 'search_videos' && a.query) return tr('step_lib_run', { q: a.query })
  if (st.tool === 'web_search') return a.url ? tr('step_read_run') : tr('step_web_run')
  if (st.tool === 'model') return st.writing ? tr('writing') : tr('thinking')
  return stepText(st)
}
/** What a finished step found: "8 found", "5 sources". */
function resultText(st) {
  if (st.error || st.n == null) return ''
  if (st.tool === 'web_search') return st.n ? tr('sources_n', { n: st.n }) : ''
  if (st.tool === 'model' || !st.n) return ''
  return tr('found_n', { n: st.n })
}


// ---- marks in the answer: [v:ID] -> numbered video chip, [w:A] -> lettered web chip

const MARK_RE = /\[v:([A-Za-z0-9_-]{11})\]|\[w:([A-Z])\]/g
/** Groups "[v:a, v:b]" / "[w:A, w:B]" -> single marks; an unfinished mark at the end of a streaming text is cut. */
function normMarks(text, streaming) {
  let t = String(text || '')
    .replace(/\[\s*(v:\s*[A-Za-z0-9_-]{11}(?:\s*[,;，、]\s*(?:v:\s*)?[A-Za-z0-9_-]{11})+)\s*\]/g, (_m, g) => g.split(/[,;，、]/).map((x) => `[v:${x.replace(/^\s*(v:)?\s*/, '').trim()}]`).join(''))
    .replace(/\[\s*(w:\s*[A-Z](?:\s*[,;，、]\s*(?:w:\s*)?[A-Z])+)\s*\]/g, (_m, g) => g.split(/[,;，、]/).map((x) => `[w:${x.replace(/^\s*(w:)?\s*/, '').trim()}]`).join(''))
  if (streaming) t = t.replace(/\[[^\]\n]{0,16}$/, '')
  return t
}

/** One line of text with its marks as chips, appended to `p`. ctx: {num, videos, letters, mid} (see markedText). */
function appendMarked(p, line, ctx) {
  let last = 0
  for (const m of line.matchAll(MARK_RE)) {
    // a no-break space ties the mark to the word before it (a chip never starts a line on its own)
    p.append(line.slice(last, m.index).replace(/[ \t]+$/, '\u00a0'))
    last = m.index + m[0].length
    if (m[1]) {
      const n = ctx.num.get(m[1])
      if (!n) continue
      const a = el('a', 'ai-vref', String(n))
      a.href = `/v/${m[1]}`
      const v = ctx.videos.get(m[1])
      if (v?.title) a.title = v.title
      p.append(a)
    } else if (m[2]) {
      const src = ctx.letters.get(m[2])
      if (!src) continue
      const a = el('a', 'ai-wref')
      a.href = `#src-${ctx.mid}-${m[2]}`
      a.title = tr('src_mark', { l: m[2], site: src.site || '' })
      a.setAttribute('aria-label', a.title)
      a.append(globe(), el('span', 'ai-wref__l', m[2]))
      a.addEventListener('click', (e) => {
        e.preventDefault()
        const card = document.getElementById(`src-${ctx.mid}-${m[2]}`)
        if (!card) return
        card.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'nearest', inline: 'nearest' })
        card.classList.remove('is-flash')
        void card.offsetWidth
        card.classList.add('is-flash')
        setTimeout(() => card.classList.remove('is-flash'), 1600)
      })
      p.append(a)
    }
  }
  p.append(line.slice(last))
  return p
}

/** "1. text" lines (a path, a brief): their number, for the numbered-line look. */
const NUM_LINE = /^\s*(\d{1,2})[.)、．]\s+(.*)$/

/** Paragraphs with marks as chips. ctx: {num: Map(id -> n), videos: Map(id -> video), letters: Map(letter -> source), mid}.
 *  A paragraph made only of numbered lines ("1. why watch it [v:ID]") becomes an ordered list. */
function markedText(text, ctx, cls = 'ai-res__p', tag = 'p') {
  const frag = document.createDocumentFragment()
  for (const para of String(text || '').split(/\n{2,}/)) {
    if (!para.trim()) continue
    const lines = para.split('\n').filter((l) => l.trim())
    if (tag === 'p' && lines.length >= 2 && lines.every((l) => NUM_LINE.test(l))) {
      const ol = el('ol', 'ai-res__ol')
      ol.dir = 'auto'
      for (const l of lines) {
        const [, n, rest] = NUM_LINE.exec(l)
        const li = el('li', 'ai-res__li')
        li.append(el('span', 'ai-res__n', n), appendMarked(el('span', 'ai-res__lt'), rest, ctx))
        ol.append(li)
      }
      frag.append(ol)
      continue
    }
    const p = el(tag, cls)
    p.dir = 'auto'
    para.split('\n').forEach((line, li) => {
      if (li) p.append(document.createElement('br'))
      appendMarked(p, line, ctx)
    })
    frag.append(p)
  }
  return frag
}

const SVG_NS = 'http://www.w3.org/2000/svg'
function icon(paths, cls, view = '0 0 16 16') {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', view)
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', cls)
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}
const globe = () => icon(['M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Z', 'M1.5 8h13', 'M8 1.5c1.8 1.9 2.6 4 2.6 6.5S9.8 12.6 8 14.5C6.2 12.6 5.4 10.5 5.4 8S6.2 3.4 8 1.5Z'], 'ai-wref__g')
const playIcon = () => icon(['M5 3.6v8.8c0 .5.5.8.9.5l6.6-4.4c.4-.3.4-.8 0-1L5.9 3.1c-.4-.3-.9 0-.9.5Z'], 'ai-play__i')

// ---- cards

/** One video card (rail): numbered when the answer cites it, a small kicker when it is there for a name in the web answer. */
function videoCard(v, o = {}) {
  const li = el('li', 'ai-vcard')
  const a = el('a', 'ai-vcard__link')
  a.href = v.is_short ? `/shorts/${v.video_id}` : `/v/${v.video_id}`
  const media = el('span', 'ai-vcard__media')
  const img = el('img', 'ai-vcard__thumb')
  Object.assign(img, { src: `https://i.ytimg.com/vi_webp/${encodeURIComponent(v.video_id)}/hq720.webp`, alt: '', loading: 'lazy', decoding: 'async', width: 1280, height: 720 })
  img.addEventListener('error', () => img.classList.add('is-broken'), { once: true })
  media.append(img)
  if (o.n) media.append(el('span', 'ai-vcard__num', String(o.n)))
  const dur = fmtDur(v.duration)
  if (dur) media.append(el('span', 'ai-vcard__dur', dur))
  const text = el('span', 'ai-vcard__text')
  if (o.kicker) {
    const k = el('span', 'ai-vcard__kicker', o.kicker)
    k.dir = 'auto'
    text.append(k)
  }
  const title = el('span', 'ai-vcard__title', v.title || v.video_id)
  title.dir = 'auto' // a title keeps its own direction (and its ellipsis) inside an Arabic page
  text.append(title, el('span', 'ai-vcard__meta', v.channel || ''))
  a.append(media, text)
  li.append(a)
  return li
}
function skelVideo() {
  const li = el('li', 'ai-vcard ai-skel-card')
  li.setAttribute('aria-hidden', 'true')
  li.append(el('span', 'ai-skel ai-skel--media'), el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line ai-skel--short'))
  return li
}

/** One Short: a 9:16 card that opens the vertical player (/shorts/:id), as on the home row. */
function shortCard(v) {
  const li = el('li', 'ai-scard')
  const a = el('a', 'ai-scard__link')
  a.href = `/shorts/${v.video_id}`
  const media = el('span', 'ai-scard__media')
  const img = el('img', 'ai-scard__thumb')
  // oar2 = the Short's own upright frame (app.js swaps it back to hqdefault, cropped by cover, when YouTube has none)
  Object.assign(img, { src: `https://i.ytimg.com/vi_webp/${encodeURIComponent(v.video_id)}/oar2.webp`, alt: '', loading: 'lazy', decoding: 'async', width: 720, height: 1280 })
  img.addEventListener('error', () => img.classList.add('is-broken'), { once: true })
  media.append(img)
  const title = el('span', 'ai-scard__title', v.title || '')
  title.dir = 'auto'
  const meta = el('span', 'ai-scard__meta', v.channel || '')
  meta.dir = 'auto'
  a.append(media, title, meta)
  li.append(a)
  return li
}

/** One web source card: lead image (hotlinked, no referrer; dropped if it fails), letter, favicon, publisher, date, title. */
function sourceCard(s, mid, pendingImage, textOnly = false) {
  const li = el('li', 'ai-src')
  if (s.letter) li.id = `src-${mid}-${s.letter}`
  const a = el('a', 'ai-src__link')
  a.href = s.url
  a.target = '_blank'
  a.rel = 'noopener nofollow'
  a.referrerPolicy = 'no-referrer'
  const media = el('span', 'ai-src__media')
  const setImage = (url) => {
    media.replaceChildren()
    media.classList.remove('ai-skel')
    if (!imageUrl(url)) return media.remove(), li.classList.add('is-text')
    const img = el('img', 'ai-src__img')
    Object.assign(img, { alt: '', loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer' })
    img.addEventListener('error', () => (media.remove(), li.classList.add('is-text')), { once: true })
    img.src = url
    media.append(img)
  }
  if (textOnly) li.classList.add('is-text')
  else if (s.image) setImage(s.image)
  else if (pendingImage) media.classList.add('ai-skel')
  else li.classList.add('is-text')
  const text = el('span', 'ai-src__text')
  const meta = el('span', 'ai-src__meta')
  if (s.letter) meta.append(el('span', 'ai-src__letter', s.letter))
  if (httpsUrl(s.icon) && !textOnly) {
    const ic = el('img', 'ai-src__icon')
    Object.assign(ic, { src: s.icon, alt: '', width: 16, height: 16, loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer' })
    ic.addEventListener('error', () => ic.remove(), { once: true })
    meta.append(ic)
  }
  const site = el('span', 'ai-src__site', s.site || '')
  site.dir = 'auto'
  meta.append(site)
  const date = fmtDate(s.date)
  if (date) {
    const t = el('time', 'ai-src__date', date)
    t.dateTime = s.date
    meta.append(t)
  }
  const title = el('span', 'ai-src__title', s.title || s.url)
  title.dir = 'auto'
  text.append(meta, title)
  if (!li.classList.contains('is-text')) a.append(media)
  a.append(text)
  li.append(a)
  li._setImage = (url) => {
    if (textOnly) return
    if (!media.isConnected && !li.classList.contains('is-text')) return
    if (!media.isConnected) {
      li.classList.remove('is-text')
      a.prepend(media)
    }
    setImage(url)
  }
  li._noImage = () => {
    if (media.classList.contains('ai-skel')) (media.remove(), li.classList.add('is-text'))
  }
  return li
}
function skelSource() {
  const li = el('li', 'ai-src ai-skel-card')
  li.setAttribute('aria-hidden', 'true')
  li.append(el('span', 'ai-skel ai-skel--media'), el('span', 'ai-skel ai-skel--line ai-skel--short'), el('span', 'ai-skel ai-skel--line'))
  return li
}

// ---- blocks: the structured parts of an answer (answer.ts on the server checks and caps them)

const str = (v) => (typeof v === 'string' ? v : '')
/** A line of block text with its marks. Cells take the block's direction (the answer's language, set on the blocks'
 *  container), so a table in an Arabic answer lines up even where a cell starts with a Latin name. */
const marked = (cls, text, ctx, tag = 'span') => appendMarked(el(tag, cls), normMarks(text, false), ctx)

/** One block as a component, or null when its shape is unknown (a newer server). */
function blockView(b, ctx) {
  if (!b || typeof b !== 'object') return null
  const box = el('section', `ai-blk ai-blk--${b.type}`)
  if (str(b.title)) {
    const h = el('h3', 'ai-blk__title', b.title)
    box.append(h)
  }
  switch (b.type) {
    case 'facts': {
      const dl = el('dl', 'ai-facts')
      for (const r of (b.rows || []).slice(0, 6)) {
        const row = el('div', 'ai-facts__row')
        const dt = el('dt', 'ai-facts__k', str(r.k))
        row.append(dt, marked('ai-facts__v', str(r.v), ctx, 'dd'))
        dl.append(row)
      }
      box.append(dl)
      return box
    }
    case 'steps': {
      const ol = el('ol', 'ai-steps')
      ;(b.items || []).slice(0, 7).forEach((r, i) => {
        const li = el('li', 'ai-steps__item')
        const body = el('div', 'ai-steps__body')
        if (str(r.title)) {
          const t = el('strong', 'ai-steps__title', r.title)
          body.append(t)
        }
        if (str(r.text)) body.append(marked('ai-steps__text', r.text, ctx, 'p'))
        li.append(el('span', 'ai-steps__n', String(i + 1)), body)
        ol.append(li)
      })
      box.append(ol)
      return box
    }
    case 'list': {
      const ul = el('ul', 'ai-list')
      for (const r of (b.items || []).slice(0, 8)) {
        const li = el('li', 'ai-list__item')
        const name = el('span', 'ai-list__name', str(r.name))
        li.append(name)
        if (str(r.note)) li.append(marked('ai-list__note', r.note, ctx))
        ul.append(li)
      }
      box.append(ul)
      return box
    }
    case 'compare': {
      // a table on wide screens (aspect | A | B), one card per aspect on phones (A and B stacked under it, each named)
      const t = el('div', 'ai-cmp')
      t.setAttribute('role', 'table')
      const head = el('div', 'ai-cmp__row ai-cmp__head')
      head.setAttribute('role', 'row')
      const corner = el('span', 'ai-cmp__k')
      corner.setAttribute('role', 'columnheader')
      head.append(corner)
      for (const name of [str(b.a), str(b.b)]) {
        const c = el('span', 'ai-cmp__h', name)
        c.setAttribute('role', 'columnheader')
        head.append(c)
      }
      t.append(head)
      for (const r of (b.rows || []).slice(0, 6)) {
        const row = el('div', 'ai-cmp__row')
        row.setAttribute('role', 'row')
        const k = el('span', 'ai-cmp__k', str(r.k))
        k.setAttribute('role', 'rowheader')
        row.append(k)
        for (const [side, name] of [[r.a, b.a], [r.b, b.b]]) {
          const c = marked('ai-cmp__c', str(side), ctx)
          c.setAttribute('role', 'cell')
          c.dataset.side = str(name) // the phone layout names each side above its text
          row.append(c)
        }
        t.append(row)
      }
      box.append(t)
      return box
    }
    case 'timeline': {
      const ol = el('ol', 'ai-tl')
      for (const r of (b.items || []).slice(0, 8)) {
        const li = el('li', 'ai-tl__item')
        const when = el('span', 'ai-tl__when', str(r.when))
        li.append(when, marked('ai-tl__what', str(r.what), ctx))
        ol.append(li)
      }
      box.append(ol)
      return box
    }
    default:
      return null
  }
}
function skelBlock() {
  const box = el('section', 'ai-blk ai-blk--skel')
  box.setAttribute('aria-hidden', 'true')
  box.append(el('span', 'ai-skel ai-skel--line ai-skel--short'), el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line ai-skel--short'))
  return box
}
/** Block text for a stored message's history (what the next turn sends back as context). */
function blocksPlain(blocks) {
  return (Array.isArray(blocks) ? blocks : [])
    .map((b) => {
      const rows = b.rows || b.items || []
      const line = (r) => [r.k, r.title, r.name, r.when, r.v, r.text, r.note, r.what, r.a && r.b ? `${r.a} / ${r.b}` : ''].filter((x) => typeof x === 'string' && x).join(': ')
      return [str(b.title), ...rows.map(line)].filter(Boolean).join('\n')
    })
    .join('\n\n')
    .replace(/\s?\[w:[A-Z]\]/g, '')
}

const compact = (n) => {
  try {
    return new Intl.NumberFormat(LANG, { notation: 'compact', maximumFractionDigits: 1 }).format(n)
  } catch {
    return String(n)
  }
}

// ---- the composed result

function section(cls, title) {
  const box = el('section', `ai-res__sec ${cls}`)
  const h = el('h3', 'ai-res__kicker', title)
  box.append(h)
  return box
}

/**
 * The result view for one answer. live = true while the stream runs (placeholders); paint(m) draws a finished message.
 * o.compact = denser, rails capped at one row (the search page's panel). o.textSources = web sources without their
 * pictures (a page whose CSP allows no images from other sites). o.aiNote = a quiet last line once the answer is whole,
 * saying AI wrote it (EU AI Act Art. 50(1); every answer outside /ask, which says it once under its composer). Returns
 * the node plus the methods the stream calls.
 */
function resultView(onAsk, live, o = {}) {
  const mid = `m${++msgSeq}`
  const root = el('article', 'ai-res')
  if (o.compact) root.classList.add('ai-res--compact')
  root.dataset.state = live ? 'pending' : 'done'
  const steps = el('ol', 'ai-res__steps')
  steps.setAttribute('aria-live', 'polite')
  const head = el('h2', 'ai-res__headline')
  head.dir = 'auto'
  const body = el('div', 'ai-res__body')
  body.id = `${mid}-body`
  // compact (the search page): the body is clamped to about five lines; "Read more" opens it in place. The button shows
  // the moment the text overflows (while it streams), so nothing moves when the answer ends.
  const more = el('button', 'ai-more', tr('read_more'))
  more.type = 'button'
  more.hidden = true
  more.setAttribute('aria-expanded', 'false')
  more.setAttribute('aria-controls', body.id)
  more.addEventListener('click', () => {
    const open = !root.classList.contains('is-open')
    root.classList.toggle('is-open', open)
    more.setAttribute('aria-expanded', String(open))
    more.textContent = open ? tr('read_less') : tr('read_more')
  })
  const checkClamp = () => {
    if (!o.compact || root.classList.contains('is-open')) return
    const over = body.scrollHeight > body.clientHeight + 4
    body.classList.toggle('has-more', over)
    if (over) more.hidden = false
  }
  // a narrower page later (a folding phone closed, a window resized) can clamp text that fitted: check again
  if (o.compact && 'ResizeObserver' in window) new ResizeObserver(() => checkClamp()).observe(body)
  const blocks = el('div', 'ai-res__blocks')
  blocks.hidden = true
  const ents = el('div', 'ai-ents')
  ents.setAttribute('role', 'group')
  ents.setAttribute('aria-label', tr('ent_label'))
  ents.hidden = true
  const lib = section('ai-res__lib', tr('lib_title'))
  const libHead = el('div', 'ai-res__libhead')
  lib.prepend(libHead)
  libHead.append(lib.querySelector('.ai-res__kicker'))
  const rail = el('ol', 'ai-rail')
  const missing = el('p', 'ai-res__missing')
  missing.hidden = true
  lib.append(rail, missing)
  const shorts = section('ai-res__shorts', tr('shorts_title'))
  const srail = el('ol', 'ai-shorts')
  shorts.append(srail)
  shorts.hidden = true
  const web = section('ai-res__web', tr('web_title'))
  const srcs = el('ol', 'ai-srcs')
  web.append(srcs)
  web.hidden = true
  const next = el('div', 'ai-res__next')
  next.setAttribute('role', 'group')
  next.setAttribute('aria-label', tr('next_label'))
  next.hidden = true
  const foot = el('p', 'ai-note ai-nearly ai-res__foot')
  foot.hidden = true
  root.append(steps, head, body, more, blocks, ents, lib, shorts, web, next, foot)
  const label = o.aiNote ? el('p', 'ai-note ai-res__foot ai-label', tr('ai_note')) : null
  if (label) {
    label.hidden = true
    root.append(label)
  }

  const st = { headline: '', body: '', videos: [], cited: false, cands: [], lib: { hits: [], misses: [] }, web: [], images: {}, stepList: [], writing: false, blocks: [], blocksPending: false, shorts: [], ents: [], play: null, kind: 'answer' }
  if (live) {
    head.append(el('span', 'ai-skel ai-skel--h'), el('span', 'ai-skel ai-skel--h ai-skel--short'))
    body.append(el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line ai-skel--short'))
    for (let i = 0; i < 3; i++) rail.append(skelVideo())
  }

  /** The blocks run in the answer's language direction (an Arabic answer in an English page, or the reverse). */
  const setLang = (qlang) => {
    if (typeof qlang === 'string' && qlang) blocks.dir = qlang === 'ar' ? 'rtl' : 'ltr'
  }
  /** Layout by kind: watch = the videos right under the headline; brief = the list block before the body. */
  const layout = (kind) => {
    st.kind = ['watch', 'path', 'brief'].includes(kind) ? kind : 'answer'
    root.dataset.kind = st.kind
    if (st.kind === 'watch') head.after(lib)
    else more.after(blocks), blocks.after(ents), ents.after(lib)
    if (st.kind === 'brief') head.after(blocks)
    lib.querySelector('.ai-res__kicker').textContent = st.kind === 'path' ? tr('path_title') : tr('lib_title')
  }

  // numbering: the answer's own cite order among the videos known so far (the server's list once done)
  const ctxFor = (text) => {
    const known = new Map()
    for (const v of [...st.videos, ...st.cands, ...st.lib.hits.flatMap((h) => h.videos)]) if (!known.has(v.video_id)) known.set(v.video_id, v)
    const num = new Map()
    if (st.final) st.videos.forEach((v, i) => st.cited && num.set(v.video_id, i + 1))
    else for (const m of String(text).matchAll(/\[v:([A-Za-z0-9_-]{11})\]/g)) if (known.has(m[1]) && !num.has(m[1])) num.set(m[1], num.size + 1)
    const letters = new Map(st.web.filter((s) => s.letter).map((s) => [s.letter, s]))
    return { num, videos: known, letters, mid }
  }
  /** Everything the marks may point at, in reading order (headline, body, then the blocks). */
  const allText = () => `${st.headline}\n${st.body}\n${blocksPlainMarks(st.blocks)}`

  const paintSteps = () => {
    const list = st.stepList.filter((x) => !(st.final && x.tool === 'model'))
    steps.replaceChildren(
      ...list.map((x) => {
        const li = el('li', 'ai-step')
        li.dataset.state = x.state === 'done' ? (x.error ? 'error' : 'done') : 'active'
        li.append(el('span', 'ai-step__dot'))
        const t = el('span', 'ai-step__text', x.state === 'done' ? (x.tool === 'model' ? tr('writing') : stepText(x)) : runningText({ ...x, writing: st.writing }))
        t.dir = 'auto'
        li.append(t)
        const r = x.state === 'done' ? resultText(x) : ''
        if (r) li.append(el('span', 'ai-step__n', r))
        return li
      }),
    )
    steps.hidden = !list.length
  }

  let raf = 0
  const paintText = () => {
    raf = 0
    const streaming = !st.final
    const ctx = ctxFor(allText())
    if (st.headline) head.replaceChildren(markedText(normMarks(st.headline, streaming), ctx, 'ai-res__hl', 'span'))
    else if (st.final) head.replaceChildren()
    if (st.body) body.replaceChildren(markedText(normMarks(st.body, streaming), ctx))
    else if (st.final) body.replaceChildren()
    head.hidden = st.final && !st.headline
    body.hidden = st.final && !st.body
    if (o.compact) requestAnimationFrame(checkClamp)
  }
  const queueText = () => {
    if (!raf) raf = requestAnimationFrame(paintText)
  }

  /** compact: the second block waits behind its title (a <details>: keyboard and screen-reader friendly as it is) */
  const collapsed = (b, view) => {
    const d = el('details', 'ai-blk-more')
    const label = str(b.title) || (b.type === 'compare' && str(b.a) && str(b.b) ? `${b.a} / ${b.b}` : tr(`blk_${b.type}`))
    d.append(el('summary', 'ai-blk-more__sum', label), view)
    return d
  }
  const paintBlocks = () => {
    const ctx = ctxFor(allText())
    const views = st.blocks
      .map((b, i) => {
        const v = blockView(b, ctx)
        return v && o.compact && i > 0 ? collapsed(b, v) : v
      })
      .filter(Boolean)
    if (st.blocksPending && !st.final && views.length < 2) views.push(skelBlock())
    blocks.replaceChildren(...views)
    blocks.hidden = !views.length
  }

  const paintEnts = () => {
    const list = (st.ents || []).filter((e) => e && typeof e.slug === 'string' && e.slug).slice(0, 6)
    ents.hidden = !list.length
    if (!list.length) return ents.replaceChildren()
    const label = el('span', 'ai-ents__label', tr('ent_label'))
    ents.replaceChildren(
      label,
      ...list.map((e) => {
        const a = el('a', 'ai-ent')
        a.href = `/e/${encodeURIComponent(e.slug)}`
        const n = el('span', 'ai-ent__name', e.name || e.slug)
        n.dir = 'auto'
        a.append(n)
        if (e.count > 0) {
          a.append(el('span', 'ai-ent__n', compact(e.count)))
          a.title = tr('ent_count', { n: e.count })
        }
        return a
      }),
    )
  }

  const paintPlay = () => {
    libHead.querySelector('.ai-play')?.remove()
    const p = st.play
    if (!p || typeof p.url !== 'string' || !p.url.startsWith('/')) return
    const a = el('a', 'ai-play')
    a.href = p.url
    a.append(playIcon(), el('span', 'ai-play__label', tr('play_all')))
    if (p.n > 0) a.append(el('span', 'ai-play__meta', tr('play_meta', { n: p.n, m: Math.max(1, p.minutes || 0) })))
    libHead.append(a)
    lib.hidden = false
  }

  const paintRail = () => {
    const shown = new Set()
    const items = []
    const ctx = ctxFor(allText())
    const add = (v, o2) => {
      if (!v || shown.has(v.video_id) || items.length >= 10) return
      shown.add(v.video_id)
      items.push(videoCard(v, o2))
    }
    if (st.final) {
      st.videos.forEach((v, i) => add(v, { n: st.cited ? i + 1 : 0 }))
    } else {
      // cited so far first (numbered), then the candidates the search found (strong ones only: the server gates them)
      for (const [id, n] of ctx.num) add(ctx.videos.get(id), { n })
      for (const v of st.cands.slice(0, 4)) add(v, {})
    }
    for (const h of st.lib.hits) for (const v of h.videos) add(v, { kicker: h.term })
    if (items.length) rail.replaceChildren(...items)
    else if (st.final || st.writing) rail.replaceChildren()
    rail.classList.toggle('ai-rail--few', items.length > 0 && items.length <= 2)
    const misses = st.lib.misses || []
    missing.hidden = !misses.length
    missing.textContent = misses.length ? tr('missing', { list: misses.join(' · ') }) : ''
    lib.hidden = (st.final || st.writing) && !items.length && !misses.length && !st.play
  }

  const paintShorts = () => {
    const list = (st.shorts || []).filter((v) => v && v.video_id).slice(0, 6)
    shorts.hidden = !list.length
    srail.replaceChildren(...list.map(shortCard))
  }

  const paintWeb = () => {
    if (!st.web.length) {
      if (st.final) web.hidden = true
      return
    }
    web.hidden = false
    srcs.replaceChildren(...st.web.filter((s) => httpUrl(s.url)).map((s, i) => sourceCard({ ...s, image: s.image || st.images[s.url] }, mid, !st.final && i < 4 && !o.textSources, !!o.textSources)))
  }

  const paintNext = (list) => {
    const qs = (Array.isArray(list) ? list : []).filter((q) => typeof q === 'string' && q.trim()).slice(0, 3)
    next.hidden = !qs.length
    next.replaceChildren(
      ...qs.map((q) => {
        const b = el('button', 'ai-chip ai-chip--next')
        b.type = 'button'
        b.append(el('span', 'ai-chip__arrow', '→'), el('span', null, q))
        b.dir = 'auto'
        b.addEventListener('click', () => onAsk?.(q))
        return b
      }),
    )
  }

  return {
    root,
    mid,
    plan(e) {
      layout(e?.form)
      setLang(e?.qlang)
      // a path or a watch list: room for more cards; a brief: its list is coming
      if (e?.form === 'path' && !st.final) for (let i = rail.childElementCount; i < 4; i++) rail.append(skelVideo())
      if (e?.form === 'brief' && !st.final) {
        st.blocksPending = true
        paintBlocks()
      }
    },
    step(e) {
      const i = st.stepList.findIndex((x) => x.id === e.id)
      if (i >= 0) st.stepList[i] = { ...st.stepList[i], ...e }
      else st.stepList.push(e)
      if (e.tool === 'web_search' && e.state === 'start' && !st.web.length) {
        web.hidden = false
        if (!srcs.childElementCount) for (let k = 0; k < 3; k++) srcs.append(skelSource())
      }
      paintSteps()
    },
    videos(list) {
      st.cands = Array.isArray(list) ? list : []
      paintRail()
    },
    web(list) {
      st.web = (Array.isArray(list) ? list : []).slice(0, 6)
      paintWeb()
      queueText()
    },
    images(map) {
      Object.assign(st.images, map || {})
      for (const s of st.web) {
        const card = s.letter && document.getElementById(`src-${mid}-${s.letter}`)
        if (card && st.images[s.url] && card._setImage) card._setImage(st.images[s.url])
      }
    },
    library(l) {
      st.lib = { hits: Array.isArray(l?.hits) ? l.hits : [], misses: Array.isArray(l?.misses) ? l.misses : [] }
      paintRail()
    },
    delta(f, text) {
      if (f === 'headline') st.headline += text
      else st.body += text
      if (!st.writing) {
        st.writing = true
        paintSteps()
        paintRail() // no candidates by now: the rail placeholder goes until the answer cites something
      }
      queueText()
    },
    blocks(list, pending) {
      st.blocks = Array.isArray(list) ? list.slice(0, 2) : []
      st.blocksPending = !!pending
      paintBlocks()
      paintRail()
    },
    shorts(list) {
      st.shorts = Array.isArray(list) ? list : []
      paintShorts()
    },
    entities(list) {
      st.ents = Array.isArray(list) ? list : []
      paintEnts()
    },
    play(p) {
      st.play = p && typeof p === 'object' ? p : null
      paintPlay()
    },
    /** The server retries a reply that broke off: what was shown of it goes. */
    reset() {
      st.headline = ''
      st.body = ''
      more.hidden = true
      body.classList.remove('has-more')
      st.blocks = []
      st.blocksPending = false
      head.replaceChildren(el('span', 'ai-skel ai-skel--h'), el('span', 'ai-skel ai-skel--h ai-skel--short'))
      body.replaceChildren(el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line ai-skel--short'))
      paintBlocks()
    },
    /** A finished message (from the stream's last event, or from storage). */
    paint(m) {
      st.final = true
      st.headline = m.headline || ''
      st.body = m.body != null ? m.body : m.headline ? '' : m.content || tr('site_empty')
      st.videos = Array.isArray(m.videos) ? m.videos : []
      st.cited = !!m.cited
      st.lib = m.library && typeof m.library === 'object' ? { hits: m.library.hits || [], misses: m.library.misses || [] } : { hits: [], misses: [] }
      st.web = Array.isArray(m.web) ? m.web.slice(0, 6) : []
      st.blocks = Array.isArray(m.blocks) ? m.blocks.slice(0, 2) : []
      st.blocksPending = false
      st.shorts = Array.isArray(m.shorts) ? m.shorts : []
      st.ents = Array.isArray(m.entities) ? m.entities : []
      st.play = m.play && typeof m.play === 'object' ? m.play : null
      st.stepList = (Array.isArray(m.steps) ? m.steps : []).map((x, i) => ({ ...x, id: `s${i}`, state: 'done' }))
      root.dataset.state = 'done'
      if (raf) cancelAnimationFrame(raf)
      layout(m.kind)
      setLang(m.qlang)
      paintSteps()
      paintText()
      paintBlocks()
      paintEnts()
      paintRail()
      // no citation and nothing for the web's names: the search's closest videos, said so
      if (!(st.cited || st.lib.hits.length || !st.videos.length)) lib.querySelector('.ai-res__kicker').textContent = tr('site_videos')
      paintPlay()
      paintShorts()
      paintWeb()
      for (const card of srcs.children) card._noImage?.()
      paintNext(m.next)
      foot.hidden = !m.note
      // the notice near the end of the day's answers, with its small ring (ai-limit.js nearlyNote)
      foot.replaceChildren(...(m.note ? nearlyNote(m.note).childNodes : []))
      if (label) label.hidden = false
    },
    /** `onRetry`: the browser check failed; the line offers to run it again instead of only saying so. */
    fail(text, onRetry) {
      root.dataset.state = 'done'
      st.final = true
      for (const x of st.stepList) if (x.state !== 'done') x.state = 'done'
      paintSteps()
      head.replaceChildren()
      head.hidden = true
      if (!st.body) body.replaceChildren()
      body.hidden = !st.body
      st.blocksPending = false
      paintBlocks()
      if (!st.cands.length && !st.lib.hits.length) lib.hidden = true
      else paintRail()
      if (!st.web.length) web.hidden = true
      else for (const card of srcs.children) card.classList.contains('ai-skel-card') ? card.remove() : card._noImage?.()
      root.append(onRetry ? retryNote(onRetry) : el('p', 'ai-note ai-note--soft', text))
    },
  }
}
/** The blocks' text with marks, for numbering videos in reading order while the answer streams. */
function blocksPlainMarks(blocks) {
  return (Array.isArray(blocks) ? blocks : []).map((b) => JSON.stringify(b)).join('\n')
}

function chatMessage(m, onAsk, last = false) {
  const li = el('li', `ai-msg ai-msg--${m.role}`)
  if (m.role === 'user') {
    const b = el('div', 'ai-msg__bubble', m.content)
    b.dir = 'auto'
    li.append(b)
    return li
  }
  if (m.role === 'error') {
    // a refused question: the card while the limit holds (the last turn only), else its one line; a failed browser
    // check (the last turn) offers to run it again (initChat handles the button)
    const lim = m.limit && last ? knownLimit('agent') : null
    li.append(lim ? limitView(lim, m.limit.q) : m.retry && last ? retryNote(null) : el('p', 'ai-note ai-note--soft', m.content))
    return li
  }
  const view = resultView(onAsk, false)
  view.paint(m)
  li.append(view.root)
  return li
}

/** POST a streamed AI endpoint (/api/agent, /api/ask-video; Turnstile handled like api()). Returns the fetch Response. */
async function postStream(url, body, host, signal) {
  const send = async () => {
    const headers = { 'content-type': 'application/json', accept: 'text/event-stream' }
    if (siteKey) headers['cf-turnstile-response'] = await turnstileToken(host).catch(() => '')
    return fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal })
  }
  let r = await send()
  if (r.status === 403 && !siteKey) {
    const d = await r.clone().json().catch(() => ({}))
    if (/^turnstile_/.test(d.error || '') && d.site_key) {
      siteKey = d.site_key
      r = await send()
    }
  }
  return r
}
const postAgent = (body, host, signal) => postStream('/api/agent', body, host, signal)

/** Read the event stream: each line one JSON event (":" padding ignored). Calls on(ev); resolves when the stream ends. */
async function readEvents(r, on) {
  const reader = r.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (value) buf += dec.decode(value, { stream: true })
    let cut
    while ((cut = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, cut).trim()
      buf = buf.slice(cut + 1)
      if (!line.startsWith('{') && !line.startsWith('data:')) continue
      let ev = null
      try {
        ev = JSON.parse(line.startsWith('data:') ? line.slice(5) : line)
      } catch {
        /* a broken line: skip */
      }
      if (ev) on(ev)
    }
    if (done) break
  }
}

/** One event of the answer stream -> the view (unknown events are ignored). Returns the final or error event. */
function applyEvent(view, ev, got) {
  if (ev.t === 'plan') view.plan(ev)
  else if (ev.t === 'step') view.step(ev)
  else if (ev.t === 'videos') view.videos(ev.videos)
  else if (ev.t === 'web') view.web(ev.web)
  else if (ev.t === 'images') view.images(ev.images)
  else if (ev.t === 'library') view.library(ev.library)
  else if (ev.t === 'delta') view.delta(ev.f, ev.text || '')
  else if (ev.t === 'blocks') view.blocks(ev.blocks, ev.pending)
  else if (ev.t === 'shorts') view.shorts(ev.shorts)
  else if (ev.t === 'entities') view.entities(ev.entities)
  else if (ev.t === 'play') view.play(ev.play)
  else if (ev.t === 'reset') view.reset()
  else if (ev.t === 'done') got.final = ev
  else if (ev.t === 'error') got.error = ev
}

/** The server's result -> a stored message (what the next turn sends back, and what a reload renders). */
function assistantMsg(d) {
  const headline = String(d.headline || '')
  const body = d.body != null ? String(d.body) : String(d.answer || '')
  const blocks = Array.isArray(d.blocks) ? d.blocks.slice(0, 2) : []
  return {
    role: 'assistant',
    content: [headline, body, blocksPlain(blocks)].filter(Boolean).join('\n\n') || String(d.answer || ''),
    headline,
    body,
    videos: (Array.isArray(d.videos) ? d.videos : []).slice(0, 10),
    steps: (Array.isArray(d.steps) ? d.steps : []).slice(0, 6),
    cited: !!d.cited,
    ...(d.kind ? { kind: d.kind } : {}),
    ...(d.qlang ? { qlang: d.qlang } : {}),
    ...(blocks.length ? { blocks } : {}),
    ...(Array.isArray(d.shorts) && d.shorts.length ? { shorts: d.shorts.slice(0, 6) } : {}),
    ...(Array.isArray(d.entities) && d.entities.length ? { entities: d.entities.slice(0, 6) } : {}),
    ...(d.play && typeof d.play === 'object' ? { play: d.play } : {}),
    ...(Array.isArray(d.web) && d.web.length ? { web: d.web.slice(0, 6) } : {}),
    ...(d.library && (d.library.hits?.length || d.library.misses?.length) ? { library: d.library } : {}),
    ...(Array.isArray(d.next) && d.next.length ? { next: d.next.slice(0, 3) } : {}),
    note: usageText(d.usage, true),
  }
}
/** A refused question as a stored turn: its one line (what a reload shows once the limit ends) + what the card needs. */
const limitMsg = (lim, q) => ({
  role: 'error',
  content: limitText(LANG, lim.scope === 'ip' ? 'used_ip' : 'used_site', resetWords(lim.resets_at)),
  limit: { q, scope: lim.scope, resets_at: lim.resets_at },
})

/** Would scrolling to `top` leave the large title half under the clear bar for good (the page too short to take it
 *  under entirely)? */
function titleStuck(top) {
  const title = document.querySelector('.ai-chat__title')
  const bar = document.getElementById('appbar')
  if (!title || !bar) return false
  const r = title.getBoundingClientRect()
  const max = document.documentElement.scrollHeight - innerHeight
  return Math.min(top, max) > r.top + scrollY - bar.offsetHeight && max < r.bottom + scrollY - bar.offsetHeight
}
/** A question just asked goes to the top, below the sticky header (its scroll-margin-top, ai.css); on a page too short
 *  for that, to the page's top instead, where the question is in view anyway. */
function revealQuestion(li) {
  const behavior = reduceMotion() ? 'auto' : 'smooth'
  const want = li.getBoundingClientRect().top + scrollY - (parseFloat(getComputedStyle(li).scrollMarginTop) || 0)
  if (titleStuck(want)) return scrollTo({ top: 0, behavior })
  li.scrollIntoView({ block: 'start', behavior })
}

function initChat(root) {
  const log = root.querySelector('#chat-log')
  const form = root.querySelector('#chat-form')
  const input = form.querySelector('textarea')
  const btn = form.querySelector('button[type="submit"]')
  const intro = root.querySelector('#chat-intro')
  const reset = root.querySelector('[data-chat-reset]')
  let convo = loadChat()
  let busy = false

  const paintChrome = () => {
    const empty = !convo.length
    if (intro) intro.hidden = !empty
    if (reset) reset.hidden = empty
  }
  const autosize = () => {
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, 168)}px`
  }
  const ask = (q) => send(q)
  log.replaceChildren(...convo.map((m, i) => chatMessage(m, ask, i === convo.length - 1)))
  saveChat(convo) // an unanswered question from before the reload is now its own failed turn
  paintChrome()
  watchLimit('agent', input, root)
  // a reply that ends shorter than the wait (a limit card, an error) can leave the page too short again: the title
  // stays whole
  new ResizeObserver(() => titleStuck(scrollY) && scrollTo({ top: 0, behavior: reduceMotion() ? 'auto' : 'smooth' })).observe(log)

  async function send(raw) {
    const text = String(raw || '').trim().slice(0, 500)
    if (!text || busy) return
    const userMsg = { role: 'user', content: text }
    convo.push(userMsg)
    const userLi = chatMessage(userMsg, ask)
    log.append(userLi)
    input.value = ''
    input.dispatchEvent(new Event('input')) // app.js: the typed examples start again in the empty field
    autosize()
    const known = knownLimit('agent')
    if (known) {
      // the free answers are used up and the browser knows it: the card at once, no round trip
      userMsg.failed = true
      const msg = limitMsg(known, text)
      convo.push(msg)
      saveChat(convo)
      paintChrome()
      log.append(chatMessage(msg, ask, true))
      revealQuestion(userLi)
      return
    }
    saveChat(convo)
    busy = true
    btn.disabled = true
    root.classList.add('is-busy')
    paintChrome()
    const li = el('li', 'ai-msg ai-msg--assistant')
    const view = resultView(ask, true)
    li.append(view.root)
    log.append(li)
    revealQuestion(userLi)

    const profile = await tasteProfile()
    const messages = convo
      .filter((m) => (m.role === 'user' && !m.failed) || m.role === 'assistant')
      .slice(-sentMax)
      .map(({ role, content }) => ({ role, content }))
    let msg = null
    let res = null
    try {
      res = await postAgent({ messages, lang: LANG, stream: true, ...(profile ? { profile } : {}) }, root)
    } catch {
      res = null
    }
    const ct = res?.headers.get('content-type') || ''
    if (res?.ok && res.body && /event-stream/.test(ct)) {
      const got = {}
      await readEvents(res, (ev) => applyEvent(view, ev, got)).catch(() => undefined)
      if (got.final) {
        msg = assistantMsg(got.final)
        noteReply(200, got.final, 'agent') // 0 left: the next question shows the card at once
      } else {
        userMsg.failed = true // not sent again as context
        view.fail(got.error ? errorText({ status: 502, data: {} }, 'ask', 'alt_site') : tr('stopped'))
        msg = { role: 'error', content: got.error ? errorText({ status: 502, data: {} }, 'ask', 'alt_site') : tr('stopped'), shown: true }
      }
    } else if (res?.ok) {
      // an older server answered with JSON
      const d = await res.json().catch(() => ({}))
      msg = assistantMsg(d)
      noteReply(200, d, 'agent')
    } else {
      const data = res ? await res.json().catch(() => ({})) : {}
      userMsg.failed = true
      const lim = limitOf({ status: res?.status || 0, data }, 'agent')
      const content = errorText({ ok: false, status: res?.status || 0, data }, 'ask', 'alt_site')
      msg = lim ? limitMsg(lim, text) : checkFailed(res?.status, data) ? { role: 'error', content, retry: text } : { role: 'error', content }
    }
    if (msg.role === 'assistant') view.paint(msg)
    else if (!msg.shown) {
      li.replaceWith(chatMessage(msg, ask, true))
    }
    delete msg.shown
    convo.push(msg)
    saveChat(convo)
    busy = false
    btn.disabled = false
    root.classList.remove('is-busy')
    if (matchMedia('(pointer: fine)').matches) input.focus({ preventScroll: true })
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault()
    send(input.value)
  })
  input.addEventListener('keydown', (e) => {
    // Enter sends, Shift+Enter breaks the line; never while an IME is composing (Chinese / Japanese input)
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault()
      send(input.value)
    }
  })
  input.addEventListener('input', autosize)
  for (const chip of root.querySelectorAll('[data-prompt]')) chip.addEventListener('click', () => send(chip.dataset.prompt))
  // "Try again" after a failed browser check: the failed question and its line go, and the question is sent again
  // (the check runs again first)
  log.addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-retry]')
    if (!b || busy) return
    const last = convo.at(-1)
    if (last?.role !== 'error' || !last.retry) return
    const question = last.retry
    convo = convo.slice(0, -1)
    if (convo.at(-1)?.role === 'user' && convo.at(-1).content === question) convo = convo.slice(0, -1)
    saveChat(convo)
    log.lastElementChild?.remove() // the line
    if (log.lastElementChild?.classList.contains('ai-msg--user')) log.lastElementChild.remove() // the question
    paintChrome()
    send(question)
  })
  reset?.addEventListener('click', () => {
    convo = []
    saveChat(convo)
    log.replaceChildren()
    paintChrome()
    input.focus()
  })

  // ?q= (the header's sparkle button): send once, then drop it from the URL so a reload does not resend
  const url = new URL(location.href)
  const q = (url.searchParams.get('q') || '').trim()
  if (q) {
    url.searchParams.delete('q')
    history.replaceState(null, '', url.pathname + url.search + url.hash)
    send(q)
  } else {
    autosize()
  }
}

// ---------------------------------------------------------------- one answer anywhere (the search page)

/**
 * window.FTAnswer.mount(container, {question, lang?, compact?, onState?, …}) -> {abort()}: one streamed answer rendered
 * into `container` (no composer, no sessionStorage). Turnstile is handled as in the chat (the widget lives in the
 * container). onState('start' | 'text' | 'done' | 'limit' | 'error'): the host collapses its panel on error; on limit the
 * container holds the limit card (ai-limit.js; without "See all results" unless limitSearch: the search page has them).
 * compact = denser spacing, rails capped at one row. Follow-up chips open /ask?q=… unless onAsk(q) takes them.
 * For the watch page's companion and the Ask sheet (src/ai/entry.ts): history = the conversation so far ([{role,
 * content}], a follow-up in the sheet; the server keeps the last 8), onDone(msg) = the finished answer as the chat
 * stores it (FTAnswer.toChat), tryCached = ask the server even while the browser knows the free answers are used up (a
 * ready question's answer is usually kept, and a kept answer is free), textSources = web sources without pictures.
 */
function mount(container, opts = {}) {
  // the answer goes on the page once its stylesheet is there (what the container holds stays until then): it never
  // paints unstyled. The request starts at once; events that come first are drawn off the page.
  const css = ensureCss()
  const question = String(opts.question || '').trim().slice(0, 500)
  const lang = typeof opts.lang === 'string' && opts.lang ? opts.lang : LANG
  const onState = typeof opts.onState === 'function' ? opts.onState : () => {}
  const ctrl = new AbortController()
  const done = (msg) => {
    try {
      opts.onDone?.(msg)
    } catch {
      /* the host's callback failed: the answer stays */
    }
  }
  let again = null // the answer asked again after a failed browser check
  let state = ''
  const set = (s) => {
    if (state === s || state === 'done' || state === 'limit' || state === 'error') return
    state = s
    try {
      onState(s)
    } catch {
      /* the host's callback failed: the answer goes on */
    }
  }
  const goAsk =
    typeof opts.onAsk === 'function'
      ? opts.onAsk
      : (q) => {
          location.href = `/ask?q=${encodeURIComponent(q)}`
        }
  const history = (Array.isArray(opts.history) ? opts.history : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content)
    .slice(-(sentMax - 1))
    .map(({ role, content }) => ({ role, content }))
  const view = resultView(goAsk, true, { compact: !!opts.compact, textSources: !!opts.textSources, aiNote: true })
  const wrap = el('div', 'ai-mount')
  // the free answers are used up: the card in place of the answer. Not "See all results" nor the videos: this is the
  // search page, they are right here.
  const showLimit = (lim) => {
    wrap.replaceChildren(limitView(lim, question, { search: !!opts.limitSearch }))
    set('limit')
  }
  const known = question && !opts.tryCached ? knownLimit('agent') : null
  if (!known) wrap.append(view.root)
  // on the page at once but hidden (what the container held stays in view), so a Turnstile widget always has a place
  // in the document; shown in place of the rest once the styles are there
  wrap.hidden = true
  container.append(wrap)
  css.then(() => {
    if (ctrl.signal.aborted) return
    wrap.hidden = false
    container.replaceChildren(wrap)
  })
  if (known) {
    showLimit(known) // no round trip: the server would say the same
    return { abort() {} }
  }
  ;(async () => {
    if (!question) return set('error')
    set('start')
    let res = null
    try {
      // the Turnstile widget (when the server asks for one) goes inside the answer, which is put on the page with its styles
      res = await postAgent({ messages: [...history, { role: 'user', content: question }], lang, stream: true }, wrap, ctrl.signal)
    } catch {
      res = null
    }
    if (ctrl.signal.aborted) return
    const ct = res?.headers.get('content-type') || ''
    if (res?.ok && res.body && /event-stream/.test(ct)) {
      const got = {}
      await readEvents(res, (ev) => {
        if (ctrl.signal.aborted) return
        applyEvent(view, ev, got)
        if (ev.t === 'delta') set('text')
      }).catch(() => undefined)
      if (ctrl.signal.aborted) return
      if (got.final) {
        const msg = assistantMsg(got.final)
        view.paint(msg)
        noteReply(200, got.final, 'agent')
        done(msg)
        set('done')
      } else {
        view.fail(got.error ? errorText({ status: 502, data: {} }, 'ask', 'alt_site') : tr('stopped'))
        set('error')
      }
    } else if (res?.ok) {
      const d = await res.json().catch(() => ({}))
      const msg = assistantMsg(d)
      view.paint(msg)
      noteReply(200, d, 'agent')
      done(msg)
      set('done')
    } else {
      const data = res ? await res.json().catch(() => ({})) : {}
      const lim = limitOf({ status: res?.status || 0, data }, 'agent')
      if (lim) return showLimit(lim)
      if (checkFailed(res?.status, data)) {
        // the browser check did not pass: say so and offer to run it again, in place (state "check": the host keeps
        // the panel open, as for an answer)
        view.fail(tr('turnstile'), () => {
          if (!ctrl.signal.aborted) again = mount(container, opts)
        })
        return set('check')
      }
      view.fail(errorText({ ok: false, status: res?.status || 0, data }, 'ask', 'alt_site'))
      // the day's limit returned above with its card; any other 429 (too many a minute) is an error, not a limit
      set('error')
    }
  })()
  return {
    abort() {
      ctrl.abort()
      again?.abort()
    },
  }
}
/** FTAnswer.toChat(convo): the conversation of the Ask sheet becomes the /ask page's (sessionStorage, this tab), so
 *  "Open the full conversation" goes on from where it is. convo = [{role: 'user', content}, assistant messages as
 *  onDone gives them]. */
function toChat(convo) {
  saveChat((Array.isArray(convo) ? convo : []).filter((m) => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string'))
}
/** FTAnswer.css(): start loading the answer styles (the search page calls it when a chip is about to be used). */
window.FTAnswer = { mount, css: ensureCss, toChat }

// ---------------------------------------------------------------- boot

const panel = document.getElementById('ai-panel')
const sel = document.getElementById('sub-lang')
const chatRoot = document.getElementById('ai-chat')
// the companion's strips that are switched on for this browser (app.js has shown them under "preview")
const companion = [...document.querySelectorAll('[data-companion]')].filter((s) => !s.hidden)
if (panel || sel || chatRoot || companion.length) {
  const css = panel || chatRoot ? ensureCss() : null
  const data = watchData()
  const videoId =
    panel?.dataset.videoId || sel?.closest('[data-video-id]')?.dataset.videoId || data.id || /^\/v\/([A-Za-z0-9_-]{11})/.exec(location.pathname)?.[1]
  // the strip is drawn by app.css; the answer's styles load when a question is reached or asked (initCompanion)
  if (companion.length && videoId) initCompanion(companion, videoId, data)
  // the panel's box is already in place (app.css): its form goes in once it can paint styled, so nothing in it moves
  else if (panel && videoId) css.then(() => initPanel(panel, videoId))
  if (sel && videoId) initTranslate(sel, videoId, data)
  if (chatRoot) initChat(chatRoot)
}
