import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChatJournalStore } from '../tavern-plugin/lib/domain/chat-journal-store.js'
import { createChatPersistence } from '../tavern-plugin/lib/domain/chat-persistence.js'
import { createProfileDataStore } from '../tavern-plugin/lib/profile-data-store.js'
import { createGuideLibrary } from '../tavern-plugin/lib/domain/guide-library.js'
import { createGuideCardPreferences } from '../tavern-plugin/lib/domain/guide-card-preferences.js'
import { createConversationGuides, reconcileChatGuides, resolveGuideCardStates } from '../tavern-plugin/lib/domain/conversation-guides.js'

async function fixture(t, initialChats = { game: [], 'game-two': [] }, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'conversation-guides-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let tick = 1000
  const now = () => ++tick
  const persistence = createChatPersistence({ store: createChatJournalStore({ dataRoot: root }) })
  const sessions = new Map()
  for (const [sessionId, guides] of Object.entries(initialChats)) {
    const chatId = 'chat-' + sessionId
    sessions.set(sessionId, chatId)
    const cardPath = options.cards?.[sessionId] || 'cards/' + sessionId + '.json'
    await persistence.write({ id: chatId, sessionId, mode: 'story', messages: [], guides, cardPath })
    if (options.updatedAt?.[sessionId]) {
      await persistence.update(chatId, chat => { chat.updatedAt = options.updatedAt[sessionId]; return chat }, { touchUpdatedAt: false })
    }
  }
  const store = createProfileDataStore({ dataRoot: root })
  const library = createGuideLibrary({ store, now })
  const preferences = createGuideCardPreferences({ store, now })
  const chats = {
    forSession: async sessionId => sessions.has(sessionId) ? await persistence.read(sessions.get(sessionId)) : undefined,
    update: (...args) => persistence.update(...args),
    listLinked: async () => {
      const rows = []
      for (const [sessionId, chatId] of sessions) {
        const selected = await persistence.readSlice(chatId, [], ['sessionId', 'guides', 'cardPath', 'cardId', 'updatedAt'])
        const chat = selected?.chat
        if (Array.isArray(chat?.guides) && chat.guides.length) {
          rows.push({ chatId, sessionId, cardPath: chat.cardPath || chat.cardId, updatedAt: Number(chat.updatedAt) || 0, guides: chat.guides })
        }
      }
      return rows
    }
  }
  const guides = createConversationGuides({
    chats, library, preferences, isPlay: chat => ['story', 'script'].includes(chat.mode), now
  })
  const readGuides = async sessionId => (await persistence.read(sessions.get(sessionId))).guides
  return { guides, library, persistence, store, sessions, preferences, readPrefs: () => preferences.read(), readGuides }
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

const groupState = (rows, name = '人称') => rows.filter(item => item.group === name).map(item => [item.id, item.enabled])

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
  assert.deepEqual(groupState(switched), [['p-first', false], ['p-second', false], ['p-third', true]])
  await assert.rejects(guides.updateEntry('game', { id: 'p-third', enabled: false }), /只能启用一条，不能全部关闭/)

  const edited = await guides.updateEntry('game', { id: 'p-third', title: '她', text: '正文采用第三人称限知。' })
  assert.equal(edited.find(item => item.id === 'p-third').title, '她')
  assert.equal(edited.find(item => item.id === 'p-third').text, '正文采用第三人称限知。')

  const moved = await guides.move('game', { id: 'style', direction: 'up' })
  assert.deepEqual(moved.map(item => item.id), ['p-first', 'p-second', 'style', 'p-third'])
  assert.deepEqual((await library.list())[0].entries.map(item => item.id), ['p-first', 'p-second', 'style', 'p-third'])

  const removed = await guides.remove('game', { id: 'style' })
  assert.deepEqual(removed.map(item => item.id), ['p-first', 'p-second', 'p-third'])
  assert.deepEqual((await library.list())[0].entries.map(item => item.id), ['p-first', 'p-second', 'p-third'])
  assert.equal((await readGuides('game')).length, 3)
})

