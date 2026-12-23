// Unit tests for the pure word/sentence alignment helpers. Run with:
//   node --test __tests__/text-align.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  tokenizeParagraph,
  sentenceCount,
  alignSentenceIndex,
  stripWordPunct,
  findPhraseTokenRange,
  findPhraseTokenRangeAt,
  contextSentenceSpan,
  buildAlignedContext,
  locatePhraseRange,
} from '../text-align.mjs'

// ---------------------------------------------------------------------------
// tokenizeParagraph
// ---------------------------------------------------------------------------
test('tokenizeParagraph returns [] for empty/non-string input', () => {
  assert.deepEqual(tokenizeParagraph(''), [])
  assert.deepEqual(tokenizeParagraph(null), [])
  assert.deepEqual(tokenizeParagraph(undefined), [])
})

test('tokenizeParagraph splits words and whitespace, preserving the text', () => {
  const tokens = tokenizeParagraph('The cat sat.')
  assert.equal(tokens.map((t) => t.text).join(''), 'The cat sat.')
  const words = tokens.filter((t) => t.isWord)
  assert.deepEqual(words.map((t) => t.text), ['The', 'cat', 'sat.'])
  assert.deepEqual(words.map((t) => t.wordIdx), [0, 1, 2])
})

test('tokenizeParagraph gives whitespace tokens wordIdx -1', () => {
  const tokens = tokenizeParagraph('a b')
  const ws = tokens.find((t) => !t.isWord)
  assert.ok(ws)
  assert.equal(ws.wordIdx, -1)
})

test('tokenizeParagraph increments sentence index after . ! ? …', () => {
  const tokens = tokenizeParagraph('One. Two! Three? Four… Five')
  const words = tokens.filter((t) => t.isWord)
  assert.deepEqual(words.map((t) => t.sentIdx), [0, 1, 2, 3, 4])
})

test('tokenizeParagraph keeps multi-word sentences in one sentence index', () => {
  const tokens = tokenizeParagraph('Maria looked everywhere. She found nothing at all.')
  const words = tokens.filter((t) => t.isWord)
  assert.deepEqual(words.map((t) => t.sentIdx), [0, 0, 0, 1, 1, 1, 1, 1])
})

test('tokenizeParagraph handles sentence-final punctuation followed by a closing quote', () => {
  const tokens = tokenizeParagraph('"Stop!" she said.')
  const words = tokens.filter((t) => t.isWord)
  // "Stop!" ends sentence 0; she said. is sentence 1
  assert.deepEqual(words.map((t) => t.sentIdx), [0, 1, 1])
})

test('tokenizeParagraph handles CJK sentence enders', () => {
  const tokens = tokenizeParagraph('これは犬。 それは猫。')
  const words = tokens.filter((t) => t.isWord)
  assert.deepEqual(words.map((t) => t.sentIdx), [0, 1])
})

test('whitespace after a sentence end belongs to the NEXT sentence (no trailing-gap highlight)', () => {
  const tokens = tokenizeParagraph('One. Two.')
  // tokens: 'One.'(s0) ' '(?) 'Two.'(s1)
  const ws = tokens.find((t) => !t.isWord)
  assert.equal(ws.sentIdx, 1)
})

// ---------------------------------------------------------------------------
// sentenceCount
// ---------------------------------------------------------------------------
test('sentenceCount counts sentences from tokenized text', () => {
  assert.equal(sentenceCount(tokenizeParagraph('One. Two. Three.')), 3)
  assert.equal(sentenceCount(tokenizeParagraph('No terminal punctuation here')), 1)
  assert.equal(sentenceCount(tokenizeParagraph('')), 0)
})

// ---------------------------------------------------------------------------
// alignSentenceIndex — clamped sentence-by-index pane alignment
// ---------------------------------------------------------------------------
test('alignSentenceIndex passes the index through when in range', () => {
  assert.equal(alignSentenceIndex(0, 3), 0)
  assert.equal(alignSentenceIndex(1, 3), 1)
  assert.equal(alignSentenceIndex(2, 3), 2)
})

test('alignSentenceIndex clamps past-the-end indices to the last sentence', () => {
  assert.equal(alignSentenceIndex(5, 3), 2)
  assert.equal(alignSentenceIndex(99, 1), 0)
})

