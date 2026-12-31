import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true, url: 'http://127.0.0.1/' })
for (const [key, value] of Object.entries({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement, Event: dom.window.Event, MouseEvent: dom.window.MouseEvent,
  IS_REACT_ACT_ENVIRONMENT: true
})) Object.defineProperty(globalThis, key, { value, writable: true, configurable: true })
const React = (await import('react')).default
const { act } = await import('react')
const { createRoot } = await import('react-dom/client')

const source = await readFile(new URL('../tavern-plugin/src/client/features/guide-library.js', import.meta.url), 'utf8')

const schemeEntries = [
  { id: 'p-first', title: '第一人称', text: '正文采用第一人称。', enabled: true, group: '人称', createdAt: 1 },
  { id: 'p-second', title: '第二人称', text: '正文采用第二人称。', enabled: false, group: '人称', createdAt: 1 },
  { id: 'p-third', title: '第三人称', text: '正文采用第三人称。', enabled: false, group: '人称', createdAt: 1 },
  { id: 'style', title: '心理描写', text: '多写心理活动。', enabled: true, group: '', createdAt: 1 }
]
const scheme = { id: 'scheme-one', name: '人称方案', entries: schemeEntries, guides: schemeEntries.map(item => item.text), createdAt: 1, updatedAt: 2 }

function setInputValue(dom, input, value) {
  const prototype = input.tagName === 'TEXTAREA' ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value)
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
}
function click(dom, element) {
  element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
}
function button(root, text) {
  return [...root.querySelectorAll('button')].find(item => item.textContent.trim() === text)
}
function buttons(root, text) {
  return [...root.querySelectorAll('button')].filter(item => item.textContent.trim() === text)
}
function flush() { return new Promise(resolve => setImmediate(resolve)) }

async function mountComponent(t, componentName, props, rpc) {
  const container = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(container)
  const invalidated = []
  const events = []
  const context = vm.createContext({
    React, console, crypto: globalThis.crypto, Promise,
    window: dom.window, document: dom.window.document,
    rpc, liveTavernView: { invalidate: id => invalidated.push(id) },
    useTavernConfirm: () => async () => true,
    tavernDataChangeAffects: () => true,
    notifyTavernDataChanged: (...args) => events.push(args),
    PanelLoading: () => React.createElement('div', null, 'loading'),
    EmptyState: () => React.createElement('div', null, 'empty'),
    DshPanelHeader: ({ title, children }) => React.createElement('div', { className: 'dsh-ui-panel-head' },
      React.createElement('h2', { className: 'dsh-ui-panel-title' }, title), children)
  })
  vm.runInContext(source, context)
  const root = createRoot(container)
  await act(async () => root.render(React.createElement(context[componentName], props)))
  await act(async () => { await flush() })
  t.after(async () => {
    await act(async () => root.unmount())
    container.remove()
  })
  return { dom, context, root, invalidated, events }
}

