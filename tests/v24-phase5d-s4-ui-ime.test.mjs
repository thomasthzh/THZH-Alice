import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createActionRegistry } from '../src/ui/action-registry.mjs'
import { getDeepActiveElement, createImeGuard, patchKeyedList } from '../src/ui/dom-patch.mjs'
import { createAliceStore } from '../src/ui/store.mjs'
import { cancelAllAnimations, getActiveAnimationCount } from '../src/ui/motion.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const UI_DIR = join(ROOT, 'src', 'ui')

function walkUiFiles(dir) {
  const out = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) out.push(...walkUiFiles(full))
    else if (/\.(mjs|css)$/i.test(ent.name)) out.push(full)
  }
  return out
}

function countLines(relPath) {
  return readFileSync(join(ROOT, relPath), 'utf8').split(/\r?\n/).length
}

test('S4-1: action-registry register, dispatch, matchShortcut (IME-safe), unregisterByOwner', async () => {
  const reg = createActionRegistry()
  const calls = []
  const disposeA = reg.register({
    id: 'nav.tasks',
    owner: 'shell',
    label: '打开会话工作台',
    shortcut: 'Alt+1',
    run: (p) => { calls.push(['tasks', p]); return { ok: true, id: 'tasks' } },
  })
  reg.register({
    id: 'plugin.ping',
    owner: 'ext-demo',
    label: '插件测试',
    shortcut: 'Ctrl+Shift+P',
    run: () => ({ ok: true, pong: true }),
  })
  assert.equal(reg.list().length, 2)

  const res = await reg.dispatch('nav.tasks', { source: 'test' })
  assert.deepEqual(res, { ok: true, id: 'tasks' })
  assert.deepEqual(calls, [['tasks', { source: 'test' }]])

  const unknown = await reg.dispatch('nope')
  assert.equal(unknown.ok, false)

  assert.equal(reg.matchShortcut({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, key: '1', code: 'Digit1' })?.id, 'nav.tasks')
  assert.equal(reg.matchShortcut({ altKey: true, key: '1', code: 'Digit1', isComposing: true }), null)
  assert.equal(reg.matchShortcut({ altKey: true, key: '1', code: 'Digit1', keyCode: 229 }), null)
  assert.equal(reg.matchShortcut({ altKey: false, ctrlKey: true, metaKey: false, shiftKey: true, key: 'p', code: 'KeyP' })?.id, 'plugin.ping')

  assert.equal(reg.unregisterByOwner('ext-demo'), 1)
  assert.equal(reg.list().length, 1)
  disposeA()
  assert.equal(reg.list().length, 0)
})

test('S4-2: getDeepActiveElement pierces nested ShadowRoot; createImeGuard blocks composing & <50ms Enter', async () => {
  const deepInput = { tagName: 'TEXTAREA', id: 'composer' }
  const innerHost = { shadowRoot: { activeElement: deepInput } }
  const outerRoot = { activeElement: innerHost }
  outerRoot.getRootNode = () => outerRoot
  assert.equal(getDeepActiveElement(outerRoot), deepInput)

  const listeners = new Map()
  const fakeInput = {
    addEventListener(ev, fn) { listeners.set(ev, fn) },
    removeEventListener(ev) { listeners.delete(ev) },
  }
  const guard = createImeGuard()
  const detach = guard.attach(fakeInput)
  assert.equal(guard.isComposing(fakeInput), false)

  listeners.get('compositionstart')()
  assert.equal(guard.isComposing(fakeInput), true)
  assert.equal(guard.isPostCompositionEnter(fakeInput, { key: 'Enter' }), true)
  assert.equal(guard.isPostCompositionEnter(fakeInput, { key: 'a', isComposing: false }), true)

  listeners.get('compositionend')()
  assert.equal(guard.isComposing(fakeInput), false)
  assert.equal(guard.isPostCompositionEnter(fakeInput, { key: 'Enter' }), true)
  assert.equal(guard.isPostCompositionEnter(fakeInput, { key: 'a' }), false)

  await new Promise((r) => setTimeout(r, 65))
  assert.equal(guard.isPostCompositionEnter(fakeInput, { key: 'Enter' }), false)
  detach()
  assert.equal(listeners.size, 0)
})

