import test from 'node:test'
import assert from 'node:assert/strict'
import { createCardLibraryOps } from '../tavern-plugin/lib/domain/card-library-ops.js'

test('删除角色卡后清理该卡的 Guide 开关记录，不影响删除结果', async () => {
  const removedPreferences = []
  const removedLeftovers = []
  const ops = createCardLibraryOps({
    fileResources: { readCard: async () => undefined },
    cardStorage: { findId: async () => undefined },
    cardPreparation: {},
    cardSummaries: {},
    cardDeletion: { remove: async cardPath => ({ deleted: true, cardPath }) },
    cardPlugins: {},
    cardPluginRuntime: {},
    cardStoryGraphs: { remove: async () => {} },
    cardOrganization: { movePath: async () => {} },
    scriptOrganization: {},
    castAssets: { read: async () => ({ plugins: [] }) },
    conversationRegistry: {},
    listSources: async () => [],
    readCardWorkspace: async () => ({}),
    updateCard: async () => {},
    updateIndex: async () => {},
    readChat: async () => undefined,
    writeChat: async () => {},
    movePlayerPersonaBinding: async () => {},
    replaceCardFiles: async () => {},
    revertCardFiles: async () => {},
    getCardLeftovers: () => ({ remove: async input => { removedLeftovers.push(input.cardPath) } }),
    removeCardGuidePreferences: async cardPath => { removedPreferences.push(cardPath) }
  })

  const result = await ops.deleteCard('cards\\test-card.json')
  assert.deepEqual(result, { deleted: true, cardPath: 'cards/test-card.json' })
  assert.deepEqual(removedLeftovers, ['cards/test-card.json'])
  assert.deepEqual(removedPreferences, ['cards/test-card.json'])

  await ops.removeDeletedCardLeftovers('cards\\test-card.json', undefined)
  assert.deepEqual(removedPreferences, ['cards/test-card.json', 'cards/test-card.json'])
})