test('开关按角色卡保存：同卡多存档共用，不同卡独立；正文、顺序和删除由方案共享', async t => {
  const cards = { game: 'cards/a.json', 'game-same': 'cards/a.json', 'game-two': 'cards/b.json', 'game-three': 'cards/b.json' }
  const { guides, library, readGuides, readPrefs } = await fixture(t, {
    game: [], 'game-same': [], 'game-two': [], 'game-three': []
  }, { cards })
  const created = await guides.createLibrary({ name: '共享方案', entries: perspectiveScheme() })
  for (const sessionId of Object.keys(cards)) await guides.load(sessionId, created.item.id)

  // A 卡切到第三人称：同卡的另一个存档跟随，B 卡保持不变，库里的默认值也不被改写。
  await guides.updateEntry('game', { id: 'p-third', enabled: true })
  assert.deepEqual(groupState(await readGuides('game')), [['p-first', false], ['p-second', false], ['p-third', true]])
  assert.deepEqual(groupState(await readGuides('game-same')), [['p-first', false], ['p-second', false], ['p-third', true]])
  assert.deepEqual(groupState(await readGuides('game-two')), [['p-first', true], ['p-second', false], ['p-third', false]])
  assert.deepEqual(groupState(await readGuides('game-three')), [['p-first', true], ['p-second', false], ['p-third', false]])
  assert.deepEqual(groupState((await library.list())[0].entries), [['p-first', true], ['p-second', false], ['p-third', false]])

  // B 卡切到第二人称，只影响 B 卡自己的两个存档。
  await guides.updateEntry('game-two', { id: 'p-second', enabled: true })
  assert.deepEqual(groupState(await readGuides('game')), [['p-first', false], ['p-second', false], ['p-third', true]])
  assert.deepEqual(groupState(await readGuides('game-two')), [['p-first', false], ['p-second', true], ['p-third', false]])
  assert.deepEqual(groupState(await readGuides('game-three')), [['p-first', false], ['p-second', true], ['p-third', false]])

  // 改文字和调序仍同步所有卡与所有存档，并保留每张卡各自的人称选择。
  await guides.updateEntry('game-two', { id: 'p-third', text: 'B 卡改写的第三人称规则。' })
  await guides.move('game-two', { id: 'p-third', direction: 'up' })
  for (const sessionId of Object.keys(cards)) {
    const rows = await readGuides(sessionId)
    assert.deepEqual(rows.map(item => item.id), ['p-first', 'p-third', 'p-second', 'style'])
    assert.equal(rows.find(item => item.id === 'p-third').text, 'B 卡改写的第三人称规则。')
  }
  assert.deepEqual(groupState(await readGuides('game-three')), [['p-first', false], ['p-third', false], ['p-second', true]])
  assert.equal((await readGuides('game')).find(item => item.id === 'p-third').enabled, true)

  const current = (await library.list())[0]
  const updated = await guides.updateLibrary({
    id: current.id, expected: current, name: '人称方案新名',
    entries: current.entries.map(item => item.id === 'style' ? { ...item, text: '库内改写。' } : item)
  })
  assert.equal(updated.item.name, '人称方案新名')
  for (const sessionId of Object.keys(cards)) {
    const rows = await readGuides(sessionId)
    assert.equal(rows.find(item => item.id === 'style').text, '库内改写。')
    assert.equal(rows.find(item => item.id === 'style').schemeName, '人称方案新名')
  }
  // 删除当前由 A 卡选中的条目：A 卡回退到方案默认项，B 卡仍保留自己选中的第二人称。
  await guides.remove('game', { id: 'p-third' })
  assert.deepEqual(groupState(await readGuides('game')), [['p-first', true], ['p-second', false]])
  assert.deepEqual(groupState(await readGuides('game-same')), [['p-first', true], ['p-second', false]])
  assert.deepEqual(groupState(await readGuides('game-two')), [['p-first', false], ['p-second', true]])
  assert.deepEqual(groupState(await readGuides('game-three')), [['p-first', false], ['p-second', true]])
  assert.deepEqual((await library.list())[0].entries.map(item => item.id), ['p-first', 'p-second', 'style'])

  const prefs = await readPrefs()
  assert.ok(prefs['card:cards/a.json'][created.item.id])
  assert.ok(prefs['card:cards/b.json'][created.item.id])
})

