const subscribers = new Set<() => void>()
let instances = 0

export const petEnabled = () => instances > 0
export function observePet(listener: () => void) {
  subscribers.add(listener)
  return () => subscribers.delete(listener)
}
function change(amount: 1 | -1) {
  const previous = petEnabled()
  instances += amount
  if (previous !== petEnabled()) for (const notify of subscribers) notify()
}
export function apply(ctx: { effect(register: () => () => void): void }) {
  ctx.effect(() => {
    change(1)
    return () => change(-1)
  })
}
