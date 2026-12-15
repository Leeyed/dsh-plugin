import {
  useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import {
  focusWithoutRing, IconChevronRightOutlineRegular, IconUsersOutlineRegular, MenuSurface, StateDot, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { formatDuration } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.tsx'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionState } from './session-events.mts'

type Agent = NonNullable<SessionState['agents']>[number]
type AgentActions = { openChild(id: string): void; t: Translate }
type Focus = 'first' | 'panel'
export type AgentSummary = { id: string; agents: readonly Agent[]; ready: boolean; error?: string }

const isRunning = (agent: Agent) => agent.status === 'running' || agent.status === 'in_progress'
function runningStart(agent: Agent) {
  const { startedAt } = agent
  if (isRunning(agent) && typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > 0) return startedAt
}

export function SubagentCatalog({ summary, openChild, t }: AgentActions & { summary?: AgentSummary | null }) {
  const [open, setOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const count = useRef<HTMLSpanElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pinned = useRef(false)
  const nextFocus = useRef<Focus | null>(null)
  const id = useId()
  const anchorName = `--dchat-subagents-${id.replace(/[^a-z\d-]/gi, '')}`
  const agents = summary?.agents ?? []
  const running = agents.filter(isRunning).length
  const timing = open && agents.some(agent => runningStart(agent) !== undefined)
  const label = summary?.ready || agents.length
    ? t(agents.length === 1 ? 'agents.count.one' : 'agents.count.other', { count: agents.length })
    : t('agents.title')
  const rows = () => Array.from(panel.current?.querySelectorAll<HTMLDivElement>('[role="treeitem"]:not([aria-disabled="true"])') ?? [])
  const close = useCallback((restoreFocus = false) => {
    clearTimeout(hover.current)
    pinned.current = false
    nextFocus.current = null
    setOpen(false)
    if (restoreFocus && trigger.current) focusWithoutRing(trigger.current)
  }, [])

  useLayoutEffect(() => {
    if (!timing) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [timing])
  useEffect(() => {
    if (!open) return
    const inside = (node: EventTarget | null) => node instanceof Node && (root.current?.contains(node) || panel.current?.contains(node))
    const pointerDown = (event: PointerEvent) => {
      if (!inside(event.target)) close()
    }
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const restoreFocus = inside(document.activeElement)
      if (restoreFocus) event.preventDefault()
      close(restoreFocus)
    }
    document.addEventListener('pointerdown', pointerDown)
    document.addEventListener('keydown', onEscape)
    return () => {
      document.removeEventListener('pointerdown', pointerDown)
      document.removeEventListener('keydown', onEscape)
    }
  }, [open, close])
  useEffect(() => () => clearTimeout(hover.current), [])
  useLayoutEffect(() => {
    if (!open || !nextFocus.current) return
    const destination = nextFocus.current === 'first' ? rows()[0] ?? panel.current : panel.current
    nextFocus.current = null
    destination?.focus()
  }, [open])

  const show = (focus: Focus) => {
    clearTimeout(hover.current)
    pinned.current = true
    if (open && panel.current) {
      const destination = focus === 'first' ? rows()[0] ?? panel.current : panel.current
      destination.focus()
    } else {
      nextFocus.current = focus
      setOpen(true)
    }
  }
  const hoverShow = (event: ReactPointerEvent<HTMLButtonElement>) => {
    clearTimeout(hover.current)
    if (open || event.pointerType === 'touch' || !count.current || getComputedStyle(count.current).display === 'none') return
    hover.current = setTimeout(() => setOpen(true), 150)
  }
  const hoverClose = () => {
    clearTimeout(hover.current)
    if (!pinned.current) hover.current = setTimeout(() => close(), 120)
  }
  const navigate = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target === trigger.current && event.key === 'ArrowDown') {
      event.preventDefault()
      show('first')
      return
    }
    if (!open || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = rows()
    if (!items.length) return
    event.preventDefault()
    const current = items.findIndex(item => item === document.activeElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? current + 1 : current < 0 ? items.length - 1 : current - 1
    items[(next + items.length) % items.length].focus()
  }
  return <div className="dchat-agent-catalog" ref={root} onKeyDown={navigate} onPointerLeave={hoverClose}>
    <Tooltip label={label} disabled={open} delayMs={500} portal side="bottom">
      <button type="button" className="dchat-agent-trigger" ref={trigger} style={{ anchorName }}
        aria-label={label} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? `${id}-catalog` : undefined}
        aria-describedby={running ? `${id}-running` : undefined}
        onPointerEnter={hoverShow} onClick={() => {
          if (open && pinned.current) close(true)
          else show('panel')
        }}>
        <span className="dchat-agent-glyph" aria-hidden>
          <IconUsersOutlineRegular size={14} className={running ? 'dchat-agent-compact-icon' : undefined} />
          {running > 0 && <StateDot state="ongoing" className="dchat-agent-trigger-spinner" />}
        </span>
        <span className="dchat-agent-count" ref={count}>{label}</span>
      </button>
    </Tooltip>
    {running > 0 && <span id={`${id}-running`} hidden>{t('agents.activity', { count: running })}</span>}
    {open && createPortal(<MenuSurface ref={panel} id={`${id}-catalog`} className="dchat-agent-panel"
      role="dialog" aria-label={t('agents.catalog')} tabIndex={-1} style={{ positionAnchor: anchorName }}
      onPointerEnter={() => clearTimeout(hover.current)} onPointerLeave={hoverClose}>
      <div className="dchat-agent-panel-body">
        {summary?.error && <p className="dchat-agent-notice" role="alert">{summary.error}</p>}
        {agents.length > 0 ? <div role="tree" aria-label={t('agents.catalog')}>
          {agents.map(agent => <SubagentRow key={agent.id} agent={agent} now={now} openChild={id => {
            close()
            openChild(id)
          }} t={t} />)}
        </div> : !summary?.error && <p className="dchat-agent-notice" role="status">
          {t(summary?.ready ? 'agents.empty' : 'agents.loading')}
        </p>}
      </div>
    </MenuSurface>, document.body)}
  </div>
}

const labels: Record<string, string> = {
  idle: 'agents.idle', unknown: 'agents.unknown', queued: 'agents.queued', running: 'agents.running', waiting: 'agents.waiting',
  cancelled: 'agents.cancelled', interrupted: 'agents.interrupted',
  pending: 'pending', in_progress: 'in_progress', completed: 'completed', failed: 'failed',
}
const states: Record<string, ComponentProps<typeof StateDot>['state']> = {
  running: 'ongoing', in_progress: 'ongoing', waiting: 'warning', completed: 'done', failed: 'error',
}
export function agentPresentation(status: string, t: Translate) {
  return { label: Object.hasOwn(labels, status) ? t(labels[status]) : status,
    state: Object.hasOwn(states, status) ? states[status] : 'idle' as const }
}

function SubagentRow({ agent, now, openChild, t }: AgentActions & { agent: Agent; now: number }) {
  const name = agent.name || agent.id
  const parallel = agent.kind === 'parallel' || (!agent.kind && agent.sessionId)
  const caption = [parallel ? t('agents.parallel') : null, agent.detail].filter(Boolean).join(' · ')
  const { label, state } = agentPresentation(agent.status, t)
  const startedAt = runningStart(agent)
  const status = startedAt === undefined ? label : `${label} · ${formatDuration(Math.max(0, now - startedAt), t)}`
  const sessionId = agent.sessionId
  const launch = sessionId ? () => openChild(sessionId) : undefined
  return <div className="dchat-agent-row" role="treeitem" tabIndex={launch ? 0 : -1} aria-level={1}
    aria-disabled={!launch || undefined} aria-label={[name, caption, status].filter(Boolean).join(' · ')}
    onClick={launch} onKeyDown={event => {
      if (!launch || (event.key !== 'Enter' && event.key !== ' ')) return
      event.preventDefault()
      launch()
    }}>
    <span className="dchat-agent-glyph"><StateDot state={state} /></span>
    <span className="dchat-agent-name">
      <span>{name}</span>
      {caption && <small>{caption}</small>}
    </span>
    {status && <small className="dchat-agent-status">{status}</small>}
    <span className="dchat-agent-open" aria-hidden>
      {launch && <IconChevronRightOutlineRegular size={14} />}
    </span>
  </div>
}
