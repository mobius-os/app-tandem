// Run only the storage steps, with a local stand-in for curl. No generation,
// network requests or notifications.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const script = readFileSync(new URL('../generate.sh', import.meta.url), 'utf8')
const start = script.indexOf('# 8. Update stories/index.json')
const end = script.indexOf('# 9. Push notification.', start)
assert.ok(start > 0 && end > start)

function finish(t, { code = '200', index = '[]', prefs = '{}', startup = prefs, race = false, prefsRace = null }) {
  const dir = mkdtempSync(join(tmpdir(), 'tandem-index-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'story'), '{"id":"new"}')
  writeFileSync(join(dir, 'index'), index)
  writeFileSync(join(dir, 'prefs'), prefs)
  writeFileSync(join(dir, 'startup'), startup)
  writeFileSync(join(dir, 'prefs-read.json'), startup)
  const stub = `
    set -uo pipefail
    WORK_DIR=$PWD STORY_FILE=$PWD/story LOG_FILE=$PWD/log PREFS_FILE=$PWD/startup PREFS_CODE=200
    APP_ID=1 SERVICE_TOKEN=test API_BASE_URL=offline
    log() { echo "$*" >&2; }
    fail() { log "$1"; exit 1; }
    curl() {
      local key=index out= headers= body= condition=
      while (( $# )); do
        case "$1" in
          */prefs.json) key=prefs ;;
          -o) out=$2; shift ;;
          -D) headers=$2; shift ;;
          -H) case "$2" in If-*) condition=$2 ;; esac; shift ;;
          --data-binary) body=\${2#@}; shift ;;
        esac
        shift
      done
      if [[ -z "$body" ]]; then
        cp "$key" "$out"
        if [[ -n "$headers" ]]; then
          local version=v1
          if [[ -e $key.attempted ]]; then version=v2; fi
          printf 'ETag: "%s"\\r\\n' "$version" > "$headers"
        fi
        if [[ $key == index ]]; then echo "$CODE"; else echo 200; fi
      elif [[ $key == index && $RACE == yes && ! -e index.attempted ]]; then
        touch index.attempted
        echo '[{"id":"other"}]' > index
        echo 412
      elif [[ $key == prefs && -n $PREFS_RACE && ! -e prefs.attempted ]]; then
        touch prefs.attempted
        echo "$PREFS_RACE" > prefs
        echo 412
      else
        cp "$body" "$key.put"
        echo "$condition" > "$key.condition"
        echo 204
      fi
    }
  `
  const result = spawnSync('bash', ['-c', stub + script.slice(start, end)], {
    cwd: dir,
    env: { PATH: process.env.PATH, CODE: code, RACE: race ? 'yes' : 'no', PREFS_RACE: prefsRace || '' },
    encoding: 'utf8',
  })
  const read = name => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim() : null
  return { status: result.status, stderr: result.stderr, read }
}

test('a failed or malformed index read never replaces the library or announces success', t => {
  for (const opts of [{ code: '503' }, { index: 'broken' }, { index: '{}' }]) {
    const result = finish(t, opts)
    assert.equal(result.read('index.put'), null)
    assert.equal(result.status, 1)
  }
})

test('only a real 404 creates a library and the write cannot replace a concurrent create', t => {
  const result = finish(t, { code: '404' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.read('index.condition'), 'If-None-Match: *')
  assert.deepEqual(JSON.parse(result.read('index.put')).map(row => row.id), ['new'])
})

test('a concurrent append is retained when generation finishes', t => {
  const result = finish(t, { race: true })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.read('index.condition'), 'If-Match: "v2"')
  assert.deepEqual(JSON.parse(result.read('index.put')).map(row => row.id), ['new', 'other'])
})

test('invalid fresh preferences cannot be replaced with an empty object', t => {
  const result = finish(t, { prefs: 'broken' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.read('prefs.put'), null)
})

test('clearing preferences keeps the version and other data from the fresh read', t => {
  const result = finish(t, { prefs: '{"next_request":{"prompt":"old"},"level":"B1"}' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.read('prefs.condition'), 'If-Match: "v1"')
  assert.deepEqual(JSON.parse(result.read('prefs.put')), { level: 'B1' })
})

test('a null row no longer survives a successful append', t => {
  const result = finish(t, { index: '[null, {"id":"old","note":"kept"}]' })
  assert.equal(result.status, 0, result.stderr)
  const [created, ...rest] = JSON.parse(result.read('index.put'))
  assert.equal(created.id, 'new')
  assert.deepEqual(rest, [{ id: 'old', note: 'kept' }])
})

test('a refused cleanup retries against the fresh version and keeps the concurrent edit', t => {
  const result = finish(t, {
    prefs: '{"next_request":{"prompt":"old"},"level":"B1"}',
    prefsRace: '{"next_request":{"prompt":"old"},"level":"B2"}',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.read('prefs.condition'), 'If-Match: "v2"')
  assert.deepEqual(JSON.parse(result.read('prefs.put')), { level: 'B2' })
})

test('a refused cleanup leaves a request made during the run for the next run', t => {
  const result = finish(t, {
    prefs: '{"next_request":{"prompt":"old"}}',
    prefsRace: '{"next_request":{"prompt":"new"}}',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.read('prefs.put'), null)
  assert.deepEqual(JSON.parse(result.read('prefs')), { next_request: { prompt: 'new' } })
})
