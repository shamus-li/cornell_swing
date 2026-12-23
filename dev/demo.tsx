import { createRoot } from "react-dom/client"

import { DemoBar } from "../src/components/ui/demo-bar"
import { demoOptions } from "../src/demo"
import { respondKiosk } from "./kiosk-mock"
import { respond } from "./mock-respond"

const json = (body: object, status: number) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

// Every request from the page is answered here, and one with no sample answer fails. None is passed on to the site.
async function answer(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  if (demoOptions().includes("offline")) throw new TypeError("Demo: no connection")
  const url = new URL(input instanceof Request ? input.url : input, window.location.href)
  if (url.pathname.startsWith("/check-in/")) return respondKiosk(url.pathname + url.search, init)
  try {
    const result = await respond({ method: init.method ?? "GET", body: async () => JSON.parse(String(init.body)) }, url.pathname)
    return result ? json(result, 200) : json({ error: "Not found." }, 404)
  } catch (error) {
    return json({ error: (error as Error).message }, 400)
  }
}

// Keeps the site's links in the demo however they open. They change as the pointer or keyboard reaches them, before a menu
// can offer a new tab.
function keepInDemo(event: Event) {
  const link = (event.target as Element).closest?.("a")
  if (link?.origin !== window.location.origin) return
  // Connecting goes to the real Square, and the sample data starts out connected.
  const url = new URL(link.pathname === "/manage/square/connect" ? "/manage/?tab=settings" : link.href, window.location.origin)
  url.searchParams.set("demo", demoOptions().join())
  link.href = url.href
}

function openSquare(event: MouseEvent) {
  const link = (event.target as Element).closest?.("a")
  if (link?.protocol !== "square-commerce-v1:") return
  event.preventDefault()
  // Square's app would take the card and come back with this.
  const { state } = JSON.parse(new URL(link.href).searchParams.get("data")!) as { state: string }
  window.location.assign(`/check-in/door/?data=${encodeURIComponent(JSON.stringify({ status: "ok", state }))}`)
}

export function installDemo() {
  window.fetch = answer
  // The real door page listens on the same channel in other tabs.
  BroadcastChannel.prototype.postMessage = () => {}
  document.title = `Demo · ${document.title}`
  for (const type of ["pointerover", "pointerdown", "focusin", "contextmenu", "click"]) document.addEventListener(type, keepInDemo, true)
  document.addEventListener("click", openSquare, true)
  const bar = document.body.appendChild(document.createElement("div"))
  // The bar sticks to the bottom of the screen as part of the body, which a box around it would prevent.
  bar.style.display = "contents"
  createRoot(bar).render(<DemoBar />)
}
