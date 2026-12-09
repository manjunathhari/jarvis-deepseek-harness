// Unit tests for Alfred's model probe and its error book entries (relay/src/alfred-model.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { failureEntry, lineOf, MODEL_FAILED_KIND, readFailure, readProbe } from '../src/alfred-model.ts'
import { fingerprint } from '../src/errors.ts'

const credit = { provider: 'Anthropic', model: 'claude-sonnet-5-5', http_status: 400, error_code: 'invalid_request_error', error_message: 'Your credit balance is too low to access the Anthropic API.', request_id: 'req_011' }

test('a probe that worked, failed, or met an old gate', () => {
  assert.deepEqual(readProbe(200, { ok: true, provider: 'DeepSeek', model: 'deepseek-v4-pro', ms: 380 }), { ok: true, provider: 'DeepSeek', model: 'deepseek-v4-pro', ms: 380 })
  const line = 'Anthropic 400 out of credit: Your credit balance is too low to access the Anthropic API. (model claude-sonnet-5-5, request req_011)'
  const bad = readProbe(200, { ok: false, line, failure: credit })
  assert.equal(bad.ok, false)
  assert.equal(bad.line, line)
  assert.deepEqual(bad.failure, credit)
  assert.deepEqual(readProbe(404, {}), { ok: true, unsupported: true })
  assert.match(readProbe(401, { error: 'only Dan\'s relay may do that' }).line, /^alfred-gate answered 401: only Dan/)
  assert.equal(readProbe(200, { ok: false, failure: credit }).line, lineOf(credit))
})

test('readFailure refuses what is not a failure', () => {
  assert.equal(readFailure(undefined), undefined)
  assert.equal(readFailure({ http_status: 'x' }), undefined)
  assert.equal(readFailure({ http_status: 0 }).provider, 'the model provider')
})

test('the error book entry: one class per provider, status, code and model; no prompt text', () => {
  const e = failureEntry(credit, 'job', 'j9')
  assert.equal(e.kind, MODEL_FAILED_KIND)
  assert.equal(e.kind, 'alfred.model.call.failed')
  assert.equal(e.source, 'alfred')
  assert.equal(e.message, 'Anthropic 400 invalid_request_error (model claude-sonnet-5-5)')
  assert.equal(e.detail, 'job j9; Your credit balance is too low to access the Anthropic API.; request req_011')
  // Another job with another request id falls in the same class.
  const again = failureEntry({ ...credit, request_id: 'req_999' }, 'start')
  assert.equal(fingerprint(again.kind, again.message), fingerprint(e.kind, e.message))
  const down = failureEntry({ ...credit, http_status: 0, error_code: 'unreachable' }, 'health')
  assert.equal(down.message, 'Anthropic unreachable (model claude-sonnet-5-5)')
})
