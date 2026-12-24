import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChatJournalStore } from '../tavern-plugin/lib/domain/chat-journal-store.js'
import { createChatPersistence } from '../tavern-plugin/lib/domain/chat-persistence.js'
import { createProfileDataStore } from '../tavern-plugin/lib/profile-data-store.js'
import { createGuideLibrary } from '../tavern-plugin/lib/domain/guide-library.js'
import { createConversationGuides, reconcileChatGuides } from '../tavern-plugin/lib/domain/conversation-guides.js'

async function fixture(t, initialChats = { game: [], 'game-two': [] }) {
  const root = await mkdtemp(join(tmpdir(), 'conversation-guides-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let tick = 1000
  const now = () => ++tick
  const persistence = createChatPersistence({ store: createChatJournalStore({ dataRoot: root }) })
  const sessions = new Map()
  for (const [sessionId, guides] of Object.entries(initialChats)) {
    const chatId = 'chat-' + sessionId
    sessions.set(sessionId, chatId)
    await persistence.write({ id: chatId, sessionId, mode: 'story', messages: [], guides })
  }
  const store = createProfileDataStore({ dataRoot: root })
  const library = createGuideLibrary({ store, now })
  const chats = {
    forSession: async sessionId => sessions.has(sessionId) ? await persistence.read(sessions.get(sessionId)) : undefined,
    update: (...args) => persistence.update(...args),
    listLinked: async () => {
      const rows = []
      for (const [sessionId, chatId] of sessions) {
        const selected = await persistence.readSlice(chatId, [], ['sessionId', 'guides'])
        const chat = selected?.chat
        if (Array.isArray(chat?.guides) && chat.guides.length) rows.push({ chatId, sessionId, guides: chat.guides })
      }
      return rows
    }
  }
  const guides = createConversationGuides({
    chats, library, isPlay: chat => ['story', 'script'].includes(chat.mode), now
  })
  const readGuides = async sessionId => (await persistence.read(sessions.get(sessionId))).guides
  return { guides, library, persistence, store, guidesService: guides, readGuides, sessions }
}

const entry = (id, text, group = '', enabled = true, title = '') => ({
  id, title, text, enabled, group, createdAt: 1
})

function perspectiveScheme() {
  return [
    entry('p-first', '正文采用第一人称。', '人称', true, '第一人称'),
    entry('p-second', '正文采用第二人称。', '人称', false, '第二人称'),
    entry('p-third', '正文采用第三人称。', '人称', false, '第三人称'),
    entry('style', '多写心理活动。', '', true, '心理描写')
  ]
}

test('旧版 Guide 库方案读取时迁移为稳定条目并可被新版更新保存', async t => {
  const { library, store } = await fixture(t)
  await store.writeJson('temporary-guide-library.json', {
    version: 1,
    items: [{ id: 'old-scheme', name: '旧方案', guides: ['第一条', '第二条'], createdAt: 10 }]
  })
  const first = await library.list()
  const second = await library.list()
  assert.equal(first.length, 1)
  assert.deepEqual(first[0].entries.map(item => item.text), ['第一条', '第二条'])
  assert.deepEqual(first[0].entries.map(item => item.id), second[0].entries.map(item => item.id))
  assert.ok(first[0].entries.every(item => item.enabled === true && item.group === '' && item.title === ''))
  const saved = await library.update({
    id: 'old-scheme', expected: first[0],
    entries: first[0].entries.map((item, index) => ({ ...item, title: index === 0 ? '标题' : '', enabled: index === 0 }))
  })
  assert.equal(saved.entries[0].title, '标题')
  assert.equal(saved.entries[1].enabled, false)
  assert.deepEqual((await store.readJson('temporary-guide-library.json')).items[0].entries.map(item => item.text), ['第一条', '第二条'])
})

test('Guide 库可直接创建方案，条目支持标题、编辑、排序、删除和组内单选', async t => {
  const { guides, library, readGuides } = await fixture(t)
  const created = await guides.createLibrary({ name: '人称与文风', entries: perspectiveScheme() })
  assert.equal(created.item.entries.length, 4)
  assert.equal((await library.list())[0].id, created.item.id)

  await assert.rejects(
    guides.updateLibrary({
      id: created.item.id, expected: created.item,
      entries: created.item.entries.map(item => ({ ...item, enabled: false }))
    }),
    /单选组“人称”至少需要启用一条/
  )
  await assert.rejects(
    guides.updateLibrary({
      id: created.item.id, expected: created.item,
      entries: created.item.entries.map(item => ({ ...item, enabled: true }))
    }),
    /单选组“人称”只能启用一条/
  )

  await guides.load('game', created.item.id)
  const switched = await guides.updateEntry('game', { id: 'p-third', enabled: true })
  const groupState = switched.filter(item => item.group === '人称').map(item => [item.id, item.enabled])
  assert.deepEqual(groupState, [['p-first', false], ['p-second', false], ['p-third', true]])
  await assert.rejects(guides.updateEntry('game', { id: 'p-third', enabled: false }), /只能启用一条，不能全部关闭/)

  const edited = await guides.updateEntry('game', { id: 'p-third', title: '她', text: '正文采用第三人称限知。' })
  const third = edited.find(item => item.id === 'p-third')
  assert.equal(third.title, '她')
  assert.equal(third.text, '正文采用第三人称限知。')

  const moved = await guides.move('game', { id: 'style', direction: 'up' })
  assert.deepEqual(moved.map(item => item.id), ['p-first', 'p-second', 'style', 'p-third'])
  const libraryItem = (await library.list())[0]
  assert.deepEqual(libraryItem.entries.map(item => item.id), ['p-first', 'p-second', 'style', 'p-third'])

  const removed = await guides.remove('game', { id: 'style' })
  assert.deepEqual(removed.map(item => item.id), ['p-first', 'p-second', 'p-third'])
  assert.deepEqual((await library.list())[0].entries.map(item => item.id), ['p-first', 'p-second', 'p-third'])
  assert.equal((await readGuides('game')).length, 3)
})

test('库与多个加载该方案的对局双向同步，包括调整文字、排序、开关与删除', async t => {
  const { guides, library, readGuides } = await fixture(t)
  const created = await guides.createLibrary({ name: '共享方案', entries: perspectiveScheme() })
  await guides.load('game', created.item.id)
  await guides.load('game-two', created.item.id)

  // A 局切换人称：库与 B 局一起变为第三人称。
  await guides.updateEntry('game', { id: 'p-third', enabled: true })
  for (const sessionId of ['game', 'game-two']) {
    const rows = (await readGuides(sessionId)).filter(item => item.group === '人称')
    assert.deepEqual(rows.map(item => [item.id, item.enabled]), [['p-first', false], ['p-second', false], ['p-third', true]])
  }
  assert.equal((await library.list())[0].entries.find(item => item.id === 'p-third').enabled, true)

  // B 局改文字、调序：库与 A 局一并变化。
  await guides.updateEntry('game-two', { id: 'p-third', text: 'B 局改写的第三人称规则。' })
  await guides.move('game-two', { id: 'p-third', direction: 'up' })
  for (const sessionId of ['game', 'game-two']) {
    const rows = await readGuides(sessionId)
    assert.deepEqual(rows.map(item => item.id), ['p-first', 'p-third', 'p-second', 'style'])
    assert.equal(rows.find(item => item.id === 'p-third').text, 'B 局改写的第三人称规则。')
  }

  // 库内编辑姓名与内容直接同步到所有关联局。
  const current = (await library.list())[0]
  const renamed = await guides.updateLibrary({
    id: current.id, expected: current, name: '人称方案新名',
    entries: current.entries.map(item => item.id === 'style' ? { ...item, text: '库内改写。' } : item)
  })
  assert.equal(renamed.item.name, '人称方案新名')
  for (const sessionId of ['game', 'game-two']) {
    const rows = await readGuides(sessionId)
    assert.equal(rows.find(item => item.id === 'style').text, '库内改写。')
    assert.equal(rows.find(item => item.id === 'style').schemeName, '人称方案新名')
  }

  // 在 A 局删除单选组当前生效条目：剩余条目自动选下一条，B 局和库同步。
  await guides.remove('game', { id: 'p-third' })
  for (const sessionId of ['game', 'game-two']) {
    const rows = (await readGuides(sessionId)).filter(item => item.group === '人称')
    assert.deepEqual(rows.map(item => [item.id, item.enabled]), [['p-first', true], ['p-second', false]])
  }
  assert.deepEqual((await library.list())[0].entries.map(item => item.id), ['p-first', 'p-second', 'style'])
})

test('局内本地 Guide 不与方案或他局同步，停用条目保留且不参与注入', async t => {
  const { guides, library, readGuides } = await fixture(t)
  await guides.add('game', { title: '本局', text: '本局自己的规则' })
  const created = await guides.createLibrary({ name: '方案', entries: perspectiveScheme() })
  await guides.load('game', created.item.id)
  await guides.load('game-two', created.item.id)
  await guides.add('game', { text: '后加本地规则' })

  let rows = await readGuides('game')
  assert.equal(rows[0].schemeId, undefined)
  assert.equal(rows[rows.length - 1].schemeId, undefined)
  const localId = rows[rows.length - 1].id
  await guides.updateEntry('game', { id: localId, text: '只改本局本地' })
  assert.equal((await readGuides('game-two')).some(item => item.text === '只改本局本地'), false)
  assert.equal((await library.list())[0].entries.some(item => item.text === '只改本局本地'), false)

  await assert.rejects(guides.move('game', { id: localId, direction: 'up' }), /只能在所属方案或本局条目内调整顺序/)
  const moved = await guides.move('game', { id: 'p-first', direction: 'down' })
  assert.deepEqual(moved.filter(item => item.schemeId).map(item => item.id), ['p-second', 'p-first', 'p-third', 'style'])
  assert.equal(moved[moved.length - 1].id, localId)

  const disabled = await guides.updateEntry('game', { id: 'style', enabled: false })
  assert.equal(disabled.find(item => item.id === 'style').enabled, false)
  assert.equal((await readGuides('game-two')).find(item => item.id === 'style').enabled, false)
  const localDisabled = await guides.updateEntry('game', { id: localId, enabled: false })
  assert.equal(localDisabled.find(item => item.id === localId).enabled, false)
  assert.equal((await readGuides('game-two')).some(item => item.id === localId), false)
})

test('从本局移除共享方案只解除本局绑定，删除方案会从所有关联局移除', async t => {
  const { guides, library, readGuides } = await fixture(t)
  await guides.add('game', { text: '保留的本地规则' })
  const created = await guides.createLibrary({ name: '方案', entries: perspectiveScheme() })
  await guides.load('game', created.item.id)
  await guides.load('game-two', created.item.id)

  const usage = await guides.listLibrary()
  assert.equal(usage.usage[created.item.id], 2)

  await guides.unlink('game', created.item.id)
  const localRows = await readGuides('game')
  assert.equal(localRows.length, 1)
  assert.equal(localRows[0].schemeId, undefined)
  assert.equal((await readGuides('game-two')).length, 4)
  assert.equal((await library.list()).length, 1)

  await guides.deleteLibrary({ id: created.item.id, expected: created.item })
  assert.deepEqual(await readGuides('game-two'), [])
  assert.deepEqual((await readGuides('game')).map(item => item.text), ['保留的本地规则'])
  assert.equal((await library.list()).length, 0)

  const updated = await guides.listLibrary()
  assert.deepEqual(updated.usage, {})
})

test('单局保存为方案会把本局 Guide 转为共享条目，已有共享方案时不允许另存覆盖', async t => {
  const { guides, library, readGuides } = await fixture(t)
  await guides.add('game', '本地规则一')
  await guides.add('game', '本地规则二')
  const saved = await guides.save('game', '保存的方案')
  assert.equal(saved.name, '保存的方案')
  let rows = await readGuides('game')
  assert.ok(rows.length === 2 && rows.every(item => item.schemeId === saved.id))
  await guides.load('game-two', saved.id)
  await guides.updateEntry('game-two', { id: rows[0].id, text: '从第二局同步修改' })
  assert.equal((await readGuides('game'))[0].text, '从第二局同步修改')
  assert.equal((await library.list()).length, 1)
  await assert.rejects(guides.save('game', '再次另存'), /已有共享方案/)
})

test('公共 reconcile 只替换所属方案块并保留本地和其他方案', () => {
  const schemeA = { id: 'a', name: 'A', entries: [entry('a2', 'A2'), entry('a1', 'A1')] }
  const schemeB = { id: 'b', name: 'B', entries: [entry('b1', 'B1')] }
  const local = { ...entry('local', '本地'), createdAt: 1, schemeId: undefined }
  const guides = [
    local,
    { ...entry('a1', 'old'), schemeId: 'a', schemeName: 'A' },
    { ...entry('b1', 'B1'), schemeId: 'b', schemeName: 'B' },
    { ...entry('a2', 'old'), schemeId: 'a', schemeName: 'A' }
  ]
  const next = reconcileChatGuides(guides, schemeA)
  assert.deepEqual(next.map(item => item.id), ['local', 'a2', 'a1', 'b1'])
  assert.deepEqual(next.map(item => item.schemeId), [undefined, 'a', 'a', 'b'])
  assert.deepEqual(next.find(item => item.id === 'b1'), guides[2])
  const otherSchemeOrder = reconcileChatGuides(next, schemeB)
  assert.deepEqual(otherSchemeOrder.map(item => item.id), ['local', 'a2', 'a1', 'b1'])
})
