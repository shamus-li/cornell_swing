// Checks the deployed site without changing anything. `npm run live` reports its health and `npm run live -- door` lists the
// latest door sales. It uses your own `wrangler` and `gh` sign-ins, and shows no names or emails.
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = async (command, ...args) => (await promisify(execFile)(command, args)).stdout
const site = "https://swingsyndicate.club"
const signIn = "https://swing-syndicate-cornell.cloudflareaccess.com/"
const time = (iso) => iso ? new Date(iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`).toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" }) : "never"

// Only the fixed SELECTs below are ever sent to the live database.
async function query(...statements) {
  const output = await run("npx", "wrangler", "d1", "execute", "swing-events", "--remote", "--json", "--config", "wrangler.jsonc", "--command", statements.join("; "))
  return JSON.parse(output).map(({ results }) => results)
}

let problems = 0
function report(ok, text) {
  if (!ok) problems++
  console.log(`${ok ? "  ok  " : " FAIL "} ${text}`)
}

async function checkPages() {
  const open = ["/", "/events", "/sitemap.xml", "/api/events"].map(async (path) => {
    const start = performance.now()
    const response = await fetch(site + path, { redirect: "manual" })
    await response.arrayBuffer()
    return [response.status === 200, `${path} answered ${response.status} in ${Math.round(performance.now() - start)} ms`]
  })
  const guarded = ["/manage/", "/manage/api/events", "/redirects/", "/redirects/api", "/check-in/", "/check-in/api/events", "/check-in/door/"].map(async (path) => {
    const response = await fetch(site + path, { redirect: "manual" })
    const ok = response.status === 302 && response.headers.get("location").startsWith(signIn)
    return [ok, ok ? `${path} asks for sign-in` : `${path} answered ${response.status} without asking for sign-in`]
  })
  return Promise.all([...open, ...guarded])
}

async function checkDeploy() {
  const [runs, main] = await Promise.all([
    run("gh", "run", "list", "--workflow", "deploy.yml", "--branch", "main", "--limit", "20", "--json", "headSha,displayTitle,status,conclusion,updatedAt").then(JSON.parse),
    run("git", "ls-remote", "origin", "refs/heads/main").then((line) => line.slice(0, 40)),
  ])
  const live = runs.find((item) => item.conclusion === "success")
  const [latest] = runs
  return [
    [latest.status !== "completed" || latest.conclusion === "success", `Latest deploy: ${latest.status === "completed" ? latest.conclusion : latest.status}`],
    [live.headSha === main || latest.status !== "completed", `Live commit: ${live.headSha.slice(0, 7)} ${live.displayTitle} (${time(live.updatedAt)})${live.headSha === main ? "" : ", behind main"}`],
  ]
}

async function checkData() {
  const [[square], feeds, [sheet], [door], [unfiled]] = await query(
    "SELECT reader, deviceId IS NOT NULL AS paired, battery, charging, seenAt, syncedAt, expiresAt FROM square_connection",
    "SELECT name, checkedAt, feedError FROM dance_groups WHERE feedUrl != ''",
    "SELECT error FROM rsvp_sheet_connection",
    "SELECT COUNT(*) FILTER (WHERE status = 'pending') AS waiting, COUNT(*) FILTER (WHERE status = 'card' AND paymentId IS NULL AND datetime(settledAt) < datetime('now', '-1 hour')) AS unmatched FROM door_charges",
    // The morning run files each day's payments.
    "SELECT COUNT(*) AS n FROM square_payments WHERE synced = 0 AND datetime(paidAt) < datetime('now', '-36 hours')",
  )
  const daysAgo = (iso) => (Date.now() - Date.parse(iso)) / 86_400_000
  const failing = feeds.filter((feed) => feed.feedError || !feed.checkedAt || daysAgo(feed.checkedAt) > 1.5)
  return [
    square
      ? [daysAgo(square.syncedAt) < 1.5 && Date.parse(square.expiresAt) > Date.now(), `Square last asked for payments ${time(square.syncedAt)}`]
      : [false, "Square is not connected"],
    ...(square?.paired ? [[true, `Terminal last seen ${time(square.seenAt)} at ${square.battery}% battery. Cards go to the ${square.reader}`]] : []),
    [true, `${door.waiting} card ${door.waiting === 1 ? "charge" : "charges"} waiting at the door`],
    [door.unmatched === 0, `${door.unmatched} card sales over an hour old with no matching Square payment`],
    [unfiled.n === 0, `${unfiled.n} payments over a day and a half old and not in the Balance Sheet`],
    [!sheet?.error, sheet ? `RSVP sheet: ${sheet.error ?? "no errors"}` : "RSVP sheet is not connected"],
    ...(failing.length ? failing.map((feed) => [false, `Calendar ${feed.name}: ${feed.feedError ?? `last read ${time(feed.checkedAt)}`}`]) : [[true, `All ${feeds.length} calendars read`]]),
  ]
}

async function status() {
  const checks = { Pages: checkPages(), Deploy: checkDeploy(), Data: checkData() }
  // One failing check still leaves the others to read.
  const settled = await Promise.allSettled(Object.values(checks))
  Object.keys(checks).forEach((name, index) => {
    const { value, reason } = settled[index]
    console.log(`\n${name}`)
    if (reason) report(false, `Could not check: ${(reason.stderr || reason.stdout || reason.message).trim()}`)
    else for (const [ok, text] of value) report(ok, text)
  })
  console.log(problems ? `\n${problems} failed.` : "\nEverything passed.")
  process.exitCode = problems ? 1 : 0
}

async function door() {
  const [charges] = await query("SELECT substr(c.id, 1, 8) AS charge, e.title AS event, c.ticketName AS ticket, c.amount, c.status, c.reader, c.createdAt, c.settledAt, c.paymentId IS NOT NULL AS inSquare FROM door_charges c LEFT JOIN events e ON e.id = c.eventId ORDER BY c.createdAt DESC LIMIT 30")
  console.table(charges.map(({ createdAt, settledAt, amount, inSquare, reader, ...charge }) => ({
    started: time(createdAt),
    ...charge,
    amount: `$${amount / 100}`,
    reader: charge.status === "card" ? reader : "",
    "seconds to settle": settledAt ? Math.round((Date.parse(settledAt) - Date.parse(createdAt)) / 1000) : "",
    "in Square": charge.status === "card" ? (inSquare ? "yes" : "no") : "",
  })))
}

const commands = { status, door }
const command = commands[process.argv[2] ?? "status"]
if (!command) {
  console.error(`Choose one of: ${Object.keys(commands).join(", ")}`)
  process.exitCode = 1
} else await command()
