import { invoke } from '@tauri-apps/api/core'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'

import { explain, type Bot } from '../lib/bots'
import { BotAvatar } from './BotAvatar'
import { errorText } from '../lib/ipc'

type ScreenStatus = { phase?: string; stage?: string; error?: string; manual?: boolean; paused?: boolean; elapsed_seconds?: number }
type Point = { x: number; y: number }
type Run = (action: string, input?: object) => Promise<void>

/// Key names Cua's hotkey takes, for the keys whose browser name differs.
const SPECIAL: Record<string, string> = {
  Enter: 'enter', Escape: 'escape', Backspace: 'backspace', Delete: 'delete', Tab: 'tab',
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  Home: 'home', End: 'end', PageUp: 'pageup', PageDown: 'pagedown', ' ': 'space',
}

/// A pointer position in the frame's own pixels; the image may be scaled and
/// letterboxed (object-fit: contain), and a click on the bars is no click.
function framePoint(event: PointerEvent<HTMLImageElement>): Point | null {
  const img = event.currentTarget
  const box = img.getBoundingClientRect()
  const scale = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight)
  if (!Number.isFinite(scale) || scale <= 0) return null
  const x = Math.floor((event.clientX - box.left - (box.width - img.naturalWidth * scale) / 2) / scale)
  const y = Math.floor((event.clientY - box.top - (box.height - img.naturalHeight * scale) / 2) / scale)
  return x >= 0 && y >= 0 && x < img.naturalWidth && y < img.naturalHeight ? { x, y } : null
}

const clock = (seconds = 0) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`

/// Where the computer is when there is no picture: starting, off, or failed,
/// with the one action that moves it on.
function StateCard({ bot, status, failure, busy, onRun, onDismiss }: {
  bot: Bot; status: ScreenStatus | null; failure: string | null; busy: boolean
  onRun: (action: string) => void; onDismiss: () => void
}) {
  const phase = status?.phase
  const raw = failure || (phase === 'error' || phase === 'offline' ? status?.error || '' : '')
  if (raw) {
    const { title, text } = explain(raw, bot.name)
    return (
      <div className="bots-state is-error" role="alert">
        <span className="bots-state-mark" aria-hidden="true">!</span>
        <strong>{title}</strong>
        <p>{text}</p>
        <details><summary>Details</summary><pre>{raw}</pre></details>
        <span className="bots-state-actions">
          <button type="button" className="primary" disabled={busy} onClick={() => { onDismiss(); onRun('start') }}>Try again</button>
          {phase === 'error' && <button type="button" className="ghost" disabled={busy} onClick={() => {
            if (confirm(`Reset ${bot.name}'s computer? This deletes it and its files, then makes a new one.`)) { onDismiss(); onRun('reset') }
          }}>Reset</button>}
          {failure && phase !== 'error' && <button type="button" className="ghost" onClick={onDismiss}>Dismiss</button>}
        </span>
      </div>
    )
  }
  if (!status || phase === 'starting' || phase === 'stopping' || phase === 'ready') {
    const label = !status ? 'Checking the computer'
      : phase === 'ready' ? 'Opening the screen'
      : phase === 'stopping' ? 'Stopping the computer' : status.stage || 'Starting the computer'
    return (
      <div className="bots-state is-busy" role="status">
        <span className="bots-state-spin" aria-hidden="true" />
        <strong>{label}…</strong>
        {phase === 'starting' && <p>{clock(status?.elapsed_seconds)} · The first start downloads the Linux image (about 2.6 GiB); later starts take about a minute.</p>}
      </div>
    )
  }
  const suspended = phase === 'suspended'
  return (
    <div className="bots-state">
      <BotAvatar shape={bot.avatarShape} color={bot.avatarColor} size={36} />
      <strong>{suspended ? `${bot.name}'s computer is paused` : `${bot.name}'s computer is off`}</strong>
      <p>{suspended
        ? 'It keeps its files and picks up where it left off.'
        : `A Linux desktop ${bot.name} can use for browsing and desktop work. Start it once; after that ${bot.name} wakes it when needed.`}</p>
      <span className="bots-state-actions">
        <button type="button" className="primary" disabled={busy} onClick={() => onRun('start')}>{suspended ? 'Resume computer' : 'Start computer'}</button>
      </span>
    </div>
  )
}

