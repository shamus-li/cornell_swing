import { handleLocationSearch } from './locations'
import { logError } from './logging'
import { setDoorTicket, TicketEditError } from './ticket-edit'
import { getSheetStatus, linkSheet, disconnectSheet, importSheet, saveRSVP, removeRSVP, changeEventWithSheet, EventConflict, SheetError } from './sheets'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { HttpError, json } from '../lib/http'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { EventSections, NextEvent } from '../site/components/Events'
import { createRedirect, deleteRedirect, listRedirects, RedirectError, updateRedirect } from '../redirects/cloudflare'
import { parseRedirect } from '../redirects/redirect'
import { isRecord } from '../lib/is-record'
import { alertEmailStatus, AlertEmailError, saveAlertEmail, sendAlert } from './alert-email'
import { isValidEmail } from '../lib/email'
import { buildCampusGroups, campusGroupsKey, summarizeCampusGroups, type CampusGroupsData } from './campusgroups'
import { academicYearStart, formatEventDate, formatEventLocation, formatEventTime, formatLessonSchedule, hasEventDetails, isUpcoming, todayInNewYork, validateEvent, validateRSVP, type EventRecord, type ManagedEvent, type RSVP } from './model'
import { connectSquare, disconnectSquare, fileNow, squareConnectUrl } from './square'
import { chooseReader, manualCharge, sendCharge, squareFeed, startPairing, TerminalError, terminalHealth, unpair } from './terminal'
import { eventActivity, financeOverview, linkSheetRow, saveCampusGroupsTransactions } from './finance-data'
import { listGroupNames, listOutsideEvents, saveOutsideEvent, validateEventRequest, validateOutsideEvent } from './outside'
import { listFeeds, readFeeds, validateFeed } from './feeds'
import { assignSlug } from './slugs'
import { readLimitedText } from '../lib/request-body'
import { EventPage } from '../site/EventPage'
import { DancesPage, type DanceSnapshot } from '../site/DancesPage'

type App = { Bindings: Env }

async function readBody(request: Request, limit = 90000): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') throw new HttpError(415, 'Send JSON event details.')
  if (!request.body) throw new HttpError(400, 'Enter the required details.')
  const text = await readLimitedText(request, limit)
  if (text === null) throw new HttpError(413, 'The request is too large.')
  try { return JSON.parse(text) }
  catch { throw new HttpError(400, 'Enter valid JSON details.') }
}

// A body the validator rejects is a 400 with its message.
async function valid<T>(parse: () => T | Promise<T>): Promise<T> {
  try { return await parse() } catch (error) { throw error instanceof HttpError ? error : new HttpError(400, (error as Error).message) }
}

let managerKeys: { issuer: string; keys: ReturnType<typeof createRemoteJWKSet> } | undefined

