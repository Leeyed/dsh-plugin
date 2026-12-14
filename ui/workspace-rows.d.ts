// ui/build.mts exposes this private hook only in the plugin's bundled copy.
import type { PointerEvent, RefObject } from 'react'
export function useTitleMarquee(title: RefObject<HTMLSpanElement | null>): {
  enter(event?: PointerEvent): void; leave(): void
}
