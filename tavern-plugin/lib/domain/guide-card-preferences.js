const PATH = 'temporary-guide-card-preferences.json'

const str = value => typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))

function safeTime(value, fallback) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number > 0 ? number : fallback
}

/** Stable local identity used for Guide switches: one character card, or one cardless chat as fallback. */
export function guideCardKeyOf(chat) {
  if (!chat || typeof chat !== 'object') return ''
  const cardPath = str(chat.cardPath || chat.cardId).trim().replace(/\\/g, '/')
  if (cardPath) return 'card:' + cardPath
  const chatId = str(chat.id).trim()
  return chatId ? 'chat:' + chatId : ''
}

function normalizeStates(value) {
  const states = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return states
  for (const [id, enabled] of Object.entries(value)) {
    if (typeof id === 'string' && id.trim() && typeof enabled === 'boolean') states[id] = enabled
  }
  return states
}

function decodeState(raw) {
  const cards = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !raw.cards || typeof raw.cards !== 'object') {
    return { version: 1, cards }
  }
  for (const [cardKey, schemes] of Object.entries(raw.cards)) {
    if (!cardKey.trim() || !schemes || typeof schemes !== 'object' || Array.isArray(schemes)) continue
    for (const [schemeId, pref] of Object.entries(schemes)) {
      if (!schemeId.trim() || !pref || typeof pref !== 'object' || Array.isArray(pref)) continue
      if (cards[cardKey] === undefined) cards[cardKey] = {}
      cards[cardKey][schemeId] = {
        states: normalizeStates(pref.states),
        updatedAt: safeTime(pref.updatedAt, 0)
      }
    }
  }
  return { version: 1, cards }
}

export function createGuideCardPreferences({ store, now = Date.now }) {
  async function read() {
    return decodeState(await store.readJson(PATH)).cards
  }

  async function update(mutator) {
    let result
    await store.updateJson(PATH, value => {
      const state = decodeState(value)
      result = mutator(state.cards, now())
      return state
    })
    return result
  }

  async function removeCard(cardKey) {
    if (!cardKey) return
    await update(cards => { delete cards[cardKey] })
  }

  async function removeScheme(schemeId) {
    const id = str(schemeId)
    if (!id) return
    await update(cards => {
      for (const [cardKey, schemes] of Object.entries(cards)) {
        if (!Object.hasOwn(schemes, id)) continue
        delete schemes[id]
        if (Object.keys(schemes).length === 0) delete cards[cardKey]
      }
    })
  }

  return { path: PATH, read, update, removeCard, removeScheme }
}
