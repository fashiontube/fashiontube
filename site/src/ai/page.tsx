// GET /ask: "Ask FashionTube", the fashion answer engine (library + live web + the model's own knowledge), in the site
// layout. public/ai.js drives it (POST /api/agent, contract v5: blocks, Shorts, entity chips, Play all); the
// conversation stays in sessionStorage. ?q= prefills the composer and sends it once (the header's sparkle button links
// here). Without JavaScript the form just reloads /ask?q=. The suggested prompts show the range: a shop question (web),
// a how-to (steps), a comparison, what is hot.
import type { Lang } from '../i18n'
import { AI_CSS_HREF, type LayoutProps } from '../views/layout'
import type { C } from './types'

export type RenderPage = (c: C, props: Omit<LayoutProps, 'lang' | 'dir' | 't'>) => Promise<Response>

const S: Record<Lang, { title: string; lead: string; label: string; placeholder: string; send: string; reset: string; fine: string; noscript: string; suggest: string; prompts: string[] }> = {
  en: {
    title: 'Ask FashionTube',
    lead: "Ask anything about fashion and beauty: answers from the library of trusted channels and the live web, with videos to watch.",
    label: 'Message',
    placeholder: 'Ask about fashion…',
    send: 'Send',
    reset: 'New chat',
    fine: 'AI can be wrong. Every video it links is from the library.',
    noscript: 'The chat needs JavaScript.',
    suggest: 'Try',
    prompts: ["Where can I buy vintage Helmut Lang in Tokyo?", "How do I care for a cashmere sweater so it doesn’t pill?", "Compare Phoebe Philo's Céline with Hedi Slimane's Celine", "What is hot in fashion this week?"],
  },
  zh: {
    title: '问 FashionTube',
    lead: "关于时尚和美妆，什么都可以问：答案来自可信频道的片库和实时网络，还附上值得看的视频。",
    label: '消息',
    placeholder: '问点时尚的事…',
    send: '发送',
    reset: '新对话',
    fine: 'AI 可能出错。它给的每条视频都来自片库。',
    noscript: '对话需要 JavaScript。',
    suggest: '试试',
    prompts: ["东京哪里能买到古着 Helmut Lang？", "羊绒毛衣怎么保养才不起球？", "对比 Phoebe Philo 的 Céline 和 Hedi Slimane 的 Celine", "这周时尚圈有什么热点？"],
  },
  'zh-Hant': {
    title: '問 FashionTube',
    lead: "關於時尚與美妝，什麼都可以問：答案來自可信頻道的片庫與即時網路，並附上值得一看的影片。",
    label: '訊息',
    placeholder: '問點時尚的事…',
    send: '傳送',
    reset: '新對話',
    fine: 'AI 可能出錯。它提供的每部影片都來自片庫。',
    noscript: '對話功能需要 JavaScript。',
    suggest: '試試看',
    prompts: ["在東京哪裡買得到古著 Helmut Lang？", "喀什米爾毛衣怎麼保養才不會起毛球？", "比較 Phoebe Philo 的 Céline 與 Hedi Slimane 的 Celine", "這週時尚圈有什麼熱門話題？"],
  },
  ja: {
    title: 'FashionTubeに質問',
    lead: "ファッションとビューティーのことなら何でも聞いてください。信頼できるチャンネルのライブラリと最新のウェブ情報から答え、観るべき動画も紹介します。",
    label: 'メッセージ',
    placeholder: 'ファッションについて質問…',
    send: '送信',
    reset: '新しいチャット',
    fine: 'AIは間違えることがあります。紹介する動画はすべてライブラリ内のものです。',
    noscript: 'チャットを使うにはJavaScriptが必要です。',
    suggest: '質問の例',
    prompts: ["東京でヴィンテージのHelmut Langが買える店は？", "カシミヤのセーターを毛玉にしないお手入れは？", "Phoebe PhiloのCélineとHedi SlimaneのCelineを比べて", "今週のファッションの話題は？"],
  },
  ko: {
    title: 'FashionTube에 묻기',
    lead: "패션과 뷰티라면 무엇이든 물어보세요. 믿을 수 있는 채널의 라이브러리와 실시간 웹 정보로 답하고 볼 만한 동영상도 함께 골라 드려요.",
    label: '메시지',
    placeholder: '패션에 대해 물어보세요…',
    send: '보내기',
    reset: '새 채팅',
    fine: 'AI는 틀릴 수 있어요. 소개하는 동영상은 모두 라이브러리에 있는 영상이에요.',
    noscript: '채팅을 이용하려면 JavaScript가 필요해요.',
    suggest: '이렇게 물어보세요',
    prompts: ["도쿄에서 빈티지 Helmut Lang은 어디서 살 수 있어?", "캐시미어 니트 보풀 안 생기게 관리하는 법은?", "Phoebe Philo의 Céline과 Hedi Slimane의 Celine 비교해 줘", "이번 주 패션계 화제는 뭐야?"],
  },
  es: {
    title: 'Pregunta a FashionTube',
    lead: "Pregunta lo que quieras sobre moda y belleza: respuestas desde la biblioteca de canales de confianza y la web en vivo, con videos para ver.",
    label: 'Mensaje',
    placeholder: 'Pregunta sobre moda…',
    send: 'Enviar',
    reset: 'Nuevo chat',
    fine: 'La IA puede equivocarse. Todos los videos que enlaza son de la biblioteca.',
    noscript: 'El chat necesita JavaScript.',
    suggest: 'Prueba con',
    prompts: ["¿Dónde comprar Helmut Lang vintage en Tokio?", "¿Cómo cuido un suéter de cachemira para que no haga bolitas?", "Compara la Céline de Phoebe Philo con la Celine de Hedi Slimane", "¿Qué es tendencia en moda esta semana?"],
  },
  pt: {
    title: 'Pergunte ao FashionTube',
    lead: "Pergunte o que quiser sobre moda e beleza: respostas do acervo de canais confiáveis e da web em tempo real, com vídeos para assistir.",
    label: 'Mensagem',
    placeholder: 'Pergunte sobre moda…',
    send: 'Enviar',
    reset: 'Nova conversa',
    fine: 'A IA pode errar. Todos os vídeos que ela indica são do acervo.',
    noscript: 'O chat precisa de JavaScript.',
    suggest: 'Experimente',
    prompts: ["Onde comprar Helmut Lang vintage em Tóquio?", "Como cuidar de um suéter de cashmere para não fazer bolinhas?", "Compare a Céline de Phoebe Philo com a Celine de Hedi Slimane", "O que está em alta na moda esta semana?"],
  },
  de: {
    title: 'FashionTube fragen',
    lead: "Frag alles zu Mode und Beauty: Antworten aus der Mediathek vertrauenswürdiger Kanäle und dem aktuellen Web, mit Videos zum Anschauen.",
    label: 'Nachricht',
    placeholder: 'Frag etwas über Mode…',
    send: 'Senden',
    reset: 'Neuer Chat',
    fine: 'KI kann sich irren. Jedes verlinkte Video stammt aus der Mediathek.',
    noscript: 'Der Chat braucht JavaScript.',
    suggest: 'Probier mal',
    prompts: ["Wo kaufe ich Vintage-Helmut-Lang in Tokio?", "Wie pflege ich einen Kaschmirpullover, damit er nicht pillt?", "Vergleiche Phoebe Philos Céline mit Hedi Slimanes Celine", "Was ist diese Woche in der Mode angesagt?"],
  },
  fr: {
    title: 'Demander à FashionTube',
    lead: "Posez toutes vos questions de mode et de beauté : des réponses tirées du catalogue de chaînes de confiance et du web en direct, avec des vidéos à voir.",
    label: 'Message',
    placeholder: 'Une question sur la mode…',
    send: 'Envoyer',
    reset: 'Nouvelle conversation',
    fine: 'L’IA peut se tromper. Chaque vidéo proposée vient du catalogue.',
    noscript: 'La conversation nécessite JavaScript.',
    suggest: 'Essayez',
    prompts: ["Où acheter du Helmut Lang vintage à Tokyo ?", "Comment entretenir un pull en cachemire pour qu’il ne bouloche pas ?", "Comparez le Céline de Phoebe Philo et le Celine de Hedi Slimane", "Qu’est-ce qui fait l’actualité de la mode cette semaine ?"],
  },
  it: {
    title: 'Chiedi a FashionTube',
    lead: "Chiedi qualsiasi cosa su moda e bellezza: risposte dal catalogo di canali affidabili e dal web in tempo reale, con video da guardare.",
    label: 'Messaggio',
    placeholder: 'Chiedi qualcosa sulla moda…',
    send: 'Invia',
    reset: 'Nuova chat',
    fine: 'L’IA può sbagliare. Ogni video che propone viene dal catalogo.',
    noscript: 'La chat richiede JavaScript.',
    suggest: 'Prova con',
    prompts: ["Dove comprare Helmut Lang vintage a Tokyo?", "Come curare un maglione di cashmere perché non faccia pallini?", "Confronta la Céline di Phoebe Philo con la Celine di Hedi Slimane", "Di cosa si parla nella moda questa settimana?"],
  },
  ar: {
    title: 'اسأل FashionTube',
    lead: "اسأل عن أي شيء في الموضة والجمال: إجابات من مكتبة القنوات الموثوقة والويب المباشر، مع فيديوهات تستحق المشاهدة.",
    label: 'رسالة',
    placeholder: 'اسأل عن الموضة…',
    send: 'إرسال',
    reset: 'محادثة جديدة',
    fine: 'قد يخطئ الذكاء الاصطناعي. كل فيديو يقترحه موجود في المكتبة.',
    noscript: 'تحتاج المحادثة إلى JavaScript.',
    suggest: 'جرّب',
    prompts: ["أين أشتري قطع Helmut Lang القديمة في طوكيو؟", "كيف أعتني بسترة الكشمير حتى لا تتكوّر أليافها؟", "قارن بين Céline أيام Phoebe Philo وCeline أيام Hedi Slimane", "ما أبرز مواضيع الموضة هذا الأسبوع؟"],
  },
}
export const askStrings = (lang: Lang) => S[lang] ?? S.en

const SendIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 19V5" />
    <path d="m5 12 7-7 7 7" />
  </svg>
)

export function askPage(c: C, render: RenderPage) {
  const s = askStrings(c.get('lang'))
  const q = (c.req.query('q') ?? '').slice(0, 500)
  return render(c, {
    page: 'ask',
    title: s.title,
    // the title names FashionTube already (in every language): no " · FashionTube" after it
    docTitle: s.title,
    description: s.lead,
    scripts: ['/ai.js'],
    head: <link rel="stylesheet" href={AI_CSS_HREF} data-ai-css="" />,
    children: (
      <section class="ai-chat" id="ai-chat" aria-labelledby="ai-chat-title">
        <header class="ai-chat__head">
          <h1 class="ai-chat__title" id="ai-chat-title">
            {s.title}
          </h1>
          <button class="ai-chat__reset" type="button" data-chat-reset hidden>
            {s.reset}
          </button>
        </header>
        <div class="ai-chat__intro" id="chat-intro">
          <p class="ai-chat__lead">{s.lead}</p>
          <div class="ai-chat__suggest" role="group" aria-label={s.suggest}>
            {s.prompts.map((p) => (
              <button class="ai-chip" type="button" data-prompt={p}>
                {p}
              </button>
            ))}
          </div>
        </div>
        <ol class="ai-chat__log" id="chat-log" aria-live="polite" aria-relevant="additions"></ol>
        <form class="ai-composer" id="chat-form" method="get" action="/ask">
          <span class="ai-ring" aria-hidden="true"></span>
          <label class="visually-hidden" for="chat-input">
            {s.label}
          </label>
          <span class="ai-composer__field">
            <textarea id="chat-input" class="ai-composer__input" name="q" rows={1} maxlength={500} placeholder={s.placeholder} autocomplete="off" enterkeyhint="send" required>
              {q}
            </textarea>
            <span class="ask-hint" aria-hidden="true"></span>
            <kbd class="ai-composer__tab" aria-hidden="true">
              Tab
            </kbd>
          </span>
          <button class="ai-composer__send ask-btn" type="submit" aria-label={s.send} title={s.send}>
            <span class="ask-btn__sheen" aria-hidden="true"></span>
            <SendIcon />
          </button>
        </form>
        <p class="ai-chat__fine">{s.fine}</p>
        <noscript>
          <p class="ai-note">{s.noscript}</p>
        </noscript>
      </section>
    ),
  })
}
