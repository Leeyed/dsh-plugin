export function messageTextIssue(text: unknown) {
  if (typeof text !== 'string' || !text.trim()) return 'empty'
  if (text.trimStart().startsWith('<conversation_handoff>')) return 'envelope'
  if (/^[\t ]*Attached files \(local paths\):[\t ]*\r?$/m.test(text)) return 'attachments'
  if (/^\s*\/[\w:-]+(?:\s|$)/u.test(text)) return 'command'
  return ''
}
