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

// A runtime fake: offline writes queue (one per path, newest wins) and an
// online conditional write must match the server's current version.
function versionedStorage(initial) {
  const state = { server: initial, version: 1, online: true, queued: null, writes: [] }
  const conflict = () => Object.assign(new Error('changed'), { status: 412, code: 'conflict' })
  state.storage = {
    async getWithVersion() {
      if (!state.online) return { value: state.queued ?? state.server, version: 'v' + state.version, offline: true }
      return { value: structuredClone(state.server), version: 'v' + state.version }
    },
    async pendingCount() { return state.queued ? 1 : 0 },
    async get() { return state.queued ?? state.server },
    async durableWrite(path, value, options) {
      state.writes.push(options)
      if (!state.online) { state.queued = value; return { durability: 'queued' } }
      state.queued = null
      if (options.ifMatch && options.ifMatch !== 'v' + state.version) throw conflict()
      state.server = value
      state.version++
      return { durability: 'synced' }
    },
  }
  state.serverEdit = (rows) => { state.server = rows; state.version++ }
  return state
}

async function versionedQueue(t, state) {
  const queue = await storyQueue(t, state.storage)
  globalThis.window.mobius.runtimeFeatures = { authoritativeVersionedReads: true }
  return queue
}

const rate = id => rows => rows.map(row => row.id === id ? { ...row, rating: 'just_right' } : row)
const drop = id => rows => rows.filter(row => row.id !== id)

test('a rating during reconnect replays a queued deletion on a story generated meanwhile', async t => {
  const state = versionedStorage([{ id: 'keep' }, { id: 'deleted' }])
  const queue = await versionedQueue(t, state)
  state.online = false
  assert.deepEqual(await queue.mutate(drop('deleted')), [{ id: 'keep' }])
  state.online = true
  state.serverEdit([{ id: 'new' }, ...state.server])
  const result = await queue.mutate(rate('keep'))
  assert.deepEqual(state.server, [{ id: 'new' }, { id: 'keep', rating: 'just_right' }])
  assert.deepEqual(result, state.server)
  assert.equal(state.writes.at(-1).ifMatch, 'v2')
})

test('an index edit waits for a queued write from an earlier visit', async t => {
  const state = versionedStorage([{ id: 'keep' }, { id: 'deleted' }])
  state.queued = [{ id: 'keep' }]
  const queue = await versionedQueue(t, state)
  assert.equal(await queue.mutate(rate('keep')), null)
  assert.deepEqual(state.writes, [])
  assert.deepEqual(state.queued, [{ id: 'keep' }])
})

test('a story file is removed only after its index removal reaches the server', async t => {
  const state = versionedStorage([{ id: 'a' }, { id: 'b' }])
  const queue = await versionedQueue(t, state)
  const removed = []
  const removeFile = id => () => { removed.push(id) }

  // Refused outright: the entry stays listed and its file stays.
  state.storage.durableWrite = async () => { throw Object.assign(new Error('changed'), { status: 412, code: 'conflict' }) }
  assert.equal(await queue.mutate(drop('a'), removeFile('a')), null)
  assert.deepEqual(removed, [])

  // Queued, then refused when it syncs: still listed, so the file must stay
  // until a later write carries the removal to the server.
  const fresh = versionedStorage([{ id: 'a' }, { id: 'b' }])
  const later = await versionedQueue(t, fresh)
  fresh.online = false
  await later.mutate(drop('a'), removeFile('a'))
  assert.deepEqual(removed, [])
  fresh.online = true
  fresh.queued = null
  fresh.serverEdit([{ id: 'other' }, ...fresh.server])
  assert.deepEqual(removed, [])
  await later.mutate(rate('b'))
  assert.deepEqual(fresh.server, [{ id: 'other' }, { id: 'b', rating: 'just_right' }])
  assert.deepEqual(removed, ['a'])
})

test('a null index row cannot stop the library from rendering', async t => {
  const { loadStoryIndex } = await loadStorageModule()
  const previous = globalThis.window
  t.after(() => {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  })
  globalThis.window = { mobius: { storage: { async get() { return [null, { id: 'old', note: 'kept' }] } } } }
  assert.deepEqual(await loadStoryIndex('tandem', 'test'), [{ id: 'old', note: 'kept' }])
})