const requireManager = (what: string): MiddlewareHandler<App> => async (c, next) => {
  if (!c.env.ACCESS_TEAM_DOMAIN || !c.env.ACCESS_AUD) throw new HttpError(503, 'Manager sign-in is not configured.')
  const signIn = `Sign in to manage ${what}.`
  const token = c.req.header('Cf-Access-Jwt-Assertion')
  if (!token) throw new HttpError(401, signIn)
  try {
    const issuer = `https://${c.env.ACCESS_TEAM_DOMAIN}`
    if (managerKeys?.issuer !== issuer) managerKeys = { issuer, keys: createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`)) }
    await jwtVerify(token, managerKeys.keys, { issuer, audience: c.env.ACCESS_AUD, algorithms: ['RS256'] })
  } catch { throw new HttpError(401, signIn) }
  await next()
}

const newsletterParts = ['practice', 'involved', 'signoff', 'footer']
const managerPage = (path: string) => ['/manage', '/redirects'].some(page => path === page || path.startsWith(`${page}/`))

async function redirectsApi(request: Request, env: Env, method: string): Promise<Response> {
  if (method === 'GET') return json(await listRedirects(env))
  const body = await readBody(request)
  const record = isRecord(body) ? body : {}
  const redirect = (value: unknown) => { try { return parseRedirect(value) } catch (error) { throw new HttpError(400, (error as Error).message) } }
  const source = () => { if (typeof record.source !== 'string' || !record.source.trim().startsWith('/')) throw new HttpError(400, 'Redirect sources must start with /'); return record.source }
  if (method === 'POST') await createRedirect(env, redirect(body))
  else if (method === 'PUT') await updateRedirect(env, source(), redirect(record.redirect))
  else if (method === 'DELETE') await deleteRedirect(env, source())
  else throw new HttpError(405, 'Method not allowed.')
  return json({ success: true })
}

// D1 stores booleans as 0 or 1, and ticket types, extra days and styles as JSON.
type Row<T> = Omit<T, 'published' | 'tickets' | 'moreDays' | 'styles'> & { published: number; tickets: string; moreDays: string; styles: string }
const fromRow = <T extends EventRecord>(row: Row<T>) => ({ ...row, published: row.published === 1, tickets: JSON.parse(row.tickets), moreDays: JSON.parse(row.moreDays), styles: JSON.parse(row.styles) }) as T

// The website only shows published events from this academic year on; an undated event hasn't happened yet.
const SHOWN_ON_SITE = "published = 1 AND (date = '' OR COALESCE(NULLIF(lastDate, ''), date) >= ?)"
const siteFrom = () => academicYearStart(todayInNewYork())

async function listEvents(env: Env): Promise<EventRecord[]> {
  const result = await env.EVENTS_DB.prepare(`SELECT * FROM events WHERE ${SHOWN_ON_SITE} ORDER BY date = '', date, startTime, title`).bind(siteFrom()).all<Row<EventRecord>>()
  return result.results.map(fromRow)
}

async function listManagedEvents(env: Env): Promise<ManagedEvent[]> {
  const result = await env.EVENTS_DB.prepare("SELECT events.*, (SELECT COUNT(*) FROM rsvps WHERE rsvps.eventId = events.id) AS rsvpCount FROM events ORDER BY date = '', date, startTime").all<Row<ManagedEvent>>()
  return result.results.map(fromRow)
}

// Published events are cached at the edge briefly; manager edits clear the cache. The page itself is
// rendered per request so it always references the deployed scripts. Copies outlive a deploy, so the cache gets a
// new name when the shape of a saved event changes.
const eventsCacheKey = (url: URL) => new Request(new URL('/api/events', url))
const eventsCache = () => caches.open('events-2')
const clearEventsCache = async (url: URL) => (await eventsCache()).delete(eventsCacheKey(url))

async function cachedEvents(env: Env, url: URL): Promise<EventRecord[]> {
  const cache = await eventsCache()
  const cached = await cache.match(eventsCacheKey(url))
  if (cached) return cached.json()
  const events = await listEvents(env)
  await cache.put(eventsCacheKey(url), Response.json(events, { headers: { 'Cache-Control': 'public, max-age=60' } }))
  return events
}

function calendar(event: EventRecord, origin: string): string {
  const escape = (value: string) => value.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/;/g, '\\;').replace(/,/g, '\\,')
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Cornell Swing//Events//EN', 'CALSCALE:GREGORIAN',
    'BEGIN:VTIMEZONE', 'TZID:America/New_York', 'BEGIN:DAYLIGHT', 'DTSTART:20070311T020000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0400', 'END:DAYLIGHT', 'BEGIN:STANDARD', 'DTSTART:20071104T020000', 'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU', 'TZOFFSETFROM:-0400', 'TZOFFSETTO:-0500', 'END:STANDARD', 'END:VTIMEZONE']
  // One calendar entry per day, because each day can have its own times. The first keeps the ID calendars already have.
  for (const [index, day] of [{ date: event.date, startTime: event.startTime, endTime: event.endTime }, ...(event.moreDays ?? [])].entries()) {
    const date = day.date.replaceAll('-', '')
    lines.push('BEGIN:VEVENT', `UID:${escape(event.id)}${index ? `-${day.date}` : ''}@swingsyndicate.club`, `DTSTAMP:${new Date(event.updatedAt).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')}`,
      day.startTime ? `DTSTART;TZID=America/New_York:${date}T${day.startTime.replace(':', '')}00` : `DTSTART;VALUE=DATE:${date}`)
    if (day.endTime) lines.push(`DTEND;TZID=America/New_York:${date}T${day.endTime.replace(':', '')}00`)
    lines.push(`SUMMARY:${escape(event.title)}`, `LOCATION:${escape(formatEventLocation(event))}`, `DESCRIPTION:${escape(event.description)}`, `URL:${origin}${event.slug ? `/events/${event.slug}` : '/#special-events'}`, 'END:VEVENT')
  }
  lines.push('END:VCALENDAR')
  // Fold by UTF-8 octets so non-ASCII event descriptions remain valid iCalendar.
  return lines.map(line => {
    let result = '', length = 0
    for (const character of line) {
      const bytes = new TextEncoder().encode(character).length
      if (length + bytes > 75) { result += '\r\n '; length = 1 }
      result += character; length += bytes
    }
    return result
  }).join('\r\n') + '\r\n'
}

// Link previews need full image addresses, and the build writes them relative to the site.
const absolute = (url: URL) => ({ element: (element: Element) => { element.setAttribute('content', new URL(element.getAttribute('content') ?? '', url).href) } })

// One event's shareable page, with its details in the tags social sites read for link previews. A slug the event
// used to have redirects to its current one, so links already shared keep working.
async function eventPage(request: Request, env: Env, url: URL, slug: string): Promise<Response> {
  const row = await env.EVENTS_DB.prepare(`SELECT events.* FROM event_slugs JOIN events ON events.id = eventId WHERE event_slugs.slug = ? AND ${SHOWN_ON_SITE}`).bind(slug, siteFrom()).first<Row<EventRecord>>()
  if (!row) return Response.redirect(new URL(`/events${url.search}`, url), 302)
  const event = fromRow(row)
  if (event.slug !== slug) return Response.redirect(new URL(`/events/${event.slug}${url.search}`, url), 301)
  const assetRequest = new Request(new URL('/events/event/', url), request)
  assetRequest.headers.delete('If-None-Match')
  assetRequest.headers.delete('If-Modified-Since')
  const response = await env.ASSETS.fetch(assetRequest)
  if (!response.ok) return response
  const today = todayInNewYork()
  const when = event.date ? formatEventDate(event.date, { weekday: 'long', month: 'long', day: 'numeric' }) : ''
  const summary = [when, event.kind === 'normal' ? formatLessonSchedule(event).join(', ') : event.startTime && formatEventTime(event), formatEventLocation(event)].filter(Boolean).join(' · ')
  const address = new URL(`/events/${event.slug}`, url).href
  const content = (value: string) => ({ element: (element: Element) => { element.setAttribute('content', value) } })
  return new HTMLRewriter()
    .on('title', { element: element => { element.setInnerContent(`${event.title} · Swing Syndicate at Cornell`) } })
    .on('meta[name="description"]', content(summary))
    .on('meta[property="og:title"]', content(event.title))
    .on('meta[property="og:description"]', content(summary))
    .on('meta[property="og:url"]', content(address))
    .on('meta[property="og:image"]', absolute(url))
    .on('meta[name="twitter:image"]', absolute(url))
    .on('link[rel="canonical"]', { element: element => { element.setAttribute('href', address) } })
    .on('#root', { element: element => { element.setInnerContent(renderToString(createElement(EventPage, { event, today })), { html: true }) } })
    .on('#event-data', { element: element => { element.setInnerContent(JSON.stringify({ event, today }).replaceAll('<', '\\u003c'), { html: true }) } })
    .transform(response)
}

// Paths are matched decoded and without a trailing slash. Hono calls this before routing, so its error reaches
// the fetch handler below.
const app = new Hono<App>({ getPath: request => { try { return decodeURIComponent(new URL(request.url).pathname).replace(/\/$/, '') || '/' } catch { throw new HttpError(400, 'Invalid URL.') } } })
const notAllowed = () => { throw new HttpError(405, 'Method not allowed.') }

app.use(async (c, next) => {
  if (c.req.path === '/check-in' || c.req.path.startsWith('/check-in/')) throw new HttpError(404, 'Not found.')
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.header('origin') !== new URL(c.req.url).origin) throw new HttpError(403, 'Please submit from this website.')
  await next()
})
app.use('/manage/*', requireManager('events'))
app.use('/redirects/*', requireManager('redirects'))

