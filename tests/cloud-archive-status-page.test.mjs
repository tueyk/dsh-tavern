import assert from 'node:assert/strict'
import test from 'node:test'
import { acceptsHtmlNavigation, WAITING_PAGE_HTML } from '../bin/cloud-archive-status-page.mjs'

test('waiting page is only for browser HTML navigations', () => {
  assert.equal(acceptsHtmlNavigation({ method: 'GET', headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } }), true)
  assert.equal(acceptsHtmlNavigation({ method: 'HEAD', headers: { accept: 'TEXT/HTML' } }), true)
  assert.equal(acceptsHtmlNavigation({ method: 'POST', headers: { accept: 'text/html' } }), false)
  assert.equal(acceptsHtmlNavigation({ method: 'GET', headers: { accept: '*/*' } }), false)
  assert.equal(acceptsHtmlNavigation({ method: 'GET', headers: {} }), false)
  assert.equal(acceptsHtmlNavigation(null), false)
})

test('waiting page stays self-contained and handles recovery and failure', () => {
  assert.match(WAITING_PAGE_HTML, /正在处理云端存档，请稍候，完成后会自动回到酒馆/)
  assert.match(WAITING_PAGE_HTML, /\/api\/dsh-tavern\/cloudArchiveJob/)
  assert.match(WAITING_PAGE_HTML, /restart-failed/)
  assert.match(WAITING_PAGE_HTML, /runtimeGeneration/)
  assert.match(WAITING_PAGE_HTML, /location\.reload\(\)/)
  assert.doesNotMatch(WAITING_PAGE_HTML, /<script[^>]+\bsrc=|<link[^>]+\bhref=/i)
})
