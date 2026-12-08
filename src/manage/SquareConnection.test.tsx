// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { SquareConnection } from "./SquareConnection"

afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = "" })

it("sends the same key when an officer retries a charge whose response was lost", async () => {
  const keys: string[] = []
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (input === "/manage/api/square") return Response.json({ square: "Swing Syndicate", reader: "terminal", terminal: "paired" })
    if (input === "/manage/api/square/terminal/health") return Response.json(null)
    keys.push((JSON.parse(String(init!.body)) as { key: string }).key)
    if (keys.length === 1) throw new TypeError("Failed to fetch")
    return Response.json({ id: "checkout-1" })
  })
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  await act(async () => root.render(<SquareConnection />))
  const button = (name: string) => [...container.querySelectorAll("button")].find(element => element.textContent?.startsWith(name))!
  await act(async () => button("Square Terminal").click())
  const amount = container.querySelector<HTMLInputElement>('input[aria-label="Amount"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(amount, "12.50")
    amount.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () => button("Charge").click())
  await act(async () => button("Charge").click())
  expect(keys).toHaveLength(2)
  expect(keys[1]).toBe(keys[0])
  await act(async () => root.unmount())
})

it("starts a new sale after the Terminal says the last try at that charge already ended", async () => {
  const keys: string[] = []
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (input === "/manage/api/square") return Response.json({ square: "Swing Syndicate", reader: "terminal", terminal: "paired" })
    if (input === "/manage/api/square/terminal/health") return Response.json(null)
    keys.push((JSON.parse(String(init!.body)) as { key: string }).key)
    if (keys.length === 1) throw new TypeError("Failed to fetch")
    if (keys.length === 2) return Response.json({ error: "Ended", code: "ended" }, { status: 409 })
    return Response.json({ id: "checkout-2" })
  })
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  await act(async () => root.render(<SquareConnection />))
  const button = (name: string) => [...container.querySelectorAll("button")].find(element => element.textContent?.startsWith(name))!
  await act(async () => button("Square Terminal").click())
  const amount = container.querySelector<HTMLInputElement>('input[aria-label="Amount"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(amount, "12.50")
    amount.dispatchEvent(new Event("input", { bubbles: true }))
  })
  for (let press = 0; press < 3; press++) await act(async () => button("Charge").click())
  expect(keys[1]).toBe(keys[0])
  expect(keys[2]).not.toBe(keys[1])
  await act(async () => root.unmount())
})