app.all('/redirects/api', c => redirectsApi(c.req.raw, c.env, c.req.method))
app.get('/manage/api/locations', c => handleLocationSearch(c.req.raw, c.env.GOOGLE_PLACES_API_KEY))
app.get('/api/events', async c => json({ events: await listEvents(c.env) }))
app.post('/api/event-requests', async c => {
  const limit = await c.env.RSVP_RATE_LIMITER.limit({ key: `request:${c.req.header('cf-connecting-ip') || 'local'}` })
  if (!limit.success) throw new HttpError(429, 'Please wait a minute before trying again.')
  const { input, email } = await valid(async () => validateEventRequest(await readBody(c.req.raw)))
  await saveOutsideEvent(c.env.EVENTS_DB, null, input, `Requested by ${email}`)
  // The request is saved either way; the alert only tells organizers to look.
  try {
    await sendAlert(c.env, `Event request: ${input.title}`, [
      `${email} asked to list ${input.title} by ${input.groupName} on ${input.date} on swingsyndicate.club/events.`,
      `Review it under Waiting for review in Special events: ${new URL(c.req.url).origin}/manage/`,
    ])
  } catch (error) { logError('Event request alert failed', error) }
  return json({ success: true }, 201)
})
app.all('/api/events/:id/:action{rsvp|calendar}', async c => {
  const { env } = c, { id, action } = c.req.param()
  const row = await env.EVENTS_DB.prepare(`SELECT * FROM events WHERE id = ? AND ${SHOWN_ON_SITE}`).bind(id, siteFrom()).first<Row<EventRecord>>()
  const event = row && fromRow(row)
  if (!event || event.kind !== 'special') throw new HttpError(404, 'Special event not found.')
  if (action === 'calendar' && !event.date) throw new HttpError(400, 'The event date has not been announced.')
  if (action === 'calendar' && c.req.method === 'GET') return new Response(calendar(event, new URL(c.req.url).origin), { headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': 'attachment; filename="swing-event.ics"', 'Cache-Control': 'no-store' } })
  if (action !== 'rsvp' || c.req.method !== 'POST') notAllowed()
  if (!isUpcoming(event, todayInNewYork())) throw new HttpError(400, 'RSVPs are closed for this event.')
  if (!hasEventDetails(event)) throw new HttpError(400, 'RSVPs open once the event time and location are announced.')
  const limit = await env.RSVP_RATE_LIMITER.limit({ key: c.req.header('cf-connecting-ip') || 'local' })
  if (!limit.success) throw new HttpError(429, 'Please wait a minute before trying again.')
  await saveRSVP(env, event.id, await valid(async () => validateRSVP(await readBody(c.req.raw))))
  return json({ success: true })
})
app.get('/manage/api/events', async c => json({ events: await listManagedEvents(c.env) }))
app.post('/manage/api/rsvp-sheet/sync', async c => { await importSheet(c.env); return json(await getSheetStatus(c.env)) })
app.get('/manage/api/rsvp-sheet', async c => json(await getSheetStatus(c.env)))
app.put('/manage/api/rsvp-sheet', async c => {
  const body = await readBody(c.req.raw) as { url?: unknown }
  if (!body || typeof body.url !== 'string') throw new HttpError(400, 'Enter a Google Sheet link.')
  try { await linkSheet(c.env, body.url) }
  catch (error) {
    if (!(error instanceof SheetError) || error.cause) logError('Link RSVP sheet failed', error instanceof SheetError ? error.cause : error)
    throw new HttpError(400, (error as Error).message)
  }
  return json(await getSheetStatus(c.env))
})
app.delete('/manage/api/rsvp-sheet', async c => { await disconnectSheet(c.env); return json(await getSheetStatus(c.env)) })
// Saved edits to the newsletter parts that repeat every week. A part without a row uses the built-in text.
app.all('/manage/api/newsletter-template', async c => {
  const { env } = c, method = c.req.method
  if (method === 'GET') {
    const { results } = await env.EVENTS_DB.prepare('SELECT part, html FROM newsletter_template').all<{ part: string; html: string }>()
    return json({ parts: Object.fromEntries(results.map(row => [row.part, row.html])) })
  }
  const body = await readBody(c.req.raw) as { part?: unknown; html?: unknown }
  if (typeof body?.part !== 'string' || !newsletterParts.includes(body.part)) throw new HttpError(400, 'Choose a part of the newsletter.')
  if (method === 'DELETE') {
    await env.EVENTS_DB.prepare('DELETE FROM newsletter_template WHERE part = ?').bind(body.part).run()
    return json({ success: true })
  }
  if (method !== 'PUT') notAllowed()
  if (typeof body.html !== 'string' || body.html.length > 20000) throw new HttpError(400, 'This part is too long to save.')
  await env.EVENTS_DB.prepare('INSERT INTO newsletter_template (part, html, updatedAt) VALUES (?, ?, ?) ON CONFLICT (part) DO UPDATE SET html = excluded.html, updatedAt = excluded.updatedAt').bind(body.part, body.html, new Date().toISOString()).run()
  return json({ success: true })
})
app.get('/manage/api/alert-email', async c => json(await alertEmailStatus(c.env)))
app.put('/manage/api/alert-email', async c => {
  const body = await readBody(c.req.raw) as { email?: unknown }
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : ''
  if (!isValidEmail(email)) throw new HttpError(400, 'Enter a valid email address.')
  return json(await saveAlertEmail(c.env, email))
})
// Square sends the officer back to the callback with a code for reading the account's payments.
app.get('/manage/square/connect', c => {
  const state = crypto.randomUUID()
  return new Response(null, { status: 302, headers: { Location: squareConnectUrl(c.env, new URL(c.req.url).origin, state), 'Set-Cookie': `square_state=${state}; Path=/manage/square; Max-Age=600; HttpOnly; Secure; SameSite=Lax` } })
})
app.get('/manage/square/callback', async c => {
  const state = c.req.header('cookie')?.match(/(?:^|;\s*)square_state=([^;]+)/)?.[1]
  if (!state || state !== c.req.query('state')) throw new HttpError(400, 'Connect Square again from the Settings tab.')
  const code = c.req.query('code')
  if (code) await connectSquare(c.env, new URL(c.req.url).origin, code)
  return new Response(null, { status: 302, headers: { Location: '/manage?tab=settings', 'Set-Cookie': 'square_state=; Path=/manage/square; Max-Age=0' } })
})
app.get('/manage/api/square', async c => json(await squareFeed(c.env)))
app.delete('/manage/api/square', async c => { await disconnectSquare(c.env); return json({ success: true }) })
// Pairing the door's Square Terminal, and choosing whether card charges go to it or to the iPhone.
app.post('/manage/api/square/terminal', async c => json(await startPairing(c.env)))
app.delete('/manage/api/square/terminal', async c => json(await unpair(c.env)))
app.get('/manage/api/square/terminal/health', async c => json(await terminalHealth(c.env)))
app.post('/manage/api/square/terminal/charge', async c => {
  const body = await readBody(c.req.raw) as { amount?: unknown; item?: unknown; key?: unknown }
  const cents = Math.round(Number(body?.amount) * 100)
  if (!Number.isFinite(cents) || cents < 1) throw new HttpError(400, 'Enter an amount.')
  // The page picks one key per charge, so a retry after a lost response queues the same checkout. Square takes
  // keys up to 45 characters, and the order's key adds "order-".
  if (typeof body.key !== 'string' || !body.key || body.key.length > 36) throw new HttpError(400, 'Refresh the page and try again.')
  const item = typeof body.item === 'string' && body.item.trim() ? body.item.trim() : 'Custom Amount'
  return json(await sendCharge(c.env, cents, item, body.key), 201)
})
app.get('/manage/api/square/terminal/charge/:id', async c => json(await manualCharge(c.env, c.req.param('id'))))
app.delete('/manage/api/square/terminal/charge/:id', async c => json(await manualCharge(c.env, c.req.param('id'), true)))
app.put('/manage/api/square/reader', async c => {
  const body = await readBody(c.req.raw) as { reader?: unknown }
  if (body?.reader !== 'terminal' && body?.reader !== 'phone') throw new HttpError(400, 'Choose the Terminal or the iPhone.')
  return json(await chooseReader(c.env, body.reader))
})
app.get('/manage/api/finance', async c => json(await financeOverview(c.env, c.req.query('fresh') !== undefined)))
app.put('/manage/api/finance/campusgroups', async c => {
  await valid(async () => saveCampusGroupsTransactions(c.env, await readBody(c.req.raw, 2_000_000)))
  return json(await financeOverview(c.env, true))
})
app.post('/manage/api/finance/file', async c => {
  if (!await fileNow(c.env)) throw new HttpError(409, 'Filing is already running. Try again in a minute.')
  return json(await financeOverview(c.env, true))
})
app.post('/manage/api/finance/link', async c => {
  await linkSheetRow(c.env, await readBody(c.req.raw))
  return json(await financeOverview(c.env, true))
})
app.put('/manage/api/events/:id/tickets', async c => {
  const { memberId, ticket, paid } = (await readBody(c.req.raw) ?? {}) as { memberId?: unknown; ticket?: unknown; paid?: unknown }
  if (typeof memberId !== 'string' || typeof ticket !== 'string' || typeof paid !== 'number') throw new HttpError(400, 'Choose a ticket.')
  await setDoorTicket(c.env, c.req.param('id'), memberId, ticket, Math.round(paid * 100))
  return json(await eventActivity(c.env, c.req.param('id'), true))
})
app.get('/manage/api/events/:id/activity', async c => {
  const activity = await eventActivity(c.env, c.req.param('id'), c.req.query('fresh') !== undefined)
  if (!activity) throw new HttpError(404, 'Event not found.')
  return json(activity)
})
app.get('/manage/api/campusgroups', async c => json(summarizeCampusGroups(await c.env.MEMBER_CACHE.get<CampusGroupsData>(campusGroupsKey, 'json'))))
app.put('/manage/api/campusgroups', async c => {
  const data = await valid(async () => buildCampusGroups(await readBody(c.req.raw, 2_000_000)))
  await c.env.MEMBER_CACHE.put(campusGroupsKey, JSON.stringify(data))
  return json(summarizeCampusGroups(data))
})
// Other groups' dances, listed on /events.
app.get('/manage/api/dance-feeds', async c => json({ feeds: await listFeeds(c.env.EVENTS_DB) }))
// Removing a feed keeps the group and its typed-in events.
app.delete('/manage/api/dance-feeds/:id', async c => {
  const { env } = c, id = c.req.param('id')
  await env.EVENTS_DB.batch([
    env.EVENTS_DB.prepare('DELETE FROM outside_events WHERE groupId = ? AND sourceId IS NOT NULL').bind(id),
    env.EVENTS_DB.prepare("UPDATE dance_groups SET feedUrl = '', skipTitles = '', eventPages = '', checkedAt = NULL, feedError = NULL WHERE id = ?").bind(id),
  ])
  return json({ success: true })
})
const saveFeed = async (c: Context<App>) => {
  const { env } = c, id = c.req.param('id')
  const input = await valid(async () => validateFeed(await readBody(c.req.raw)))
  const values = [input.name, input.style, input.city, input.siteUrl, input.feedUrl, input.skipTitles, input.eventPages]
  // A new feed joins the group with the same name if one exists, such as a group whose events were typed in.
  const saved = await (id
    ? env.EVENTS_DB.prepare('UPDATE dance_groups SET name = ?, style = ?, city = ?, siteUrl = ?, feedUrl = ?, skipTitles = ?, eventPages = ? WHERE id = ? RETURNING id').bind(...values, id)
    : env.EVENTS_DB.prepare('INSERT INTO dance_groups (name, style, city, siteUrl, feedUrl, skipTitles, eventPages, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET style = excluded.style, city = excluded.city, siteUrl = excluded.siteUrl, feedUrl = excluded.feedUrl, skipTitles = excluded.skipTitles, eventPages = excluded.eventPages RETURNING id').bind(...values, crypto.randomUUID())
  ).first<{ id: string }>().catch((error: unknown) => {
    if (String(error).includes('UNIQUE')) throw new HttpError(409, 'Another group already has this name.')
    throw error
  })
  if (!saved) throw new HttpError(404, 'This feed was removed. Refresh the page.')
  await readFeeds(env, saved.id)
  const [feed] = await listFeeds(env.EVENTS_DB, saved.id)
  return json({ feed }, id ? 200 : 201)
}
app.post('/manage/api/dance-feeds', saveFeed)
app.put('/manage/api/dance-feeds/:id', saveFeed)
app.get('/manage/api/outside-events', async c => {
  const [events, groups] = await Promise.all([listOutsideEvents(c.env.EVENTS_DB), listGroupNames(c.env.EVENTS_DB)])
  return json({ events, groups })
})
app.delete('/manage/api/outside-events/:id', async c => {
  const { env } = c, id = c.req.param('id')
  // Deleting a visitor's request also drops the group they typed in, unless it has a feed or other events.
  const request = await env.EVENTS_DB.prepare('SELECT groupId FROM outside_events WHERE id = ? AND needsReview = 1').bind(id).first<string>('groupId')
  await env.EVENTS_DB.batch([
    env.EVENTS_DB.prepare('DELETE FROM outside_events WHERE id = ?').bind(id),
    ...(request ? [env.EVENTS_DB.prepare("DELETE FROM dance_groups WHERE id = ?1 AND feedUrl = '' AND NOT EXISTS (SELECT 1 FROM outside_events WHERE groupId = ?1)").bind(request)] : []),
  ])
  return json({ success: true })
})
const saveOutside = async (c: Context<App>) => {
  const id = c.req.param('id')
  const input = await valid(async () => validateOutsideEvent(await readBody(c.req.raw)))
  const event = await saveOutsideEvent(c.env.EVENTS_DB, id ?? null, input)
  if (!event) throw new HttpError(404, 'This event was deleted. Refresh the page.')
  return json({ event }, id ? 200 : 201)
}
app.post('/manage/api/outside-events', saveOutside)
app.put('/manage/api/outside-events/:id', saveOutside)
app.delete('/manage/api/events/:id/rsvps', async c => {
  const body = await readBody(c.req.raw) as { email?: unknown }
  if (typeof body?.email !== 'string' || !body.email.trim()) throw new HttpError(400, 'Enter the RSVP email.')
  await removeRSVP(c.env, c.req.param('id'), body.email.trim().toLowerCase())
  return json({ success: true })
})
app.get('/manage/api/events/:id/rsvps', async c => {
  const { env } = c, id = c.req.param('id')
  const exists = await env.EVENTS_DB.prepare('SELECT id FROM events WHERE id = ?').bind(id).first()
  if (!exists) throw new HttpError(404, 'Event not found.')
  const result = await env.EVENTS_DB.prepare('SELECT name, email, createdAt FROM rsvps WHERE eventId = ? ORDER BY createdAt').bind(id).all<RSVP>()
  return json({ rsvps: result.results })
})
const saveEvent = async (c: Context<App>) => {
  const { env } = c, creating = c.req.method === 'POST'
  const body = await readBody(c.req.raw)
  const input = await valid(() => validateEvent(body))
  const id = c.req.param('id') ?? crypto.randomUUID()
  let updatedAt = new Date().toISOString()
  const values = [input.kind, input.title, input.date, input.startTime, input.endTime, input.location, input.description, updatedAt, input.locationUrl || '', input.room || '', input.published ? 1 : 0, JSON.stringify(input.tickets), input.lessonEndTime, input.socialStartTime, input.lastDate, JSON.stringify(input.moreDays), JSON.stringify(input.styles), input.city]
  // The sheet finds a new event's RSVPs by its ID or by its title in the database, so creating one doesn't wait on the sheet.
  if (creating) await env.EVENTS_DB.prepare('INSERT INTO events (kind, title, date, startTime, endTime, location, description, updatedAt, locationUrl, room, published, tickets, lessonEndTime, socialStartTime, lastDate, moreDays, styles, city, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(...values, id).run()
  else {
    const previous = (body as Record<string, unknown>).updatedAt
    if (typeof previous !== 'string' || !Number.isFinite(Date.parse(previous))) throw new HttpError(400, 'Refresh the event before saving.')
    updatedAt = new Date(Math.max(Date.now(), Date.parse(previous) + 1)).toISOString()
    values[7] = updatedAt
    const current = await env.EVENTS_DB.prepare('SELECT * FROM events WHERE id = ?').bind(id).first<EventRecord>()
    if (!current || current.updatedAt !== previous) throw new HttpError(409, 'Someone else saved this event after you opened it.', 'stale')
    const update = async () => {
    const result = await env.EVENTS_DB.prepare('UPDATE events SET kind = ?, title = ?, date = ?, startTime = ?, endTime = ?, location = ?, description = ?, updatedAt = ?, locationUrl = ?, room = ?, published = ?, tickets = ?, lessonEndTime = ?, socialStartTime = ?, lastDate = ?, moreDays = ?, styles = ?, city = ? WHERE id = ?19 AND updatedAt = ? AND (?1 = \'special\' OR NOT EXISTS (SELECT 1 FROM rsvps WHERE eventId = ?19))').bind(...values, id, previous).run()
    if (result.meta.changes) return
    throw new EventConflict(input.kind === 'normal' ? 'This night changed after you opened it. Refresh and try again.' : 'The event changed. Refresh before saving.', 'stale')
    }
    const sheetUnchanged = current.kind === input.kind && (input.kind === 'normal' || (current.title === input.title && current.date === input.date))
    if (sheetUnchanged) await update()
    else await changeEventWithSheet(env, current, input.title, update, input.kind)
  }
  const slug = await assignSlug(env.EVENTS_DB, id, input)
  await clearEventsCache(new URL(c.req.url))
  return json({ event: { ...input, id, updatedAt, slug } }, creating ? 201 : 200)
}
app.post('/manage/api/events', saveEvent)
app.put('/manage/api/events/:id', saveEvent)
app.delete('/manage/api/events/:id', async c => {
  const { env } = c, id = c.req.param('id')
  // Money recorded against the event stays on the Balance Sheet under its name.
  if (await env.EVENTS_DB.prepare("SELECT 1 FROM door_charges WHERE eventId = ?1 AND status != 'canceled' UNION SELECT 1 FROM square_payments WHERE eventId = ?1").bind(id).first()) throw new HttpError(409, 'This event has payments, so it can\'t be deleted.')
  const current = await env.EVENTS_DB.prepare('SELECT * FROM events WHERE id = ?').bind(id).first<EventRecord>()
  if (!current) throw new HttpError(404, 'Event not found.')
  const remove = async () => { await env.EVENTS_DB.prepare('DELETE FROM events WHERE id = ?').bind(current.id).run() }
  // Weekly lessons have no RSVPs, so deleting one never waits on the sheet.
  if (current.kind === 'normal') await remove()
  else await changeEventWithSheet(env, current, null, remove)
  await clearEventsCache(new URL(c.req.url))
  return json({ success: true })
})
app.on('ALL', ['/manage/api/rsvp-sheet', '/manage/api/rsvp-sheet/sync', '/manage/api/alert-email', '/manage/api/square', '/manage/api/square/terminal', '/manage/api/square/terminal/charge/:id', '/manage/api/square/reader', '/manage/api/campusgroups', '/manage/api/dance-feeds', '/manage/api/dance-feeds/:id', '/manage/api/outside-events', '/manage/api/outside-events/:id'], notAllowed)

app.get('/events', async c => {
  const { env } = c, url = new URL(c.req.url)
  const assetRequest = new Request(new URL('/events/', url), c.req.raw)
  assetRequest.headers.delete('If-None-Match')
  assetRequest.headers.delete('If-Modified-Since')
  const today = todayInNewYork()
  const [response, loaded] = await Promise.all([env.ASSETS.fetch(assetRequest), Promise.all([cachedEvents(env, url), listOutsideEvents(env.EVENTS_DB, today)]).catch((error: unknown) => { logError('Dance listings failed to load', error); return null })])
  if (!response.ok) return response
  const listings: DanceSnapshot = { events: loaded?.[0] ?? [], outside: loaded?.[1] ?? [], today, unavailable: loaded === null }
  const html = renderToString(createElement(DancesPage, listings))
  const snapshot = JSON.stringify(listings).replaceAll('<', '\\u003c')
  return new HTMLRewriter().on('meta[property="og:image"]', absolute(url)).on('meta[name="twitter:image"]', absolute(url)).on('#root', { element: element => { element.setInnerContent(html, { html: true }) } }).on('#dances-data', { element: element => { element.setInnerContent(snapshot, { html: true }) } }).transform(response)
})
app.get('/sitemap.xml', async c => {
  const url = new URL(c.req.url)
  const paths = ['/', '/events', ...(await cachedEvents(c.env, url)).filter(event => event.slug).map(event => `/events/${event.slug}`)]
  const entries = paths.map(path => `  <url><loc>${new URL(path, url).href}</loc></url>`).join('\n')
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`, { headers: { 'Content-Type': 'application/xml' } })
})
app.get('/events/:slug', c => eventPage(c.req.raw, c.env, new URL(c.req.url), c.req.param('slug')))
app.get('/', async c => {
  const { env } = c, url = new URL(c.req.url)
  const assetRequest = new Request(c.req.raw)
  assetRequest.headers.delete('If-None-Match')
  assetRequest.headers.delete('If-Modified-Since')
  // The homepage still renders when the events can't be read, with a notice where they would be.
  const [response, loaded] = await Promise.all([env.ASSETS.fetch(assetRequest), cachedEvents(env, url).catch((error: unknown) => { logError('Homepage events failed to load', error); return null })])
  if (!response.ok) return response
  const today = todayInNewYork()
  const events = loaded ?? []
  const unavailable = loaded === null
  const snapshot = JSON.stringify({ events, today, unavailable }).replaceAll('<', '\\u003c')
  const html = renderToString(createElement(EventSections, { events, today, unavailable }))
  const nextEvent = renderToString(createElement(NextEvent, { events, today }))
  return new HTMLRewriter().on('#next-event', { element: element => { element.setInnerContent(nextEvent, { html: true }) } }).on('#event-sections', { element: element => { element.setInnerContent(html, { html: true }) } }).on('#schedule-data', { element: element => { element.setInnerContent(snapshot, { html: true }) } }).transform(response)
})

// Everything no route answers: unknown API paths, the manager pages, and the site's files.
async function fallback(c: Context<App>): Promise<Response> {
  const path = c.req.path, env = c.env
  if (path.startsWith('/api/') || path.startsWith('/manage/api/')) throw new HttpError(404, 'Not found.')
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') notAllowed()
  if (path !== '/manage' && !path.startsWith('/manage/')) return env.ASSETS.fetch(c.req.raw)
  const assetRequest = new Request(new URL('/manage/', c.req.url), c.req.raw)
  assetRequest.headers.delete('If-None-Match')
  assetRequest.headers.delete('If-Modified-Since')
  const [response, events] = await Promise.all([env.ASSETS.fetch(assetRequest), listManagedEvents(env)])
  const snapshot = JSON.stringify({ events }).replaceAll('<', '\\u003c')
  return new HTMLRewriter().on('#manage-data', { element: element => { element.setInnerContent(snapshot, { html: true }) } }).transform(response)
}
app.notFound(fallback)

function errorResponse(error: unknown): Response {
  if (error instanceof SheetError && error.cause) logError('RSVP sheet operation failed', error.cause)
  if (error instanceof HttpError) return json({ error: error.message, ...(error.code && { code: error.code }) }, error.status)
  logError('Events request failed', error)
  return json({ error: 'Something went wrong. Please try again.' }, 500)
}
app.onError(errorResponse)

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    let response: Response
    try { response = await app.fetch(request, env, ctx) }
    catch (error) { response = errorResponse(error) }
    response = new Response(response.body, response)
    const pathname = new URL(request.url).pathname
    if (managerPage(pathname)) response.headers.set('X-Robots-Tag', 'noindex, nofollow')
    response.headers.set('X-Content-Type-Options', 'nosniff')
    if (managerPage(pathname) || pathname === '/' || pathname === '/events' || pathname.startsWith('/events/')) {
      response.headers.set('Cache-Control', 'no-store')
      response.headers.delete('ETag')
      response.headers.delete('Last-Modified')
    }
    return response
  },
}
