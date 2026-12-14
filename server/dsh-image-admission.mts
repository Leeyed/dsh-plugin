import { BridgeError, invalid } from './dsh-bridge-error.mjs'

type RawImage = { type: 'image'; mediaType: string; data: string }
export type ImageAdmission<Part = unknown> = { admitPromptContent(parts: RawImage[]): Promise<Part[]> }

const reasons: Partial<Record<string, string>> = {
  TOO_MANY_IMAGES: 'The message exceeds the configured image count limit.',
  UNSUPPORTED_IMAGE_TYPE: 'The image media type is not supported by this deployment.',
  INVALID_IMAGE_BASE64: 'The image data must be canonical base64.',
  INVALID_IMAGE: 'The image data could not be decoded.',
  IMAGE_TYPE_MISMATCH: 'The image data does not match its declared media type.',
  IMAGE_TOO_MANY_PIXELS: 'The image exceeds the configured pixel limit.',
  IMAGE_DIMENSION_TOO_LARGE: 'The image exceeds the configured dimension limit.',
}

export async function admitImageBatch<Part>(images: readonly RawImage[], attachments: ImageAdmission<Part> | undefined,
  imageSupported: boolean | undefined, signal: AbortSignal): Promise<Part[]> {
  if (!images.length) return []
  if (imageSupported !== true) throw invalid('This conversation contains images. Select an image-capable DSH model to continue.')
  const unavailable = () => new BridgeError(502, 'The DSH attachment service could not admit the images.')
  if (typeof attachments?.admitPromptContent !== 'function') throw unavailable()
  signal.throwIfAborted()
  let admitted
  try { admitted = await attachments.admitPromptContent([...images]) }
  catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    if (code === 'IMAGE_TOO_LARGE' || code === 'IMAGES_TOO_LARGE') throw new BridgeError(413, 'The image input exceeds the configured image byte limit.')
    if (typeof code === 'string' && Object.hasOwn(reasons, code)) throw invalid(reasons[code]!)
    throw unavailable()
  }
  if (!Array.isArray(admitted) || admitted.length !== images.length) throw unavailable()
  return admitted
}
