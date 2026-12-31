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

function liveSlotsWith(entries) {
  const registered = []
  let listener = null
  return {
    registered,
    entries(name) { assert.equal(name, key); return entries },
    subscribe(name, fn) { assert.equal(name, key); listener = fn; return () => { listener = null } },
    register(options, component) {
      const entry = { component, options: { priority: options.priority }, registrant: options.registrant }
      if (options.inject !== undefined) entry.inject = options.inject
      if (options.store !== undefined) entry.store = options.store
      if (options.locale !== undefined) entry.locale = options.locale
      entries.push(entry)
      const record = { options, component, entry, disposed: false }
      registered.push(record)
      return () => {
        record.disposed = true
        const index = entries.indexOf(entry)
        if (index >= 0) entries.splice(index, 1)
      }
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

test('活条目宿主下把原生 children 共享给覆盖注册，确保 renderSlot 仍可绑定', () => {
  const Native = function Native() {}
  const inject = function inject() { return {} }
  const children = { 'conversation.chat.node': { kind: 'keyed', scope: 'session' } }
  const native = { component: Native, children, inject, registrant: 'host' }
  const slots = liveSlotsWith([native])
  const stop = install(slots, () => null)
  const wrapper = slots.registered[0].entry
  assert.equal(wrapper.children, children)
  assert.equal(wrapper.inject, inject)
  assert.equal(native.children, children)
  assert.equal(slots.registered[0].options.priority, -1)
  stop()
  assert.equal(wrapper.children, undefined)
  assert.equal(native.children, children)
  assert.equal(slots.registered[0].disposed, true)
})

test('活条目宿主且声明在 options 下时也共享 children', () => {
  const Native = function Native() {}
  const inject = function inject() { return {} }
  const children = { 'conversation.chat.node': { kind: 'keyed', scope: 'session' } }
  const native = { component: Native, options: { children, inject } }
  const slots = liveSlotsWith([native])
  const stop = install(slots, () => null)
  const wrapper = slots.registered[0].entry
  assert.equal(wrapper.children, children)
  assert.equal(wrapper.inject, inject)
  stop()
  assert.equal(wrapper.children, undefined)
  assert.equal(native.options.children, children)
})