test('alignSentenceIndex returns -1 when the destination has no sentences', () => {
  assert.equal(alignSentenceIndex(0, 0), -1)
  assert.equal(alignSentenceIndex(2, -1), -1)
})

test('alignSentenceIndex returns -1 for invalid source indices', () => {
  assert.equal(alignSentenceIndex(-1, 3), -1)
  assert.equal(alignSentenceIndex(1.5, 3), -1)
  assert.equal(alignSentenceIndex(null, 3), -1)
})

// ---------------------------------------------------------------------------
// stripWordPunct
// ---------------------------------------------------------------------------
test('stripWordPunct strips surrounding punctuation, keeps inner letters', () => {
  assert.equal(stripWordPunct('sentó.'), 'sentó')
  assert.equal(stripWordPunct('"¿Hola?"'), 'Hola')
  assert.equal(stripWordPunct('cat'), 'cat')
  assert.equal(stripWordPunct("l'eau"), "l'eau")
  assert.equal(stripWordPunct('si\u0301.'), 'si\u0301')
  assert.equal(stripWordPunct('hi\u2764\ufe0f'), 'hi')
})

test('stripWordPunct returns empty string for pure punctuation / non-strings', () => {
  assert.equal(stripWordPunct('—'), '')
  assert.equal(stripWordPunct(null), '')
})

// ---------------------------------------------------------------------------
// findPhraseTokenRange — glossary word/phrase → token range in the other pane
// ---------------------------------------------------------------------------
const PARA_B = 'Un gato se sentó en la alfombra. Luego se durmió.'

test('findPhraseTokenRange finds a single word (punctuation-insensitive)', () => {
  const tokens = tokenizeParagraph(PARA_B)
  const range = findPhraseTokenRange(tokens, 'alfombra')
  assert.deepEqual(range, { start: 6, end: 6 })
})

test('findPhraseTokenRange finds a multi-word phrase', () => {
  const tokens = tokenizeParagraph(PARA_B)
  const range = findPhraseTokenRange(tokens, 'se sentó')
  assert.deepEqual(range, { start: 2, end: 3 })
})

test('findPhraseTokenRange is case-insensitive', () => {
  const tokens = tokenizeParagraph(PARA_B)
  const range = findPhraseTokenRange(tokens, 'UN GATO')
  assert.deepEqual(range, { start: 0, end: 1 })
})

test('findPhraseTokenRange returns null when the phrase is absent', () => {
  const tokens = tokenizeParagraph(PARA_B)
  assert.equal(findPhraseTokenRange(tokens, 'elefante'), null)
})

test('findPhraseTokenRange returns null for empty phrase or empty tokens', () => {
  assert.equal(findPhraseTokenRange(tokenizeParagraph(PARA_B), ''), null)
  assert.equal(findPhraseTokenRange(tokenizeParagraph(PARA_B), null), null)
  assert.equal(findPhraseTokenRange([], 'gato'), null)
})

test('findPhraseTokenRange returns the FIRST match', () => {
  const tokens = tokenizeParagraph('se fue y se fue')
  const range = findPhraseTokenRange(tokens, 'se fue')
  assert.deepEqual(range, { start: 0, end: 1 })
})

test('findPhraseTokenRange accepts conservative inflected forms, not substrings', () => {
  const tokens = tokenizeParagraph('Poštedi me, ribaru.')
  assert.deepEqual(findPhraseTokenRange(tokens, 'ribar'), { start: 2, end: 2 })
  assert.equal(findPhraseTokenRange(tokens, 'sent'), null)
})

test('findPhraseTokenRangeAt only matches the tapped occurrence', () => {
  const tokens = tokenizeParagraph('A cat watched a hundred birds.')
  assert.equal(findPhraseTokenRangeAt(tokens, 'a hundred', 0), null)
  assert.deepEqual(findPhraseTokenRangeAt(tokens, 'a hundred', 3), { start: 3, end: 4 })
  assert.deepEqual(findPhraseTokenRangeAt(tokens, 'a hundred', 4), { start: 3, end: 4 })
})