test('Guide 库界面可直接进入新建与编辑，单选组只保留一条并可保存同步', async t => {
  const calls = []
  let item = structuredClone(scheme)
  const rpc = async (method, args, sessionId) => {
    calls.push({ method, args, sessionId })
    if (method === 'listGuideLibrary') return { items: item ? [structuredClone(item)] : [], usage: { [scheme.id]: 2 }, cardUsage: { [scheme.id]: 2 } }
    if (method === 'updateGuideLibrary') {
      item = { ...item, name: args.name, entries: args.entries, updatedAt: 3 }
      return { item: structuredClone(item), affected: 2, failed: 0 }
    }
    if (method === 'createGuideLibrary') {
      item = { id: 'new-scheme', name: args.name, entries: args.entries, guides: args.entries.map(entry => entry.text), createdAt: 5, updatedAt: 5 }
      return { item: structuredClone(item), affected: 0, failed: 0 }
    }
    throw new Error('unexpected rpc ' + method)
  }
  const h = await mountComponent(t, 'GuideLibraryTab', { scope: { sessionId: 'game-one' } }, rpc)
  const doc = h.dom.window.document
  assert.match(doc.body.textContent, /人称方案/)
  assert.match(doc.body.textContent, /启用 2 条/)
  assert.equal(doc.body.textContent.includes('默认启用'), false, '方案卡不再显示默认前缀')
  assert.match(doc.body.textContent, /2 张卡使用/)
  assert.match(doc.body.textContent, /开关和单选按角色卡保存，停用的条目不进入提示词。/)
  assert.equal(doc.body.textContent.includes('Guide 会持续参与正文'), false, '精简说明删除冗余介绍')
  assert.equal(doc.querySelector('.dsh-tavern-guide-library-top-actions').classList.contains('dsh-tavern-library-head-actions'), true, '新建方案与刷新放入标题行右侧')
  assert.equal(doc.body.textContent.includes('正文采用第一人称。'), false, '方案展示默认折叠正文')
  assert.equal(doc.body.textContent.includes('单选组：人称'), false, '方案默认折叠条目标签')
  assert.equal(doc.querySelector('.dsh-tavern-guide-entries'), null, '方案默认折叠条目列表')
  assert.equal(button(doc, '编辑方案'), undefined, '方案默认折叠操作区')
  const schemeToggle = doc.querySelector('.dsh-tavern-guide-scheme-toggle')
  assert.ok(schemeToggle)
  assert.equal(schemeToggle.getAttribute('aria-expanded'), 'false')
  assert.equal(schemeToggle.textContent, '▶')
  await act(async () => { click(h.dom, schemeToggle) })
  assert.equal(doc.querySelector('.dsh-tavern-guide-scheme-toggle').getAttribute('aria-expanded'), 'true')
  const actionRow = doc.querySelector('.dsh-tavern-guide-actions')
  const entryList = doc.querySelector('.dsh-tavern-guide-entries')
  assert.ok(actionRow, '展开后显示方案操作按钮')
  assert.equal(actionRow.nextElementSibling, entryList, '方案操作按钮挪到所有条目的上方')
  assert.ok(button(doc, '加载到本局'))
  assert.ok(button(doc, '编辑方案'))
  assert.equal(doc.body.textContent.includes('单选组：'), false, '条目组标签不再显示单选组前缀')
  assert.deepEqual([...doc.querySelectorAll('.dsh-tavern-guide-tag')].map(tag => tag.textContent), ['人称', '人称', '人称'])
  assert.deepEqual([...doc.querySelectorAll('.dsh-tavern-guide-status')].map(tag => tag.textContent), ['启用', '停用', '停用', '启用'])
  assert.equal(doc.body.textContent.includes('默认启用'), false)
  assert.equal(doc.body.textContent.includes('默认停用'), false)
  const firstHeader = doc.querySelector('.dsh-tavern-guide-entry-header')
  assert.match(firstHeader.textContent, /第一人称\s*9 字/, '字数紧跟在条目名称右边')
  assert.equal(doc.querySelector('.dsh-tavern-guide-body-summary'), null, '不再单独占一行显示折叠说明')
  assert.equal(firstHeader.querySelector('.dsh-tavern-guide-disclosure').textContent, '▶')
  assert.equal(firstHeader.querySelector('.dsh-tavern-guide-disclosure').getAttribute('aria-label'), '展开正文')
  await act(async () => { click(h.dom, firstHeader.querySelector('.dsh-tavern-guide-disclosure')) })
  assert.match(doc.body.textContent, /正文采用第一人称。/)
  assert.equal(doc.querySelector('.dsh-tavern-guide-disclosure').textContent, '▼')
  assert.equal(doc.querySelector('.dsh-tavern-guide-disclosure').getAttribute('aria-label'), '收起正文')
  await act(async () => { click(h.dom, doc.querySelector('.dsh-tavern-guide-disclosure')) })
  assert.equal(doc.body.textContent.includes('正文采用第一人称。'), false)
  await act(async () => { click(h.dom, doc.querySelector('.dsh-tavern-guide-scheme-toggle')) })
  assert.equal(doc.querySelector('.dsh-tavern-guide-entries'), null, '方案可再次收起')
  assert.equal(button(doc, '编辑方案'), undefined)
  await act(async () => { click(h.dom, doc.querySelector('.dsh-tavern-guide-scheme-toggle')) })

  await act(async () => { click(h.dom, button(doc, '编辑方案')) })
  assert.equal(button(doc, '加载到本局'), undefined, '编辑方案时不再在下方重复显示方案卡片')
  assert.equal(button(doc, '编辑方案'), undefined)
  assert.ok([...doc.querySelectorAll('input')].some(input => input.value === '人称方案'), '编辑界面应带出方案名')
  const radios = [...doc.querySelectorAll('input[type="radio"]')]
  assert.equal(radios.length, 3)
  assert.deepEqual(radios.map(input => input.checked), [true, false, false])
  await act(async () => { click(h.dom, radios[2]) })
  assert.deepEqual(radios.map(input => input.checked), [false, false, true], '选择第三人称后另外两条自动关闭')
  assert.equal(doc.querySelectorAll('textarea').length, 0, '编辑方案默认也不直接展开长正文')
  assert.equal(buttons(doc, '展开正文').length, 4)
  await act(async () => { click(h.dom, buttons(doc, '展开正文')[0]) })
  assert.equal(doc.querySelectorAll('textarea').length, 1)
  assert.equal(doc.querySelector('textarea').value, '正文采用第一人称。')
  assert.ok(button(doc, '收起正文'))
  await act(async () => { click(h.dom, button(doc, '保存方案')); await flush() })
  const save = calls.find(call => call.method === 'updateGuideLibrary')
  assert.ok(save)
  assert.equal(save.args.id, 'scheme-one')
  assert.deepEqual(save.args.entries.filter(entry => entry.group === '人称').map(entry => [entry.id, entry.enabled]), [
    ['p-first', false], ['p-second', false], ['p-third', true]
  ])
  assert.match(doc.body.textContent, /正文和结构已同步到 2 个对局/)

  await act(async () => { click(h.dom, button(doc, '新建方案')) })
  const nameLabel = [...doc.querySelectorAll('label')].find(label => label.textContent.includes('方案名称'))
  const nameInput = nameLabel.querySelector('input')
  const textArea = doc.querySelector('textarea')
  await act(async () => { setInputValue(h.dom, nameInput, '新方案'); await flush() })
  await act(async () => { setInputValue(h.dom, textArea, '统一第三人称限知。'); await flush() })
  assert.equal(doc.body.textContent.includes('方案至少需要一条条目'), false)
  const create = button(doc, '保存方案')
  assert.equal(create.disabled, false)
  await act(async () => { click(h.dom, create); await flush() })
  const createCall = calls.find(call => call.method === 'createGuideLibrary')
  assert.ok(createCall)
  assert.equal(createCall.args.name, '新方案')
  assert.equal(createCall.args.entries[0].text, '统一第三人称限知。')
})

