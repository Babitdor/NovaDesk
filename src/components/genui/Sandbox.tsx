import { invoke } from '@tauri-apps/api/core'
import { useEffect, useRef, useState } from 'react'

import { errorText } from '../../lib/ipc'

/// A generated page, run where it cannot reach the app. The page is served from
/// its own loopback origin with a CSP that forbids every connection, and the
/// frame's sandbox withholds same-origin, top navigation and popups, so its
/// scripts run in an opaque origin with no storage, no IPC and no way out.
///
/// `onSend` hears `window.nova.send(text)` from this frame only (the message's
/// source must be this frame's window); it is a request, not a send.
export function SandboxFrame({ html, title, className, onSend }: { html: string; title: string; className?: string; onSend?: (text: string) => void }) {
  const [url, setUrl] = useState<{ html: string; url: string } | null>(null)
  const [error, setError] = useState('')
  const frame = useRef<HTMLIFrameElement>(null)
  useEffect(() => {
    if (!onSend) return
    const hear = (event: MessageEvent) => {
      const data = event.data as { nova?: unknown; text?: unknown } | null
      if (event.source !== frame.current?.contentWindow || data?.nova !== 'send' || typeof data.text !== 'string') return
      const text = data.text.trim().slice(0, 4000)
      if (text) onSend(text)
    }
    window.addEventListener('message', hear)
    return () => window.removeEventListener('message', hear)
  }, [onSend])
  useEffect(() => {
    let live = true
    // Identical pages get the same id, so re-renders reuse what is served.
    invoke<string>('sandbox_page', { html }).then(
      (next) => { if (live) { setUrl({ html, url: next }); setError('') } },
      (reason) => { if (live) setError(errorText(reason)) },
    )
    return () => { live = false }
  }, [html])
  if (error) return <div className={`genui-sandbox is-error ${className ?? ''}`} role="alert">Preview unavailable: {error}</div>
  if (!url) return <div className={`genui-sandbox is-loading ${className ?? ''}`} aria-busy="true" />
  return <iframe ref={frame} className={`genui-sandbox ${className ?? ''}`} title={title} src={url.url}
    sandbox="allow-scripts allow-forms allow-modals" referrerPolicy="no-referrer"
    allow="clipboard-write" loading="lazy" />
}