// ---------------------------------------------------------------------------
// contextSentenceIndex + buildAlignedContext (the lookup card's context line)
// ---------------------------------------------------------------------------
test('contextSentenceSpan prefers the located phrase sentence over the aligned index', () => {
  const tokens = tokenizeParagraph('One here. Two there. The cat sat down.')
  const range = findPhraseTokenRange(tokens, 'cat')
  assert.deepEqual(contextSentenceSpan(tokens, 0, range), { lo: 2, hi: 2 })
})

test('contextSentenceSpan falls back to the clamped aligned index without a range', () => {
  const tokens = tokenizeParagraph('One here. Two there.')
  assert.deepEqual(contextSentenceSpan(tokens, 0, null), { lo: 0, hi: 0 })
  assert.deepEqual(contextSentenceSpan(tokens, 5, null), { lo: 1, hi: 1 })
})

test('contextSentenceSpan covers every sentence a phrase straddles (abbreviation false split)', () => {
  const tokens = tokenizeParagraph('He greeted Sr. Garcia warmly today.')
  const range = findPhraseTokenRange(tokens, 'Sr. Garcia')
  assert.deepEqual(contextSentenceSpan(tokens, 0, range), { lo: 0, hi: 1 })
})

test('buildAlignedContext returns the aligned sentence with the phrase marked strong', () => {
  const runs = buildAlignedContext('It was hot. A thirsty crow flew over.', 1, 'thirsty')
  assert.ok(runs)
  assert.equal(runs.map((r) => r.text).join(''), 'A thirsty crow flew over.')
  const strong = runs.filter((r) => r.strong)
  assert.deepEqual(strong.map((r) => r.text), ['thirsty'])
})

test('buildAlignedContext without a phrase returns the aligned sentence, nothing strong', () => {
  const runs = buildAlignedContext('It was hot. A thirsty crow flew over.', 0, '')
  assert.ok(runs)
  assert.equal(runs.map((r) => r.text).join(''), 'It was hot.')
  assert.equal(runs.some((r) => r.strong), false)
})

test('buildAlignedContext follows the phrase into a non-aligned sentence', () => {
  const runs = buildAlignedContext('First one. The crow was thirsty.', 0, 'thirsty')
  assert.ok(runs)
  assert.equal(runs.map((r) => r.text).join(''), 'The crow was thirsty.')
  // Word tokens keep their trailing punctuation, matching the in-pane
  // .is-hit span, so the strong run carries the period too.
  assert.deepEqual(runs.filter((r) => r.strong).map((r) => r.text), ['thirsty.'])
})

test('buildAlignedContext handles multi-word phrases as one strong run', () => {
  const runs = buildAlignedContext('She sat down over there.', 0, 'sat down')
  assert.ok(runs)
  assert.deepEqual(runs.filter((r) => r.strong).map((r) => r.text), ['sat down'])
})

test('buildAlignedContext marks a term despite a trailing glyph variant or keycap mark', () => {
  for (const [marked, plain] of [['葛\u{E0102}', '葛'], ['1\ufe0f\u20e3', '1']]) {
    for (const [word, term] of [[marked, plain], [plain, marked]]) {
      const runs = buildAlignedContext(`x ${word} y.`, 0, term)
      assert.deepEqual(runs.filter((r) => r.strong).map((r) => r.text), [word], `${word} ← ${term}`)
    }
  }
})

test('buildAlignedContext returns null for empty text', () => {
  assert.equal(buildAlignedContext('', 0, 'word'), null)
  assert.equal(buildAlignedContext(null, 0, ''), null)
})

test('locatePhraseRange prefers the occurrence nearest the aligned sentence', () => {
  const tokens = tokenizeParagraph('The cat slept. Then the cat ran.')
  // Tap came from source sentence 1 → aligned sentence 1 → the SECOND "cat".
  assert.deepEqual(locatePhraseRange(tokens, 'cat', 1), { start: 5, end: 5 })
  // From sentence 0 the first occurrence wins.
  assert.deepEqual(locatePhraseRange(tokens, 'cat', 0), { start: 1, end: 1 })
})

test('buildAlignedContext follows the nearest occurrence, not the first', () => {
  const runs = buildAlignedContext('The cat slept. Then the cat ran.', 1, 'cat')
  assert.ok(runs)
  assert.equal(runs.map((r) => r.text).join(''), 'Then the cat ran.')
  assert.deepEqual(runs.filter((r) => r.strong).map((r) => r.text), ['cat'])
})

