// GET /healthz verdicts (src/lib/health.ts). Run: node --test src/lib/health.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkHealth, healthOf } from './health.ts'

const now = Date.parse('2026-11-25T12:00:00Z')

test('a recent run is healthy; an old one, none or a bad time is stale', () => {
  assert.deepEqual(healthOf('2026-11-25T11:55:00Z', now, true), { status: 200, body: 'ok (daily update 5 min ago)' })
  assert.equal(healthOf('2026-11-25T11:30:00Z', now, true).status, 200) // exactly 30 min: still fine
  assert.deepEqual(healthOf('2026-11-25T11:29:00Z', now, true), { status: 503, body: 'stale: the daily update last ran 31 min ago' })
  assert.equal(healthOf(null, now, true).status, 503)
  assert.equal(healthOf('not a date', now, true).status, 503)
  assert.equal(healthOf('2026-11-25T10:00:00Z', now, true, 180).status, 200) // HEALTH_STALE_MIN raised
})

test('with the daily update off, only the Worker and D1 are checked', () => {
  assert.deepEqual(healthOf(null, now, false), { status: 200, body: 'ok (daily update off)' })
})

test('D1 is read once, by primary key; a refusal is reported without its message', async () => {
  const seen = []
  const db = (value, fail) => ({
    prepare: (sql) => {
      seen.push(sql)
      return {
        first: async () => {
          if (fail) throw new Error(fail)
          return value == null ? null : { value }
        },
      }
    },
  })
  assert.equal((await checkHealth(db('2026-11-25T11:58:00Z'), { INGEST_ENABLED: '1' }, now)).status, 200)
  assert.match(seen[0], /FROM meta WHERE key = 'updated_at'/)
  assert.deepEqual(await checkHealth(db(null, 'D1_ERROR: D1 DB is overloaded. Requests queued for too long.'), { INGEST_ENABLED: '1' }, now), { status: 503, body: 'db: overloaded' })
  assert.deepEqual(await checkHealth(db(null, 'D1_ERROR: something internal'), {}, now), { status: 503, body: 'db: error' })
  assert.equal((await checkHealth(db('2026-11-25T10:00:00Z'), { INGEST_ENABLED: '1', HEALTH_STALE_MIN: 'x' }, now)).status, 503)
})
