type Item = { id: string; type?: string; command?: string; changes?: { path: string }[] }
type Thread = { id?: string; parentThreadId?: string; source?: { subAgent?: { thread_spawn?: { parent_thread_id?: string } } } }

export function codexSubagentItems(rootId: () => string | undefined, readThread: (id: string) => Promise<{ thread?: Thread }>) {
  const threads = new Map<string, Map<string, Item>>()

  function remember(id: string | undefined) {
    if (typeof id === 'string' && id && id !== rootId() && !threads.has(id)) threads.set(id, new Map())
  }

  async function owns(id: unknown) {
    if (typeof id !== 'string' || !id) return false
    if (threads.has(id)) return true
    try {
      const { thread } = await readThread(id)
      const parent = thread?.parentThreadId ?? thread?.source?.subAgent?.thread_spawn?.parent_thread_id
      if (thread?.id !== id || (parent !== rootId() && !(parent !== undefined && threads.has(parent)))) return false
      remember(id)
      return true
    } catch { return false }
  }

  function observe(threadId: string, method: string, item?: Item) {
    const items = threads.get(threadId)
    if (!items || !item?.id) return
    if (method === 'item/started' && (item.type === 'commandExecution' || item.type === 'fileChange')) items.set(item.id, item)
    else if (method === 'item/completed') items.delete(item.id)
  }

  return { remember, owns, observe, get: (id: unknown): ReadonlyMap<string, Item> | undefined => typeof id === 'string' ? threads.get(id) : undefined }
}
