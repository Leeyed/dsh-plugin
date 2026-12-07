// EVA keeps its corner HUD at the viewport bottom, even over an editable card.
export function avoidComposerOverlap(region) {
  if (!region) return
  const doc = region.ownerDocument
  const win = doc.defaultView
  let stack, card, offset = 0, frame = 0
  const schedule = () => {
    if (!frame) frame = win.requestAnimationFrame(update)
  }
  const resize = new win.ResizeObserver(schedule)
  const attributes = new win.MutationObserver(schedule)
  function release() {
    if (!stack) return
    resize.unobserve(stack)
    attributes.disconnect()
    stack.style.removeProperty('--dchat-eva-offset')
    offset = 0
  }
  function update() {
    frame = 0
    const next = doc.documentElement.hasAttribute('data-eva-magi')
      ? doc.querySelector('.eva-corner-stack') : null
    if (next !== stack) {
      release()
      stack = next
      if (stack) {
        resize.observe(stack)
        attributes.observe(stack, { attributes: true, attributeFilter: ['style', 'data-fit'] })
        if (stack.parentElement) attributes.observe(stack.parentElement, { attributes: true, attributeFilter: ['style'] })
      }
    }
    if (!stack) return
    const nextCard = region.querySelector('[data-composer-card], .dchat-composer')
    if (nextCard !== card) {
      if (card) resize.unobserve(card)
      card = nextCard
      if (card) resize.observe(card)
    }
    // The region includes the centered hero, padding and workspace controls.
    // Only the visible editor (or its question takeover) needs clearance.
    const editor = card?.getBoundingClientRect()
    const input = editor?.width && editor.height ? editor : region.getBoundingClientRect()
    const hud = stack.getBoundingClientRect()
    const intersects = input.width && input.height && hud.width && hud.height &&
      input.left < hud.right && input.right > hud.left && input.bottom > hud.top + offset &&
      input.top < hud.bottom + offset && stack.dataset.fit !== 'minimal'
    const shift = intersects ? Math.ceil(hud.bottom + offset - input.top + 8) : 0
    if (shift === offset) return
    offset = shift
    if (shift) stack.style.setProperty('--dchat-eva-offset', -shift + 'px')
    else stack.style.removeProperty('--dchat-eva-offset')
  }
  const theme = new win.MutationObserver(schedule)
  theme.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-eva-magi'] })
  // The theme can mount its overlay after the Direct Chat component.
  const mounts = new win.MutationObserver(records => {
    if (records.some(record => [...record.addedNodes, ...record.removedNodes].some(node =>
      node.nodeType === 1 && (node.matches('.eva-corner-stack, [data-composer-card], .dchat-composer') || node.querySelector('.eva-corner-stack, [data-composer-card], .dchat-composer'))))) schedule()
  })
  mounts.observe(doc.body, { childList: true, subtree: true })
  resize.observe(region)
  const panel = region.closest('.dchat')
  if (panel) resize.observe(panel)
  win.addEventListener('resize', schedule)
  win.addEventListener('scroll', schedule, true)
  update()
  return () => {
    win.cancelAnimationFrame(frame)
    win.removeEventListener('resize', schedule)
    win.removeEventListener('scroll', schedule, true)
    mounts.disconnect()
    theme.disconnect()
    release()
    resize.disconnect()
  }
}