test('Guide 库可复制方案为独立副本，并提示只影响副本', async t => {
  const calls = []
  let items = [structuredClone(scheme)]
  const rpc = async (method, args, sessionId) => {
    calls.push({ method, args, sessionId })
    if (method === 'listGuideLibrary') return { items: structuredClone(items), usage: { [scheme.id]: 2 }, cardUsage: { [scheme.id]: 1 } }
    if (method === 'duplicateGuideLibrary') {
      const source = items.find(item => item.id === args.id)
      const copy = { ...structuredClone(source), id: 'scheme-copy', name: source.name + '（副本）', createdAt: 5, updatedAt: 5 }
      items = [...items, copy]
      return { item: structuredClone(copy), affected: 0, failed: 0 }
    }
    throw new Error('unexpected rpc ' + method)
  }
  const h = await mountComponent(t, 'GuideLibraryTab', { scope: { sessionId: 'game-one' } }, rpc)
  const doc = h.dom.window.document
  assert.match(doc.body.textContent, /1 张卡使用/)
  assert.equal(doc.querySelector('.dsh-tavern-guide-entries'), null, '方案默认折叠')
  await act(async () => { click(h.dom, doc.querySelector('.dsh-tavern-guide-scheme-toggle')) })
  await act(async () => { click(h.dom, button(doc, '复制方案')); await flush() })
  const duplicate = calls.find(call => call.method === 'duplicateGuideLibrary')
  assert.ok(duplicate)
  assert.equal(duplicate.args.id, scheme.id)
  assert.equal(duplicate.args.expected.id, scheme.id)
  assert.match(doc.body.textContent, /已创建独立副本「人称方案（副本）」，修改它不会影响原方案/)
  assert.match(doc.body.textContent, /人称方案（副本）/)
})

