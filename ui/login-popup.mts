type PopupWindow = {
  readonly closed: boolean
  opener: unknown
  document: { title: string; body: { textContent: string | null } }
  location: { replace(url: string): void }
  close(): void
}
type OpenWindow = (url: string, target: string) => PopupWindow | null | undefined

export function createLoginPopupController(openWindow: OpenWindow = (url, target) => window.open(url, target)) {
  let popup: PopupWindow | null = null

  function close() {
    const current = popup
    popup = null
    if (!current) return
    try { current.close() } catch {}
  }

  function openPlaceholder(title?: string | null) {
    close()
    try {
      const next = openWindow('about:blank', '_blank')
      if (!next) return false
      popup = next
      next.opener = null
      if (title) {
        next.document.title = title
        next.document.body.textContent = title
      }
      return true
    } catch {
      close()
      return false
    }
  }

  function navigateGoogleAuth(authUrl?: string | URL | null) {
    if (!popup || !authUrl) return false
    try {
      const url = new URL(authUrl)
      if (url.origin === 'https://accounts.google.com' && !popup.closed) {
        popup.location.replace(url.href)
        return true
      }
    } catch {}
    close()
    return false
  }

  function openUrl(authUrl?: string | URL | null) {
    if (!authUrl) return false
    let url: URL
    try {
      url = new URL(authUrl)
    } catch {
      return false
    }
    if (url.protocol !== 'https:') return false
    close()
    try {
      const next = openWindow(url.href, '_blank')
      if (!next) return false
      popup = next
      next.opener = null
      return true
    } catch {
      close()
      return false
    }
  }

  return {
    openPlaceholder,
    navigateGoogleAuth,
    openUrl,
    close,
    hasOpenPopup: () => Boolean(popup && !popup.closed),
  }
}
