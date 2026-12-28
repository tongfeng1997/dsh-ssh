import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { test } from 'node:test'

test('dsh-ssh client registers the SSH right-sidebar tab and header opener', async () => {
  const code = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  let captured = null
  const appended = []
  const document = {
    head: { appendChild(node) { appended.push(node) } },
    createElement(tag) { return { tagName: tag, dataset: {}, style: {}, textContent: '', href: '', rel: '', src: '', onload: null, onerror: null } },
    body: { appendChild() {} },
  }
  const window = { __ModuleLoader__: { load(definition) { captured = definition } } }
  vm.runInNewContext(code, { window, document, setTimeout, clearTimeout, URL, URLSearchParams, TextDecoder, console }, { filename: 'client.js' })
  assert.ok(captured)
  assert.equal(captured.id, 'dsh-ssh')
  const React = {
    createElement(type, props, ...children) { return { type, props: { ...(props ?? {}), children } } },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
    useEffect() {},
    useRef(initial) { return { current: initial } },
  }
  const client = captured.factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  })
  const tabTypes = []
  const slotsRegistered = []
  const localeRegistered = []
  const cleanups = []
  let openedKind = null
  const ctx = {
    effect(factory) {
      const cleanup = factory()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    locale: {
      register(namespace, dicts) { localeRegistered.push({ namespace, dicts }); return () => {} },
      bind() { return (key) => key },
    },
    sidebarRightTabs: {
      register(definition) { tabTypes.push(definition); return () => {} },
    },
    sidebarRight: {
      openTab(kind) { openedKind = kind },
    },
    slots: {
      inject(slotName, callback) {
        const dispose = callback()
        return dispose
      },
      register(options, component) {
        slotsRegistered.push({ options, component })
        return () => {}
      },
    },
    get(name) {
      if (name === 'sidebarRight') return ctx.sidebarRight
      if (name === 'connection') return undefined
      return undefined
    },
  }
  client.apply(ctx)
  assert.equal(typeof client.inject[0], 'string')
  assert.ok(client.inject.includes('sidebarRight'))
  assert.ok(client.inject.includes('sidebarRightTabs'))
  assert.equal(tabTypes.length, 1)
  assert.equal(tabTypes[0].id, 'dsh-ssh')
  assert.equal(tabTypes[0].kind, 'ssh')
  assert.equal(tabTypes[0].guide[0].id, 'new')
  assert.equal(slotsRegistered.some((row) => row.options.name === 'sidebar.right.pane.tab' && row.options.key === 'dsh-ssh'), true)
  const header = slotsRegistered.find((row) => row.options.name === 'conversation.session.header.utilities')
  assert.ok(header)
  const element = header.component({})
  element.props.onClick()
  assert.equal(openedKind, 'ssh')
  assert.ok(localeRegistered.length >= 1)
  for (const cleanup of cleanups) cleanup()
})
