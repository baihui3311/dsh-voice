/**
 * Local stand-ins for the three `dsh-client-ui-primitives` pieces the mic
 * uses (mic button, tooltip wrapper, three icons). The web composition of
 * this profile does not carry a primitives provider entry, so declaring it
 * as an inject would leave the client pending forever; the local copies keep
 * the composer button visually equivalent without the dependency.
 */
import type { ReactNode } from 'react'
import css from './MicActivity.module.css'

/** Local button matching the primitives Button API surface the mic uses. */
export function MicButton(props: {
  variant?: 'primary' | 'ghost'
  size?: 'sm'
  disabled?: boolean
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void
  onPointerDown?: (event: React.PointerEvent<HTMLButtonElement>) => void
  onPointerUp?: (event: React.PointerEvent<HTMLButtonElement>) => void
  onContextMenu?: (event: React.MouseEvent<HTMLButtonElement>) => void
  icon?: ReactNode
  children?: ReactNode
}) {
  const variant = props.variant ?? 'ghost'
  const variantClass = `${css.micBtn}-${variant}`
  return (
    <button
      type="button"
      className={[css.micBtn, variantClass].join(' ')}
      disabled={props.disabled}
      onClick={props.onClick}
      onPointerDown={props.onPointerDown}
      onPointerUp={props.onPointerUp}
      onContextMenu={props.onContextMenu}
    >
      {props.icon}
      {props.children}
    </button>
  )
}

/** Title-attribute tooltip stand-in. */
export function MicTooltip(props: { label: string; children: ReactNode }) {
  return <span className={css.micTooltip} title={props.label}>{props.children}</span>
}

/** 20×20 inline microphone glyph (stroke, currentColor). */
export function IconMicrophoneOutlineRegular() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10a7 7 0 0 0 14 0" />
      <path d="M12 17v4" />
      <path d="M8 21h8" />
    </svg>
  )
}

/** 20×20 inline stop glyph (filled square, currentColor). */
export function IconStopFillRegular() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </svg>
  )
}

/** 20×20 inline chevron-down glyph (stroke, currentColor). */
export function IconChevronDownOutlineRegular() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  )
}
