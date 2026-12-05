// GET /agents: how to connect an AI agent to FashionTube (English only; not in the site navigation). Client steps were
// checked 2026-11-21 against each client's own documentation:
//   Claude (web, desktop)  support.claude.com/en/articles/11175166 "Getting started with custom connectors using remote
//                          MCP" (the connection is made from Anthropic's servers in every Claude app)
//   Claude Code            code.claude.com/docs/en/mcp ("claude mcp add --transport http <name> <url>", --scope)
//   ChatGPT                developers.openai.com/api/docs/guides/developer-mode ("Add custom MCP server", web only)
//   Cursor                 cursor.com/docs/context/mcp (~/.cursor/mcp.json, "url")
//   Codex                  learn.chatgpt.com/docs/extend/mcp (~/.codex/config.toml, [mcp_servers.<name>] url)
//   VS Code                code.visualstudio.com/docs/copilot/customization/mcp-servers ("MCP: Add Server", HTTP)
//   Claude API             platform.claude.com/docs/en/agents-and-tools/mcp-connector (mcp_servers + mcp_toolset)
//   OpenAI API             developers.openai.com/api/docs/guides/tools-connectors-mcp (tools: type "mcp")
// What the page says about the tools and the limits must stay true of ./defs.ts, ./limits.ts and ./shape.ts.
import { raw } from 'hono/html'
import { REPO_URL } from '../lib/contact'
import { PageHead } from '../views/components'
import { MAX_RESULTS, TOOLS } from './defs'
import { openapi } from './openapi'
import { EXCERPT_LIST, EXCERPT_MAX, SITE } from './shape'

export const MCP_URL = `${SITE}/mcp`

const CSS = `
.agents .prose { max-width: 760px; }
.agents .agents__paused { padding: 12px 14px; border-radius: var(--radius-s); background: var(--bg-2); color: var(--text); }
.agents h2 { margin: 36px 0 12px; font-size: 20px; }
.agents h3 { margin: 22px 0 8px; font-size: 16px; }
.agents ol, .agents ul { margin: 0 0 14px 22px; color: var(--text-2); line-height: 1.6; }
.agents li { margin-bottom: 4px; }
.agents pre { margin: 8px 0 16px; padding: 12px 14px; overflow-x: auto; border-radius: var(--radius-s); background: var(--bg-2); font: 13px/1.5 var(--font-mono); color: var(--text); }
.agents code { font-family: var(--font-mono); font-size: 0.92em; }
.agents p code, .agents li code { padding: 1px 5px; border-radius: 5px; background: var(--fill); }
.agents .endpoint { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-height: 28px; font-size: 17px; font-weight: 600; }
.agents table { width: 100%; border-collapse: collapse; margin: 8px 0 16px; font-size: 14px; }
.agents th, .agents td { padding: 8px 10px 8px 0; border-bottom: 1px solid var(--separator); text-align: left; vertical-align: top; color: var(--text-2); }
.agents th { color: var(--text); font-weight: 600; }
.agents td:first-child { white-space: nowrap; }
/* copy buttons (public/agents.js): solid, small, at a code block's top right. The code starts under the button, so a
   long first line never runs beneath it. The states share one grid cell, so "Copy" and "Copied" take the same width;
   on touch screens the hit area reaches 44 px. */
.agents .codeblock { position: relative; margin: 8px 0 16px; }
.agents .codeblock pre { margin: 0; }
.agents .codeblock.has-copy pre { padding-top: 40px; }
.agents .copy-btn { position: relative; min-height: 28px; height: 28px; padding: 0 10px; font-size: 13px; color: var(--text-2); }
.agents .codeblock .copy-btn { position: absolute; top: 6px; inset-inline-end: 6px; }
.agents .copy-btn svg { width: 15px; height: 15px; flex: none; }
.agents .copy-btn__text { display: grid; justify-items: center; }
.agents .copy-btn__text > span { grid-area: 1 / 1; display: inline-flex; align-items: center; gap: 5px; }
.agents .copy-btn__text > .copy-btn__hint { display: none; }
.agents .copy-btn[data-state="hint"] .copy-btn__text > .copy-btn__hint { display: inline-flex; }
.agents .copy-btn__done,
.agents .copy-btn[data-state="done"] .copy-btn__idle,
.agents .copy-btn[data-state="hint"] .copy-btn__idle,
.agents .copy-btn[data-state="hint"] .copy-btn__done { visibility: hidden; }
.agents .copy-btn[data-state="done"] .copy-btn__done { visibility: visible; }
@media (pointer: coarse) {
  .agents .copy-btn::after { content: ""; position: absolute; inset: -8px -6px; }
}
/* where scripts run, the room is kept before the buttons arrive, so nothing below moves (an empty box the size of the
   address's button wraps the way the button will) */
@media (scripting: enabled) {
  .agents .codeblock pre { padding-top: 40px; }
  .agents .endpoint::after { content: ""; width: 84px; height: 28px; }
  .agents .endpoint.has-copy::after { content: none; }
}
`

