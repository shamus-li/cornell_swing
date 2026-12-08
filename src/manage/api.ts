import { useEffect, useState } from "react"

export class ApiError extends Error {
  constructor(message: string, readonly code?: string) { super(message) }
}

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : "Something went wrong. Please try again."

export async function request<T>(url: string, init?: RequestInit, failureMessage = "Changes could not be saved. Please try again."): Promise<T> {
  let response: Response
  try {
    response = await fetch(url, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } })
  } catch (error) {
    if (init?.signal?.aborted) throw error
    throw new Error("Check your connection and try again.")
  }
  // Cloudflare Access answers an expired session with its sign-in page.
  if (response.redirected || response.headers.get("content-type")?.includes("text/html")) throw new Error("Your session has expired. Reload this page to sign in again.")
  const data = await response.json().catch(() => null) as (T & { error?: string; code?: string }) | null
  if (!response.ok || !data) throw new ApiError(data?.error || failureMessage, data?.code)
  return data
}

export const api = <T>(path: string, init?: RequestInit, failureMessage?: string) => request<T>(`/manage/api${path}`, init, failureMessage)

// Shows the saved copy of the club's sheets right away, then the sheets as they are now.
export async function loadSheetData<T>(path: string, failureMessage: string, onData: (data: T) => void, signal?: AbortSignal): Promise<void> {
  onData(await api<T>(path, { signal }, failureMessage))
  if (!signal?.aborted) onData(await api<T>(`${path}?fresh=1`, { signal }, failureMessage))
}

// Loads path once the component mounts, with the error if it fails. fromSheet loads it with loadSheetData.
export function useApi<T>(path: string, failureMessage: string, fromSheet = false) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState("")
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const load = fromSheet ? loadSheetData<T>(path, failureMessage, setData, signal) : api<T>(path, { signal }, failureMessage).then(setData)
    load.catch((err: unknown) => { if (!signal.aborted) setError(errorMessage(err)) })
    return () => controller.abort()
  }, [path])
  return { data, setData, error, setError }
}
