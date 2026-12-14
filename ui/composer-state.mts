type Choice = { value: string; name: string; description?: string; routeMode?: string }
type Group = { name?: string; choices: Choice[] }

function isChoice(row: unknown): row is Choice {
  return !!row && typeof row === 'object' && 'value' in row && typeof row.value === 'string' && 'name' in row && typeof row.name === 'string'
}

export function configGroups(option: unknown) {
  const groups: Group[] = []
  if (!option || typeof option !== 'object' || !('options' in option) || !Array.isArray(option.options)) return groups
  let ungrouped: Choice[] | undefined
  const rows: unknown[] = option.options
  for (const row of rows) {
    if (row && typeof row === 'object' && 'options' in row && Array.isArray(row.options)) {
      const choices = row.options.filter(isChoice)
      if (choices.length > 0) groups.push({ name: 'name' in row && typeof row.name === 'string' ? row.name : undefined, choices })
      ungrouped = undefined
    } else if (isChoice(row)) {
      if (!ungrouped) {
        ungrouped = []
        groups.push({ choices: ungrouped })
      }
      ungrouped.push(row)
    }
  }
  return groups
}

type Echo = { id: string } & ({ ids: readonly string[] } | { start: number; text: string })
type Session = {
  id: string
  queue?: readonly { id: string; text?: string; attachments?: readonly { name: string }[] }[]
  messages?: readonly { role: string; text?: string; queueItemId?: string }[]
}

export function pendingSteerText(echo: Echo | null | undefined, session?: Session | null) {
  if (!echo || echo.id !== session?.id) return ''
  if ('ids' in echo) {
    const next = session.queue?.find(item => echo.ids.includes(item.id))
    return next?.text || next?.attachments?.map(file => file.name).join(', ') || ''
  }
  const confirmed = session.messages?.slice(echo.start).some(message =>
    message.role === 'user' && message.text === echo.text && !message.queueItemId)
  return confirmed ? '' : echo.text
}

export function promptDelivery(busy: boolean, canSteer: boolean, preferred?: string, alternate = false, hasQueue = false) {
  if (!busy) return hasQueue ? 'queue' : undefined
  if (!canSteer) return 'queue'
  return (preferred === 'steer') !== alternate ? 'steer' : 'queue'
}

export function stageCommand(text: string, name: string, commands: readonly { name: string }[]) {
  const existing = /^\/(\S+)/.exec(text)
  if (existing && commands.some(command => command.name === existing[1])) {
    return `/${name}${text.slice(existing[0].length) || ' '}`
  }
  return `/${name} ${text}`
}
