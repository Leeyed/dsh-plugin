import { useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import {
  Button, IconChevronDownOutlineRegular, IconEllipsisOutlineRegular, IconRefreshOutlineRegular, Input, Menu, SegmentedControl,
  StateDot, Tag, Tooltip, type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { cancelEngineLogin, checkEngineUpdate, listEngineProfiles, logoutEngineCli, mutateEngineProfile, pollEngineLogin, readActiveEngineLogin, startEngineLogin, submitEngineLoginCode, updateEngineCli } from './chat-api.mts'
import { EngineLogo } from './EngineHero.tsx'
import { connectionGroup } from './connection-menu.mts'
import type { CatalogEngine, createEngineCatalog, EngineManagementProfile, EngineProfileChange } from './engine-catalog.mts'
import { LoginTerminal } from './LoginTerminal.tsx'
import { createLoginPopupController } from './login-popup.mts'
import { createLoginTerminalAttempt, type LoginTerminalModel } from './login-terminal.mts'

type EngineSource = Pick<ReturnType<typeof createEngineCatalog>, 'subscribe' | 'getSnapshot' | 'refreshAfterChange' | 'runOperation' | 'invalidate'>
type Login = Awaited<ReturnType<typeof pollEngineLogin>>
type TerminalAttempt = ReturnType<typeof createLoginTerminalAttempt>
type Translate = (key: string, params?: Record<string, string | number | undefined>) => string
type Props = { embedded?: boolean; engineSource: EngineSource; focusedEngine?: string | null; t: Translate }
type ProfileRequests = { latestRead?: symbol; pendingWrite?: Promise<void> }

function parseEnvLines(text: string, allowEmptyValues = false) {
  const env: Record<string, string> = {}
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const k = trimmed.slice(0, eq).trim()
    const v = trimmed.slice(eq + 1).trim()
    if (k && (v || allowEmptyValues)) env[k] = v
  }
  return env
}

const isOAuthProfile = (profile: EngineManagementProfile | undefined) => profile?.kind === 'default' || profile?.kind === 'isolated'
const awaitsCode = (login: Login | null) => !login?.terminal && login?.needsCode &&
  (login.status === 'waiting_auth' || (login.engineId !== 'agy' && login.status === 'waiting_url'))

function logoutLabel(engineId: string, profile: EngineManagementProfile) {
  if (engineId !== 'agy') return 'engineSettings.logout'
  return profile.kind === 'default' ? 'engineSettings.agyLogoutNative' : 'engineSettings.agyLogoutIsolated'
}

const agyLogoutMessages = {
  agy_native_logout_manual: 'engineSettings.agyLogoutManual',
  agy_logout_storage: 'engineSettings.agyLogoutStorage',
}

function requestMessage(error: unknown, t: Translate) {
  if (typeof error !== 'object' || error === null || !('message' in error) || typeof error.message !== 'string') return t('request.failed')
  if (requestCode(error) === 'dsh_direct_origin') return t('engineSettings.dshDirectOriginError')
  return error.message || t('request.failed')
}

function requestCode(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
}

export function EngineSettings({ embedded = false, engineSource, focusedEngine, t }: Props) {
  const { engines, status, operations } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot)
  const headingId = useId()
  const [loggingOutKey, setLoggingOutKey] = useState<string | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(focusedEngine || null)
  const [profilesByEngine, setProfilesByEngine] = useState<Partial<Record<string, readonly EngineManagementProfile[]>>>({})
  const profileRequests = useRef(new Map<string, ProfileRequests>())
  const [addingFor, setAddingFor] = useState<string | null>(null)
  const [addingKind, setAddingKind] = useState<Extract<EngineProfileChange, { action: 'create' }>['kind']>('env')
  const [newName, setNewName] = useState('')
  const [newEnvText, setNewEnvText] = useState('')
  const [editingProfile, setEditingProfile] = useState<{ engineId: string; prof: EngineManagementProfile } | null>(null)
  const [editName, setEditName] = useState('')
  const [editKeyVal, setEditKeyVal] = useState('')
  const [editBaseUrl, setEditBaseUrl] = useState('')
  const [editEnvText, setEditEnvText] = useState('')
  const [editRoutePolicy, setEditRoutePolicy] = useState('auto')
  const [editAuthStyle, setEditAuthStyle] = useState('default')
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null)
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null)
  const [deletingProfileKey, setDeletingProfileKey] = useState<string | null>(null)
  const [loginJob, setLoginJob] = useState<Login | null>(null)
  const [startingLoginId, setStartingLoginId] = useState<string | null>(null)
  const [terminalView, setTerminalView] = useState<{ owner: TerminalAttempt; model?: LoginTerminalModel } | null>(null)
  const terminalOwner = useRef<TerminalAttempt | null>(null)
  const terminalScope = useRef<symbol | null>(null)
  const focus = focusedEngine ?? null
  const loginRequested = useRef(false)
  const popupController = useRef<ReturnType<typeof createLoginPopupController> | null>(null)
  popupController.current ??= createLoginPopupController()
  const closePendingPopup = () => popupController.current?.close()
  useEffect(() => closePendingPopup, [])
  useEffect(() => {
    if (loginJob?.engineId !== 'agy' || !loginJob.authUrl) return
    popupController.current?.navigateGoogleAuth(loginJob.authUrl)
  }, [loginJob?.engineId, loginJob?.authUrl])
  const [loginCode, setLoginCode] = useState('')
  const [submittingCode, setSubmittingCode] = useState(false)
  const [cancellingLogin, setCancellingLogin] = useState(false)
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null)
  const loginBusy = Boolean(startingLoginId || loginJob)

  const dismissTerminal = (owner: TerminalAttempt, reportCancellation = false) => {
    if (terminalOwner.current !== owner) return
    const scope = terminalScope.current
    terminalOwner.current = null
    setTerminalView(null)
    setLoginJob(prev => prev?.terminal ? null : prev)
    void owner.close()?.then(ok => {
      if (!ok && reportCancellation && scope && terminalScope.current === scope && !terminalOwner.current) {
        setNotice({ text: t('engineSettings.terminalCancelFailed'), error: true })
      }
    })
  }

  useEffect(() => {
    const scope = terminalScope.current = Symbol()
    const owner = terminalOwner.current
    if (owner && owner.focus !== focus) dismissTerminal(owner)
    const leavePage = () => {
      const current = terminalOwner.current
      if (current) dismissTerminal(current)
    }
    if (typeof window !== 'undefined') window.addEventListener('pagehide', leavePage)
    return () => {
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', leavePage)
      // StrictMode reinstalls this effect before the microtask runs. Only a real departure closes the owner.
      queueMicrotask(() => {
        if (terminalScope.current !== scope) return
        terminalScope.current = null
        const current = terminalOwner.current
        terminalOwner.current = null
        void current?.close()
      })
    }
  }, [focus])

  const getProfileRequests = (engineId: string) => {
    const current = profileRequests.current.get(engineId)
    if (current) return current
    const next: ProfileRequests = {}
    profileRequests.current.set(engineId, next)
    return next
  }

  const publishProfiles = (engineId: string, list: readonly EngineManagementProfile[]) => {
    setProfilesByEngine(prev => ({ ...prev, [engineId]: list }))
  }

  const refreshProfiles = async (engineId: string) => {
    const requests = getProfileRequests(engineId)
    while (requests.pendingWrite) await requests.pendingWrite
    const read = Symbol()
    requests.latestRead = read
    const list = await listEngineProfiles(engineId)
    if (requests.latestRead === read) publishProfiles(engineId, list)
  }

  const changeProfiles = async (engineId: string, payload: EngineProfileChange) => {
    const requests = getProfileRequests(engineId)
    // A read issued before a mutation may return an older copy of the saved profiles.
    requests.latestRead = undefined
    const write = async () => publishProfiles(engineId, await mutateEngineProfile(engineId, payload))
    const result = requests.pendingWrite ? requests.pendingWrite.then(write) : write()
    const settled = result.then(() => {}, () => {})
    requests.pendingWrite = settled
    void settled.then(() => {
      if (requests.pendingWrite === settled) requests.pendingWrite = undefined
    })
    try {
      await result
    } catch (error) {
      void refreshProfiles(engineId).catch(() => {})
      throw error
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    void readActiveEngineLogin(controller.signal).then(({ login }) => {
      if (login && !login.terminal && !controller.signal.aborted && !loginRequested.current && !terminalOwner.current) setLoginJob(login)
    }).catch(() => {})
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (!focusedEngine) return
    setExpandedId(focusedEngine)
    void refreshProfiles(focusedEngine).catch(() => {})
  }, [focusedEngine])

  const loginEngineId = loginJob?.engineId
  const loginId = loginJob?.loginId
  const isTerminalLogin = loginJob?.terminal === true
  useEffect(() => {
    if (!loginId || loginEngineId === undefined) return
    const owner = isTerminalLogin ? terminalOwner.current : null
    if (isTerminalLogin && !owner) return
    const controller = owner ? new AbortController() : undefined
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const isCurrent = () => !stopped && (!owner || terminalOwner.current === owner)
    const poll = async () => {
      try {
        const res = await pollEngineLogin(loginEngineId, loginId, controller?.signal)
        if (!isCurrent()) return
        if (res.status === 'done' || res.status === 'error' || res.status === 'cancelled') {
          if (owner) {
            terminalOwner.current = null
            owner.finish()
            setTerminalView(null)
          }
          closePendingPopup()
          setLoginJob(prev => prev?.loginId === loginId ? null : prev)
          setLoginCode('')
          if (res.status === 'done') {
            setNotice(null)
            void Promise.allSettled([engineSource.refreshAfterChange(), refreshProfiles(loginEngineId)])
          } else if (res.status === 'error') {
            setNotice({ text: owner ? t('engineSettings.terminalFailed') : res.errorCode ? t(res.errorCode) : (res.error || t('request.failed')), error: true })
          }
          return
        }
        // The terminal owner keeps the one-time key; polling only decides the final login result.
        if (!owner) setLoginJob(prev => prev?.loginId === loginId ? res : prev)
      } catch (error) {
        if (!isCurrent()) return
        if (typeof error === 'object' && error !== null && 'status' in error && error.status === 404) {
          if (owner) dismissTerminal(owner)
          closePendingPopup()
          setLoginJob(prev => prev?.loginId === loginId ? null : prev)
          setLoginCode('')
          setNotice({ text: owner ? t('engineSettings.terminalFailed') : requestMessage(error, t), error: true })
          return
        }
      }
      timer = setTimeout(poll, 750)
    }
    void poll()
    return () => { stopped = true; controller?.abort(); clearTimeout(timer) }
  }, [loginEngineId, loginId, isTerminalLogin, engineSource, t])

  const toggleProfiles = async (engineId: string) => {
    if (expandedId === engineId) {
      setExpandedId(null)
      return
    }
    setExpandedId(engineId)
    try { await refreshProfiles(engineId) } catch {}
  }

  const handleCheck = async (id: string) => {
    setNotice(null)
    try {
      await engineSource.runOperation(id, 'check', () => checkEngineUpdate(id))
    } catch (err) {
      setNotice({ text: requestMessage(err, t), error: true })
    }
  }

  const handleUpdate = async (id: string) => {
    setNotice(null)
    try {
      const res = await engineSource.runOperation(id, 'update', () => updateEngineCli(id))
      if (res?.status?.restartRequired) {
        setNotice({ text: t('engine.restartNeeded'), error: false })
      }
    } catch (err) {
      setNotice({ text: requestMessage(err, t), error: true })
    }
  }

  const handleStartLogin = async ({ id: engineId, loginMode }: CatalogEngine, { profileId, createProfile }: { profileId?: string; createProfile?: boolean } = {}) => {
    if (loginRequested.current || startingLoginId || loginJob || terminalOwner.current) return
    loginRequested.current = true
    const owner = loginMode === 'terminal' ? createLoginTerminalAttempt(engineId, focus) : null
    if (owner) {
      terminalOwner.current = owner
      setTerminalView({ owner })
    }
    if (!owner && engineId === 'agy') {
      popupController.current?.openPlaceholder(t('engineSettings.startingLogin'))
    }
    setStartingLoginId(engineId)
    setNotice(null)
    setLoginCode('')
    try {
      const res = await startEngineLogin(engineId, { profileId, createProfile })
      if (owner) {
        const session = owner.accept(res, () => {
          if (terminalOwner.current !== owner) return
          dismissTerminal(owner)
          setNotice({ text: t('engineSettings.terminalDisconnected'), error: true })
        })
        if (session && terminalOwner.current === owner) {
          setTerminalView({ owner, model: session.model })
          setLoginJob(session.login)
        }
      } else if (res.terminal || res.terminalKey !== undefined) {
        // Reject a mismatched catalog/start response without putting the one-time key in UI state.
        closePendingPopup()
        void cancelEngineLogin(engineId, res.loginId, true).catch(() => {})
        setNotice({ text: t('engineSettings.terminalFailed'), error: true })
      } else {
        setLoginJob(Object.assign({ engineId }, res))
      }
    } catch (err) {
      if (!owner) {
        closePendingPopup()
        setNotice({ text: requestMessage(err, t), error: true })
      } else if (terminalOwner.current === owner) {
        dismissTerminal(owner)
        setNotice({ text: t('engineSettings.terminalFailed'), error: true })
      }
    } finally {
      loginRequested.current = false
      setStartingLoginId(null)
    }
  }

  const handleSubmitCode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!loginJob || !awaitsCode(loginJob) || !loginCode.trim() || submittingCode || cancellingLogin) return
    setSubmittingCode(true)
    try {
      await submitEngineLoginCode(loginJob.engineId, loginJob.loginId, loginCode.trim())
      setNotice(null)
      setLoginCode('')
    } catch (err) {
      setNotice({ text: requestCode(err) === 'oauth_callback_invalid' ? t('engineSettings.oauthCallback') : requestMessage(err, t), error: true })
    } finally {
      setSubmittingCode(false)
    }
  }

  const handleCancelLogin = async () => {
    if (!loginJob || cancellingLogin) return
    const current = loginJob
    setCancellingLogin(true)
    try {
      await cancelEngineLogin(current.engineId, current.loginId)
      closePendingPopup()
      setLoginJob(prev => prev?.loginId === current.loginId ? null : prev)
      setLoginCode('')
    } catch (err) {
      setNotice({ text: requestMessage(err, t), error: true })
    } finally {
      setCancellingLogin(false)
    }
  }

  const handleLogout = async (engineId: string, profileId: string) => {
    const key = `${engineId}:${profileId}`
    if (loggingOutKey) return
    setLoggingOutKey(key)
    setNotice(null)
    try {
      await logoutEngineCli(engineId, profileId)
    } catch (err) {
      const code = requestCode(err)
      const message = code === 'agy_native_logout_manual' || code === 'agy_logout_storage' ? agyLogoutMessages[code] : undefined
      setNotice({ text: message ? t(message) : requestMessage(err, t), error: true })
    } finally {
      await Promise.allSettled([engineSource.refreshAfterChange(), ...(expandedId === engineId ? [refreshProfiles(engineId)] : [])])
      setLoggingOutKey(null)
    }
  }

  const handleCreateProfileForm = async (engineId: string) => {
    const name = newName.trim()
    if (!name) return
    setNotice(null)
    try {
      const payload: EngineProfileChange = {
        action: 'create',
        name,
        kind: addingKind,
        ...(addingKind === 'env' ? { env: parseEnvLines(newEnvText) } : {}),
      }
      await changeProfiles(engineId, payload)
      setAddingFor(null)
      setNewName('')
      setNewEnvText('')
      await engineSource.refreshAfterChange()
    } catch (err) {
      setNotice({ text: requestMessage(err, t), error: true })
    }
  }

  const handleProfileAction = async (engineId: string, payload: EngineProfileChange) => {
    setNotice(null)
    try {
      await changeProfiles(engineId, payload)
      await engineSource.invalidate()
      return true
    } catch (err) {
      setNotice({ text: requestMessage(err, t), error: true })
      return false
    }
  }

  const startEditProfile = (engineId: string, prof: EngineManagementProfile) => {
    setEditingProfile({ engineId, prof })
    setEditName(prof.name || '')
    setEditKeyVal('')
    setEditBaseUrl(prof.baseUrl || prof.defaultBaseUrl || '')
    setEditEnvText('')
    setEditRoutePolicy(prof.routePolicy || 'auto')
    setEditAuthStyle(prof.authStyle || 'default')
  }

  const handleSaveEdit = async () => {
    if (!editingProfile) return
    const { engineId, prof } = editingProfile
    const payload: Extract<EngineProfileChange, { action: 'update' }> = { action: 'update', profileId: prof.id }
    if (prof.kind === 'dsh') {
      payload.routePolicy = editRoutePolicy
      payload.baseUrl = editRoutePolicy === 'direct' ? editBaseUrl.trim() : ''
      if (engines.find(engine => engine.id === engineId)?.dshProtocol === 'anthropic-messages') {
        payload.authStyle = editRoutePolicy === 'converted' ? 'default' : editAuthStyle
      }
    } else if (prof.kind === 'isolated') {
      if (!editName.trim()) return
      payload.name = editName.trim()
    } else if (prof.kind === 'env') {
      const parsed = parseEnvLines(editEnvText, true)
      if (Object.keys(parsed).length) payload.env = parsed
    } else {
      if (prof.envKey && editKeyVal.trim()) payload.env = { [prof.envKey]: editKeyVal.trim() }
      payload.baseUrl = editBaseUrl.trim()
    }
    if (await handleProfileAction(engineId, payload)) setEditingProfile(current => current === editingProfile ? null : current)
  }

  const visibleEngines = focusedEngine ? engines.filter(item => item.id === focusedEngine) : engines

  return <section className="dchat-archive-settings" aria-labelledby={focusedEngine || embedded ? undefined : headingId}>
    {!focusedEngine && <div className={embedded ? 'dchat-settings-subbar' : 'dchat-settings-header'}>
      {!embedded && <h2 id={headingId}>{t('engineSettings.title')}</h2>}
      <Button variant="outline" size="sm" disabled={Boolean(operations?.size)}
        onClick={() => void handleCheck('all')}>
        {operations?.has('all') ? t('engine.checking') : t('engineSettings.checkAll')}
      </Button>
    </div>}
    {notice && <p role={notice.error ? 'alert' : 'status'}
      className={notice.error ? 'dchat-settings-notice dchat-archive-error' : 'dchat-settings-notice'}
      data-tone={notice.error ? 'error' : 'info'}>
      {notice.text}
    </p>}
    {terminalView && terminalView.owner.focus === focus && <LoginTerminal model={terminalView.model} t={t}
      onClose={() => dismissTerminal(terminalView.owner, true)}
      onRendererError={() => {
        if (terminalOwner.current !== terminalView.owner) return
        dismissTerminal(terminalView.owner)
        setNotice({ text: t('engineSettings.terminalRendererFailed'), error: true })
      }} />}
    {visibleEngines.length > 0 ? <ul className={focusedEngine ? 'dchat-archive-rows dchat-account-focused' : 'dchat-archive-rows'}>
      {visibleEngines.map(eng => {
        const s = eng.status || {}
        const isChecking = operations?.get(eng.id) === 'check' || operations?.has('all')
        const isUpdating = operations?.get(eng.id) === 'update'
        const managedProfiles = profilesByEngine[eng.id]
        const profiles: readonly EngineManagementProfile[] = managedProfiles ?? eng.profiles ?? []
        const groupedProfiles = ['dsh', 'native', 'isolated', 'env']
          .map(group => ({ group, items: profiles.filter(profile => connectionGroup(profile) === group) }))
          .filter(section => section.items.length > 0)
        const activeProfileId = eng.defaultProfileId || 'default'
        const activeProfile = profiles.find(item => item.id === activeProfileId)
        const isLoggingOut = loggingOutKey === `${eng.id}:${activeProfileId}`
        const isAgy = eng.id === 'agy'
        const isExpanded = Boolean(focusedEngine) || expandedId === eng.id
        const googleEmails = isAgy && isExpanded ? profiles.flatMap(item =>
          isOAuthProfile(item) && item.authenticated && item.account?.includes('@') ? [item.account.toLowerCase()] : []) : []
        const repeatedGoogleAccount = new Set(googleEmails).size < googleEmails.length
        const accountText = s.account || s.authLabel
        const activeLoginHere = loginJob?.engineId === eng.id && !loginJob.terminal
        const startingLoginHere = (eng.loginMode !== 'terminal' && startingLoginId === eng.id) || (activeLoginHere && loginJob.status === 'waiting_url')
        const addButtons = <>
          {eng.canMultiOAuth && <Button variant={focusedEngine && isAgy ? 'primary' : 'outline'} size="sm" disabled={loginBusy || s.installed === false}
            onClick={() => void handleStartLogin(eng, { createProfile: true })}>
            + {t('engineSettings.addOAuth')}
          </Button>}
          {!isAgy && <Button variant={focusedEngine ? 'primary' : 'outline'} size="sm"
            onClick={() => { setAddingFor(eng.id); setAddingKind('env'); setNewName(''); setNewEnvText('') }}>
            + {t('engineSettings.addEnv')}
          </Button>}
        </>
        const addForm = addingFor === eng.id && <div className="dchat-profile-form" style={{ margin: focusedEngine ? '0 0 8px' : '6px 0' }}>
          <input type="text" className="dchat-profile-input" placeholder={t('engineSettings.profileName')} value={newName}
            onChange={e => setNewName(e.target.value)} />
          {addingKind === 'env' && <textarea rows={3} className="dchat-profile-input" placeholder={t('engineSettings.envVarHint')} value={newEnvText}
            onChange={e => setNewEnvText(e.target.value)} style={{ fontFamily: 'monospace' }} />}
          <div style={{ display: 'flex', gap: 6 }}>
            <Button variant="primary" size="sm" onClick={() => void handleCreateProfileForm(eng.id)}>{t('engineSettings.saveProfile')}</Button>
            <Button variant="outline" size="sm" onClick={() => setAddingFor(null)}>{t('cancel')}</Button>
          </div>
        </div>
        return <li className={focusedEngine ? 'dchat-account-focused-row' : 'dchat-archive-row dchat-engine-row'} key={eng.id}>
          <div className={focusedEngine ? 'dchat-account-modal-engine' : 'dchat-engine-header'}>
            <div className="dchat-archive-detail">
              <span className="dchat-engine-identity">
                <EngineLogo engine={eng.id} label={eng.label} icon={eng.meta?.icon} size={16} />
                <span>{eng.label}</span>
                {s.version && <span className="dchat-engine-version">v{s.version}</span>}
                {s.installed === false ? (
                  <span className="dchat-engine-status" data-tone="warn">
                    <StateDot state="warning" size={7} />{t('engine.notInstalled')}
                  </span>
                ) : s.authenticated === true ? (
                  <span className="dchat-engine-status">
                    <StateDot state="done" size={7} />{accountText || t('engineSettings.loggedIn')}
                  </span>
                ) : s.authenticated === false ? (
                  <span className="dchat-engine-status" data-tone="warn">
                    <StateDot state="warning" size={7} />{t('engine.notLoggedIn')}
                  </span>
                ) : null}
              </span>
              {!focusedEngine && (s.updateAvailable || s.restartRequired || s.error) && <div className="dchat-archive-meta">
                {s.updateAvailable && <span className="dchat-engine-pill" data-tone="update">
                  {t('engine.updateAvailable', { version: s.latestVersion })}
                </span>}
                {s.restartRequired && <span>{t('engine.restartNeeded')}</span>}
                {s.error && <span className="dchat-archive-error">{s.error}</span>}
              </div>}
            </div>
            {focusedEngine ? (addingFor !== eng.id && <div className="dchat-engine-actions">{addButtons}</div>) : <div className="dchat-engine-actions">
              {s.authenticated === false && eng.canLogin && isOAuthProfile(activeProfile) && <Button variant="primary" size="sm" disabled={loginBusy || isLoggingOut || s.installed === false}
                onClick={() => void handleStartLogin(eng, { profileId: activeProfileId })}>
                {t('engineSettings.login')}
              </Button>}
              {eng.canUpdate && s.updateAvailable && <Button variant="primary" size="sm"
                disabled={isChecking || isUpdating} onClick={() => void handleUpdate(eng.id)}>
                {isUpdating ? t('engine.updating') : t('engine.updateNow')}
              </Button>}
              <Button variant="outline" size="sm" className="dchat-engine-profiles-btn" aria-expanded={isExpanded} onClick={() => void toggleProfiles(eng.id)}>
                <span>{t('engineSettings.profiles', { count: profiles.length || 1 })}</span>
                <IconChevronDownOutlineRegular size={12} className="dchat-engine-chevron" data-open={isExpanded || undefined} aria-hidden="true" />
              </Button>
              {eng.canCheckUpdate && <Tooltip label={isChecking ? t('engine.checking') : t('engine.checkUpdate')} side="bottom">
                <Button variant="outline" size="sm" className="dchat-engine-icon-btn" disabled={isChecking || isUpdating}
                  aria-label={isChecking ? t('engine.checking') : t('engine.checkUpdate')}
                  onClick={() => void handleCheck(eng.id)}>
                  <IconRefreshOutlineRegular size={14} />
                </Button>
              </Tooltip>}
            </div>}
          </div>

          {s.installed === false && isExpanded && <div className="dchat-archive-error" role="status">
            {t('engine.cliMissing', { engine: eng.id })}
            {focusedEngine && eng.canCheckUpdate && <Button variant="outline" size="sm" disabled={isChecking || isUpdating}
              onClick={() => void handleCheck(eng.id)}>{t('engine.retry')}</Button>}
          </div>}
          {(startingLoginHere || activeLoginHere) && <div className="dchat-profile-form" style={{ fontSize: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <span role="status">{t(startingLoginHere ? 'engineSettings.startingLogin' : 'engineSettings.waitingLogin')}</span>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                {activeLoginHere && loginJob.status === 'waiting_auth' && loginJob.authUrl && <a href={loginJob.authUrl} target="_blank" rel="noopener noreferrer"
                  onClick={event => {
                    if (popupController.current?.openUrl(loginJob.authUrl)) event.preventDefault()
                  }}
                  style={{ color: 'var(--dsw-alias-state-business-primary)', textDecoration: 'underline' }}>
                  {t('engineSettings.openLoginPage')}
                </a>}
                {activeLoginHere && <Button variant="outline" size="sm" disabled={cancellingLogin || loginJob.status === 'finishing'}
                  onClick={() => void handleCancelLogin()}>{t('cancel')}</Button>}
              </div>
            </div>
            {activeLoginHere && awaitsCode(loginJob) && <form onSubmit={handleSubmitCode} className="dchat-login-code-form">
              <input type="text" autoComplete="off" spellCheck={false} className="dchat-profile-input"
                placeholder={t(eng.id === 'agy' ? 'engineSettings.agyPasteCode' : 'engineSettings.pasteCode')} value={loginCode}
                onChange={e => setLoginCode(e.target.value)} />
              <Button type="submit" variant="primary" size="sm" disabled={!loginCode.trim() || submittingCode || cancellingLogin}>
                {t('engineSettings.submitCode')}
              </Button>
            </form>}
          </div>}

          {isExpanded && <div className={focusedEngine ? 'dchat-profile-panel dchat-profile-panel--flat' : 'dchat-profile-panel'}>
            {focusedEngine && addForm}
            {repeatedGoogleAccount && <div className="dchat-archive-meta" style={{ padding: '6px 0' }}>{t('engineSettings.agySameAccount')}</div>}
            {groupedProfiles.map(({ group, items }) => {
              const Group = group === 'dsh' ? 'details' : 'div'
              return <Group key={group} className="dchat-profile-group">
              {group === 'dsh' ? <summary className="dchat-profile-group-label">{t('engine.sources.dsh')}</summary>
                : groupedProfiles.length > 1 && <div className="dchat-profile-group-label">{t('engine.sources.' + group)}</div>}
              {items.map(prof => {
              const pKey = `${eng.id}:${prof.id}`
              const isDefault = prof.id === activeProfileId
              const isDsh = prof.kind === 'dsh'
              const routeBlocked = isDsh && prof.routeBlocked === true
              const directUrlHintId = `${headingId}-${pKey}-direct-url-hint`
              const isNamedProfile = prof.kind === 'config' || prof.kind === 'env' || prof.kind === 'isolated'
              const agyNative = isAgy && prof.kind === 'default'
              const displayName = agyNative ? t('engineSettings.agyNative') : isNamedProfile ? prof.name : (prof.account || prof.authLabel || prof.name)
              const secondaryAccount = (isNamedProfile || agyNative) && prof.account !== displayName &&
                prof.account !== 'Google OAuth' ? prof.account : undefined
              const canEdit = managedProfiles !== undefined
              const isEditingThis = canEdit && editingProfile?.engineId === eng.id && editingProfile.prof.id === prof.id
              return <div key={prof.id} className="dchat-profile-row" data-disabled={prof.disabled || undefined}>
                <div className="dchat-profile-main">
                  <div className="dchat-profile-info">
                    <div className="dchat-profile-title-row">
                      <strong>{displayName}</strong>
                      {isDefault && <Tag tone="info">{t('engineSettings.defaultTag')}</Tag>}
                      {isDsh && prof.routePolicy && <Tag tone={prof.routePolicy === 'direct' ? 'info' : 'neutral'}>{t('engineSettings.dshRoute.' + prof.routePolicy)}</Tag>}
                      {routeBlocked && <Tag tone="warning">{t('engineSettings.dshRouteBlocked')}</Tag>}
                      {prof.disabled && <Tag tone="warning">{t('engineSettings.disabledTag')}</Tag>}
                      {prof.authenticated === false && <Tag tone="warning">
                        {prof.kind === 'snapshot' && eng.id === 'agy' ? t('engineSettings.readdOAuth') : prof.envKey ? t('engineSettings.missingKey', { key: prof.envKey }) : t('engine.notLoggedIn')}
                      </Tag>}
                    </div>
                    {routeBlocked && <p className="dchat-profile-field-hint">{t('engineSettings.dshRouteBlockedHint')}</p>}
                    {(secondaryAccount || (isAgy && prof.kind === 'isolated')) && (
                      <div className="dchat-archive-meta">
                        {secondaryAccount && <span>{secondaryAccount}</span>}
                        {isAgy && prof.kind === 'isolated' && <span>{t('engineSettings.agyIsolated')}</span>}
                      </div>
                    )}
                  </div>
                  <div className="dchat-profile-actions">
                    {isOAuthProfile(prof) && eng.canLogin && prof.authenticated !== true ? (
                      <Button variant="primary" size="sm" disabled={loginBusy || loggingOutKey === pKey || s.installed === false}
                        onClick={() => void handleStartLogin(eng, { profileId: prof.id })}>
                        {t('engineSettings.login')}
                      </Button>
                    ) : (!isDefault && !prof.disabled && (!isAgy || isDsh || isOAuthProfile(prof))) ? (
                      <Button variant="outline" size="sm"
                        onClick={() => void handleProfileAction(eng.id, { action: 'setDefault', profileId: prof.id })}>
                        {t('engineSettings.setDefault')}
                      </Button>
                    ) : null}
                    {(() => {
                      const menuItems: MenuEntry[] = []
                      if (isNamedProfile || isDsh) {
                        menuItems.push({ id: 'edit', label: t('engineSettings.edit'), disabled: !canEdit })
                      }
                      if (!isAgy || isDsh || isOAuthProfile(prof)) {
                        menuItems.push({ id: 'toggleDisabled', label: t(prof.disabled ? 'engineSettings.enable' : 'engineSettings.disable') })
                      }
                      if (prof.authenticated === true && eng.canLogout && isOAuthProfile(prof)) {
                        menuItems.push({
                          id: 'logout',
                          label: t(loggingOutKey === pKey ? 'engineSettings.loggingOut' : logoutLabel(eng.id, prof)),
                          disabled: Boolean(loggingOutKey) || loginBusy,
                        })
                      }
                      if (!isDsh && prof.id !== 'default' && prof.kind !== 'config') {
                        if (menuItems.length) menuItems.push({ type: 'separator', id: 'sep-danger' })
                        menuItems.push({ id: 'delete', label: t('engineSettings.deleteProfile'), danger: true })
                      }
                      if (!menuItems.length) return null
                      const isMenuOpen = openMenuKey === pKey
                      return <Menu
                        open={isMenuOpen}
                        anchor={<Button variant="ghost" size="sm" className="dchat-engine-icon-btn"
                          aria-label={t('engineSettings.moreActions')}
                          aria-expanded={isMenuOpen}
                          onClick={() => setOpenMenuKey(cur => cur === pKey ? null : pKey)}>
                          <IconEllipsisOutlineRegular size={14} />
                        </Button>}
                        portal
                        side="bottom"
                        align="end"
                        dense
                        items={menuItems}
                        onClose={() => setOpenMenuKey(null)}
                        onSelect={actionId => {
                          setOpenMenuKey(null)
                          if (actionId === 'edit') {
                            if (!canEdit) return
                            if (isEditingThis) setEditingProfile(null)
                            else startEditProfile(eng.id, prof)
                          } else if (actionId === 'toggleDisabled') {
                            void handleProfileAction(eng.id, { action: 'setDisabled', profileId: prof.id, disabled: !prof.disabled })
                          } else if (actionId === 'logout') {
                            void handleLogout(eng.id, prof.id)
                          } else if (actionId === 'delete') {
                            setEditingProfile(null)
                            setConfirmDeleteKey(pKey)
                          }
                        }}
                      />
                    })()}
                  </div>
                </div>
                {confirmDeleteKey === pKey && <div className="dchat-profile-form dchat-profile-form--danger" role="alertdialog" aria-label={t('engineSettings.confirmDeleteTitle', { name: displayName })}>
                  <div className="dchat-profile-field">
                    <span className="dchat-profile-field-label">{t('engineSettings.confirmDeleteTitle', { name: displayName })}</span>
                    <p className="dchat-profile-field-hint">
                      {t('engineSettings.confirmDeleteHint')}
                    </p>
                  </div>
                  <div className="dchat-profile-form-actions">
                    <Button variant="outline" size="sm" className="dchat-profile-danger" disabled={deletingProfileKey === pKey}
                      onClick={async () => {
                        setDeletingProfileKey(pKey)
                        try {
                          await handleProfileAction(eng.id, { action: 'delete', profileId: prof.id })
                          setConfirmDeleteKey(cur => cur === pKey ? null : cur)
                        } finally {
                          setDeletingProfileKey(cur => cur === pKey ? null : cur)
                        }
                      }}>
                      {t('engineSettings.confirmDeleteBtn')}
                    </Button>
                    <Button variant="ghost" size="sm" disabled={deletingProfileKey === pKey}
                      onClick={() => setConfirmDeleteKey(null)}>
                      {t('cancel')}
                    </Button>
                  </div>
                </div>}
                {isEditingThis && <div className="dchat-profile-form">
                  {isDsh ? <>
                    <div className="dchat-profile-field">
                      <span className="dchat-profile-field-label">{t('engineSettings.dshRoutePolicy')}</span>
                      <SegmentedControl
                        id={`${headingId}-${eng.id}-${prof.id}-route`}
                        label={t('engineSettings.dshRoutePolicy')}
                        className="dchat-profile-segmented"
                        value={editRoutePolicy}
                        onChange={setEditRoutePolicy}
                        options={[
                          { value: 'auto', label: t('engineSettings.dshRoute.auto') },
                          { value: 'converted', label: t('engineSettings.dshRoute.converted') },
                          { value: 'direct', label: t('engineSettings.dshRoute.direct') },
                        ]}
                      />
                      <p className="dchat-profile-field-hint">{t('engineSettings.dshRoute.' + editRoutePolicy + '.hint')}</p>
                    </div>
                    {editRoutePolicy === 'direct' && <div className="dchat-profile-field">
                      <Input type={editingProfile.prof.baseUrl || editingProfile.prof.defaultBaseUrl ? 'password' : 'text'}
                        autoComplete="off" spellCheck={false} className="dchat-profile-input-wrap" value={editBaseUrl}
                        onChange={e => setEditBaseUrl(e.target.value)} placeholder={t('engineSettings.dshDirectBaseUrl')}
                        aria-label={t('engineSettings.dshDirectBaseUrl')} aria-describedby={directUrlHintId} />
                      <p id={directUrlHintId} className="dchat-profile-field-hint">{t('engineSettings.dshDirectBaseUrlHint')}</p>
                    </div>}
                    {eng.dshProtocol === 'anthropic-messages' && editRoutePolicy !== 'converted' && <div className="dchat-profile-field">
                      <span className="dchat-profile-field-label">{t('engineSettings.dshAuthStyle')}</span>
                      <SegmentedControl
                        id={`${headingId}-${eng.id}-${prof.id}-auth`}
                        label={t('engineSettings.dshAuthStyle')}
                        className="dchat-profile-segmented"
                        value={editAuthStyle}
                        onChange={setEditAuthStyle}
                        options={[
                          { value: 'default', label: t('engineSettings.dshAuth.default') },
                          { value: 'x-api-key', label: t('engineSettings.dshAuth.xApiKey') },
                          { value: 'bearer', label: t('engineSettings.dshAuth.bearer'), title: 'Authorization: Bearer' },
                        ]}
                      />
                    </div>}
                  </>
                  : prof.kind === 'isolated' ? <Input type="text" className="dchat-profile-input-wrap" aria-label={t('engineSettings.profileName')} value={editName}
                    onChange={e => setEditName(e.target.value)} />
                  : prof.kind === 'env' ? <>
                    {prof.envKeys && prof.envKeys.length > 0 && <div className="dchat-env-key-list">
                      {prof.envKeys.map(key => <code key={key} className="dchat-env-key-chip">{key}</code>)}
                    </div>}
                    <textarea rows={3} className="dchat-profile-input" placeholder={t('engineSettings.envVarHint')} value={editEnvText}
                      onChange={e => setEditEnvText(e.target.value)} style={{ fontFamily: 'monospace' }} />
                  </>
                  : <>
                    {prof.envKey && <Input type="password" className="dchat-profile-input-wrap" value={editKeyVal} onChange={e => setEditKeyVal(e.target.value)}
                      placeholder={prof.hasEnvKeyOverride ? t('engineSettings.apiKeySaved') : t('engineSettings.apiKey', { key: prof.envKey })} />}
                    <Input type="text" className="dchat-profile-input-wrap" value={editBaseUrl} onChange={e => setEditBaseUrl(e.target.value)}
                      placeholder={prof.defaultBaseUrl || t('engineSettings.baseUrl')} />
                  </>}
                  <div className="dchat-profile-form-actions">
                    <Button variant="primary" size="sm" disabled={prof.kind === 'isolated' && !editName.trim()} onClick={() => void handleSaveEdit()}>{t('engineSettings.saveProfile')}</Button>
                    <Button variant="outline" size="sm" onClick={() => setEditingProfile(null)}>{t('cancel')}</Button>
                  </div>
                </div>}
              </div>
              })}
              </Group>
            })}
            {!focusedEngine && (addForm || <div className="dchat-profile-footer">
              {addButtons}
              {eng.canUpdate && !s.updateAvailable && <Button variant="outline" size="sm"
                disabled={isChecking || isUpdating} onClick={() => void handleUpdate(eng.id)}>
                {isUpdating ? t('engine.updating') : t('engineSettings.reinstall')}
              </Button>}
            </div>)}
          </div>}
        </li>
      })}
    </ul> : <p className="dchat-archive-empty" role="status">
      {status === 'loading' ? t('engine.loading') : t('engine.empty')}
    </p>}
  </section>
}