export const AgentsHead = () => <style>{raw(CSS)}</style>

/** A block a person pastes somewhere. data-copy marks it for the copy button that /agents.js adds (with JavaScript
 *  only, so there is never a button that does nothing); every code block and the address carry it. */
const Code = ({ children }: { children: string }) => (
  <div class="codeblock" data-copy="">
    {/* tabindex: a long line scrolls sideways, and the keyboard can scroll only what it can focus */}
    <pre tabindex={0}>
      <code>{children}</code>
    </pre>
  </div>
)

type Limits = { ipDay: number; ipMinute: number; globalDay: number }

const cursorJson = JSON.stringify({ mcpServers: { fashiontube: { url: MCP_URL } } }, null, 2)
const codexToml = `[mcp_servers.fashiontube]\nurl = "${MCP_URL}"`
const claudeApiJson = [
  `"mcp_servers": [{ "type": "url", "url": "${MCP_URL}", "name": "fashiontube" }],`,
  `"tools": [{ "type": "mcp_toolset", "mcp_server_name": "fashiontube" }]`,
].join('\n')
const openaiApiJson = `"tools": [{ "type": "mcp", "server_label": "fashiontube", "server_url": "${MCP_URL}", "require_approval": "never" }]`

/** tool name → its GET path, read from the OpenAPI description (./openapi.ts), so the table cannot drift from it. */
function httpPaths(limits: Limits): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [path, item] of Object.entries(openapi(limits).paths)) out[item.get.summary.replace(/ /g, '_')] = `/api/v1${path}`
  return out
}

/** paused: AGENT_ACCESS is off (./switch.ts): the page says so first, in one sentence; the rest describes the access as
 *  it is when on, unchanged, so turning the switch back on restores the page whole. */
