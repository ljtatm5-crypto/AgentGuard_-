import { createContext, useContext, useEffect } from 'react'
import type { Dispatch, SetStateAction } from 'react'

export type AppActivityState = {
  key: string
  label: string
  progress: number | null
} | null

export const AppActivityStateContext = createContext<AppActivityState>(null)
export const AppActivitySetterContext = createContext<Dispatch<SetStateAction<AppActivityState>>>(() => {})

export function useAppActivity(): AppActivityState {
  return useContext(AppActivityStateContext)
}

/**
 * Publish a short-lived activity to the topbar Dynamic Pill.
 * The key isolates cleanup between routes mounted during AnimatePresence exits.
 */
export function useActivityIndicator(
  key: string,
  active: boolean,
  label: string,
  progress: number | null = null,
): void {
  const setActivity = useContext(AppActivitySetterContext)
  const normalized = progress == null || Number.isNaN(progress)
    ? null
    : Math.max(0, Math.min(1, progress))

  useEffect(() => {
    if (!active) {
      setActivity((current) => (current?.key === key ? null : current))
      return
    }
    setActivity({ key, label, progress: normalized })
  }, [key, active, label, normalized, setActivity])

  useEffect(() => () => {
    setActivity((current) => (current?.key === key ? null : current))
  }, [key, setActivity])
}
