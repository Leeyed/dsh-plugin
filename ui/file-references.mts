const colonLine = /:([1-9]\d*)(?::[1-9]\d*)?$/

type FileReference = { path: string; line?: number }

export function fileUriReference(href: unknown): FileReference | undefined {
  if (typeof href !== 'string' || !/^file:\/\//i.test(href)) return
  let url
  try { url = new URL(href) } catch { return }
  if (url.protocol !== 'file:' || (url.hostname && url.hostname.toLowerCase() !== 'localhost')) return
  let pathname
  try { pathname = decodeURIComponent(url.pathname) } catch { return }
  if (/^\/[a-z]:\//i.test(pathname)) pathname = pathname.slice(1)
  if (!pathname) return
  const hash = url.hash ? url.hash.slice(1) : ''
  const frag = /^L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(hash)
  if (frag) {
    const line = Number(frag[1])
    if (Number.isSafeInteger(line)) return { path: pathname, line }
  }
  return markdownFileReference(pathname)
}

export function markdownFileReference(path: string, line?: number): FileReference {
  if (typeof path === 'string' && /^file:\/\//i.test(path)) {
    const parsed = fileUriReference(path)
    if (parsed) return { path: parsed.path, line: line ?? parsed.line }
  }
  if (line !== undefined) return { path, line }
  const position = colonLine.exec(path)
  const sourceLine = position ? Number(position[1]) : undefined
  if (position && Number.isSafeInteger(sourceLine) && position.index > 0) {
    return { path: path.slice(0, position.index), line: sourceLine }
  }
  return { path, line }
}

export function normalizeMarkdownFileUrls(text: string | null | undefined) {
  if (typeof text !== 'string' || !text.includes('file://')) return text ?? ''
  return text.replace(/\]\((file:\/\/[^)\s]+)\)/gi, (full: string, href: string) => {
    const parsed = fileUriReference(href)
    if (!parsed) return full
    const hashIndex = href.indexOf('#')
    const hash = hashIndex >= 0 ? href.slice(hashIndex) : (parsed.line ? `#L${parsed.line}` : '')
    return `](${encodeURI(parsed.path)}${hash})`
  })
}

export function inlineFileReference(value: string | null | undefined) {
  if (!value || value.trim() !== value) return
  if (/^file:\/\//i.test(value)) return fileUriReference(value)
  const fragment = /#L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(value)
  const position = fragment ?? colonLine.exec(value)
  const line = position ? Number(position[1]) : undefined
  if (line !== undefined && !Number.isSafeInteger(line)) return
  if (fragment?.[2] && (!Number.isSafeInteger(Number(fragment[2])) || Number(fragment[2]) < Number(fragment[1]))) return
  const path = position ? value.slice(0, position.index) : value
  if (!path || /[\u0000-\u001f\u007f]/.test(path) || /^[\\/]{2}/.test(path)) return
  if (line === undefined && /^(?:thread|turn|account|item|model|skills)\/(?:[a-z][a-zA-Z]*\/)*(?:resume|start|read|list|updated|completed|set|clear|fork|interrupt|archive|unarchive|delete)$/.test(path)) return
  const drive = /^[a-z]:[\\/]/i.test(path)
  if (drive || /^(?:[\\/]|\.{1,2}[\\/])/.test(path)) return { path, line }
  if (/^[a-z][a-z\d+.-]*:/i.test(path) || /\s/.test(path)) return
  if (/[\\/]/.test(path) || /\.[a-z\d-]{1,12}$/i.test(path) || /^(README|LICENSE|Makefile|Dockerfile)$/i.test(path)) {
    return { path, line }
  }
}
