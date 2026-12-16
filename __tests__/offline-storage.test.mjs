import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const storageSource = readFileSync(join(HERE, '..', 'storage.js'), 'utf8')

async function loadStorageModule() {
  const source = storageSource
    .replace(/^import .*$/gm, '')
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
  const remove = rows => rows.filter(row => row.id !== 'a')
  assert.equal(await mutate(remove), null)
  value = { unexpected: true }
  assert.equal(await mutate(remove), null)
  assert.deepEqual(writes, [])
  value = [{ id: 'a' }, { id: 'b' }]
  assert.deepEqual(await mutate(remove), [{ id: 'b' }])
  assert.deepEqual(writes, [[{ id: 'b' }]])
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
  assert.equal(await mutate(() => []), null)
  assert.deepEqual(await mutate(() => []), [])
  assert.deepEqual(calls, ['stories/index.json', 'stories/index.json'])
})

test('a story created during a rating survives a stale cache and a write conflict', async t => {
  const versions = []
  const stored = [{ id: 'a' }, { id: 'new' }]
  let accepted
  const queue = await storyQueue(t, {
    async get() { return [{ id: 'a' }] },
    async getWithVersion() { return { value: [...stored], version: 'v' + stored.length } },
    async durableWrite(path, value, options) {
      versions.push(options.ifMatch)
      if (versions.length === 1) {
        stored.push({ id: 'newer' })
        throw Object.assign(new Error('changed'), { status: 412, code: 'conflict' })
      }
      accepted = value
      return { durability: 'synced' }
    },
  })
  globalThis.window.mobius.runtimeFeatures = { authoritativeVersionedReads: true }
  const result = await queue.mutate(rows => rows.map(row => row.id === 'a' ? { ...row, rating: 'just_right' } : row))
  assert.deepEqual(versions, ['v2', 'v3'])
  assert.deepEqual(accepted, [{ id: 'a', rating: 'just_right' }, { id: 'new' }, { id: 'newer' }])
  assert.deepEqual(result, accepted)
})

test('a rating during reconnect cannot undo a deletion still in the queue', async t => {
  const local = [{ id: 'keep' }]
  let accepted
  const queue = await storyQueue(t, {
    async getWithVersion() { return { value: [...local, { id: 'deleted' }], version: 'v1' } },
    async pendingCount() { return 1 },
    async get() { return local },
    async durableWrite(path, value) { accepted = value; return { durability: 'synced' } },
  })
  globalThis.window.mobius.runtimeFeatures = { authoritativeVersionedReads: true }
  await queue.mutate(rows => rows.map(row => ({ ...row, rating: 'just_right' })))
  assert.deepEqual(accepted, [{ id: 'keep', rating: 'just_right' }])
})
