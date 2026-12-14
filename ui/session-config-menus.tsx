import { useEffect, useRef, useState } from 'react'
import {
  Button, IconChevronDownOutlineRegular, IconLinkOutlineRegular, IconPlusOutlineRegular, Menu, Tag, type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { accountChoiceLabel, type Account } from './engine-catalog.mts'
import { connectionGroup, connectionOrder, orderedChoices } from './connection-menu.mts'
import { configGroups } from './composer-state.mts'
import type { SessionState } from './session-events.mts'
import type { Translate } from './SidebarActions.tsx'

type AccountProps = {
  engine?: string; account: Account & { switchBlockedReason?: string }; disabled: boolean
  change(id: string): void; manage?(): void; t: Translate
}
type AccountChoice = Parameters<typeof accountChoiceLabel>[0]

export function SessionAccount({ engine, account, disabled, change, manage, t }: AccountProps) {
  const [open, setOpen] = useState(false)
  const canSwitch = account.canSwitch && !disabled && account.choices?.some(choice => choice.id !== account.id)
  const blocked = account.switchBlockedReason
  const canManage = Boolean(manage) && !disabled && blocked !== 'busy' && blocked !== 'readOnly'
  const selectable = canSwitch || canManage
  useEffect(() => { if (!selectable) setOpen(false) }, [selectable])
  const baseLabel = (item: AccountChoice) => accountChoiceLabel(item, t('engine.defaultAccount'))
  const profileLabel = (item: AccountChoice) => {
    const label = baseLabel(item)
    if (engine !== 'agy' || !account.choices?.some(other => other.id !== item.id && baseLabel(other) === label)) return label
    if (item.id === 'default') return label + ' · ' + t('engineSettings.agyNative')
    const suffix = account.choices.filter(other => other.id !== 'default' && baseLabel(other) === label).length > 1 ? ' ' + item.id : ''
    return label + ' · ' + t('engineSettings.agyIsolated') + suffix
  }
  const label = profileLabel(account)
  const reason = blocked && ['busy', 'history', 'readOnly', 'unavailable'].includes(blocked) ? t('engine.switch.' + blocked) : ''
  const title = [t('engine.profileLabel') + ' · ' + label, reason].filter(Boolean).join(' — ')
  const choices = account.choices?.length ? account.choices : [account]
  const order = useRef<ReturnType<typeof connectionOrder> | undefined>(undefined)
  const items: MenuEntry[] = []
  for (const group of ['dsh','native','isolated','env']) {
    const rows = orderedChoices(choices.filter(choice => connectionGroup(choice) === group),order.current)
    if (!rows.length) continue
    items.push({type:'label',id:'group-' + group,text:t('engine.sources.' + group)}, ...rows.map(choice => ({
      id: choice.id,
      label: <span className="dchat-menu-item-row" title={choice.routeMode === 'converted' ? t('model.route.note.' + engine) : undefined}>
        <span className="dchat-menu-item-name">{profileLabel(choice)}</span>
        {choice.routeMode === 'converted' && <Tag tone="neutral" className="dchat-route-tag">{t('model.route.converted')}</Tag>}
      </span>,
      disabled: !canSwitch && choice.id !== account.id,
    })))
  }
  if (canManage) {
    items.push(
      { type: 'separator', id: 'manage-sep' },
      { id: '__manage__', label: t('engine.manageAccounts'), icon: <IconPlusOutlineRegular size={14} /> },
    )
  }
  return <Menu open={selectable && open} portal side="top" align="start" dense onClose={() => setOpen(false)}
    selectedId={account.id} items={items} onSelect={id => {
      setOpen(false)
      if (id === '__manage__') {
        manage?.()
        return
      }
      if (canSwitch && id !== account.id) void change(id)
    }} anchor={<Button type="button" size="sm" className="dchat-session-account" disabled={!selectable}
      title={title} aria-label={title} aria-haspopup={selectable ? 'menu' : undefined}
      aria-expanded={selectable ? open : undefined} onClick={() => {
        if (!open) order.current = connectionOrder(choices,account.id)
        setOpen(!open)
      }}>
      <IconLinkOutlineRegular size={14} /><span>{label}</span><IconChevronDownOutlineRegular size={12} />
    </Button>} />
}

// Claude Style mounts interactive host controls into native composer slots.
export function hasClaudeStyle() {
  return document.body.hasAttribute('data-dsh-claude-style')
}

export function subscribeClaudeStyle(listener: () => void) {
  const observer = new MutationObserver(listener)
  observer.observe(document.body, { attributes: true, attributeFilter: ['data-dsh-claude-style'] })
  return () => observer.disconnect()
}

type ConfigMenuProps = {
  nativeComposerHooks: boolean; option: NonNullable<SessionState['options']>[number]; disabled: boolean
  change(id: string, value: string): void; open?: boolean; onOpenChange?(open: boolean): void; t: Translate
}

export function ConfigMenu({ nativeComposerHooks, option, change, open: controlledOpen, onOpenChange, disabled, t }: ConfigMenuProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = onOpenChange ?? setUncontrolledOpen
  const label = option.category && ['model', 'thought_level', 'mode'].includes(option.category) ? t(option.category) : option.name
  const groups = configGroups(option)
  const selected = groups.flatMap(group => group.choices).find(choice => choice.value === option.currentValue)
  const rows = groups.flatMap<MenuEntry>(({ name, choices }, index) => [
    ...(name ? [{ type: 'label', id: `group:${index}`, text: name } satisfies MenuEntry] : []),
    ...choices.map(choice => ({ id: choice.value, label: <span title={choice.description}>{choice.name}</span> })),
  ])
  const menu = <Menu open={open} portal autoFocus side="top" align="end" dense onClose={() => setOpen(false)}
    listClassName="dchat-config-menu" className="dchat-config-anchor" items={rows} selectedId={selected?.value}
    onSelect={value => {
      setOpen(false)
      if (value !== option.currentValue) change(option.id, value)
    }}
    anchor={<Button size="sm" className="dchat-option-trigger" disabled={disabled}
      aria-label={label} title={selected?.name ?? label} aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(!open)}>
      <span className="dchat-option-selection">{selected?.name ?? label}</span>
      <IconChevronDownOutlineRegular size={12} />
    </Button>} />
  return option.category === 'mode'
    ? <span data-slot={nativeComposerHooks ? 'conversation.input.permission' : undefined}>{menu}</span>
    : menu
}
