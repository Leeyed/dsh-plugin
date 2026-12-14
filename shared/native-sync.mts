// Listing external history does not imply that a web transcript can be reconciled with it.
export function supportsNativeSync(engine: string | undefined) {
  return engine === 'agy' || engine === 'codex' || engine === 'claude'
}