test('局内 Guide 分组显示共享方案和本局条目，支持单选开关、排序、编辑与确认删除', async t => {
  const calls = []
  const rpc = async (method, args, sessionId) => {
    calls.push({ method, args, sessionId })
    if (method === 'listGuideLibrary') return { items: [structuredClone(scheme)], usage: { [scheme.id]: 2 }, cardUsage: { [scheme.id]: 1 } }
    if (method === 'updateGuideEntry' || method === 'deleteGuide' || method === 'moveGuide' || method === 'unlinkGuideLibrary') return { guides: [] }
    throw new Error('unexpected rpc ' + method)
  }
  const guides = [
    { id: 'local-one', title: '本局', text: '只在本局生效。', enabled: true, group: '', createdAt: 1 },
    ...schemeEntries.map(entry => ({ ...entry, schemeId: scheme.id, schemeName: scheme.name }))
  ]
  const h = await mountComponent(t, 'GuideInGameSection', {
    sessionId: 'game-one', guides, openGuideLibrary: () => {}
  }, rpc)
  const doc = h.dom.window.document
  assert.match(doc.body.textContent, /本局单独条目/)
  assert.match(doc.body.textContent, /人称方案/)
  assert.equal(doc.body.textContent.includes('内容共享'), false, '不再显示内容共享文案')
  assert.equal(doc.body.textContent.includes('开关随角色卡'), false, '不再显示开关随角色卡说明')
  assert.equal(doc.body.textContent.includes('共享'), false, '条目与方案标题不再显示共享文案')
  assert.equal(button(doc, '打开 Guide 库 ↗'), undefined, '单个方案内不再提供打开 Guide 库按钮')
  const schemeBlock = [...doc.querySelectorAll('.fork-status-guide-block')].find(block => block.textContent.includes('人称方案'))
  assert.ok(schemeBlock)
  const schemeTitleRow = schemeBlock.querySelector('.fork-status-guide-block-title')
  const unlinkButton = [...schemeTitleRow.querySelectorAll('button')].find(item => item.textContent.trim() === '从本局移除')
  assert.ok(unlinkButton, '从本局移除与方案名称在同一行')
  assert.equal(schemeBlock.querySelectorAll('.fork-status-guide-enable').length, 0, '共享方案默认折叠全部条目')
  assert.equal(doc.querySelectorAll('input[type="radio"]').length, 0)
  assert.equal(doc.body.textContent.includes('只在本局生效。'), false, '局内 Guide 默认折叠正文')
  assert.equal(doc.body.textContent.includes('正文已折叠'), false, '去掉正文已折叠文案')
  const localHead = doc.querySelector('.fork-status-guide-entry-head')
  assert.equal(localHead.textContent, '本局▶↑↓编辑删除', '局内条目只留控件、标题与图标')
  assert.equal(localHead.querySelector('.fork-status-guide-entry-count'), null)
  const localDisclosure = localHead.querySelector('.fork-status-guide-entry-toggle')
  assert.equal(localDisclosure.textContent, '▶')
  assert.equal(localDisclosure.getAttribute('aria-label'), '展开正文')
  assert.equal(doc.querySelector('.fork-status-guide-entry-body'), null, '不再保留独立的三行正文区')
  await act(async () => { click(h.dom, localDisclosure) })
  assert.match(doc.body.textContent, /只在本局生效。/)
  const localToggleExpanded = doc.querySelector('.fork-status-guide-entry-toggle')
  assert.equal(localToggleExpanded.textContent, '▼')
  assert.equal(localToggleExpanded.getAttribute('aria-label'), '收起正文')
  await act(async () => { click(h.dom, localToggleExpanded) })
  assert.equal(doc.body.textContent.includes('只在本局生效。'), false)
  await act(async () => { click(h.dom, schemeTitleRow.querySelector('.fork-status-guide-block-toggle')) })
  assert.equal(doc.body.textContent.includes('共享'), false, '展开共享方案后也不显示共享文案')
  assert.equal(doc.body.textContent.includes('正文已折叠'), false)
  assert.equal(doc.querySelectorAll('input[type="radio"]').length, 3)
  assert.equal(doc.querySelectorAll('input[type="checkbox"]').length, 2)
  const schemeEntryHead = [...doc.querySelectorAll('.fork-status-guide-entry-head')].find(head => head.textContent.includes('第一人称'))
  assert.equal(schemeEntryHead.textContent, '人称第一人称▶↑↓编辑删除', '共享方案条目去掉状态、组前缀和字数，只留三角图标')
  for (const hidden of ['启用', '停用', '选中', '单选组：', '字', '展开正文']) {
    assert.equal(schemeEntryHead.textContent.includes(hidden), false, `局内条目不显示「${hidden}」`)
  }
  await act(async () => { click(h.dom, doc.querySelectorAll('input[type="radio"]')[2]); await flush() })
  const toggled = calls.find(call => call.method === 'updateGuideEntry')
  assert.equal(toggled.args.id, 'p-third')
  assert.equal(toggled.args.enabled, true)
  assert.match(doc.body.textContent, /已更新此角色卡的开关。/)
  await act(async () => { click(h.dom, doc.querySelector('input[type="checkbox"]')); await flush() })
  const localToggle = calls.filter(call => call.method === 'updateGuideEntry').at(-1)
  assert.equal(localToggle.args.id, 'local-one')
  assert.equal(localToggle.args.enabled, false)
  const deleteButtons = [...doc.querySelectorAll('[aria-label="删除这条 Guide"]')]
  await act(async () => { click(h.dom, deleteButtons[deleteButtons.length - 1]); await flush() })
  assert.ok(calls.some(call => call.method === 'deleteGuide' && call.args.id === 'style'))
})

