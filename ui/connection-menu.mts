type Choice = {id?:string; value?:string; isDefault?:boolean; routeMode?:string}
type Key = 'id' | 'value'

export function connectionGroup(choice:{id:string;kind?:string}) {
  if (choice.kind === 'dsh' || choice.id.startsWith('dsh:')) return 'dsh'
  if (choice.kind === 'isolated' || choice.kind === 'env') return choice.kind
  return 'native'
}

// Keep keyboard and pointer targets stable as route discovery completes.
export function connectionOrder(choices:readonly Choice[], selected:string | undefined, key:Key = 'id') {
  function priority(choice:Choice) {
    if (choice[key] === selected) return 0
    if (choice.isDefault) return 1
    return choice.routeMode === 'direct' ? 2 : 3
  }
  return new Map([...choices].sort((a,b) => priority(a) - priority(b))
    .map((choice,index) => [choice[key],index]))
}

export function orderedChoices<T extends Choice>(choices:T[], order:ReadonlyMap<string | undefined,number> | undefined, key:Key = 'id') {
  if (!order) return choices
  const rank = (choice:T) => order.get(choice[key]) ?? order.size
  return [...choices].sort((a,b) => rank(a) - rank(b))
}
