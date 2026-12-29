/** Sidebar icon for the voice notes entry (self-drawn, no third-party assets). */

/** Sidebar list-slot icon component props (the sidebar renders it at panel size). */
export interface SidebarIconProps {
  size?: number
}

/** Render the voice notes glyph. */
export function SidebarIcon({ size = 18 }: SidebarIconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="9" y="3" width="6" height="11" rx="3" stroke="currentColor" strokeWidth="1.7" />
      <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      <path d="M12 18v3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  )
}
