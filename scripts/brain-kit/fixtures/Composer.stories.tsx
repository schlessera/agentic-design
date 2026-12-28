// Copied beside Brain Kit's .storybook directory for this preview only.
// Real ComposerView owns the picker and its breakpoint. The temporary
// fixture supplies the app's callbacks and fictional provider state.
import preview from '#.storybook/preview'
import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { handoff } from './handoff'
import { ComposerView, type ComposerViewProps } from '../../ui-react/src/components/chat/composer-view.js'
import css from '../../ui-react/dist/styles.css?raw'

function ComposerFixture({ theme }: { theme: string }) {
  const mount = useRef<HTMLDivElement>(null)
  const [shadow, setShadow] = useState<ShadowRoot>()
  useLayoutEffect(() => {
    const host = mount.current!
    setShadow(host.shadowRoot ?? host.attachShadow({ mode: 'open' }))
  }, [])

  const [menuOpen, setOpen] = useState(() => new URLSearchParams(location.search).get('designOpen') === 'picker')
  const [value, onChange] = useState('')
  const [effort, setEffort] = useState<NonNullable<ComposerViewProps['provider']>['selectedEffort']>()
  const ignore = () => {}
  const props: ComposerViewProps = {
    frameRef: useRef(null),
    providerMenuRef: useRef(null),
    provider: {
      label: 'Claude Opus 5.5', locked: true, menuOpen,
      selectedId: 'opus',
      options: [{ id: 'opus', label: 'Claude Opus 5.5' }, { id: 'sonnet', label: 'Claude Sonnet 4.6' }],
      defaultEffort: 'medium', effortLevels: ['medium', 'high'], selectedEffort: effort,
      lockedAction: handoff,
    },
    onProviderToggle: () => setOpen(open => !open),
    onProviderDismiss: () => setOpen(false),
    onEffortSelect: level => setEffort(level ?? undefined),
    value, onChange, state: 'ready', mic: false, palette: null, paletteOpen: false,
    attachments: [], attachErrors: [], attachMenuOpen: false,
    onProviderSelect: ignore, onSend: ignore, onStop: ignore, onAttachToggle: ignore,
    onPickCamera: ignore, onPickLibrary: ignore, onRemoveAttachment: ignore,
    onPasteFiles: ignore, onRecall: ignore, onEscape: ignore, onDismissErrors: ignore,
  }

  return <div ref={mount} style={{ width: '100%', maxWidth: 720 }}>
    {shadow && createPortal(<>
      <style>{css}</style>
      <div data-theme={theme} style={{ paddingTop: '70vh' }}>
        <ComposerView {...props} />
      </div>
    </>, shadow)}
  </div>
}

const meta = preview.meta({
  title: 'Agentic/Composer',
  render: (_, { globals }) => <ComposerFixture theme={globals.theme} />,
})
export const Handoff = meta.story({})
