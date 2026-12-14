import { isAbsolute, relative, sep } from 'node:path'

// Compare paths already resolved by the caller; this does not follow links.
export function inside(root: string, target: string) {
  const path = relative(root, target)
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}
