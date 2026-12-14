export function nativeDshEndpoint(value: unknown): string | undefined {
  const url = typeof value === 'string' ? URL.parse(value) : undefined
  if (!url || url.username || url.password || /[?#]/u.test(url.href)) return
  if (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    return url.href.replace(/\/+$/u, '')
  }
}
