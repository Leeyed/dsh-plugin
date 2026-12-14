type Tool = {
  execution?: { background?: boolean; output?: string; outputTail?: string; stdout?: string }
  _meta?: { background?: boolean }
}

// Historical jobs need their output even when the transcript itself is folded.
export function isBackgroundTool(tool: Tool | null | undefined) {
  if (!tool) return false
  if (tool.execution?.background || tool._meta?.background) return true
  const { output, outputTail, stdout } = tool.execution ?? {}
  return [output, outputTail, stdout].some(text => text && /running as a background task|background task with task id:/i.test(text))
}
