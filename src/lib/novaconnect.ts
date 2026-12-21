import { invoke } from '@tauri-apps/api/core'
import type { ChatItem } from './chat'

/// Mirrors `Status` in src-tauri/src/novaconnect.rs. Tokens never cross into the page.
export type NovaConnectDevice = { id: string; name: string; pairedAt: number; lastSeen: number | null; online: boolean }
export type NovaConnectStatus = {
  enabled: boolean
  listening: boolean
  port: number | null
  addresses: string[]
  pairingCode: string | null
  pairingExpiresAt: number | null
  devices: NovaConnectDevice[]
  linkedTask: string | null
  error: string | null
}

/// What a paired device reads for the linked task. Kept small on purpose: the
/// device follows one task, it does not get the transcript.
export type NovaConnectSnapshot = {
  taskId: string; title: string; state: 'idle' | 'running'; agent: string; lastReply: string; waiting: boolean
}

/// Rust words the notice from the event and its payload (what kind of action is asked for, never its
/// content: the notice crosses Expo's servers); `body` is the task's name and where it runs.
export type PhoneEvent = 'tool' | 'plan' | 'question' | 'done' | 'failed'
/// `interrupt` names a pending tool approval, which the phone can then answer from the notification.
export const notifyPhones = (event: PhoneEvent, payload: unknown, body: string, item: string, interrupt?: string) =>
  invoke('novaconnect_notify', { event, payload, body, item, interrupt }).catch(() => {})
export const novaConnectStatus = () => invoke<NovaConnectStatus>('novaconnect_status')
export const setNovaConnect = (enabled: boolean, port?: number) => invoke<NovaConnectStatus>('novaconnect_set_enabled', { enabled, port })
export const pairNovaConnect = () => invoke<NovaConnectStatus>('novaconnect_pair')
export const cancelNovaConnectPairing = () => invoke<NovaConnectStatus>('novaconnect_cancel_pairing')
export const forgetNovaConnectDevice = (id: string) => invoke<NovaConnectStatus>('novaconnect_forget', { id })
export const publishNovaConnect = (snapshot: NovaConnectSnapshot | null) => invoke<void>('novaconnect_publish', { snapshot })

/// The last thing the agent said, trimmed for a phone screen.
export function lastReply(items: ChatItem[], limit = 2000) {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item.kind === 'assistant' && item.text.trim()) {
      const text = item.text.trim()
      return text.length > limit ? '…' + text.slice(text.length - limit) : text
    }
    if (item.kind === 'error') return 'Error: ' + item.text.slice(0, limit)
  }
  return ''
}

/// A summary line for the composer chip and the settings row.
export function connectionLabel(status: NovaConnectStatus | null) {
  if (!status || !status.enabled) return 'Off'
  if (!status.listening) return status.error ?? 'Not listening'
  const online = status.devices.filter((device) => device.online).length
  if (!status.devices.length) return 'No devices paired'
  return online ? `${online} device${online === 1 ? '' : 's'} connected` : `${status.devices.length} paired, none connected`
}
