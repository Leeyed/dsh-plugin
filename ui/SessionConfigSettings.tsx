import { useEffect, useId, useState } from 'react'
import { Button, Checkbox, IconChevronDownOutlineRegular, Input, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { mcpEngines } from '../shared/session-config-mcp.mjs'
import { configError, isBinding, mcpBinding, mcpOwners, requestConfigs,
  type Binding, type Config, type ConfigChange, type ConfigSnapshot, type Draft } from './session-config-settings.mts'
import type { createEngineCatalog } from './engine-catalog.mts'

const fields = ['skills', 'mcpServers'] as const
const blankConfig: Draft = { name: '', skills: [], mcpServers: [], mcpBindings: {} }
type Props = {
  active?: boolean
  engineSource: Pick<ReturnType<typeof createEngineCatalog>, 'getSnapshot' | 'refreshAfterChange'>
  t(key: string, params?: Record<string, string>): string
}
type Notice = { key: string; error?: boolean; status?: number }

export function SessionConfigSettings({ active = true, engineSource, t }: Props) {
  const nameId = useId()
  const [snapshot, setSnapshot] = useState<ConfigSnapshot | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [pendingDelete, setPendingDelete] = useState<Config | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    requestConfigs(undefined, controller.signal).then(next => {
      if (!controller.signal.aborted) setSnapshot(next)
    }, error => {
      if (!controller.signal.aborted) setNotice(configError(error, 'loadFailed'))
    })
    return () => controller.abort()
  }, [loadAttempt])

  const openDraft = (config: Config) => {
    if (config.readOnly) return
    setNotice(null)
    setDraft({ ...config, mcpBindings: Object.fromEntries(config.mcpServers.map(name => [name, mcpBinding(config, name)])) })
  }

  const dismissDelete = () => {
    if (busy) return
    setPendingDelete(null)
    setNotice(null)
  }

  const toggle = (field: typeof fields[number], name: string, checked: boolean) => {
    setDraft(current => {
      if (!current || !snapshot) return current
      const next = { ...current, [field]: checked ? [...current[field], name] : current[field].filter(item => item !== name) }
      if (field === 'mcpServers' && checked && !Object.hasOwn(current.mcpBindings, name)) {
        const owners = mcpOwners(snapshot, name)
        const origin = mcpEngines.find(engine => owners.includes(engine))
        if (origin) next.mcpBindings = { ...current.mcpBindings, [name]: origin }
      }
      return next
    })
  }

  const mutate = async (payload: ConfigChange) => {
    if (busy || !snapshot || snapshot.configs.some(config => config.id === payload.id && config.readOnly)) return
    const saving = payload.action === 'save'
    setBusy(true)
    setNotice(null)
    try {
      const next = await requestConfigs(payload)
      setSnapshot(next)
      setDraft(null)
      setPendingDelete(null)
      try {
        await engineSource.refreshAfterChange()
        if (engineSource.getSnapshot().status === 'error') throw new Error('Engine catalog refresh failed')
        setNotice({ key: saving ? 'saved' : 'deleted' })
      } catch {
        setNotice({ key: 'refreshFailed', error: true })
      }
    } catch (error) {
      setNotice(configError(error, saving ? 'saveFailed' : 'deleteFailed'))
    } finally {
      setBusy(false)
    }
  }

  const save = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!draft) return
    const { id, name, skills, mcpServers } = draft
    const mcpBindings = Object.fromEntries(mcpServers.map(server => [server, mcpBinding(draft, server)]))
    if (name.trim()) void mutate({ action: 'save', ...(id === undefined ? {} : { id }), name: name.trim(), skills, mcpServers, mcpBindings })
  }

  const bindingLabel = (binding: Binding) => t(`sessionConfigs.mcpBinding.${binding}`)
  const feedback = notice && <p role={notice.error ? 'alert' : 'status'}
    className={notice.error ? 'dchat-settings-notice dchat-archive-error' : 'dchat-settings-notice'}
    data-tone={notice.error ? 'error' : 'info'}>
    {t(`sessionConfigs.${notice.key}`)}{notice.status ? ` (HTTP ${notice.status})` : ''}
  </p>

  return <div className="dchat-settings-stack">
    {!pendingDelete && feedback}
    {!snapshot ? (notice ? <div className="dchat-editor-actions">
      <Button variant="outline" size="sm" onClick={() => { setNotice(null); setLoadAttempt(attempt => attempt + 1) }}>
        {t('archiveSettings.retry')}
      </Button>
    </div> : <p role="status">{t('sessionConfigs.loading')}</p>) : draft ? (
      <form className="dchat-archive-row dchat-engine-row" onSubmit={save} aria-busy={busy}>
        <div className="dchat-detail-topbar">
          <strong className="dchat-detail-title">{t(draft.id === undefined ? 'sessionConfigs.add' : 'sessionConfigs.editTitle')}</strong>
        </div>
        <div className="dchat-profile-field">
          <label htmlFor={nameId} className="dchat-profile-field-label">{t('sessionConfigs.name')}</label>
          <Input id={nameId} type="text" required autoFocus className="dchat-profile-input-wrap"
            value={draft.name} disabled={busy} onChange={event => setDraft({ ...draft, name: event.target.value })} />
        </div>
        {fields.map(field => {
          const available = snapshot[field]
          const options = [...new Set([...available, ...draft[field]])]
          const isMcp = field === 'mcpServers'
          return <div key={field} className="dchat-profile-field" role="group" aria-label={t(`sessionConfigs.${field}`)}>
            <div className="dchat-config-field-head">
              <span className="dchat-profile-field-label">{t(`sessionConfigs.${field}`)}</span>
              {options.length > 0 && <span className="dchat-config-count">{draft[field].length}/{options.length}</span>}
            </div>
            {options.length ? <div className={isMcp ? 'dchat-config-mcp-list' : 'dchat-shared-checkboxes'}>
              {options.map(name => {
                const checked = draft[field].includes(name)
                const checkbox = <Checkbox key={name} disabled={busy} checked={checked}
                  label={available.includes(name) ? name : t('sessionConfigs.unavailable', { name })}
                  className="dchat-archive-engine" onChange={selected => toggle(field, name, selected)} />
                if (!isMcp) return checkbox
                const owners = mcpOwners(snapshot, name)
                const binding = mcpBinding(draft, name)
                return <div key={name} className="dchat-mcp-check-item dchat-config-mcp-row" data-checked={checked || undefined}>
                  {checkbox}
                  {checked && <span className="dchat-select-wrap dchat-config-mcp-select">
                    <select
                      aria-label={t('sessionConfigs.mcpBindingLabel', { name })} value={binding} disabled={busy}
                      onChange={event => {
                        const value = event.target.value
                        if (isBinding(value)) setDraft(current => current && ({ ...current, mcpBindings: { ...current.mcpBindings, [name]: value } }))
                      }}>
                      {mcpEngines.filter(origin => owners.includes(origin) || origin === binding).map(origin =>
                        <option key={origin} value={origin} disabled={!owners.includes(origin)}>
                          {owners.includes(origin) ? bindingLabel(origin) : t('sessionConfigs.unavailable', { name: bindingLabel(origin) })}
                        </option>)}
                      <option value="engine">{bindingLabel('engine')}</option>
                    </select>
                    <IconChevronDownOutlineRegular size={12} className="dchat-select-chevron" aria-hidden="true" />
                  </span>}
                </div>
              })}
            </div> : <p>{t('sessionConfigs.none')}</p>}
          </div>
        })}
        <div className="dchat-editor-actions">
          <Button type="submit" variant="primary" size="sm" disabled={busy || !draft.name.trim()}>
            {t(busy ? 'sharedAssets.saving' : 'sharedAssets.saveBtn')}
          </Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => { setDraft(null); setNotice(null) }}>{t('cancel')}</Button>
        </div>
      </form>
    ) : <>
      <div className="dchat-settings-subbar">
        <Button variant="primary" size="sm" disabled={busy} onClick={() => { setNotice(null); setDraft(blankConfig) }}>{t('sessionConfigs.add')}</Button>
      </div>
      {snapshot.configs.length ? <ul className="dchat-archive-rows">
        {snapshot.configs.map(config => <li className="dchat-archive-row dchat-config-card" key={config.id}>
          <div className="dchat-archive-detail">
            <div className="dchat-profile-title-row">
              <strong className="dchat-archive-title" title={config.name}>{config.name}</strong>
              {config.readOnly && <Tag tone="neutral">{t('sessionConfigs.readOnly')}</Tag>}
            </div>
            <div className="dchat-config-meta-list">
              {fields.map(field => {
                const entries = config[field]
                return <div key={field} className="dchat-config-meta-row">
                  <span className="dchat-config-meta-label">{t(`sessionConfigs.${field}`)}</span>
                  {entries.length > 0 ? <div className="dchat-config-tags">
                    {entries.map(name => <Tag key={name} tone="neutral">
                      {field === 'mcpServers'
                        ? t('sessionConfigs.mcpBindingSummary', { name, binding: bindingLabel(mcpBinding(config, name)) })
                        : name}
                    </Tag>)}
                  </div> : <span className="dchat-config-meta-empty">{t('sessionConfigs.none')}</span>}
                </div>
              })}
            </div>
          </div>
          <div className="dchat-archive-actions">
            <Button variant="outline" size="sm" disabled={busy || config.readOnly} onClick={() => openDraft(config)}>
              {t('sessionConfigs.edit')}
            </Button>
            <Button variant="outline" size="sm" className={config.readOnly ? undefined : 'dchat-profile-danger'}
              disabled={busy || config.readOnly}
              onClick={() => { setNotice(null); setPendingDelete(config) }}>
              {t('archiveSettings.delete')}
            </Button>
          </div>
        </li>)}
      </ul> : <p>{t('sessionConfigs.empty')}</p>}
    </>}
    {active && pendingDelete && <Modal open
      title={t('sessionConfigs.deleteTitle')}
      description={t('sessionConfigs.deletePrompt', { name: pendingDelete.name })}
      className="dchat-sidebar-delete-dialog"
      contentClassName="dchat-sidebar-delete-content"
      closeLabel={t('close')}
      onClose={dismissDelete}
      footer={<div className="dchat-sidebar-delete-actions">
        <Button variant="outline" data-modal-autofocus disabled={busy} onClick={dismissDelete}>{t('cancel')}</Button>
        <Button variant="outline" className="dchat-sidebar-delete-action" disabled={busy}
          onClick={() => void mutate({ action: 'delete', id: pendingDelete.id })}>
          {t(busy ? 'archiveSettings.deleting' : 'archiveSettings.confirmDelete')}
        </Button>
      </div>}>
      {feedback}
    </Modal>}
  </div>
}
