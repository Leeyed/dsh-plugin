import { nativeApprovalDetail, nativeQuestionsToSchema } from './chat-state.mjs'

export function buildPetTaskEntries(item, t) {
  if (!item || item.state !== 'attention') return []
  const list = []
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
      list.push({
        kind: isPlan ? 'plan-review' : 'elicitation',
        ownerKind: 'direct',
        item,
        ...(isPlan ? {} : { elicit }),
        key: `direct:${item.id}:elicit:${elicit.id}`,
        kindLabel: t(isPlan ? 'pet.reviewPlan' : 'pet.kindQuestion'),
      })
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
    list.push({
      kind: 'elicitation',
      ownerKind: 'native',
      item,
      nativePending: p,
      elicit: {
        id: p.key,
        mode: 'form',
        message: p.questions[0]?.question || t('question.title'),
        questionCount: p.questions.length,
        requestedSchema: nativeQuestionsToSchema(p.questions),
      },
      key: `native:${item.id}:${p.key}`,
      kindLabel: t('pet.kindQuestion'),
    })
  }
  return list
}
