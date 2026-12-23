import { env } from 'cloudflare:workers'
import { beforeAll, expect, it } from 'vitest'
import { resetEventsDb } from '../../check-in/test/events-db'
import { assignSlug } from './slugs'
import worker from './worker'

const origin = 'https://swingsyndicate.club'
const template = '<title>Site</title><meta name="description" content=""><meta property="og:title" content=""><meta property="og:url" content=""><meta property="og:image" content="/assets/hero.webp"><div id="root"></div><script id="event-data" type="application/json">null</script>'
const assets = { ...env.ASSETS, fetch: async () => new Response(template, { headers: { 'Content-Type': 'text/html' } }) }
const visit = (slug: string) => worker.fetch(new Request(`${origin}/events/${slug}`, { redirect: 'manual' }), { ...env, ASSETS: assets })
const add = async (id: string, kind: string, title: string, date: string, published = 1) => {
  await env.EVENTS_DB.prepare("INSERT INTO events (id, kind, title, date, startTime, endTime, location, published, updatedAt) VALUES (?, ?, ?, ?, '18:15', '22:00', 'Willard Straight Hall', ?, '')").bind(id, kind, title, date, published).run()
  return assignSlug(env.EVENTS_DB, id, { kind: kind as 'normal' | 'special', title, date })
}

beforeAll(async () => {
  await resetEventsDb()
})

it('names events from their titles without clashing', async () => {
  expect(await add('a', 'special', 'The Lindy Haunt 👻', '2099-10-17')).toBe('the-lindy-haunt')
  expect(await add('b', 'special', 'The Lindy Haunt', '2100-10-16')).toBe('the-lindy-haunt-2100')
  expect(await add('c', 'normal', 'Monday Night Swing', '2099-11-09')).toBe('monday-night-swing-nov-9')
})

it('serves a page with link preview tags, and keeps old links working after a rename', async () => {
  await add('d', 'special', 'Sweater Weather Swing', '2099-11-13')
  const page = await (await visit('sweater-weather-swing')).text()
  expect(page).toContain('<title>Sweater Weather Swing · Swing Syndicate at Cornell</title>')
  expect(page).toContain('property="og:title" content="Sweater Weather Swing"')
  expect(page).toContain(`property="og:url" content="${origin}/events/sweater-weather-swing"`)
  expect(page).toContain(`property="og:image" content="${origin}/assets/hero.webp"`)
  expect(page).toContain('name="description" content="Friday, November 13 · 6:15–10:00 PM · Willard Straight Hall"')

  await env.EVENTS_DB.prepare("UPDATE events SET title = 'Winter Warmer' WHERE id = 'd'").run()
  expect(await assignSlug(env.EVENTS_DB, 'd', { kind: 'special', title: 'Winter Warmer', date: '2099-11-13' })).toBe('winter-warmer')
  const moved = await visit('sweater-weather-swing')
  expect(moved.status).toBe(301)
  expect(moved.headers.get('location')).toBe(`${origin}/events/winter-warmer`)
  // Demo mode is on the query, so losing it would open the real page.
  expect((await visit('no-such-event?demo=')).headers.get('location')).toBe(`${origin}/events?demo=`)
})

it('sends unknown and unpublished events to the events list', async () => {
  await add('e', 'special', 'Secret Draft', '2099-12-01', 0)
  for (const slug of ['secret-draft', 'no-such-event']) expect((await visit(slug)).headers.get('location')).toBe(`${origin}/events`)
})

it('lists the public pages and published events in the sitemap', async () => {
  await add('s', 'special', 'Sitemap Social', '2099-12-02')
  await add('u', 'special', 'Sitemap Draft', '2099-12-03', 0)
  await caches.open('events-2').then(cache => cache.delete(`${origin}/api/events`))
  const response = await worker.fetch(new Request(`${origin}/sitemap.xml`), env)
  expect(response.headers.get('content-type')).toBe('application/xml')
  const sitemap = await response.text()
  for (const path of ['/', '/events', '/events/sitemap-social']) expect(sitemap).toContain(`<loc>${origin}${path}</loc>`)
  expect(sitemap).not.toContain('sitemap-draft')
})

it('picks another slug when a concurrent save takes the free one first', async () => {
  await env.EVENTS_DB.prepare("INSERT INTO events (id, kind, title, date, startTime, endTime, location, published, updatedAt) VALUES ('g', 'special', 'Snowball', '2099-12-05', '18:15', '22:00', 'Willard Straight Hall', 1, '')").run()
  let raced = false
  // Another event claims the slug between this save's check and its insert.
  const db = { batch: env.EVENTS_DB.batch.bind(env.EVENTS_DB), prepare: (sql: string) => {
    const statement = env.EVENTS_DB.prepare(sql)
    if (raced || !sql.startsWith('SELECT eventId FROM event_slugs')) return statement
    return { bind: (slug: string) => ({ first: async () => {
      raced = true
      await env.EVENTS_DB.prepare("INSERT INTO event_slugs (slug, eventId) VALUES (?, 'a')").bind(slug).run()
      return null
    } }) }
  } } as unknown as D1Database
  const slug = await assignSlug(db, 'g', { kind: 'special', title: 'Snowball', date: '2099-12-05' })
  expect(slug).toBe('snowball-2099')
  expect(await env.EVENTS_DB.prepare("SELECT slug FROM events WHERE id = 'g'").first('slug')).toBe('snowball-2099')
})
