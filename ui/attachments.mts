const attachmentMime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i

export type AttachmentCapabilities = { image?: boolean; audio?: boolean; imageMimeTypes?: readonly string[] }

export function attachmentKind(file: Pick<File, 'type' | 'size'>, capabilities: AttachmentCapabilities) {
  const type = file.type?.split('/')[0]
  if (!file.size || !attachmentMime.test(file.type ?? '')) return 'file'
  if (type === 'image' && capabilities.image &&
      (!capabilities.imageMimeTypes || capabilities.imageMimeTypes.includes(file.type))) return 'image'
  if (type === 'audio' && capabilities.audio) return 'audio'
  return 'file'
}

export function attachmentIssue(files: readonly Pick<File, 'size'>[]) {
  if (files.length > 16) return 'attachment.count'
  if (files.some(file => !Number.isSafeInteger(file?.size) || file.size < 0)) return 'attachment.unsupported'
  if (files.reduce((size, file) => size + file.size, 0) > 8 * 1024 * 1024) return 'attachment.size'
  return ''
}

export function hasDraggedFiles(transfer?: Pick<DataTransfer, 'types'> | null) {
  return Array.from(transfer?.types ?? []).includes('Files')
}

export async function encodeAttachment(file: File, capabilities: AttachmentCapabilities) {
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result !== 'string') return reject(new Error('Invalid attachment data URL'))
      resolve(reader.result.slice(reader.result.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
  return { type: attachmentKind(file, capabilities), mimeType: attachmentMime.test(file.type) ? file.type : 'application/octet-stream', data, name: file.name }
}
