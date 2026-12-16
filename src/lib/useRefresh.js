import { useEffect, useState } from 'react'

const syncedEvent = 'yutori:synced'
export function markSynced() {
  window.dispatchEvent(new Event(syncedEvent))
}

export function useRefresh() {
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const resume = () => {
      if (!document.hidden) setRevision(value => value + 1)
    }
    window.addEventListener('focus', resume)
    window.addEventListener('online', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      window.removeEventListener('focus', resume)
      window.removeEventListener('online', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [])
  return revision
}

export function useSyncStatus() {
  const [last, setLast] = useState(null)
  const [online, setOnline] = useState(navigator.onLine)
  useEffect(() => {
    const network = () => setOnline(navigator.onLine)
    const synced = () => setLast(new Date())
    window.addEventListener(syncedEvent, synced)
    window.addEventListener('online', network)
    window.addEventListener('offline', network)
    return () => {
      window.removeEventListener(syncedEvent, synced)
      window.removeEventListener('online', network)
      window.removeEventListener('offline', network)
    }
  }, [])
  return { online, last }
}