test('S4-3: patchKeyedList protects focused editing subtree from update and removal', () => {
  function makeNode(key, editing = false) {
    return {
      key,
      tagName: editing ? 'INPUT' : 'DIV',
      dataset: { alKey: key },
      updates: 0,
      contains(target) { return target === this || (this._input && target === this._input) },
    }
  }
  const editingRow = makeNode('row-1', false)
  editingRow._input = { tagName: 'TEXTAREA' }
  const normalRow = makeNode('row-2', false)

  const container = {
    scrollTop: 0,
    children: [editingRow, normalRow],
    get firstElementChild() { return this.children[0] || null },
    getRootNode() { return { activeElement: editingRow._input } },
    removeChild(ch) {
      const idx = this.children.indexOf(ch)
      if (idx >= 0) this.children.splice(idx, 1)
    },
    insertBefore(node, ref) {
      const existingIdx = this.children.indexOf(node)
      if (existingIdx >= 0) this.children.splice(existingIdx, 1)
      const refIdx = ref ? this.children.indexOf(ref) : -1
      if (refIdx >= 0) this.children.splice(refIdx, 0, node)
      else this.children.push(node)
    },
  }
  Object.defineProperty(editingRow, 'nextElementSibling', {
    get() { return container.children[container.children.indexOf(editingRow) + 1] || null },
  })
  Object.defineProperty(normalRow, 'nextElementSibling', {
    get() { return container.children[container.children.indexOf(normalRow) + 1] || null },
  })

  // Remove both items from next list; row-1 must survive because it contains active TEXTAREA, row-2 must be removed.
  patchKeyedList(
    container,
    [{ id: 'row-3' }],
    (it) => it.id,
    (it) => {
      const n = makeNode(it.id, false)
      Object.defineProperty(n, 'nextElementSibling', {
        get() { return container.children[container.children.indexOf(n) + 1] || null },
      })
      return n
    },
    (node) => { node.updates++ },
  )

  assert.equal(editingRow.updates, 0)
  assert.equal(container.children.includes(editingRow), true)
  assert.equal(container.children.includes(normalRow), false)
  assert.equal(container.children.some((c) => c.dataset.alKey === 'row-3'), true)
})

test('S4-4: store tracks per-domain revisions and preserves drafts across updates', () => {
  const store = createAliceStore({ layout: 'console', initialTab: 'tasks' })
  assert.equal(store.getDomainRevision('tasks'), 0)
  assert.equal(store.setDomainRevision('tasks', 7, { epoch: 'ep-1' }), 7)
  assert.equal(store.state.domain.tasks.epoch, 'ep-1')

  store.syncRevisions({ ops: 3, plugins: 5, market: 2, config: 9, unknown: 99 })
  assert.equal(store.getDomainRevision('ops'), 3)
  assert.equal(store.getDomainRevision('plugins'), 5)
  assert.equal(store.getDomainRevision('market'), 2)
  assert.equal(store.getDomainRevision('config'), 9)
  assert.equal(store.getDomainRevision('unknown'), 0)

  store.setDraft('composer:t-1', '保留这段草稿')
  store.notify('tasks')
  assert.equal(store.getDraft('composer:t-1'), '保留这段草稿')
  store.clearDraft('composer:t-1')
  assert.equal(store.getDraft('composer:t-1'), '')
  store.dispose()
})

test('S4-5: motion exports cancelAllAnimations & getActiveAnimationCount', () => {
  assert.equal(typeof cancelAllAnimations, 'function')
  assert.equal(typeof getActiveAnimationCount, 'function')
  cancelAllAnimations()
  assert.equal(getActiveAnimationCount(), 0)
})

test('S4-6: static zero-check invariants, icon assets, and line caps', () => {
  const files = walkUiFiles(UI_DIR)
  assert.ok(files.length >= 12)

  const forbidden = [
    { name: 'innerHTML =', re: /innerHTML\s*=/ },
    { name: 'document.activeElement', re: /document\.activeElement/ },
    { name: '10.5px or 14.5px', re: /10\.5px|14\.5px/ },
    { name: 'infinite animation', re: /\binfinite\b/ },
    { name: 'readyStrip', re: /readyStrip/ },
  ]
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    for (const rule of forbidden) {
      assert.equal(rule.re.test(text), false, `${rule.name} found in ${f}`)
    }
  }

  const iconsText = readFileSync(join(UI_DIR, 'agent-icons.mjs'), 'utf8')
  const vecMatches = iconsText.match(/vector-effect="non-scaling-stroke"/g) || []
  assert.ok(vecMatches.length >= 16, `expected >=16 non-scaling-stroke, got ${vecMatches.length}`)

  assert.equal(existsSync(join(ROOT, 'assets', 'icon-16.svg')), true)
  assert.equal(existsSync(join(ROOT, 'assets', 'icon-32.svg')), true)
  assert.ok(statSync(join(ROOT, 'assets', 'icon.ico')).size <= 22507)

  assert.ok(countLines('src/ui/app.mjs') <= 560, `app.mjs lines=${countLines('src/ui/app.mjs')}`)
  assert.ok(countLines('src/ui/views/armory.mjs') <= 780, `armory.mjs lines=${countLines('src/ui/views/armory.mjs')}`)
  assert.ok(countLines('src/ui/action-registry.mjs') <= 95, `action-registry.mjs lines=${countLines('src/ui/action-registry.mjs')}`)
  assert.ok(countLines('src/proxy.mjs') <= 2489, `proxy.mjs lines=${countLines('src/proxy.mjs')}`)
})
