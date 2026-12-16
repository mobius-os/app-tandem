// Regression for generate.sh's end-of-run prefs clear.
//
// The generation job may run for minutes. At the end it must re-fetch fresh
// prefs.json, remove only next_request, and PUT that fresh object rather than
// writing the startup snapshot over settings/rating changes made during the run.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const GENERATE_SH = readFileSync(join(HERE, '..', 'generate.sh'), 'utf8')

function extractPrefsClearer(script) {
  const anchor = 'prefs.pop("next_request")'
  const anchorIdx = script.indexOf(anchor)
  assert.ok(anchorIdx !== -1, 'generate.sh must remove next_request from fresh prefs')
  const invokeIdx = script.lastIndexOf('python3 - "$FRESH_PREFS_FILE"', anchorIdx)
  assert.ok(invokeIdx !== -1, 'could not locate the prefs clear python invocation')
  const openIdx = script.indexOf("<<'PY'", invokeIdx)
  assert.ok(openIdx !== -1, 'could not locate the opening heredoc marker')
  const progStart = script.indexOf('\n', openIdx) + 1
  const progEnd = script.indexOf('\nPY\n', progStart)
  assert.ok(progEnd !== -1, 'could not locate the closing heredoc marker')
  return script.slice(progStart, progEnd)
}

const PREFS_CLEAR_SRC = extractPrefsClearer(GENERATE_SH)

function runPrefsClearer(prefs, { read = prefs, migrated = read, startupCode = '200' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tandem-prefs-clear-'))
  try {
    const progPath = join(dir, 'clear.py')
    const files = { fresh: prefs, read, migrated }
    for (const [name, value] of Object.entries(files)) {
      writeFileSync(join(dir, name), JSON.stringify(value))
    }
    writeFileSync(progPath, PREFS_CLEAR_SRC)
    const stdout = execFileSync('python3', [
      progPath, join(dir, 'fresh'), startupCode, join(dir, 'read'), join(dir, 'migrated'),
    ], { encoding: 'utf8' })
    return stdout.trim() ? JSON.parse(stdout) : null
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('end-of-run prefs clear preserves concurrent settings and ratings', () => {
  const freshPrefs = {
    lang_a: 'English',
    lang_b: 'Spanish',
    level: 'B2',
    gen_provider: 'codex',
    gen_model: 'gpt-5.2-codex',
    feedback_history: [
      { story_id: '11111111-2222-4333-8444-555555555555', verdict: 'too_complex', ts: '2026-07-07T11:00:00Z' },
    ],
    next_request: { prompt: 'old prompt', lang_a: 'English', lang_b: 'Spanish' },
  }
  const cleared = runPrefsClearer(freshPrefs)

  assert.equal('next_request' in cleared, false, 'only the per-run request should be removed')
  assert.equal(cleared.gen_provider, 'codex')
  assert.equal(cleared.gen_model, 'gpt-5.2-codex')
  assert.deepEqual(cleared.feedback_history, freshPrefs.feedback_history)
  assert.equal(cleared.level, 'B2')
})

test('generate.sh fetches fresh prefs immediately before clearing next_request', () => {
  const clearIdx = GENERATE_SH.indexOf('python3 - "$FRESH_PREFS_FILE"')
  const freshFetchIdx = GENERATE_SH.lastIndexOf('FRESH_PREFS_CODE=$(curl', clearIdx)
  const loopIdx = GENERATE_SH.lastIndexOf('for attempt in 1 2 3; do', clearIdx)

  assert.ok(clearIdx !== -1, 'the clear helper must consume the fresh prefs file')
  assert.ok(freshFetchIdx > loopIdx && loopIdx !== -1,
    'every clear attempt must re-read fresh prefs before clearing')
})

test('a request newer than the one this run used is left for the next run', () => {
  const read = { next_request: { prompt: 'old prompt' } }
  assert.equal(runPrefsClearer({ level: 'B1', next_request: { prompt: 'new prompt' } }, { read }), null)
  assert.equal(runPrefsClearer({ next_request: { prompt: 'old prompt' } }, { read, startupCode: '503' }), null)
  assert.equal(runPrefsClearer({ level: 'B1' }, { read }), null)
})

test('the consumed request is cleared whether or not its model migration was saved', () => {
  const read = { next_request: { prompt: 'p', model: 'claude-opus-4-7-20251215' } }
  const migrated = { next_request: { prompt: 'p', model: 'claude-opus-4-7' } }
  for (const fresh of [read, migrated]) {
    assert.deepEqual(runPrefsClearer({ ...fresh, level: 'B2' }, { read, migrated }), { level: 'B2' })
  }
})
