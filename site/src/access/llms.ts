// /llms.txt while agent access is off (AGENT_ACCESS, ./switch.ts). The file is public/llms.txt, served through the Worker
// (wrangler.jsonc assets.run_worker_first) so it can follow the switch: on, it is sent as it is; off, what offers the
// access is left out (the paragraph for agents, the sections "For AI agents" and "JSON API", the words that name the
// access or its tools in a line) and one line says the access is paused. The file itself is never edited for the switch,
// so turning it back on restores it whole. Tests: access.test.mjs ("llms.txt").

/** The line that takes the place of the paragraph for agents while the access is off. */
export const LLMS_PAUSED = 'Access for AI agents (the MCP server and the JSON API) is paused while YouTube reviews it.'

/** Sections left out while the access is off: from the heading to the next heading of the same level. */
const AGENT_SECTIONS = new Set(['## For AI agents', '## JSON API'])
/** The paragraph for agents starts with these words; the paused line takes its place. */
const AGENT_PARAGRAPH = 'AI agents can use it directly'
/** Words in other lines that name the access or its tools, and what they read without them. */
const AGENT_WORDS: [string, string][] = [
  [', search and agent access stay free', ' and search stay free'],
  ['; the tools call a category a tier', ''],
]

/** The text of llms.txt while agent access is off (`text` = the file). */
export function llmsWithoutAgents(text: string): string {
  const out: string[] = []
  let skipping = false
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) skipping = AGENT_SECTIONS.has(line.trim())
    if (skipping) continue
    if (line.startsWith(AGENT_PARAGRAPH)) {
      out.push(LLMS_PAUSED)
      continue
    }
    out.push(AGENT_WORDS.reduce((s, [from, to]) => s.split(from).join(to), line))
  }
  // a left-out section leaves its blank line behind: one blank line between blocks, as in the file
  return out.join('\n').replace(/\n{3,}/g, '\n\n')
}
