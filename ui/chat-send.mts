export type ChatSendGrant = { id: string; title: string; engine: string; cwd: string }
type ChatSendTarget = ChatSendGrant & { busy: boolean }

export type ChatSendRequest = { id: string; text: string; engine: string; title: string; targets: readonly ChatSendTarget[] }

export type ChatSendAction = { sourceSessionId: string } & (
  | { action: 'send'; requestId: string; targetSessionId: string; text: string; remember: boolean }
  | { action: 'cancel'; requestId: string }
  | { action: 'revoke'; grantId: string }
)

export function chatSendTarget(targets: ChatSendRequest['targets'], selectedId: string) {
  const id = selectedId || (targets.length === 1 ? targets[0].id : undefined)
  return targets.find(target => target.id === id && !target.busy)
}