test('buildAlignedContext keeps a phrase whole across an abbreviation false split', () => {
  const runs = buildAlignedContext('He greeted Sr. Garcia warmly today.', 0, 'Sr. Garcia')
  assert.ok(runs)
  assert.equal(runs.map((r) => r.text).join(''), 'He greeted Sr. Garcia warmly today.')
  assert.deepEqual(runs.filter((r) => r.strong).map((r) => r.text), ['Sr. Garcia'])
})

// The lookup card (buildAlignedContext) and the other pane's highlight
// (ParaText) both locate the translated term through locatePhraseRange.
test('the translated context bolds the exact accented word, not an earlier accent-folded one', () => {
  for (const [text, term] of [
    ['Si dice sí.', 'sí'],
    ['Si dice si\u0301.', 'sí'],
    ['Si dice sí.', 'si\u0301'],
  ]) {
    assert.deepEqual(locatePhraseRange(tokenizeParagraph(text), term, 0), { start: 2, end: 2 }, text)
    const runs = buildAlignedContext(text, 0, term)
    assert.deepEqual(runs.filter((r) => r.strong).map((r) => r.text), [text.split(' ')[2]], text)
  }
  assert.deepEqual(locatePhraseRange(tokenizeParagraph('Si dice sí.'), 'si', 0), { start: 0, end: 0 })
})

test('a loose match in the aligned sentence still beats an exact one in another sentence', () => {
  const tokens = tokenizeParagraph('Two dancers met. Later the dancer left.')
  assert.deepEqual(locatePhraseRange(tokens, 'dancer', 0), { start: 1, end: 1 })
  assert.deepEqual(locatePhraseRange(tokens, 'dancer', 1), { start: 5, end: 5 })
})

test('slash-separated alternatives in the translated term are located one by one', () => {
  const text = 'Start here. Learn the meaning.'
  assert.deepEqual(locatePhraseRange(tokenizeParagraph(text), 'learn / study', 0), { start: 2, end: 2 })
  const runs = buildAlignedContext(text, 0, 'learn / study')
  assert.equal(runs.map((r) => r.text).join(''), 'Learn the meaning.')
  assert.deepEqual(runs.filter((r) => r.strong).map((r) => r.text), ['Learn'])
  assert.deepEqual(locatePhraseRange(tokenizeParagraph(text), 'study/start', 1), { start: 0, end: 0 })
})

const located = (text, term, srcSentIdx) => (buildAlignedContext(text, srcSentIdx, term) ?? [])
  .filter((r) => r.strong)
  .map((r) => r.text)

test('a slash spelling written in the story is located before its parts', () => {
  const text = 'La carta es breve y clara. Puede pedir sopa y/o ensalada.'
  assert.deepEqual(located(text, 'y/o', 0), ['y/o'])
  assert.deepEqual(located(text, 'y/o', 1), ['y/o'])
  assert.deepEqual(located(text, 'así como / y/o', 1), ['y/o'])
})

test('a match inside the aligned sentence beats an exact one stitched across two sentences', () => {
  const text = 'There were black horses outside, so we painted it black. Horse shows are popular.'
    + ' A black horse visited the next day.'
  assert.deepEqual(located(text, 'black horse', 0), ['black horses'])
  // The next sentence is not joined to a spaced slash term either.
  assert.deepEqual(located('We learn. Study hard.', 'learn / study', 0), ['learn.'])
})

test('an exact match tells apart words that differ only by a dot or a final vowel sign', () => {
  assert.deepEqual(located('İ ve I farklıdır.', 'İ', 0), ['İ'])
  assert.deepEqual(located('İ ve I farklıdır.', 'I', 0), ['I'])
  assert.deepEqual(located('कल उसने कला देखी.', 'कला', 0), ['कला'])
  assert.deepEqual(located('कला उसने कल देखी.', 'कल', 0), ['कल'])
})

test('an occurrence overlapping an earlier one is still located', () => {
  assert.deepEqual(located('Go! Go, go!', 'Go, go', 1), ['Go, go!'])
  assert.deepEqual(located('Go! Go, go!', 'Go, go', 0), ['Go! Go,'])
})
