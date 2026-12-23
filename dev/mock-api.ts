import type { IncomingMessage, ServerResponse } from "node:http"
import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { DancesPage } from "../src/site/DancesPage"
import { EventPage } from "../src/site/EventPage"
import { render } from "../src/site/entry-server"
import { todayInNewYork } from "../src/events/model"
import { events, outside, published, respond } from "./mock-respond"

// Stands in for the Worker under `npm run dev`, so every page has data without signing in.
async function body(req: IncomingMessage) {
  let text = ""
  for await (const chunk of req) text += chunk
  return text ? JSON.parse(text) : null
}

export async function handle(req: IncomingMessage, res: ServerResponse, next: () => void) {
  const path = new URL(req.url!, "http://dev").pathname
  // The Worker serves these addresses from the two pre-rendered event pages.
  if (path === "/events") { req.url = "/events/"; return next() }
  if (/^\/events\/(?!event\/)[^/]+$/.test(path)) {
    if (!events.some(event => event.slug === path.slice("/events/".length))) { res.writeHead(302, { Location: "/events" }).end(); return }
    req.url = "/events/event/"
    return next()
  }
  if (!path.startsWith("/api/") && !path.startsWith("/manage/api/") && path !== "/redirects/api") return next()
  let status = 200, result: object | null
  try { result = await respond({ method: req.method ?? "GET", body: () => body(req) }, path) } catch (error) { status = 400; result = { error: (error as Error).message } }
  res.writeHead(result ? status : 404, { "Content-Type": "application/json" }).end(JSON.stringify(result ?? { error: "Not found." }))
}

// Fills a page the way the Worker does: the rendered page in the root, its data in the script tag.
function fill(html: string, script: string, data: object, page: string) {
  const json = JSON.stringify(data).replaceAll("<", "\\u003c")
  return html.replace(`<script id="${script}" type="application/json">null</script>`, () => `<script id="${script}" type="application/json">${json}</script>`)
    .replace(/(<main id="root"[^>]*>)(<\/main>)/, (_, open, close) => open + page + close)
}

export async function renderPage(html: string, originalUrl: string) {
  const today = todayInNewYork()
  if (html.includes("<!--app-html-->")) {
    const page = await render({ events: published(), today })
    return html.replace("<!--app-html-->", () => page.html).replace("<!--social-image-->", () => page.socialImage).replace("<!--schedule-data-->", () => page.scheduleData)
  }
  if (html.includes('id="dances-data"')) {
    const data = { events: published(), outside: outside.filter(event => event.published && event.date >= today), today }
    return fill(html, "dances-data", data, renderToString(createElement(DancesPage, data)))
  }
  if (html.includes('id="event-data"')) {
    const slug = new URL(originalUrl, "http://dev").pathname.slice("/events/".length)
    const data = { event: events.find(event => event.slug === slug) ?? events[0], today }
    return fill(html, "event-data", data, renderToString(createElement(EventPage, data)))
  }
  return html
}
