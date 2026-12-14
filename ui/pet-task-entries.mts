import { nativeApprovalDetail, nativeQuestionsToSchema } from './elicitation.mts'

type Permission = {
  id: string
  title?: string
  detail?: unknown
  options: readonly { optionId: string; name: string; kind?: string }[]
}
type Elicitation = { id: string; kind?: string; mode?: string; requestedSchema?: unknown }
type NativeQuestion = { id?: string; question?: string; detail?: string }
type QuestionAnswer = { answers: { id: string; selected: string[]; custom?: string }[] }
type NativePending = { key: string } & (
  | { kind: 'plan-review'; questions?: readonly NativeQuestion[]; answer?: (choice: QuestionAnswer) => unknown }
  | { kind: 'approval'; callId?: string | null; toolName?: string; reason?: unknown; displayReason?: unknown; answer?: (choice: string) => unknown }
  | { kind: 'question'; questions?: readonly (NativeQuestion | null | undefined)[]; answer?: (choice: QuestionAnswer) => unknown; cancel?: () => unknown }
)
type DirectItem = { id: string; kind: 'direct'; state: string; permissions: readonly Permission[]; elicitations: readonly Elicitation[] }
type NativeItem = { id: string; kind: 'native'; state: string; nativePending?: NativePending | null }
type TaskItem = DirectItem | NativeItem
type EntryBase = { key: string; kindLabel: string }
type NativeElicitation = Elicitation & {
  message: string
  questionCount: number
  requestedSchema: { type: string; properties: object; required: readonly unknown[] }
}
type TaskEntry = EntryBase & (
  | { kind: 'plan-review'; ownerKind: 'direct'; item: DirectItem }
  | { kind: 'plan-review'; item: NativeItem }
  | { kind: 'permission'; ownerKind: 'direct'; item: DirectItem; perm: Permission }
  | { kind: 'elicitation'; ownerKind: 'direct'; item: DirectItem; elicit: Elicitation }
  | { kind: 'permission' | 'native-review'; ownerKind: 'native'; item: NativeItem; nativePending: Extract<NativePending, { kind: 'approval' }>; perm: Permission }
  | { kind: 'elicitation'; ownerKind: 'native'; item: NativeItem; nativePending: Extract<NativePending, { kind: 'question' }>; elicit: NativeElicitation }
)

export function buildPetTaskEntries(item: TaskItem | null | undefined, t: (key: string) => string): TaskEntry[] {
  if (!item || item.state !== 'attention') return []
  const list: TaskEntry[] = []
  if (item.kind === 'direct') {
    for (const perm of item.permissions) {
      list.push({
        kind: 'permission',
        ownerKind: 'direct',
        item,
        perm,
        key: `direct:${item.id}:${perm.id}`,
        kindLabel: t('pet.kindApproval'),
      })
    }
    for (const elicit of item.elicitations) {
      const isPlan = elicit.kind === 'plan-review'
      const key = `direct:${item.id}:elicit:${elicit.id}`
      const kindLabel = t(isPlan ? 'pet.reviewPlan' : 'pet.kindQuestion')
      list.push(isPlan
        ? { kind: 'plan-review', ownerKind: 'direct', item, key, kindLabel }
        : { kind: 'elicitation', ownerKind: 'direct', item, elicit, key, kindLabel })
    }
    return list
  }
  const p = item.nativePending
  if (p?.kind === 'plan-review') {
    list.push({
      kind: 'plan-review',
      item,
      key: `native:${item.id}:${p.key}`,
      kindLabel: t('pet.reviewPlan'),
    })
    return list
  }
  if (!p || typeof p.answer !== 'function') return list
  if (p.kind === 'approval') {
    list.push({
      kind: p.callId != null ? 'native-review' : 'permission',
      ownerKind: 'native',
      item,
      nativePending: p,
      perm: {
        id: p.key,
        title: p.toolName || t('permission.tool'),
        detail: nativeApprovalDetail(p),
        options: [
          { optionId: 'allowed-once', name: t('approval.allowOnce'), kind: 'allow_once' },
          { optionId: 'rejected', name: t('approval.reject'), kind: 'reject' },
        ],
      },
      key: `native:${item.id}:${p.key}`,
      kindLabel: t('pet.kindApproval'),
    })
  } else if (p.kind === 'question' && Array.isArray(p.questions) && p.questions.length > 0) {
    const questions: readonly (NativeQuestion | null | undefined)[] = p.questions
    list.push({
      kind: 'elicitation',
      ownerKind: 'native',
      item,
      nativePending: p,
      elicit: {
        id: p.key,
        mode: 'form',
        message: questions[0]?.question || t('question.title'),
        questionCount: questions.length,
        requestedSchema: nativeQuestionsToSchema(questions),
      },
      key: `native:${item.id}:${p.key}`,
      kindLabel: t('pet.kindQuestion'),
    })
  }
  return list
}