test('局内 Guide 开关立即显示新状态，保存失败时回退', async t => {
  const calls = []
  const pending = []
  let rejectNext = false
  const rpc = async (method, args, sessionId) => {
    calls.push({ method, args, sessionId })
    if (method === 'listGuideLibrary') return { items: [structuredClone(scheme)], usage: { [scheme.id]: 2 }, cardUsage: { [scheme.id]: 1 } }
    if (method === 'updateGuideEntry') {
      if (rejectNext) throw new Error('保存失败')
      return new Promise(resolve => pending.push(resolve))
    }
    throw new Error('unexpected rpc ' + method)
  }
  const guides = schemeEntries.map(entry => ({ ...entry, schemeId: scheme.id, schemeName: scheme.name }))
  const h = await mountComponent(t, 'GuideInGameSection', {
    sessionId: 'game-one', guides, openGuideLibrary: () => {}
  }, rpc)
  const doc = h.dom.window.document
  await act(async () => { click(h.dom, doc.querySelector('.fork-status-guide-block-toggle')) })
  const radios = () => [...doc.querySelectorAll('input[type="radio"]')]
  assert.deepEqual(radios().map(input => input.checked), [true, false, false])
  await act(async () => { click(h.dom, radios()[1]); await flush() })
  assert.deepEqual(radios().map(input => input.checked), [false, true, false], '请求未返回时单选组已显示新选择')
  assert.equal(doc.body.textContent.includes('已更新此角色卡的开关。'), false)
  await act(async () => { pending.shift()({ guides: [] }); await flush() })
  assert.deepEqual(radios().map(input => input.checked), [false, true, false], '响应返回后保持新选择')
  assert.ok(calls.some(call => call.method === 'updateGuideEntry' && call.args.id === 'p-second' && call.args.enabled === true))

  const styleBox = doc.querySelector('input[type="checkbox"]')
  await act(async () => { click(h.dom, styleBox); await flush() })
  assert.equal(styleBox.checked, false, '普通条目也立即反映开关')
  await act(async () => { pending.shift()({ guides: [] }); await flush() })

  rejectNext = true
  await act(async () => { click(h.dom, radios()[2]); await flush() })
  assert.deepEqual(radios().map(input => input.checked), [true, false, false], '保存失败后恢复原选择')
  assert.match(doc.body.textContent, /保存失败/)
  assert.equal(pending.length, 0)
})
