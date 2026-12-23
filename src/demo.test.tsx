// @vitest-environment jsdom
import { act } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const network = vi.fn()
const visit = (path: string) => window.history.replaceState(null, "", path)
// A page load runs its modules afresh.
const load = async () => {
  vi.resetModules()
  const { startDemo } = await import("./demo")
  let started = false
  await act(async () => { started = await startDemo() })
  return started
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("fetch", network)
})
afterEach(() => {
  expect(network).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  sessionStorage.clear()
  document.body.innerHTML = ""
})

it("leaves the page alone without ?demo", async () => {
  visit("/check-in/")
  expect(await load()).toBe(false)
  expect(window.fetch).toBe(network)
  expect(document.body.textContent).toBe("")
})

it("answers check-ins, saves and unknown requests without the network", async () => {
  visit("/check-in/?demo=priced")
  expect(await load()).toBe(true)
  const checkin = await fetch("/check-in/api/checkins", { method: "POST", body: JSON.stringify({ email: "a@example.edu" }) })
  expect(checkin.status).toBe(402)
  expect((await fetch("/manage/api/events")).status).toBe(200)
  expect((await fetch("/manage/api/events/mock-lesson-0", { method: "DELETE" })).status).toBe(200)
  expect((await fetch("/check-in/api/new-route", { method: "POST" })).status).toBe(404)
  expect((await fetch("/new-route", { method: "POST" })).status).toBe(404)
  expect((await fetch("https://example.com/")).status).toBe(404)
  expect(document.body.textContent).toContain("Nothing is saved")
})

it("stays on when a link or reload drops ?demo, and a new tab from a link starts in it", async () => {
  visit("/manage/?demo")
  await load()
  visit("/manage/?event=mock-special-1")
  expect(await load()).toBe(true)
  const link = Object.assign(document.createElement("a"), { href: "/check-in/door/", target: "_blank" })
  document.body.appendChild(link)
  link.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }))
  expect(new URL(link.href).searchParams.has("demo")).toBe(true)
})

it("never follows the link that connects the real Square account", async () => {
  visit("/manage/?demo")
  await load()
  const link = Object.assign(document.createElement("a"), { href: "/manage/square/connect" })
  document.body.appendChild(link)
  link.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }))
  expect(new URL(link.href).pathname).toBe("/manage/")
})

it("still opens the real page for a visitor whose browser blocks site storage", async () => {
  visit("/")
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("Blocked", "SecurityError") })
  expect(await load()).toBe(false)
  vi.restoreAllMocks()
})
