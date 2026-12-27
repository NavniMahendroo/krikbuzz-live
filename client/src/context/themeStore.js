import { createContext, useContext } from 'react'

export const THEME_STORAGE_KEY = 'krikbuzz-theme'
export const ThemeContext = createContext(null)

export function readInitialTheme() {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY)
    return stored === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

export function useTheme() {
  const ctx = useContext(ThemeContext)
  if (!ctx) {
    throw new Error('useTheme must be used within a ThemeProvider.')
  }
  return ctx
}
