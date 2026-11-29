// GET /api/v1/openapi.json: the HTTP mirror of the MCP tools, for agents that speak plain HTTP. Built from the tool
// definitions (defs.ts) so the two never drift.
import { BANDS_IN, FORMATS, MAX_RESULTS, SHELVES, TOOLS } from './defs'
import { SITE } from './shape'

const desc = (name: string) => TOOLS.find((t) => t.name === name)?.description ?? ''
type P = { name: string; in: 'query' | 'path'; required?: boolean; description: string; schema: Record<string, unknown> }
const str = (name: string, description: string, o: { required?: boolean; enum?: string[]; inPath?: boolean } = {}): P => ({
  name,
  in: o.inPath ? 'path' : 'query',
  ...(o.required || o.inPath ? { required: true } : {}),
  description,
  schema: { type: 'string', ...(o.enum ? { enum: o.enum } : {}) },
})
const int = (name: string, description: string, min: number, max: number, def: number): P => ({ name, in: 'query', description, schema: { type: 'integer', minimum: min, maximum: max, default: def } })
const limit = (def: number, max = MAX_RESULTS) => int('limit', `How many (1–${max}).`, 1, max, def)
const tier = str('tier', 'Tier letter(s) A–Z, comma-separated (see /api/v1/guide).')

const ok = (schema: string, extra: Record<string, unknown> = {}) => ({
  '200': { description: 'OK', content: { 'application/json': { schema: { $ref: `#/components/schemas/${schema}` } } } },
  '400': { $ref: '#/components/responses/BadRequest' },
  '429': { $ref: '#/components/responses/Limit' },
  '503': { $ref: '#/components/responses/Busy' },
  ...extra,
})
const notFound = { '404': { description: 'Not in the library (the body says so and may list other matches).', content: { 'application/json': { schema: { type: 'object' } } } } }
const op = (id: string, tool: string, parameters: P[], responses: Record<string, unknown>) => ({ get: { operationId: id, summary: tool.replace(/_/g, ' '), description: desc(tool), parameters, responses } })

