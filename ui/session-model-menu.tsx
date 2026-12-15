import {
  useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import {
  focusWithoutRing, IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular,
  IconCloseFillRegular, IconDataOutlineRegular, Input, isMobileDevice, MenuGroup, MenuSurface, observeStickyMenuGroups,
  IconRefreshOutlineRegular, rankByName, StateDot, Tag, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { commandEntries } from './composer-commands.mts'
import { configGroups } from './composer-state.mts'
import { connectionOrder, orderedChoices } from './connection-menu.mts'
import type { SessionState } from './session-events.mts'
import type { Translate } from './SidebarActions.tsx'

type Option = Pick<NonNullable<SessionState['options']>[number], 'id' | 'currentValue' | 'options'>
type Choice = ReturnType<typeof configGroups>[number]['choices'][number]
type Pane = 'root' | 'model' | 'title' | 'effort'
type Props = {
  titleModel?: Option; engine?: string; dshProvider?: boolean; nativeComposerHooks: boolean; model?: Option; effort?: Option
  commands: readonly Pick<ReturnType<typeof commandEntries>[number], 'name' | 'description'>[]
  chooseCommand(name: string): void; change(id: string, value: string): Promise<boolean>
  refreshModels?(force: boolean): Promise<unknown>
  triggerRef?: RefObject<HTMLButtonElement | null>; disabled: boolean; t: Translate
}

export function ModelConfigMenu({ titleModel, engine, dshProvider, nativeComposerHooks, model, effort, commands, chooseCommand, change, refreshModels, triggerRef, disabled, t }: Props) {
  const [pane, setPane] = useState<Pane | null>(null)
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState<number | null>(null)
  const [selection, setSelection] = useState<{ id: string; value: string } | null>(null)
  const selecting = selection !== null
  const [refreshing, setRefreshing] = useState(false)
  const [refreshFailed, setRefreshFailed] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const setTriggerRef = (node: HTMLButtonElement | null) => {
    trigger.current = node
    if (triggerRef) triggerRef.current = node
  }
  const menu = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const returnTo = useRef<Pane | null>(null)
  const id = useId().replace(/[^a-z\d-]/gi, '')
  const anchor: CSSProperties & { '--dchat-model-anchor': string } = { '--dchat-model-anchor': `--dchat-model-${id}` }
  const modelGroups = useMemo(() => configGroups(model), [model])
  const effortGroups = useMemo(() => configGroups(effort), [effort])
  const models = useMemo(() => modelGroups.flatMap(group => group.choices), [modelGroups])
  const titleGroups = useMemo(() => configGroups(titleModel).map(group => ({...group,
    choices: group.choices.map(choice => choice.value === 'session' ? {...choice,name:t('model.titleDefault')} : choice),
  })), [titleModel,t])
  const selectedValue = (option?: Option) => dshProvider && selection && selection.id === option?.id ? selection.value : option?.currentValue
  const currentChoice = models.find(choice => choice.value === selectedValue(model))
  const currentModel = currentChoice?.name
  const routeLabel = currentChoice?.routeMode === 'converted' && t('model.route.converted')
  const routeHint = currentChoice?.routeMode && t('model.route.' + currentChoice.routeMode)
  const currentEffort = effortGroups.flatMap(group => group.choices).find(choice => choice.value === selectedValue(effort))?.name
  const modelLabel = model && (currentModel ?? t('model.choose'))
  const effortLabel = effort && (currentEffort ?? t('model.effort'))
  const label = currentModel && currentEffort ? t('model.currentEffort', { model: currentModel, effort: currentEffort })
    : currentModel ? t('model.current', { model: currentModel }) : modelLabel ?? effortLabel
  const titleChoice = titleGroups.flatMap(group => group.choices).find(choice => choice.value === selectedValue(titleModel))
  const canRefresh = pane === 'model' && Boolean(refreshModels)
  const showSearch = canRefresh || ((pane === 'model' || pane === 'title') && models.length > 4)
  const menuOrder = useRef<Record<'model' | 'title', ReturnType<typeof connectionOrder>> | null>(null)
  const groups = useMemo(() => {
    if (pane === 'effort') return effortGroups
    if (pane !== 'model' && pane !== 'title') return []
    const source = (pane === 'title' ? titleGroups : modelGroups).map(group => ({...group,
      choices: orderedChoices(group.choices,menuOrder.current?.[pane],'value'),
    }))
    if (!showSearch || !query.trim()) return source
    return source.map(group => ({ ...group, choices: rankByName(group.choices, query.trim()) }))
      .filter(group => group.choices.length > 0)
  }, [pane, effortGroups, modelGroups, titleGroups, showSearch, query])
  const choices = useMemo(() => groups.flatMap(group => group.choices), [groups])
  const activeOption = pane === 'effort' ? effort : pane === 'title' ? titleModel : model
  const selectedIndex = choices.findIndex(choice => choice.value === activeOption?.currentValue)
  const activeIndex = Math.min(highlight ?? Math.max(0, selectedIndex), choices.length - 1)
  const open = pane !== null
  const hasRoot = Boolean(currentModel) || commands.length > 0

  const close = (restoreFocus = false) => {
    if (restoreFocus && trigger.current) focusWithoutRing(trigger.current, { preventScroll: true })
    setPane(null)
  }
  const refresh = async (force: boolean) => {
    if (!refreshModels || refreshing || disabled || selecting) return
    setRefreshing(true)
    setRefreshFailed(false)
    try { await refreshModels(force) }
    catch { setRefreshFailed(force) }
    finally { setRefreshing(false) }
  }
  const show = (next: Pane) => {
    if (!pane) menuOrder.current = dshProvider ? {
      model:connectionOrder(models,model?.currentValue,'value'),
      title:connectionOrder(titleGroups.flatMap(group => group.choices),titleModel?.currentValue,'value'),
    } : null
    setQuery('')
    setHighlight(null)
    returnTo.current = null
    setPane(next)
    if (next === 'model') void refresh(false)
  }
  const back = () => {
    if (!hasRoot || pane === 'root') {
      close(true)
    } else {
      returnTo.current = pane
      setPane('root')
    }
  }
  const openPane = hasRoot ? 'root' : model ? 'model' : 'effort'

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null
      if (!root.current?.contains(target) && !menu.current?.contains(target)) setPane(null)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])
  useEffect(() => {
    if (disabled && !selecting) setPane(null)
  }, [disabled, selecting])
  useLayoutEffect(() => {
    if (!pane) return
    if (pane === 'root') {
      if (returnTo.current) menu.current?.querySelector<HTMLButtonElement>(`[data-pane="${returnTo.current}"]`)?.focus({ preventScroll: true })
      returnTo.current = null
    } else if (showSearch && !isMobileDevice()) {
      search.current?.focus({ preventScroll: true })
    } else {
      const checked = menu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')
      const first = menu.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]')
      const initial = checked ?? first ?? trigger.current
      initial?.focus({ preventScroll: true })
    }
  }, [pane, showSearch])
  useEffect(() => {
    if (scroll.current && groups.some(group => group.name)) return observeStickyMenuGroups(scroll.current)
  }, [groups])
  useLayoutEffect(() => {
    if (showSearch && activeIndex >= 0) {
      scroll.current?.querySelector(`[data-choice="${activeIndex}"]`)?.scrollIntoView({ block: 'nearest' })
    }
  }, [showSearch, activeIndex, choices])

  const choose = async (choice: Choice) => {
    if (disabled || selecting || !activeOption) return
    if (choice.value === activeOption.currentValue) {
      close(true)
      return
    }
    if (trigger.current) focusWithoutRing(trigger.current, { preventScroll: true })
    setSelection({ id: activeOption.id, value: choice.value })
    if (dshProvider) close(true)
    try {
      const applied = await change(activeOption.id, choice.value)
      if (!dshProvider && applied) close(true)
    } finally {
      setSelection(null)
    }
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.ctrlKey || event.altKey || event.metaKey) return
    const { key, shiftKey, target } = event
    if (!open) {
      if (key === 'ArrowDown' && !disabled) {
        event.preventDefault()
        show(openPane)
      }
      return
    }
    if (key === 'Escape' || (key === 'Tab' && shiftKey)) {
      event.preventDefault()
      if (!event.repeat) back()
      return
    }
    const rows = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('button[role]:not(:disabled)') ?? [])
    const hasSearchFocus = showSearch && target === search.current
    if (key === 'Tab' || (key === 'Enter' && hasSearchFocus)) {
      if (hasSearchFocus && !choices[activeIndex]) return
      const row = rows.find(item => item === target)
      if (hasSearchFocus || row || target === trigger.current) {
        event.preventDefault()
        if (hasSearchFocus) choose(choices[activeIndex])
        else if (row) row.click()
        else (showSearch ? search.current : rows.find(item => item.getAttribute('aria-checked') === 'true') ?? rows[0])?.focus()
      }
      return
    }
    if (key !== 'ArrowDown' && key !== 'ArrowUp') return
    event.preventDefault()
    const step = key === 'ArrowDown' ? 1 : -1
    if (showSearch && choices.length > 0 && !disabled) {
      setHighlight((activeIndex + step + choices.length) % choices.length)
      search.current?.focus({ preventScroll: true })
    } else if (rows.length > 0) {
      const from = rows.findIndex(item => item === target)
      const next = from < 0 ? (step > 0 ? 0 : rows.length - 1) : (from + step + rows.length) % rows.length
      rows[next].focus()
    }
  }
  const changeQuery = (value: string) => {
    setQuery(value)
    setHighlight(0)
  }
  const menuLabel = model && effort ? t('model.menu') : t(model ? 'model' : 'thought_level')
  let choiceIndex = 0
  return <div ref={root} data-slot={nativeComposerHooks ? 'conversation.input.model' : undefined} className="dchat-model" onKeyDown={onKeyDown} onBlur={event => {
    if (event.relatedTarget && !root.current?.contains(event.relatedTarget) && !menu.current?.contains(event.relatedTarget)) close()
  }} onMouseDown={event => {
    if (event.target instanceof Element && event.target.closest('button')) event.preventDefault()
  }}>
    <button ref={setTriggerRef} className="dchat-model-trigger" style={anchor} type="button"
      disabled={disabled && !selecting} aria-disabled={selecting || undefined} aria-busy={selecting}
      aria-label={[label, routeLabel].filter(Boolean).join(' · ')} title={[modelLabel, effortLabel, routeHint].filter(Boolean).join(' · ')}
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? `dchat-model-menu-${id}` : undefined}
      onClick={() => {
        if (disabled || selecting) return
        trigger.current?.focus()
        if (open) close(true)
        else show(openPane)
      }}>
      <IconDataOutlineRegular className="dchat-model-icon" size={16} />
      {modelLabel && <span className="dchat-model-name">{modelLabel}</span>}
      {routeLabel && <Tag tone="neutral" className="dchat-route-mode">{routeLabel}</Tag>}
      {effortLabel && <span className="dchat-model-effort">{effortLabel}</span>}
      {selecting && !dshProvider ? <StateDot state="ongoing" /> : <IconChevronDownOutlineRegular className="dchat-model-chevron" size={12} />}
    </button>
    {open && createPortal(<MenuSurface ref={menu} className="dchat-model-menu" style={anchor}
      id={`dchat-model-menu-${id}`} role={showSearch ? 'group' : 'menu'} aria-label={menuLabel}
      aria-busy={selecting}>
      {pane === 'root' ? <>
        {model && <button className="dchat-model-cell" type="button" role="menuitem" data-pane="model" onClick={() => show('model')}>
          <span>{t('model')}</span><span>{[modelLabel, routeLabel].filter(Boolean).join(' · ')}</span><IconChevronRightOutlineRegular size={12} />
        </button>}
        {effort && <button className="dchat-model-cell" type="button" role="menuitem" data-pane="effort" onClick={() => show('effort')}>
          <span>{t('model.effort')}</span><span>{effortLabel}</span><IconChevronRightOutlineRegular size={12} />
        </button>}
        {titleModel && <button className="dchat-model-cell" type="button" role="menuitem" data-pane="title" onClick={() => show('title')}>
          <span>{t('model.titleModel')}</span><span>{titleChoice?.name}</span><IconChevronRightOutlineRegular size={12} />
        </button>}
        {currentChoice?.routeMode === 'converted' && ['claude','codex','agy'].includes(engine ?? '') && <p className="dchat-route-note">{t('model.route.note.' + engine)}</p>}
        {commands.map(command => <button className="dchat-model-cell dchat-model-command" key={command.name}
          type="button" role="menuitem" title={command.description} onClick={() => {
            close()
            chooseCommand(command.name)
          }}>
          <span>{t(`model.${command.name}`)}</span>
          <span>
            {command.name === 'swarm' && <small>{t('model.swarmUsage')}</small>}
            <code>/{command.name}</code>
          </span>
        </button>)}
      </> : <>
        {showSearch && <div className="dchat-model-search" data-query={Boolean(query) || undefined} data-refresh={canRefresh || undefined}>
          <Input ref={search} type="text" role="searchbox" className="dchat-model-search-input" value={query}
            aria-label={t('model.search')} placeholder={t('model.search')} readOnly={disabled}
            aria-controls={`dchat-model-results-${id}`}
            aria-activedescendant={activeIndex < 0 ? undefined : `dchat-model-${id}-${activeIndex}`}
            onChange={event => changeQuery(event.target.value)} />
          {query && <button type="button" className="dchat-model-clear" aria-label={t('model.clearSearch')} disabled={disabled} onClick={() => {
            changeQuery('')
            search.current?.focus()
          }}><IconCloseFillRegular size={16} /></button>}
          {canRefresh && <Tooltip label={t('model.refresh')} side="top" portal>
            <button type="button" aria-label={t('model.refresh')} aria-busy={refreshing}
              disabled={disabled || selecting || refreshing} onClick={() => void refresh(true)}>
              {refreshing ? <StateDot state="ongoing" /> : <IconRefreshOutlineRegular size={16} />}
            </button>
          </Tooltip>}
        </div>}
        {canRefresh && refreshFailed && <span className="dchat-model-empty" role="status">{t('model.refreshFailed')}</span>}
        <div ref={scroll} id={`dchat-model-results-${id}`} className="dchat-model-choices scrollable"
          data-searchable={showSearch || undefined}
          role={showSearch ? 'menu' : undefined} aria-label={showSearch ? t('model') : undefined}>
          {groups.map(({ name, choices: groupChoices }, groupIndex) => {
            const rows = groupChoices.map(choice => {
              const index = choiceIndex++
              const selected = index === selectedIndex
              return <button key={choice.value} type="button" role="menuitemradio" aria-checked={selected}
                id={`dchat-model-${id}-${index}`} data-choice={index}
                data-highlighted={showSearch && index === activeIndex ? '' : undefined} className="dchat-model-option"
                disabled={disabled || selecting} tabIndex={showSearch ? -1 : 0}
                onMouseMove={showSearch ? () => setHighlight(index) : undefined} onClick={() => choose(choice)}>
                <span title={[choice.description || choice.name, choice.routeMode && t('model.route.' + choice.routeMode)].filter(Boolean).join(' · ')}>{choice.name}</span>
                {pane !== 'effort' && choice.routeMode === 'converted' && <Tag tone="neutral" className="dchat-route-mode">{t('model.route.' + choice.routeMode)}</Tag>}
                {selection?.value === choice.value ? <StateDot state="ongoing" /> : selected && <IconCheckOutlineRegular size={14} />}
              </button>
            })
            return name ? <MenuGroup key={groupIndex} label={name}>{rows}</MenuGroup> : rows
          })}
        </div>
        {showSearch && choices.length === 0 && <span className="dchat-model-empty" role="status">{t('model.noMatches')}</span>}
      </>}
    </MenuSurface>, document.body)}
  </div>
}