test('库里的启用开关只作为新卡和新条目的默认值，不覆盖已有角色卡选择', async t => {
  const { guides, library, readGuides } = await fixture(t, { game: [], 'game-two': [] }, {
    cards: { game: 'cards/a.json', 'game-two': 'cards/b.json' }
  })
  const created = await guides.createLibrary({ name: '默认值方案', entries: perspectiveScheme() })
  await guides.load('game', created.item.id)
  await guides.updateEntry('game', { id: 'p-third', enabled: true })

  const current = (await library.list())[0]
  const changedDefaults = current.entries.map(item => {
    if (item.id === 'p-first') return { ...item, enabled: false }
    if (item.id === 'p-second') return { ...item, enabled: true }
    if (item.id === 'style') return { ...item, enabled: false }
    return item
  })
  const saved = await guides.updateLibrary({ id: current.id, expected: current, entries: changedDefaults })
  assert.equal(saved.item.entries.find(item => item.id === 'p-second').enabled, true)
  assert.equal(saved.affected, 0, '仅改变默认值不会改写已有角色卡所在的对局')
  assert.deepEqual(groupState(await readGuides('game')), [['p-first', false], ['p-second', false], ['p-third', true]])
  assert.equal((await readGuides('game')).find(item => item.id === 'style').enabled, true, '已有卡的普通开关不随库默认值改变')

  await guides.load('game-two', created.item.id)
  assert.deepEqual(groupState(await readGuides('game-two')), [['p-first', false], ['p-second', true], ['p-third', false]])
  assert.equal((await readGuides('game-two')).find(item => item.id === 'style').enabled, false, '新卡继承最新默认值')

  const latest = (await library.list())[0]
  const added = await guides.updateLibrary({
    id: latest.id, expected: latest,
    entries: [...latest.entries, entry('extra', '新加的通用规则。', '', true, '新规则')]
  })
  assert.equal(added.item.entries.length, 5)
  for (const sessionId of ['game', 'game-two']) {
    const rows = await readGuides(sessionId)
    assert.equal(rows.find(item => item.id === 'extra').enabled, true, '新条目对已有角色卡也采用加入时的默认值')
  }
  assert.deepEqual(groupState(await readGuides('game')), [['p-first', false], ['p-second', false], ['p-third', true]])
  assert.deepEqual(groupState(await readGuides('game-two')), [['p-first', false], ['p-second', true], ['p-third', false]])
})

test('单选组新增默认启用的成员不会挤掉角色卡已经选中的成员', () => {
  const entries = [
    entry('one', '一', '视角', true),
    entry('two', '二', '视角', false),
    entry('new', '新成员', '视角', true)
  ]
  assert.deepEqual(resolveGuideCardStates(entries, { one: false, two: true }), { one: false, two: true, new: false })
  assert.deepEqual(resolveGuideCardStates(entries, null), { one: true, two: false, new: false })
  // 原选中项被删掉后，回退到方案默认项。
  assert.deepEqual(resolveGuideCardStates([entry('one', '一', '视角', true), entry('two', '二', '视角', false)], { one: false, two: false }), { one: true, two: false })
})

