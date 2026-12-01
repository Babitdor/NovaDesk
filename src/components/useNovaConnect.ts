import { useCallback, useEffect, useState } from 'react'
import { listen } from '@tauri-apps/api/event'

import { errorText } from '../lib/ipc'
import { novaConnectStatus, type NovaConnectStatus } from '../lib/novaconnect'

/// The live NovaConnect status: read once, then again whenever Rust says a
/// device paired or reappeared, and every 15 s so "connected" ages out.
export function useNovaConnect() {
  const [status, setStatus] = useState<NovaConnectStatus | null>(null)
  const [error, setError] = useState('')
  const refresh = useCallback(() => {
    void novaConnectStatus().then(setStatus).catch((err) => setError(errorText(err)))
  }, [])
  useEffect(() => {
    const first = setTimeout(refresh, 0)
    const timer = setInterval(refresh, 15_000)
    const off = listen('novaconnect:changed', refresh)
    return () => {
      clearTimeout(first)
      clearInterval(timer)
      void off.then((dispose) => dispose()).catch(() => {})
    }
  }, [refresh])
  const run = useCallback(async (action: () => Promise<NovaConnectStatus>) => {
    setError('')
    try { setStatus(await action()) } catch (err) { setError(errorText(err)) }
  }, [])
  return { status, error, refresh, run }
}

