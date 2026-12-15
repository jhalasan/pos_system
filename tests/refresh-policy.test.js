import assert from 'node:assert/strict'
import test from 'node:test'
import { FOCUS_REFRESH_MIN_AGE_MS, shouldRefreshNow } from '../src/admin-page/utils/refreshPolicy.js'

const now = 1_000_000_000

test('focus reloads only once the list is a few minutes old', () => {
  assert.equal(FOCUS_REFRESH_MIN_AGE_MS, 180_000)
  assert.equal(shouldRefreshNow({ lastLoadedAt: now - 10_000, now, minAgeMs: FOCUS_REFRESH_MIN_AGE_MS }), false, '10 seconds old: keep it')
  assert.equal(shouldRefreshNow({ lastLoadedAt: now - 179_999, now, minAgeMs: FOCUS_REFRESH_MIN_AGE_MS }), false)
  assert.equal(shouldRefreshNow({ lastLoadedAt: now - 180_000, now, minAgeMs: FOCUS_REFRESH_MIN_AGE_MS }), true, '3 minutes old: reload')
  assert.equal(shouldRefreshNow({ lastLoadedAt: now - 3_600_000, now, minAgeMs: FOCUS_REFRESH_MIN_AGE_MS }), true)
})

test('a list that was never loaded is always reloaded', () => {
  assert.equal(shouldRefreshNow({ lastLoadedAt: 0, now, minAgeMs: FOCUS_REFRESH_MIN_AGE_MS }), true)
})

test('nothing starts a second load while one is running', () => {
  assert.equal(shouldRefreshNow({ lastLoadedAt: 0, now, inFlight: true }), false)
  assert.equal(shouldRefreshNow({ lastLoadedAt: 0, now, inFlight: true, minAgeMs: 0 }), false)
})

test('sync-triggered reloads (no minimum age) go through when idle', () => {
  assert.equal(shouldRefreshNow({ lastLoadedAt: now - 1, now, minAgeMs: 0 }), true)
})
