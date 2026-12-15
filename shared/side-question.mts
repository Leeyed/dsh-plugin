export function sideQuestionText(text: string): string | undefined {
  const match = /^\s*\/btw(?:\s+|$)/i.exec(text)
  return match ? text.slice(match[0].length).trim() : undefined
}
