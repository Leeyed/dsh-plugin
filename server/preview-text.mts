// V8 slices (even structuredClone of a string) can retain the entire source.
// Copy only bounded excerpts. UTF-16 preserves even unpaired surrogates.
export function copyExcerpt(text: string) {
  return Buffer.from(text, 'utf16le').toString('utf16le')
}

export function titlePrefix(text: string, length: number) {
  return copyExcerpt(text.slice(0, length))
}

export function textPrefix(text: string, length: number) {
  if (text.length <= length) return text
  const end = text.charCodeAt(length - 1)
  return copyExcerpt(text.slice(0, end >= 0xd800 && end <= 0xdbff ? length - 1 : length))
}

export function suffixWindow(text: string, length: number) {
  if (text.length <= length) return text
  const start = text.length - length
  const code = text.charCodeAt(start)
  return text.slice(code >= 0xdc00 && code <= 0xdfff ? start + 1 : start)
}

export function textSuffix(text: string, length: number) {
  return text.length <= length ? text : copyExcerpt(suffixWindow(text, length))
}
