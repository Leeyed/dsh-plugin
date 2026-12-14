export function normalizeCwdKey(raw: unknown) {
  if (typeof raw !== 'string') return ''
  let value = raw.trim()
  if (!value) return ''
  if (value.startsWith('\\\\?\\UNC\\') || value.startsWith('//?/UNC/')) value = '\\\\' + value.slice(8)
  else if (value.startsWith('\\\\?\\') || value.startsWith('//?/')) value = value.slice(4)
  const drive = /^[A-Za-z]:(?:[\\/]|$)/.test(value)
  const unc = /^\\\\[^\\]/.test(value)
  if (drive || unc) {
    value = value.replace(/\//g, '\\')
    value = unc ? '\\\\' + value.slice(2).replace(/\\+/g, '\\') : value.replace(/\\+/g, '\\')
    if (value.length > 3) value = value.replace(/\\+$/, '')
    if (/^[A-Za-z]:$/.test(value)) value += '\\'
    return value.toLowerCase()
  }
  value = value.replace(/\/+/g, '/')
  return value.length > 1 ? value.replace(/\/+$/, '') : value
}