/// The bot's Linux desktop, live. Rust reads frames from Nova's loopback
/// preview; taking control pauses the bot's own input until it is returned.
/// One poll feeds both the panel and the large view.
export function ScreenTab({ bot }: { bot: Bot }) {
  const [status, setStatus] = useState<ScreenStatus | null>(null)
  const [frame, setFrame] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [large, setLarge] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const manual = Boolean(status?.manual)
  const label = ({ ready: 'live', error: 'needs attention', offline: 'unreachable' } as Record<string, string>)[status?.phase ?? ''] ?? status?.phase ?? 'checking'
  const ready = status?.phase === 'ready'
  // Driving or the large view wants a quicker picture than a glance at the panel.
  const fast = useRef(false)
  useEffect(() => { fast.current = large || manual }, [large, manual])

  useEffect(() => {
    let live = true
    let picture: string | null = null
    let timer = 0
    const tick = async () => {
      try {
        if (!document.hidden) {
          const next = await invoke<ScreenStatus>('bot_screen', { id: bot.id, action: 'status' })
          if (!live) return
          setStatus(next)
          if (next.phase === 'ready') {
            const bytes = await invoke<ArrayBuffer>('bot_screen_frame', { id: bot.id })
            if (!live) return
            const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }))
            setFrame(url)
            if (picture) URL.revokeObjectURL(picture)
            picture = url
          }
        }
      } catch (error) {
        if (live) setStatus({ phase: 'offline', error: errorText(error) })
      }
      if (live) timer = window.setTimeout(() => void tick(), fast.current ? 500 : 1000)
    }
    void tick()
    return () => { live = false; window.clearTimeout(timer); if (picture) URL.revokeObjectURL(picture) }
  }, [bot.id])

  const run: Run = async (action, input) => {
    setBusy(true)
    try {
      if (action === 'reset') await invoke('bot_computer', { id: bot.id, action: 'delete' })
      const next = action === 'start' || action === 'reset'
        ? await invoke<ScreenStatus>('bot_computer', { id: bot.id, action: 'start' })
        : await invoke<ScreenStatus>('bot_screen', { id: bot.id, action, input })
      // Nova answers a refused start with only an error; showing "off" again hid it.
      if (!next.phase && next.error) throw new Error(next.error)
      setStatus(next)
      setFailure(null)
    } catch (error) {
      setFailure(errorText(error))
    }
    setBusy(false)
  }

  const controls = (
    <span className="bots-actions">
      {/* The panel is too small to drive: taking control there opens the large view. */}
      {ready && !manual && <button type="button" className="ghost" disabled={busy} onClick={() => { setLarge(true); void run('takeover') }}>Take control</button>}
      {ready && manual && <button type="button" className="ghost" disabled={busy} onClick={() => void run('return_control')}>Return control</button>}
      {ready && !manual && (status?.paused
        ? <button type="button" className="ghost" disabled={busy} onClick={() => void run('resume')}>Resume</button>
        : <button type="button" className="ghost" disabled={busy} onClick={() => void run('pause')}>Pause</button>)}
      {ready && <button type="button" className="ghost" disabled={busy} onClick={() => void run('stop')}>Stop</button>}
    </span>
  )
  const screen = (big: boolean) => (
    <Screen bot={bot} status={status} frame={frame} big={big} onError={setFailure}
      onOpen={big ? undefined : () => setLarge(true)}
      state={<StateCard bot={bot} status={status} failure={failure} busy={busy} onRun={(action) => void run(action)} onDismiss={() => setFailure(null)} />} />
  )

  return (
    <>
      <header className="pane-head">
        <span>{manual ? 'You have control' : `Computer · ${label}`}</span>
        {controls}
      </header>
      {ready && status?.stage?.startsWith('A new computer') && <p className="hint">{status.stage}.</p>}
      {large ? <div className="bots-screen"><p className="hint">Open in the large view.</p></div> : screen(false)}
      {large && (
        <LargeView title={`${bot.name}'s computer`} status={manual ? 'You have control' : label}
          driving={manual} controls={controls} onClose={() => setLarge(false)}>
          {screen(true)}
        </LargeView>
      )}
    </>
  )
}

