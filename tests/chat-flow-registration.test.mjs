import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const context = vm.createContext({})
vm.runInContext(readFileSync(new URL('../tavern-plugin/src/client/host/chat-flow.js', import.meta.url), 'utf8'), context)
const install = context.installTavernHostChatFlow
const key = 'conversation.chat.flow'

function slotsWith(entries) {
  const registered = []
  let listener = null
  return {
    registered,
    entries(name) { assert.equal(name, key); return entries },
    subscribe(name, fn) { assert.equal(name, key); listener = fn; return () => { listener = null } },
    register(options, component) {
      const record = { options, component, disposed: false }
      registered.push(record)
      return () => { record.disposed = true }
    },
    inject(name, fn) { assert.equal(name, key); return fn() },
    notify() { listener?.() },
  }
}

test('当前 DSH 把 inject 等声明放在 entry.options 时，用优先注册覆盖原生会话流', () => {
  const Native = function Native() {}
  const inject = function inject() { return {} }
  const slots = slotsWith([{ component: Native, options: { children: { 'conversation.chat.node': {} }, inject } }])
  const stop = install(slots, () => null)
  assert.equal(slots.registered.length, 1)
  const entry = slots.registered[0]
  assert.equal(entry.options.name, key)
  assert.equal(entry.options.priority, -1)
  assert.equal(entry.options.inject, inject, '覆盖注册必须带上原插槽的 inject，否则插槽不会实例化')
  assert.notEqual(entry.component, Native)
  assert.equal(slots.entries(key)[0].component, Native, '不改写宿主登记对象')
  stop()
  assert.equal(entry.disposed, true)
})

test('旧版顶层声明形状也从宿主条目复制 inject，且不改写条目快照', () => {
  const Native = function Native() {}
  const inject = function inject() { return {} }
  const native = { component: Native, children: { 'conversation.chat.node': {} }, inject }
  const slots = slotsWith([native])
  const stop = install(slots, () => null)
  assert.equal(slots.registered.length, 1)
  assert.equal(slots.registered[0].options.inject, inject)
  assert.equal(native.component, Native)
  stop()
  assert.equal(slots.registered[0].disposed, true)
})
