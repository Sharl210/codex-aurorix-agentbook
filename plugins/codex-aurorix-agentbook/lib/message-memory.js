import { createHash } from 'node:crypto'

const prefix = 'dshgo-message-v1-'
export const messageKey = ({ sessionId, messageId } = {}) =>
  typeof sessionId === 'string' && sessionId !== '' && typeof messageId === 'string' && messageId !== ''
    ? prefix + createHash('sha256').update(JSON.stringify([sessionId, messageId])).digest('hex').slice(0, 32)
    : undefined

export const messageSource = (readWhen) => typeof readWhen === 'string'
  ? /^dshgo-message-v1-[a-f0-9]{32}(?=\n|$)/.exec(readWhen)?.[0] : undefined
export function displayReadWhen(value) {
  const source = messageSource(value)
  return source ? value.slice(source.length + 1) : value
}
export const withMessageSource = (original, edited) => {
  const source = messageSource(original)
  return source ? (edited ? `${source}\n${edited}` : source) : edited
}

const textOf = (message) => (message?.content ?? [])
  .filter((block) => block.type === 'text' && typeof block.text === 'string')
  .map((block) => block.text).join('\n\n')

// The log keeps human messages after context compaction. Anchor the lookup on
// the exact reply, never on the latest turn or on model-only context messages.
export function conversationExcerpt(events, messageId) {
  const at = events.findLastIndex((event) => event.type === 'assistant/message' && event.data?.message?.id === messageId)
  if (at < 0) return undefined
  const user = events.slice(0, at).findLast((event) => event.type === 'user/message' && event.data?.source?.kind === 'user')
  return { reply: textOf(events[at].data.message), user: textOf(user?.data) }
}

export async function readConversationExcerpt({ sessions, sessionPersistence }, scope, signal) {
  const live = sessions?.get(scope.sessionId)
  const excerpt = live && conversationExcerpt(live.snapshotEvents(), scope.messageId)
  if (excerpt) return excerpt
  if (!sessionPersistence) return undefined
  const handle = await sessionPersistence.open(scope.sessionId, 'read', { signal })
  try {
    const { events } = await handle.read(0, undefined, { signal })
    return conversationExcerpt(events, scope.messageId)
  } finally {
    await handle.close()
  }
}
