/** Minimal plugin-manager row while the settings card phase is pending. */
import { Badge } from './affectui/badge.tsx'

/** Row props served by the Plugins page's list slot. */
export interface PluginItemStubProps {
  view: 'summary' | 'detail'
}

/** Stub props with the locale seat (registered with locale: NS). */
export interface PluginItemStubProps {
  view: 'summary' | 'detail'
  t: (key: 'panel.label' | 'page.subtitle') => string
}

/** Render the voice notes plugin summary row. */
export function PluginItemStub({ view, t }: PluginItemStubProps) {
  if (view !== 'summary') return null
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
      <Badge tone="info">voice-notes</Badge>
      <span>{t('page.subtitle')}</span>
    </div>
  )
}
