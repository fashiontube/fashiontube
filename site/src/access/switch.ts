// The agent access switch (AGENT_ACCESS in wrangler.jsonc), in a module of its own so the pages that offer the access
// (About, Terms, the AI-limit card's page data, llms.txt) can ask it without loading the access router.
// "1" = on; anything else (the default) = off: /mcp and /api/v1/* answer 404, /agents says the access is paused, and
// every page that offers it leaves it out.
export const accessOn = (env: { AGENT_ACCESS?: string }) => (env.AGENT_ACCESS ?? '0').trim() === '1'
