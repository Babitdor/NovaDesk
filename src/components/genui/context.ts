import { createContext, useContext } from 'react'

/// What a rendered component may ask of the app. Each is a user's own click: a
/// component never sends on its own.
export type GenUIActions = {
  /// Sends a message in the open task, as if the user typed it.
  send: (text: string) => void
  openArtifact: (id: string) => void
  openFile: (path: string) => void
}

export const GenUIContext = createContext<GenUIActions | null>(null)

export const useGenUI = () => useContext(GenUIContext)

/// The app's theme, which sandboxed pages and diagrams follow.
export const appTheme = (): 'dark' | 'light' =>
  document.documentElement.dataset.appearance === 'light' ? 'light' : 'dark'

/// Which block of which reply a component is: its reply's id and position.
/// Keys what the user already sent from it, so a reload keeps "Sent".
export const BlockKey = createContext('')

const SENT = 'nova.genui.sent.v1'
const KEEP = 500

export function readSent(key: string): string | null {
  try { return (JSON.parse(localStorage.getItem(SENT) ?? '{}') as Record<string, string>)[key] ?? null } catch { return null }
}

export function writeSent(key: string, value: string) {
  try {
    const all = JSON.parse(localStorage.getItem(SENT) ?? '{}') as Record<string, string>
    delete all[key]
    all[key] = value
    // ponytail: insertion order is age; the oldest go first past KEEP.
    const entries = Object.entries(all).slice(-KEEP)
    localStorage.setItem(SENT, JSON.stringify(Object.fromEntries(entries)))
  } catch { /* Storage full or unavailable: the state just won't survive a reload. */ }
}