export const AgentsPage = ({ limits, paused = false }: { limits: Limits; paused?: boolean }) => {
  const paths = httpPaths(limits)
  return (
    <div class="agents">
      <PageHead title="Connect your AI agent to FashionTube" kicker="For AI agents" />
      <div class="prose">
        {paused && (
          <p class="agents__paused" role="note">
            <strong>Paused:</strong> agent access is switched off while YouTube reviews it, so the MCP server and the JSON API described below do not answer for now.
          </p>
        )}
        <p>
          FashionTube is a fashion video database for everyone who loves, studies or works in fashion: more than 1.2 million videos from 3,874 YouTube channels
          chosen by a written standard. Runway shows, reviews and criticism, interviews, documentaries, history, craft and tutorials, beauty. Videos are labeled
          with their format and the names in them (houses, designers, people and their roles, seasons, events, items, materials, techniques, styles), and new uploads
          are added every day.
        </p>
        <p>
          Plug it into Claude, ChatGPT, Cursor or an agent of your own, and that agent has a fashion expert to consult: it can search the videos, look up a house, a
          designer or a season, see what is new and put together a watch list on a topic. Your agent's own model does the thinking; FashionTube gives it the videos,
          the names and the links. It is free, read-only and needs no key or account.
        </p>
        {REPO_URL && (
          <p>
            The channel list, the standard that chose the channels, the labeling rules and the code are open: <a href={REPO_URL}>{REPO_URL.replace('https://', '')}</a>.
          </p>
        )}
        <p class="endpoint" data-copy="">
          <code>{MCP_URL}</code>
        </p>
        <p>
          An MCP server over Streamable HTTP (protocol 2026-07-28, and 2025-03-26 to 2025-11-25 for older clients), no sign-in. The same {TOOLS.length} tools are
          a JSON API under <code>/api/v1</code>, described in <a href="/api/v1/openapi.json">/api/v1/openapi.json</a>.
        </p>

        <h2>Connect</h2>

        <h3>Claude (claude.ai and the desktop app)</h3>
        <ol>
          <li>
            Open <strong>Customize › Connectors</strong>, click <strong>+ Add</strong>, then <strong>Add custom connector</strong>.
          </li>
          <li>
            Name it FashionTube, enter <code>{MCP_URL}</code> as the server URL and click <strong>Continue</strong>.
          </li>
          <li>
            Check the authentication settings Claude detected: <strong>Authentication</strong> should be <strong>No sign in</strong>. Click{' '}
            <strong>Continue</strong>, then <strong>Add</strong>.
          </li>
          <li>
            In a chat, click <strong>+</strong> › <strong>Connectors</strong> and switch FashionTube on.
          </li>
        </ol>
        <p>
          On Team and Enterprise plans an owner adds it once under <strong>Organization settings › Connectors › Add › Custom › Web</strong>; members then click{' '}
          <strong>Connect</strong> on it in Customize › Connectors. The Free plan allows one custom connector.
        </p>

        <h3>Claude Code</h3>
        <Code>{`claude mcp add --transport http fashiontube ${MCP_URL}`}</Code>
        <p>
          That adds it to the current project. For every project, put <code>--scope user</code> before the URL; <code>--scope project</code> shares it through the
          project's <code>.mcp.json</code>. <code>claude mcp list</code> shows whether it connected.
        </p>

        <h3>ChatGPT (web)</h3>
        <ol>
          <li>
            Open <a href="https://chatgpt.com/plugins">chatgpt.com/plugins</a>, select the plus button, then <strong>Add custom MCP server</strong>.
          </li>
          <li>
            Name it FashionTube and, under <strong>Connection</strong>, enter <code>{MCP_URL}</code> as the server URL.
          </li>
          <li>
            For authentication choose <strong>No authentication</strong>.
          </li>
          <li>
            Review the risk warning, select <strong>I understand and want to continue</strong>, then <strong>Create as a plugin</strong>.
          </li>
          <li>
            Find the resulting plugin in your personal plugins or the workspace where you created it, and install it before using it in a conversation.
          </li>
          <li>
            In the prompt box, type <code>@</code> and select FashionTube.
          </li>
        </ol>
        <p>This works in ChatGPT on the web only, and your plan or workspace has to allow custom MCP servers.</p>

        <h3>Cursor</h3>
        <p>
          Add this to <code>~/.cursor/mcp.json</code> (every project) or <code>.cursor/mcp.json</code> (one project):
        </p>
        <Code>{cursorJson}</Code>

        <h3>Codex</h3>
        <p>
          Add this to <code>~/.codex/config.toml</code>. The Codex CLI, the IDE extension and the ChatGPT desktop app read the same file;{' '}
          <code>codex mcp list</code> shows the server.
        </p>
        <Code>{codexToml}</Code>

        <h3>VS Code</h3>
        <p>
          Run <strong>MCP: Add Server</strong> from the Command Palette, choose <strong>HTTP (HTTP or Server-Sent Events)</strong> and enter{' '}
          <code>{MCP_URL}</code>.
        </p>

        <h3>An agent you build</h3>
        <p>
          With the Claude API, send the header <code>anthropic-beta: mcp-client-2025-11-20</code> and add this to a Messages request:
        </p>
        <Code>{claudeApiJson}</Code>
        <p>With the OpenAI Responses API, add this to the request:</p>
        <Code>{openaiApiJson}</Code>
        <p>
          Any other MCP client: use the URL above with the Streamable HTTP transport and no authentication. The server is stateless: no session, no event stream.
        </p>

        <h3>Plain HTTP</h3>
        <Code>
          {[
            `curl '${SITE}/api/v1/search?q=margiela+tabi&limit=5'`,
            `curl '${SITE}/api/v1/names/raf-simons'`,
            `curl '${SITE}/api/v1/new?shelf=runway&days=7'`,
          ].join('\n')}
        </Code>
        <p>
          Every endpoint, parameter and field is in <a href="/api/v1/openapi.json">the OpenAPI description</a>.
        </p>

        <h2>Tools</h2>
        <table>
          <thead>
            <tr>
              <th>Tool</th>
              <th>What it does</th>
            </tr>
          </thead>
          <tbody>
            {TOOLS.map((t) => (
              <tr>
                <td>
                  <code>{t.name}</code>
                </td>
                <td>
                  {t.description}
                  {paths[t.name] && (
                    <>
                      {' '}
                      Over HTTP: <code>GET {paths[t.name]}</code>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <h2>What comes back</h2>
        <ul>
          <li>Every video carries its FashionTube link and its YouTube link; agents are asked to cite the FashionTube one.</li>
          <li>
            Title, channel, date, duration, format, tier, the names in the video and a short excerpt of the description (at most {EXCERPT_MAX} characters,{' '}
            {EXCERPT_LIST} in lists). A description is never returned whole.
          </li>
          <li>No view, like or subscriber counts, and nothing is ranked by them: order comes from relevance, channel vetting and recency.</li>
          <li>
            A list holds at most {MAX_RESULTS} videos or channels. FashionTube holds chosen channels, not all of YouTube: an empty result means it has nothing on
            the subject, not that nothing exists.
          </li>
          <li>The tools only read; they change nothing.</li>
        </ul>

        <h2>Limits</h2>
        <ul>
          <li>
            {limits.ipMinute} tool calls per minute and {limits.ipDay.toLocaleString('en')} per day from one IP address; {limits.globalDay.toLocaleString('en')} per day
            for everyone together. Days end at midnight New York time. Only tool calls count: connecting and listing the tools do not.
          </li>
          <li>
            A call is counted under the address it comes from. Claude (on the web and in its apps) and ChatGPT call from their own servers, as do the two APIs
            above, so people using them share the limit of those addresses. Tools that run on your machine, such as Claude Code, Cursor, Codex, VS Code or curl,
            are counted under your own address.
          </li>
          <li>
            Over a limit the answer is HTTP 429 with a <code>Retry-After</code> header and a message saying when to try again.
          </li>
          <li>
            Results are cached, from 10 minutes for a search to 6 hours for a video or a name, so a new upload can take a while to show.
          </li>
          <li>
            The tools are for looking things up. The <a href="/terms">terms</a> do not allow using them to copy the database in bulk.
          </li>
        </ul>

        <h2>Privacy</h2>
        <p>
          No account, no cookie. Your IP address is used only for the rate limits, and those counters are deleted within 48 hours. FashionTube counts calls per
          tool per day, and keeps the words of searches and names that found little for 60 days, with nothing about who asked, to learn what is missing. See the{' '}
          <a href="/privacy">privacy policy</a> and <a href="/terms">terms</a>; videos play under YouTube's terms.
        </p>
      </div>
    </div>
  )
}