test('旧版已加载对局缺少角色卡开关记录时，按同卡最近更新的存档迁移并统一同卡其他存档', async t => {
  const { guides, library, persistence, readGuides, readPrefs } = await fixture(t, { game: [], 'game-old': [], other: [] }, {
    cards: { game: 'cards/a.json', 'game-old': 'cards/a.json', other: 'cards/c.json' },
    updatedAt: { game: 200, 'game-old': 100, other: 150 }
  })
  const item = await library.create('迁移方案', perspectiveScheme())
  const mirrors = (pick, styleEnabled) => item.entries.map(row => ({
    ...row,
    enabled: row.id.startsWith('p-') ? row.id === pick : styleEnabled,
    schemeId: item.id, schemeName: item.name
  }))
  const writeLegacy = async (sessionId, pick, styleEnabled) => {
    await persistence.update('chat-' + sessionId, chat => {
      chat.cardPath = sessionId === 'other' ? 'cards/c.json' : 'cards/a.json'
      chat.guides = mirrors(pick, styleEnabled)
      chat.updatedAt = sessionId === 'game' ? 200 : (sessionId === 'game-old' ? 100 : 150)
      return chat
    }, { touchUpdatedAt: false })
  }
  await writeLegacy('game', 'p-second', false)
  await writeLegacy('game-old', 'p-first', true)
  await writeLegacy('other', 'p-third', true)
  assert.deepEqual(await readPrefs(), {}, '迁移前没有任何角色卡开关文件记录')

  const listed = await guides.listLibrary()
  assert.equal(listed.cardUsage[item.id], 2)
  assert.equal(listed.usage[item.id], 3)
  const prefs = await readPrefs()
  assert.deepEqual(prefs['card:cards/a.json'][item.id].states, { 'p-first': false, 'p-second': true, 'p-third': false, style: false })
  assert.deepEqual(prefs['card:cards/c.json'][item.id].states, { 'p-first': false, 'p-second': false, 'p-third': true, style: true })

  // 迁移动作本身就把同卡旧存档收敛到最近存档的选择，不同卡保持自己的选择。
  const migratedOld = await readGuides('game-old')
  assert.deepEqual(groupState(migratedOld), [['p-first', false], ['p-second', true], ['p-third', false]])
  assert.equal(migratedOld.find(row => row.id === 'style').enabled, false)

  // 再次加载同卡旧存档也只读取已迁移的卡级选择。
  const syncedOld = await guides.load('game-old', item.id)
  assert.deepEqual(groupState(syncedOld), [['p-first', false], ['p-second', true], ['p-third', false]])
  assert.equal(syncedOld.find(row => row.id === 'style').enabled, false)
  assert.deepEqual(groupState(await readGuides('other')), [['p-first', false], ['p-second', false], ['p-third', true]])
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
  assert.equal((await readGuides('game-two')).find(item => item.id === 'style').enabled, true, '不同角色卡不跟随关闭')
  const localDisabled = await guides.updateEntry('game', { id: localId, enabled: false })
  assert.equal(localDisabled.find(item => item.id === localId).enabled, false)
  assert.equal((await readGuides('game-two')).some(item => item.id === localId), false)
})

test('从本局移除共享方案只解除本局绑定，删除方案会从所有关联局移除并清理角色卡开关', async t => {
  const { guides, library, readGuides, readPrefs } = await fixture(t)
  await guides.add('game', { text: '保留的本地规则' })
  const created = await guides.createLibrary({ name: '方案', entries: perspectiveScheme() })
  await guides.load('game', created.item.id)
  await guides.load('game-two', created.item.id)

  const usage = await guides.listLibrary()
  assert.equal(usage.usage[created.item.id], 2)
  assert.equal(usage.cardUsage[created.item.id], 2)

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
  const prefs = await readPrefs()
  assert.equal(Object.values(prefs).some(schemes => Object.hasOwn(schemes, created.item.id)), false)

  const updated = await guides.listLibrary()
  assert.deepEqual(updated.usage, {})
  assert.deepEqual(updated.cardUsage, {})
})

