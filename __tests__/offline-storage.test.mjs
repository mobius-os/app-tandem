import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const storageSource = readFileSync(join(HERE, '..', 'storage.js'), 'utf8')

async function loadStorageModule() {
  const source = storageSource
    .replace(/^import .*story-schema.*$/m, `import { applyIndexEdit } from '${new URL('../story-schema.mjs', import.meta.url)}'`)
    .replace(/^import .* from '\.*\/?(react|signals.js|gen-model.mjs)'$/gm, '')
    .replace(
      '// ---------------------------------------------------------------------------\n// Storage + generation state.',
      `const useState = (initial) => [initial, () => {}]; const useEffect = () => {}; const useCallback = (fn) => fn; const useRef = (value) => ({ current: value });\nconst normalizeStory = (value) => value; const signal = () => {}; const signalError = () => {};\n// ---------------------------------------------------------------------------\n// Storage + generation state.`,
    )
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
}

test('manifest describes Tandem cached reads and queued writes', () => {
  const manifest = JSON.parse(readFileSync(join(HERE, '..', 'mobius.json'), 'utf8'))

  assert.equal(manifest.offline_capable, true)
  assert.deepEqual(
    { reads: manifest.offline.reads, writes: manifest.offline.writes, execution: manifest.offline.execution },
    { reads: true, writes: 'queued', execution: 'none' },
  )
  assert.match(manifest.offline.reads_detail, /generation.*requires a connection/i)
})

test('storage helpers stay on the Mobius offline runtime and preserve queued results', async () => {
  const { deleteJSON, getJSON, putJSON } = await loadStorageModule()
  const calls = []
  globalThis.window = {
    mobius: {
      storage: {
        async get(path) {
          calls.push(['get', path])
          return { title: 'Cached story' }
        },
        async set(path, value) {
          calls.push(['set', path, value])
          return { queued: true }
        },
        async remove(path) {
          calls.push(['remove', path])
          return { queued: true }
        },
      },
    },
  }
  globalThis.fetch = async () => {
    throw new Error('network fallback must not run when runtime storage is present')
  }

  const url = '/api/storage/apps/tandem/stories/cached.json'
  assert.deepEqual(await getJSON(url, 'token', 'tandem'), {
    ok: true,
    data: { title: 'Cached story' },
  })
  assert.deepEqual(await putJSON(url, 'token', { rating: 3 }, 'tandem'), { queued: true })
  assert.deepEqual(await deleteJSON(url, 'token', 'tandem'), { ok: true })
  assert.deepEqual(calls, [
    ['get', 'stories/cached.json'],
    ['set', 'stories/cached.json', { rating: 3 }],
    ['remove', 'stories/cached.json'],
  ])

  delete globalThis.fetch
  delete globalThis.window
})

async function storyQueue(t, storage) {
  const { useStoryIndex } = await loadStorageModule()
  const previous = globalThis.window
  t.after(() => {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  })
  globalThis.window = { mobius: { storage } }
  return useStoryIndex({ appId: 'tandem', token: 'test' })
}

test('ambiguous and malformed index reads never cause an empty replacement', async t => {
  const writes = []
  let value = null
  const { mutate } = await storyQueue(t, {
    async get() { return value },
    async set(path, data) { writes.push(data); return { synced: true } },
  })
  const remove = { op: 'delete', id: 'a' }
  assert.equal(await mutate(remove), null)
  value = { unexpected: true }
  assert.equal(await mutate(remove), null)
  assert.deepEqual(writes, [])
  value = [{ id: 'a' }, { id: 'b' }]
  assert.deepEqual(await mutate(remove), [{ id: 'b' }])
  assert.deepEqual(writes[0], [{ id: 'a', deleted: true }, { id: 'b' }])
})

test('the index queue distinguishes a refused write from an offline save', async t => {
  const calls = []
  const { mutate } = await storyQueue(t, {
    async get() { return [{ id: 'a' }] },
    async set() { calls.push('legacy'); return { synced: true } },
    async durableWrite(path) {
      calls.push(path)
      if (calls.length === 1) throw Object.assign(new Error('refused'), { status: 413 })
      return { durability: 'queued' }
    },
  })
  assert.equal(await mutate({ op: 'delete', id: 'a' }), null)
  assert.deepEqual(await mutate({ op: 'delete', id: 'a' }), [])
  assert.deepEqual(calls, ['stories/index.json', 'stories/index.json'])
})

test('null rows and stories being deleted are left out of the library', async t => {
  const { loadStoryIndex } = await loadStorageModule()
  const previous = globalThis.window
  t.after(() => {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  })
  globalThis.window = { mobius: { storage: { async get() { return [null, { id: 'old', note: 'kept' }, { id: 'gone', deleted: true }] } } } }
  assert.deepEqual(await loadStoryIndex('tandem', 'test'), [{ id: 'old', note: 'kept' }])
})
