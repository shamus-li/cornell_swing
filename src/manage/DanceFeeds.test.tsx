// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { DanceFeeds } from "./DanceFeeds"

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); document.body.innerHTML = "" })

it("shows when a feed was checked in New York time on any computer", async () => {
  vi.stubEnv("TZ", "UTC")
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("fetch", async () => Response.json({ feeds: [{ id: "a", name: "Hands Four", style: "Contra", city: "Ithaca", siteUrl: "", feedUrl: "", skipTitles: "", eventPages: "", checkedAt: "2026-10-18T03:00:00Z", feedError: null }] }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  await act(async () => root.render(<DanceFeeds />))
  expect(container.textContent).toContain("Checked Oct 17, 11:00 PM")
  await act(async () => root.unmount())
})