/// The picture, or why there is none, and the owner's input while they drive.
function Screen({ bot, status, frame, big, onError, onOpen, state }: {
  bot: Bot; status: ScreenStatus | null; frame: string | null; big: boolean
  onError: (text: string) => void; onOpen?: () => void; state: ReactNode
}) {
  const manual = Boolean(status?.manual)
  const queue = useRef(Promise.resolve())
  const typed = useRef('')
  const typeTimer = useRef(0)
  const click = useRef<{ timer: number; at: Point } | null>(null)
  const down = useRef<Point | null>(null)
  const wheel = useRef(0)
  const image = useRef<HTMLImageElement>(null)

  useEffect(() => { if (manual && frame) image.current?.focus() }, [manual, frame !== null])  // eslint-disable-line react-hooks/exhaustive-deps

  // One input at a time, in order: each one reads the screen before it acts.
  const post = (input: object) => {
    queue.current = queue.current
      .then(() => invoke('bot_screen', { id: bot.id, action: 'manual_action', input }))
      .then(() => undefined, (error) => onError(errorText(error)))
  }
  // Keystrokes go as words, not one round trip per letter.
  const flush = () => {
    window.clearTimeout(typeTimer.current)
    if (typed.current) post({ action: 'type', text: typed.current })
    typed.current = ''
  }
  const pointer = (action: string, at: Point, img: HTMLImageElement, more: object = {}) => {
    flush()
    post({ action, ...at, ...more, frame_width: img.naturalWidth, frame_height: img.naturalHeight })
  }

  const keyDown = (event: KeyboardEvent<HTMLImageElement>) => {
    const mod = event.ctrlKey || event.altKey || event.metaKey
    if (event.key === 'Tab' && !mod) return  // Tab leaves the screen, as everywhere else.
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') return  // onPaste types it.
    event.preventDefault()  // Escape included: it is the computer's, not the dialog's.
    if (event.key.length === 1 && !mod) {
      typed.current += event.key
      window.clearTimeout(typeTimer.current)
      typeTimer.current = window.setTimeout(flush, 150)
      return
    }
    const key = SPECIAL[event.key] ?? (/^[a-zA-Z0-9]$|^F\d{1,2}$/.test(event.key) ? event.key.toLowerCase() : undefined)
    if (!key) return
    flush()
    const keys = [event.ctrlKey && 'ctrl', event.altKey && 'alt', event.shiftKey && 'shift', event.metaKey && 'super', key].filter(Boolean)
    post({ action: 'key', keys })
  }
  const pointerUp = (event: PointerEvent<HTMLImageElement>) => {
    const start = down.current
    down.current = null
    const end = framePoint(event)
    if (!start || !end) return
    const img = event.currentTarget
    if (event.button === 2) return pointer('right_click', end, img)
    if (Math.hypot(end.x - start.x, end.y - start.y) > 5) {
      return pointer('drag', start, img, { end_x: end.x, end_y: end.y })
    }
    // A double click arrives as two clicks: hold the first briefly to tell them apart.
    const first = click.current
    if (first && Math.hypot(end.x - first.at.x, end.y - first.at.y) <= 5) {
      window.clearTimeout(first.timer)
      click.current = null
      return pointer('double_click', first.at, img)
    }
    click.current = { at: end, timer: window.setTimeout(() => { click.current = null; pointer('click', end, img) }, 250) }
  }

  let body: ReactNode
  if (status?.phase === 'ready' && frame) {
    body = (
      <div className="bots-frame">
        <img ref={image} src={frame} alt={`${bot.name}'s screen`} draggable={false}
          tabIndex={manual ? 0 : -1} role={manual ? 'application' : undefined}
          aria-label={manual ? `${bot.name}'s computer: click it, then type. Tab leaves it.` : undefined}
          onClick={manual ? undefined : onOpen}
          onKeyDown={manual ? keyDown : undefined}
          onPaste={(event) => {
            const text = event.clipboardData.getData('text')
            if (!manual || !text) return
            event.preventDefault()
            typed.current += text.slice(0, 4000)
            flush()
          }}
          onPointerDown={(event) => {
            if (!manual || (event.button !== 0 && event.button !== 2)) return
            down.current = framePoint(event)
            event.currentTarget.setPointerCapture(event.pointerId)
          }}
          onPointerUp={manual ? pointerUp : undefined}
          onPointerCancel={() => { down.current = null }}
          onContextMenu={(event) => { if (manual) event.preventDefault() }}
          onWheel={(event) => {
            if (!manual || Date.now() - wheel.current < 150) return
            wheel.current = Date.now()
            flush()
            post({ action: 'scroll', dx: Math.sign(event.deltaX) * 3, dy: Math.sign(event.deltaY) * 3 })
          }} />
        <span className={manual ? 'bots-live is-driving' : 'bots-live'}>{manual ? 'You’re driving' : 'Live'}</span>
        {!manual && onOpen && <button type="button" className="bots-enlarge ghost" onClick={onOpen}>Enlarge</button>}
      </div>
    )
  } else {
    body = state
  }
  return (
    <div className={`bots-screen${manual ? ' is-manual' : ''}${big ? ' is-large' : ''}`}>
      {body}
      {manual && <p className="hint bots-screen-help">Click the screen, then type. Shortcuts and paste work; Tab leaves it.</p>}
    </div>
  )
}

/// The screen on a dimmed stage, with the same controls and a full screen
/// button. Escape closes it unless the owner is driving: then it is a key.
function LargeView({ title, status, driving, controls, children, onClose }: {
  title: string; status: string; driving: boolean; controls: ReactNode; children: ReactNode; onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [full, setFull] = useState(false)
  useLayoutEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    const change = () => setFull(document.fullscreenElement === dialog.current)
    document.addEventListener('fullscreenchange', change)
    return () => document.removeEventListener('fullscreenchange', change)
  }, [])
  const close = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
    dialog.current?.close()
    onClose()
  }
  const toggleFull = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
    else void dialog.current?.requestFullscreen().catch(() => {})
  }
  return (
    <dialog ref={dialog} className="bots-viewer" aria-label={title}
      onCancel={(event) => { event.preventDefault(); if (!driving) close() }}>
      <header>
        <strong>{title}</strong>
        <span className="bots-viewer-status">{status}</span>
        {controls}
        <button type="button" className="ghost" onClick={toggleFull}>{full ? 'Leave full screen' : 'Full screen'}</button>
        <button type="button" className="ghost" onClick={close}>Close</button>
      </header>
      {children}
    </dialog>
  )
}
