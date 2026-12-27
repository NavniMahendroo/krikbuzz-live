import { useCallback, useEffect, useState } from 'react'

/**
 * Tracks browser online/offline state and genuine `beforeinstallprompt` PWA installation support.
 */
export function useNetworkAndPwa() {
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  )
  const [installPromptEvent, setInstallPromptEvent] = useState(null)
  const [isInstalled, setIsInstalled] = useState(() => {
    if (typeof window === 'undefined') return false
    return (
      window.matchMedia?.('(display-mode: standalone)')?.matches === true ||
      window.navigator?.standalone === true
    )
  })

  useEffect(() => {
    if (typeof window === 'undefined') return undefined

    const onOnline = () => setIsOnline(true)
    const onOffline = () => setIsOnline(false)
    const onBeforeInstall = (event) => {
      event.preventDefault()
      setInstallPromptEvent(event)
    }
    const onAppInstalled = () => {
      setIsInstalled(true)
      setInstallPromptEvent(null)
    }

    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    window.addEventListener('beforeinstallprompt', onBeforeInstall)
    window.addEventListener('appinstalled', onAppInstalled)

    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
      window.removeEventListener('beforeinstallprompt', onBeforeInstall)
      window.removeEventListener('appinstalled', onAppInstalled)
    }
  }, [])

  const promptInstall = useCallback(async () => {
    if (!installPromptEvent) return false
    try {
      await installPromptEvent.prompt()
      const choice = await installPromptEvent.userChoice
      setInstallPromptEvent(null)
      if (choice?.outcome === 'accepted') {
        setIsInstalled(true)
        return true
      }
      return false
    } catch {
      return false
    }
  }, [installPromptEvent])

  return {
    isOnline,
    isInstalled,
    canInstall: Boolean(installPromptEvent) && !isInstalled,
    promptInstall,
  }
}
