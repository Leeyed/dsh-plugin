export function resultText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  const block = content as { type?: unknown; text?: unknown } | null | undefined
  if (block?.type === 'text' && typeof block.text === 'string') return block.text
  if (!Array.isArray(content)) return
  const parts = content.filter((part): part is { text: string } => part?.type === 'text' && typeof part.text === 'string')
  if (parts.length) return parts.map(part => part.text).join('')
}