export function openapi(limits: { ipDay: number; ipMinute: number; globalDay: number }) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'FashionTube API',
      version: '1.0.0',
      description: `Read-only access to FashionTube, a fashion video database: more than 1.2 million fashion and beauty videos from 3,874 YouTube channels chosen by a written standard, labeled by format and by the names in them, updated daily. Free, no key. The same tools are served over MCP at ${SITE}/mcp. Limits: ${limits.ipMinute} calls per minute and ${limits.ipDay} per day per IP, ${limits.globalDay} per day in all; over a limit the answer is 429 with Retry-After. Results never carry YouTube view or like counts; every video has its FashionTube link (url) and its YouTube link (youtube). Cite the url.`,
    },
    servers: [{ url: `${SITE}/api/v1` }],
    paths: {
      '/search': op(
        'searchVideos',
        'search_videos',
        [
          str('q', "What to find, in the user's words, any language.", { required: true }),
          tier,
          str('format', 'Only this kind of video.', { enum: FORMATS }),
          str('channel', 'Only this channel: @handle, channel id or name.'),
          str('since', 'Published on or after: YYYY-MM-DD, or 7d, 4w, 6m, 1y.'),
          str('until', 'Published on or before: YYYY-MM-DD.'),
          str('kind', 'long (default), short or any.', { enum: ['long', 'short', 'any'] }),
          limit(10),
        ],
        ok('SearchResult'),
      ),
      '/videos/{id}': op('getVideo', 'get_video', [str('id', '11-character video id.', { inPath: true })], ok('VideoDetail', notFound)),
      '/names/{name}': op('getName', 'get_name', [str('name', 'A name as written or a FashionTube slug (raf-simons).', { inPath: true }), limit(8, 12)], ok('Name', notFound)),
      '/channels/{channel}': op('getChannel', 'get_channel', [str('channel', '@handle, channel id or name.', { inPath: true }), limit(6, 12)], ok('ChannelDetail', notFound)),
      '/channels': op('listChannels', 'list_channels', [str('tier', 'One tier letter A–Z.'), str('q', "Words in the channel's name or handle."), str('band', 'featured, included or candidate.', { enum: BANDS_IN }), limit(12)], ok('ChannelList')),
      '/new': op(
        'whatsNew',
        'whats_new',
        [int('days', 'How far back.', 1, 30, 7), str('tier', 'One tier letter A–Z.'), str('shelf', 'A home-page shelf.', { enum: SHELVES }), str('name', 'A house, designer, person, season …'), str('kind', 'long (default) or short.', { enum: ['long', 'short'] }), limit(10)],
        ok('NewResult', notFound),
      ),
      '/path': op('learningPath', 'learning_path', [str('topic', 'What to learn.', { required: true })], ok('Path')),
      '/guide': op('libraryGuide', 'library_guide', [], ok('Guide')),
    },
    components: {
      schemas: {
        Video: {
          type: 'object',
          required: ['id', 'title', 'url', 'youtube'],
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            url: { type: 'string', description: 'FashionTube page: cite this.' },
            youtube: { type: 'string' },
            channel: { type: 'string' },
            handle: { type: 'string' },
            published: { type: 'string', description: 'YYYY-MM-DD' },
            duration: { type: 'string', description: 'm:ss or h:mm:ss' },
            short: { type: 'boolean' },
            live: { type: 'string', enum: ['live', 'upcoming'] },
            format: { type: 'string', enum: FORMATS },
            tier: { type: 'string', description: 'Letter and name, e.g. "P (Runway)"' },
            labels: { type: 'string', description: 'The names in the video (houses, designers, people, season …)' },
            excerpt: { type: 'string', maxLength: 300, description: 'Start of the cleaned description' },
            why: { type: 'string', description: 'Why it matched the search' },
            stage: { type: 'string', description: 'learning_path only' },
          },
        },
        NameRef: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string' }, slug: { type: 'string' }, videos: { type: 'integer' }, url: { type: 'string' }, shared: { type: 'integer' } } },
        Channel: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            handle: { type: 'string' },
            id: { type: 'string' },
            url: { type: 'string' },
            youtube: { type: 'string' },
            tier: { type: 'string' },
            band: { type: 'string', enum: BANDS_IN },
            score: { type: 'integer', description: 'Vetting score 45–100 (the library’s own standard)' },
            kind: { type: 'string' },
            language: { type: 'string' },
            region: { type: 'string' },
            videos: { type: 'integer', description: 'Long videos in the library' },
            why: { type: 'string', description: 'Why it is in the library' },
          },
        },
        SearchResult: { type: 'object', properties: { query: { type: 'string' }, search: { type: 'string' }, results: { type: 'array', maxItems: MAX_RESULTS, items: { $ref: '#/components/schemas/Video' } }, note: { type: 'string' } } },
        VideoDetail: {
          allOf: [
            { $ref: '#/components/schemas/Video' },
            {
              type: 'object',
              properties: {
                categories: { type: 'array', items: { type: 'string' } },
                names: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string' }, role: { type: 'string' }, slug: { type: 'string' } } } },
                channel_page: { type: 'string' },
                related: { type: 'array', items: { $ref: '#/components/schemas/Video' } },
              },
            },
          ],
        },
        Name: {
          allOf: [
            { $ref: '#/components/schemas/NameRef' },
            {
              type: 'object',
              properties: {
                also_tagged_as: { type: 'array', items: { type: 'string' } },
                formats: { type: 'array', items: { type: 'object', properties: { format: { type: 'string' }, videos: { type: 'integer' } } } },
                related: { type: 'array', items: { $ref: '#/components/schemas/NameRef' } },
                top: { type: 'array', items: { $ref: '#/components/schemas/Video' } },
                newest: { type: 'array', items: { $ref: '#/components/schemas/Video' } },
                other_matches: { type: 'array', items: { $ref: '#/components/schemas/NameRef' } },
              },
            },
          ],
        },
        ChannelDetail: { allOf: [{ $ref: '#/components/schemas/Channel' }, { type: 'object', properties: { recent: { type: 'array', items: { $ref: '#/components/schemas/Video' } } } }] },
        ChannelList: { type: 'object', properties: { total: { type: 'integer' }, channels: { type: 'array', items: { $ref: '#/components/schemas/Channel' } } } },
        NewResult: { type: 'object', properties: { by: { type: 'string' }, days: { type: 'integer' }, results: { type: 'array', items: { $ref: '#/components/schemas/Video' } }, note: { type: 'string' } } },
        Path: { type: 'object', properties: { topic: { type: 'string' }, steps: { type: 'array', items: { $ref: '#/components/schemas/Video' } }, thin: { type: 'boolean' }, note: { type: 'string' } } },
        Guide: { type: 'object' },
        Error: { type: 'object', properties: { error: { type: 'string' }, message: { type: 'string' } } },
        Limit: {
          type: 'object',
          properties: { error: { const: 'limit' }, scope: { type: 'string', enum: ['ip_minute', 'ip_day', 'global_day'] }, limit: { type: 'integer' }, retry_after_s: { type: 'integer' }, resets_at: { type: 'string' }, message: { type: 'string' } },
        },
      },
      responses: {
        BadRequest: { description: 'An argument could not be read; the message says what to send.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        Limit: {
          description: 'Over a rate limit.',
          headers: { 'Retry-After': { description: 'Seconds to wait.', schema: { type: 'integer' } } },
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Limit' } } },
        },
        Busy: { description: 'Busy for a moment.', headers: { 'Retry-After': { schema: { type: 'integer' } } }, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      },
    },
  }
}