test('单局保存为方案会建立当前角色卡开关并转为共享条目，已有共享方案时不允许另存覆盖', async t => {
  const { guides, library, readGuides, readPrefs } = await fixture(t)
  await guides.add('game', '本地规则一')
  await guides.add('game', '本地规则二')
  const saved = await guides.save('game', '保存的方案')
  assert.equal(saved.name, '保存的方案')
  let rows = await readGuides('game')
  assert.ok(rows.length === 2 && rows.every(item => item.schemeId === saved.id))
  const prefs = await readPrefs()
  assert.deepEqual(prefs['card:cards/game.json'][saved.id].states, Object.fromEntries(saved.entries.map(row => [row.id, true])))
  await guides.load('game-two', saved.id)
  await guides.updateEntry('game-two', { id: rows[0].id, text: '从第二局同步修改' })
  assert.equal((await readGuides('game'))[0].text, '从第二局同步修改')
  await guides.updateEntry('game-two', { id: rows[1].id, enabled: false })
  assert.equal((await readGuides('game'))[1].enabled, true, '第二张卡关闭条目不影响第一张卡')
  assert.equal((await readGuides('game-two'))[1].enabled, false)
  assert.equal((await library.list()).length, 1)
  await assert.rejects(guides.save('game', '再次另存'), /已有共享方案/)
})

test('复制方案生成独立副本：新 ID、新名称，默认值来自原方案，后续修改互不影响', async t => {
  const { guides, library, readGuides } = await fixture(t)
  const created = await guides.createLibrary({ name: '人称方案', entries: perspectiveScheme() })
  await guides.load('game', created.item.id)
  await guides.updateEntry('game', { id: 'p-third', enabled: true })

  const copy = await guides.duplicateLibrary({ id: created.item.id, expected: created.item })
  assert.notEqual(copy.item.id, created.item.id)
  assert.equal(copy.item.name, '人称方案（副本）')
  assert.deepEqual(copy.item.entries.map(row => row.text), created.item.entries.map(row => row.text))
  assert.deepEqual(copy.item.entries.map(row => row.enabled), created.item.entries.map(row => row.enabled))
  assert.equal(copy.item.entries.some(row => created.item.entries.some(original => original.id === row.id)), false)
  const second = await guides.duplicateLibrary({ id: created.item.id, expected: created.item })
  assert.equal(second.item.name, '人称方案（副本 2）')
  assert.equal((await library.list()).length, 3)

  await guides.load('game-two', copy.item.id)
  assert.deepEqual((await readGuides('game-two')).filter(row => row.group === '人称').map(row => [row.title, row.enabled]), [
    ['第一人称', true], ['第二人称', false], ['第三人称', false]
  ], '副本按自己的默认值加载，不复制原方案角色卡的选择')

  const thirdId = copy.item.entries.find(row => row.title === '第三人称').id
  const secondId = copy.item.entries.find(row => row.title === '第二人称').id
  await guides.updateEntry('game-two', { id: secondId, enabled: true })
  await guides.updateEntry('game-two', { id: thirdId, text: '副本里的第三人称规则。' })
  const copyNow = (await library.list()).find(item => item.id === copy.item.id)
  assert.equal(copyNow.entries.find(row => row.title === '第二人称').enabled, false, '副本的启用修改只写库自己的默认值')
  assert.equal(copyNow.entries.find(row => row.id === thirdId).text, '副本里的第三人称规则。')
  assert.equal((await readGuides('game')).find(row => row.id === 'p-third').text, '正文采用第三人称。', '原方案对局不受副本编辑影响')
  assert.equal((await library.list()).find(item => item.id === created.item.id).entries.find(row => row.id === 'p-third').text, '正文采用第三人称。')
  assert.equal((await readGuides('game')).find(row => row.id === 'p-third').enabled, true)
})

test('角色卡开关文件支持按角色卡和方案清理', async t => {
  const { preferences } = await fixture(t, {})
  await preferences.update(cards => {
    cards['card:cards/a.json'] = {
      one: { states: { x: true }, updatedAt: 1 },
      two: { states: { y: false }, updatedAt: 1 }
    }
    cards['card:cards/b.json'] = { one: { states: { x: false }, updatedAt: 1 } }
  })
  await preferences.removeScheme('one')
  let cards = await preferences.read()
  assert.deepEqual(Object.keys(cards), ['card:cards/a.json'])
  assert.deepEqual(Object.keys(cards['card:cards/a.json']), ['two'])
  await preferences.removeCard('card:cards/a.json')
  assert.deepEqual(await preferences.read(), {})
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
