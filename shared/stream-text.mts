export function streamText(content: unknown): string | undefined {
  if (content !== null && typeof content === 'object' && 'type' in content && content.type === 'text' &&
      'text' in content && typeof content.text === 'string') return content.text
}
