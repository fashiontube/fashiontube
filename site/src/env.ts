import type { Account } from './account/session'
import type { Lang, T } from './i18n'

export type Bindings = {
  DB: D1Database
  SUBS: R2Bucket
  RL: KVNamespace
  ASSETS: Fetcher
  TURNSTILE_SITE_KEY?: string
  TURNSTILE_SECRET?: string // secret; unset locally => verification skipped
  BEHAVIOR_LOG?: string // on (default) | off: kill switch for POST /api/b (anonymous behavior aggregates)
  // per-visitor limits on what misses the edge cache (src/lib/rate.ts): the Workers Rate Limiting binding and its vars
  RATE?: import('./lib/rate').RateBinding
  RATE_SEARCH_PER_MIN?: string // new searches per visitor per minute (default 60); "0" = not limited
  RATE_HEAVY_PER_MIN?: string // /api/foryou, POST /api/lab, entity pages with parameters (default 60)
  RATE_PAGES_PER_MIN?: string // everything else that misses the edge cache (default 180)
  RATE_BEACON_PER_MIN?: string // POST /api/b beacons per visitor per minute (default 30; over it dropped with 204)
  RATE_SEARCH_SITE_PER_MIN?: string // new searches a minute for everyone together, counted exactly in USERS (default 90); "0" = no ceiling
  CANONICAL_HOST?: string // the site's one host (fashiontube.org): GET/HEAD on any other host answer 301 there (lib/https.ts); "" = off
  DB_READ_REPLICAS?: string // "1": requests read D1 through a session, so a read replica can answer (ai/worker.ts). Needs read replication enabled on the database
  SITEMAP_ENABLED?: string // "0" = the cron builds no sitemap (lib/sitemap.ts); anything else = on (default). Files already built are still served
  NAME_INDEX_ENABLED?: string // "0" = the cron computes no name index pages (lib/name-index.ts); anything else = on (default). Values already stored are still served
  PLAYER_POSTER?: string // "0" = the watch page loads YouTube's player at once, as before 11-27; anything else = on (default): our poster and play button, the player made on the press (views/pages.tsx WatchPage, public/watch.js)
  // the AI's entrances (ai/entry.ts): "1" on (default), "preview" = only in a browser that opened a page with ?ai_preview=1, "0" off
  AI_COMPANION?: string // the watch page's ready questions about the video (the strip that replaces "Ask about this video")
  AI_FLOAT?: string // the round Ask button on every page, with questions about where the visitor is
  AI_FLOAT_RING?: string // the living ring around that button and the question that slides out of it (public/ask-ring.js); "0" = the plain button
  // agent access (src/access/): the MCP server at /mcp, the JSON API at /api/v1 and the /agents page
  AGENT_ACCESS?: string // "1" = on; anything else (default "0") = those routes answer 404
  AGENT_LIMIT_IP_DAY?: string // tool calls per IP per ET day (default 300)
  AGENT_LIMIT_IP_MINUTE?: string // tool calls per IP per minute (default 30)
  AGENT_LIMIT_GLOBAL_DAY?: string // tool calls per ET day, everyone together (default 50000)
  // accounts (src/account/): their own database and the sign-in mail
  ACCOUNTS_OPEN?: string // "1" = sign-in is open to visitors: the account button and /account exist. Anything else = hidden (404), whatever is bound
  USERS?: D1Database // users, sessions, synced lists (migrations-users/); missing = accounts off (the routes answer 503)
  MAIL?: SendEmail // Cloudflare Email Service send binding (wrangler.jsonc send_email); missing = no mail is sent
  MAIL_FROM?: string // sender of the sign-in mail (default login@fashiontube.org)
  AUTH_MAIL_DAILY_MAX?: string // sign-in mails a day for the whole site (default 2000; account/auth.ts LIMITS.mailsPerDay)
  AUTH_SECRET?: string // secret: keys the HMAC of sign-in codes (kept in the accounts database, auth_codes) (unset = a fixed dev key)
}

export type Variables = {
  lang: Lang
  dir: 'ltr' | 'rtl'
  t: T
  account: Account | null | undefined // the signed-in person, read once per request (account/session.ts currentAccount)
}

export type AppEnv = { Bindings: Bindings; Variables: Variables }
