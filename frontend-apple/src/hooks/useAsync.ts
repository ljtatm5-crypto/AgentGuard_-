import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiRequestError } from '@/api/client'

export type AsyncState<T> =
  | { phase: 'loading' }
  | { phase: 'error'; error: ApiRequestError }
  | { phase: 'ready'; data: T }

/**
 * 统一异步数据 Hook —— 页面四态（loading / ready / empty / error）
 * 由页面根据 data 是否为空派生 empty 态，此处只负责取数与重试。
 */
export function useAsync<T>(fetcher: () => Promise<T>, deps: unknown[] = [], initialData: T | null = null) {
  const [state, setState] = useState<AsyncState<T>>(() => initialData === null
    ? { phase: 'loading' }
    : { phase: 'ready', data: initialData })
  const [refreshError, setRefreshError] = useState<ApiRequestError | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const depsKey = JSON.stringify(deps)
  const lastDepsKey = useRef(depsKey)
  const stateRef = useRef(state)
  stateRef.current = state
  const fetcherRef = useRef(fetcher)
  fetcherRef.current = fetcher
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const depsChanged = lastDepsKey.current !== depsKey
    lastDepsKey.current = depsKey
    setRefreshError(null)
    // Deps changed (e.g. switching run/finding): never show the previous
    // resource while the next one is loading. Only an explicit retry on the
    // same deps keeps ready data visible during a background refresh.
    if (depsChanged) setState({ phase: 'loading' })
    else if (stateRef.current.phase !== 'ready') setState({ phase: 'loading' })
    fetcherRef.current()
      .then((data) => {
        if (!cancelled && alive.current) setState({ phase: 'ready', data })
      })
      .catch((e: unknown) => {
        if (cancelled || !alive.current) return
        const err =
          e instanceof ApiRequestError
            ? e
            : new ApiRequestError({ error_code: 'UNKNOWN', message: e instanceof Error ? e.message : '未知错误' }, 0)
        if (depsChanged || stateRef.current.phase !== 'ready') setState({ phase: 'error', error: err })
        else setRefreshError(err)
      })
    return () => {
      cancelled = true
    }
  }, [depsKey, reloadToken])

  const retry = useCallback(() => setReloadToken((t) => t + 1), [])

  return { state, retry, refreshError }
}
