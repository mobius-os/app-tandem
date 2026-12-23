// The story index against the Möbius storage runtime: queued edits, refused
// edits and deletions, across reconnects, tabs and visits.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const frontendModules = process.env.MOBIUS_FRONTEND_NODE_MODULES
const options = { skip: !frontendModules && 'set MOBIUS_FRONTEND_NODE_MODULES for the runtime tests' }
const source = readFileSync(new URL('../storage.js', import.meta.url), 'utf8')
const INDEX = 'stories/index.json'
const file = id => `stories/${id}.json`

// Run the hook without rendering: state is readable, effects run at once.
const REACT = `
  const useRef = current => ({ current })
  const useCallback = fn => fn
  const useEffect = fn => { fn() }
  const useState = initial => {
    const set = next => { set.value = typeof next === 'function' ? next(set.value) : next }
    set.value = initial
    return [initial, set]
  }
`

let visits = 0
async function library(t, stories) {
  const globals = ['window', 'document', 'navigator', 'fetch', 'indexedDB', 'IDBKeyRange', 'crypto']
  const previous = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const runtimes = []
  const settled = []
  t.after(async () => {
    // Let background cleanup finish before the next test replaces the server.
    for (const settle of settled) await settle()
    for (const runtime of runtimes) runtime._destroy()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
  const load = path => import(pathToFileURL(resolve(frontendModules, '..', path)))
  const { freshEnv, waitFor } = await load('src/lib/__tests__/mobiusRuntimeHarness.mjs')
  const { makeStorage } = await load('public/mobius-runtime.js')
  delete globalThis.window
  const { server } = freshEnv()
  const row = story => ({ title_a: story.id, ...story })
  server.seed(INDEX, stories.map(row))
  for (const story of stories) server.seed(file(story.id), story)

  const payload = Buffer.from(JSON.stringify({ scope: 'app', app_id: '1', rev: '1' })).toString('base64url')
  // Each visit is one tab: its own runtime and app memory over a shared queue.
  const open = async () => {
    const storage = makeStorage({ appId: '1', getToken: async () => `header.${payload}.signature` })
    runtimes.push(storage)
    const key = `tandemVisit${++visits}`
    globalThis[key] = { mobius: { storage, runtimeFeatures: { authoritativeVersionedReads: true } } }
    const module = source
      .replace(/^import .* from 'react'$/m, REACT)
      .replace(/from '(\.\/[^']+)'/g, (_, path) => `from '${new URL(`.${path}`, import.meta.url)}'`)
    const { useStoryIndex, putJSON } = await import(
      `data:text/javascript;base64,${Buffer.from(`const window = globalThis.${key};\n${module}`).toString('base64')}`
    )
    const { mutate, setIndex } = useStoryIndex({ appId: '1', token: 'test' })
    const settle = () => mutate({ op: 'forget', id: 'none' })
    settled.push(settle)
    // Settle the opening check so a test that goes offline next is deterministic.
    await settle()
    return {
      storage,
      settle,
      shown: () => setIndex.value?.map(entry => entry.id),
      remove: id => mutate({ op: 'delete', id }),
      // As the app does it: the record first, then the index row.
      async rate(id, rating) {
        const record = { ...await storage.get(file(id)), rating }
        await putJSON(`/api/storage/apps/1/${file(id)}`, 'test', record, '1')
        return mutate({ op: 'rate', id, verdict: rating })
      },
      close: () => storage._destroy(),
    }
  }
  const index = () => server.serverValue(INDEX)
  return {
    server, open, waitFor, index,
    ids: () => index().map(entry => entry.id),
    rating: id => index().find(entry => entry.id === id)?.rating,
    // What generate.sh does when a story is ready.
    generate(id) {
      server.seed(file(id), { id })
      server.seed(INDEX, [row({ id }), ...index()])
    },
    rateElsewhere(id, rating) {
      server.seed(file(id), { id, rating })
      server.seed(INDEX, index().map(entry => entry.id === id ? { ...entry, rating } : entry))
    },
  }
}

// Fail matching requests until the returned function is called.
function failRequests(matches, status = 503) {
  const { fetch } = globalThis
  globalThis.fetch = async (url, init = {}) => matches(url, init.method || 'GET')
    ? { ok: false, status, headers: { get: () => null } }
    : fetch(url, init)
  return () => { globalThis.fetch = fetch }
}
const isWrite = (_url, method) => method !== 'GET'

test('a synced rating is not replayed over a later rating from another device', options, async t => {
  const lib = await library(t, [{ id: 'a' }, { id: 'b' }])
  const app = await lib.open()
  lib.server.setOnline(false)
  await app.rate('a', 'too_simple')
  lib.server.setOnline(true)
  await app.storage._drain()
  assert.equal(lib.rating('a'), 'too_simple')
  lib.rateElsewhere('a', 'too_complex')
  await app.rate('b', 'just_right')
  assert.equal(lib.rating('a'), 'too_complex')
  assert.equal(lib.server.serverValue(file('a')).rating, 'too_complex')
  assert.equal(lib.rating('b'), 'just_right')
})

test('a synced rating is not replayed while another file waits to sync', options, async t => {
  const lib = await library(t, [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
  const app = await lib.open()
  lib.server.setOnline(false)
  await app.rate('a', 'too_simple')
  lib.server.setOnline(true)
  await app.storage._drain()
  lib.rateElsewhere('a', 'too_complex')
  lib.server.setOnline(false)
  await app.storage.set('prefs.json', { level: 'B1' })
  await app.rate('b', 'just_right')
  lib.server.setOnline(true)
  await app.remove('c')
  await app.storage._drain()
  await lib.waitFor(() => lib.ids().join() === 'a,b')
  assert.equal(lib.rating('b'), 'just_right')
  assert.equal(lib.server.serverHas(file('c')), false)
  assert.equal(lib.rating('a'), 'too_complex')
  assert.equal(lib.server.serverValue(file('a')).rating, 'too_complex')
})

test('a synced rating is not replayed while another tab has an edit queued', options, async t => {
  const lib = await library(t, [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
  const tabA = await lib.open()
  const tabB = await lib.open()
  const recover = failRequests(isWrite)
  await tabA.rate('a', 'too_simple')
  recover()
  await tabA.storage._drain()
  lib.rateElsewhere('a', 'too_complex')
  const recoverAgain = failRequests(isWrite)
  await tabB.rate('b', 'just_right')
  // Tab A cannot see what tab B queued, so it must not replace it.
  assert.equal(await tabA.rate('c', 'just_right'), null)
  recoverAgain()
  await tabB.storage._drain()
  assert.equal(lib.rating('a'), 'too_complex')
  assert.equal(lib.rating('b'), 'just_right')
  assert.ok(await tabA.rate('c', 'just_right'))
  assert.deepEqual(['a', 'b', 'c'].map(lib.rating), ['too_complex', 'just_right', 'just_right'])
})

test('edits still queued on reconnect are kept beside a story generated meanwhile', options, async t => {
  const lib = await library(t, [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
  const app = await lib.open()
  lib.server.setOnline(false)
  await app.remove('a')
  await app.rate('b', 'just_right')
  lib.generate('new')
  lib.server.setOnline(true)
  await app.remove('c')
  await lib.waitFor(() => lib.ids().join() === 'new,b')
  assert.deepEqual(app.shown(), ['new', 'b'])
  assert.equal(lib.rating('b'), 'just_right')
  assert.deepEqual(['a', 'c'].map(id => lib.server.serverHas(file(id))), [false, false])
})

test('edits made online while saving fails accumulate in the queue', options, async t => {
  const lib = await library(t, [{ id: 'a' }, { id: 'b' }])
  const app = await lib.open()
  const recover = failRequests(isWrite)
  assert.ok(await app.remove('a'))
  assert.ok(await app.rate('b', 'just_right'))
  recover()
  await app.storage._drain()
  assert.equal(lib.rating('b'), 'just_right')
  assert.equal(lib.index().find(entry => entry.id === 'a')?.title_a, undefined)
})

test('an edit waits for a queued write from an earlier visit', options, async t => {
  const lib = await library(t, [{ id: 'a' }, { id: 'b' }])
  const before = await lib.open()
  const recover = failRequests(isWrite)
  await before.remove('a')
  before.close()
  const app = await lib.open()
  assert.equal(await app.remove('b'), null)
  recover()
  await app.storage._drain()
  assert.ok(await app.remove('b'))
  await lib.waitFor(() => lib.ids().length === 0)
})

test('an offline edit cannot overwrite a story generated before it syncs', options, async t => {
  const lib = await library(t, [{ id: 'a' }, { id: 'b' }])
  const app = await lib.open()
  lib.server.setOnline(false)
  await app.rate('a', 'just_right')
  lib.generate('new')
  lib.server.setOnline(true)
  await app.storage._drain()
  await lib.waitFor(() => lib.rating('a') === 'just_right')
  assert.deepEqual(lib.ids(), ['new', 'a', 'b'])
})

test('an offline edit without a known server version is refused, not queued blind', options, async t => {
  const lib = await library(t, [{ id: 'a' }])
  const recover = failRequests((url, method) => method === 'GET' && url.endsWith(INDEX))
  const app = await lib.open()
  recover()
  await app.storage.get(INDEX) // a first plain read carries no version
  lib.server.setOnline(false)
  assert.equal(await app.remove('a'), null)
  assert.equal(await app.storage.pendingCount(), 0)
})

test('a deletion synced after the app closed still removes the story file', options, async t => {
  const lib = await library(t, [{ id: 'a' }, { id: 'b' }])
  const app = await lib.open()
  lib.server.setOnline(false)
  await app.remove('a')
  assert.deepEqual(app.shown(), ['b'])
  lib.server.setOnline(true)
  await app.storage._drain()
  app.close()
  assert.equal(lib.server.serverHas(file('a')), true)
  assert.deepEqual(lib.index()[0], { id: 'a', deleted: true })
  const reopened = await lib.open()
  await lib.waitFor(() => lib.ids().join() === 'b')
  assert.equal(lib.server.serverHas(file('a')), false)
  assert.deepEqual(reopened.shown(), ['b'])
})

test('a deletion refused after the app closed is redone on the next visit', options, async t => {
  const lib = await library(t, [{ id: 'a' }, { id: 'b' }])
  const app = await lib.open()
  const recover = failRequests(isWrite)
  await app.remove('a')
  app.close()
  recover()
  lib.generate('new')
  // The background sync runs with nobody listening, and is refused.
  await app.storage._drain()
  assert.deepEqual(lib.ids(), ['new', 'a', 'b'])
  assert.equal(await app.storage.pendingCount(), 0)
  assert.equal(lib.server.serverHas(file('a')), true)
  const reopened = await lib.open()
  await lib.waitFor(() => lib.ids().join() === 'new,b')
  assert.equal(lib.server.serverHas(file('a')), false)
  assert.deepEqual(reopened.shown(), ['new', 'b'])
})

test('a refused rating takes the story record, not the older refused value', options, async t => {
  const lib = await library(t, [{ id: 'a' }, { id: 'b' }])
  const app = await lib.open()
  const recover = failRequests(isWrite)
  await app.rate('a', 'too_simple')
  app.close()
  recover()
  lib.generate('new')
  await app.storage._drain()
  assert.equal(lib.rating('a'), undefined)
  lib.server.seed(file('a'), { id: 'a', rating: 'too_complex' })
  await lib.open()
  await lib.waitFor(() => lib.rating('a') !== undefined)
  assert.equal(lib.rating('a'), 'too_complex')
  assert.deepEqual(lib.ids(), ['new', 'a', 'b'])
})

test('a queued rating that matches its card still agrees with the story record after a refusal', options, async t => {
  const lib = await library(t, [{ id: 'a', rating: 'just_right' }])
  const app = await lib.open()
  const recover = failRequests(isWrite)
  await app.rate('a', 'just_right')
  recover()
  lib.rateElsewhere('a', 'too_complex')
  await app.storage._drain()
  await lib.waitFor(() => lib.rating('a') === lib.server.serverValue(file('a')).rating)
})

for (const [failure, status] of [['unavailable', 503], ['refused', 403]]) {
  test(`a story file whose removal was ${failure} stays recorded until it is gone`, options, async t => {
    const lib = await library(t, [{ id: 'a' }, { id: 'b' }])
    const app = await lib.open()
    const recover = failRequests((_url, method) => method === 'DELETE', status)
    await app.remove('a')
    await app.settle()
    await app.storage._drain()
    assert.equal(lib.server.serverHas(file('a')), true)
    assert.deepEqual(lib.index()[0], { id: 'a', deleted: true })
    app.close()
    recover()
    await lib.open()
    await lib.waitFor(() => lib.ids().join() === 'b')
    assert.equal(lib.server.serverHas(file('a')), false)
  })
}

test('an edit refused as it is saved is retried on the newest rows', options, async t => {
  const lib = await library(t, [{ id: 'a' }, { id: 'b' }])
  const app = await lib.open()
  let raced = false
  const stop = failRequests((url, method) => {
    if (method === 'PUT' && url.endsWith(INDEX) && !raced) { raced = true; lib.generate('new') }
    return false
  })
  assert.deepEqual((await app.rate('a', 'just_right')).map(entry => entry.id), ['new', 'a', 'b'])
  stop()
  assert.equal(lib.rating('a'), 'just_right')
  assert.deepEqual(lib.ids(), ['new', 'a', 'b'])
})

test('a refused deletion that cannot be retried yet stays done and is finished later', options, async t => {
  const lib = await library(t, [{ id: 'a' }, { id: 'b' }])
  const app = await lib.open()
  let refused = false
  const recover = failRequests((url, method) => {
    if (method === 'PUT' && !refused) { refused = true; lib.generate('new'); return false }
    return refused
  })
  assert.deepEqual((await app.remove('a')).map(entry => entry.id), ['b'])
  app.close()
  recover()
  assert.deepEqual(lib.ids(), ['new', 'a', 'b'])
  await lib.open()
  await lib.waitFor(() => lib.ids().join() === 'new,b')
  assert.equal(lib.server.serverHas(file('a')), false)
})
