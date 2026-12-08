import { useEffect, useRef, useState } from "react"
import { Button } from "../components/ui/button"
import { Input } from "../components/ui/input"
import { ToggleChoice, ToggleGroupItem } from "../components/ui/toggle-group"
import type { CardReader, SquareFeed } from "../events/finance"
import type { ManualCharge, TerminalHealth } from "../events/terminal"
import { api, ApiError, errorMessage, useApi } from "./api"
import { formatDollars } from "../lib/money"
import { ConfirmButton } from "./ConfirmButton"
import { PriceInput } from "./PriceInput"

const PAIRING_POLL_MS = 3000
const CHARGE_POLL_MS = 2000
const HEALTH_POLL_MS = 5000
// How long the Terminal gets to show a charge before the officer is told to check it.
const PICKUP_MS = 15_000
const ENDED = ["CANCELED", "COMPLETED"]


type Charge = { id: string; amount: string; sentAt: number; status: ManualCharge["status"] }

// What a charge on the Terminal is doing.
function chargeNote({ amount, sentAt, status }: Charge): string {
  if (status === "COMPLETED") return `Paid ${amount}.`
  if (status === "CANCELED") return `The ${amount} charge was canceled. No money moved.`
  if (status === "CANCEL_REQUESTED") return "Canceling…"
  if (status === "IN_PROGRESS") return `Waiting for payment of ${amount} on the Terminal.`
  return Date.now() - sentAt > PICKUP_MS ? "The Terminal hasn’t shown the charge. Check that it’s on and online." : `Sending ${amount} to the Terminal…`
}
// Whether the Terminal answered the site's last ping, in short for the row and in full in the open panel.
function healthNote(health: TerminalHealth, full = false): string {
  if (health.state === "ready") return ["Ready", health.battery !== null && `Battery ${health.battery}%`, health.charging && "Charging"].filter(Boolean).join(" · ")
  if (health.state === "checking") return "Checking…"
  if (health.state === "unknown") return full ? "Square couldn’t be reached to check the Terminal." : "Couldn’t check"
  return full ? "Not responding. Check that it’s on and online." : "Not responding"
}
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })

// The club's Square account, which the site reads payments from, and the door's Square Terminal.
export function SquareConnection() {
  const { data, setData, error, setError } = useApi<SquareFeed>("/square", "Square could not be loaded.")
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const [amount, setAmount] = useState("")
  const [item, setItem] = useState("")
  const [charge, setCharge] = useState<Charge | null>(null)
  // One key per charge, kept until Square takes it, so sending again after a lost response doesn't queue a second
  // checkout. Square refuses a key reused for a different amount or item, so those get a new one.
  const attempt = useRef<{ key: string; body: string } | null>(null)
  const [health, setHealth] = useState<TerminalHealth | null>(null)
  const pairing = typeof data?.terminal === "object" && data.terminal !== null

  // The Terminal pairs when the officer enters the code on it, which the site finds out by asking Square.
  useEffect(() => {
    if (!pairing) return
    const interval = window.setInterval(() => void api<SquareFeed>("/square").then(setData).catch((err: unknown) => setError(errorMessage(err))), PAIRING_POLL_MS)
    return () => window.clearInterval(interval)
  }, [pairing])

  // Pings the Terminal while it's paired and Settings is open.
  const paired = data?.terminal === "paired"
  useEffect(() => {
    if (!paired) return setHealth(null)
    const check = () => void api<TerminalHealth | null>("/square/terminal/health").then(setHealth).catch(console.error)
    check()
    const interval = window.setInterval(check, HEALTH_POLL_MS)
    return () => window.clearInterval(interval)
  }, [paired])

  // Follows the charge until the Terminal cancels it or someone pays it.
  useEffect(() => {
    if (!charge || ENDED.includes(charge.status)) return
    const interval = window.setInterval(() => void api<ManualCharge>(`/square/terminal/charge/${charge.id}`).then(({ status }) => {
      setCharge({ ...charge, status })
      if (status === "COMPLETED") { setAmount(""); setItem("") }
    }).catch((err: unknown) => setError(errorMessage(err))), CHARGE_POLL_MS)
    return () => window.clearInterval(interval)
  }, [charge])

  async function sendCharge(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true); setError(""); setCharge(null)
    const body = JSON.stringify({ amount, item })
    if (attempt.current?.body !== body) attempt.current = { key: crypto.randomUUID(), body }
    try {
      const { id } = await api<{ id: string }>("/square/terminal/charge", { method: "POST", body: JSON.stringify({ amount, item, key: attempt.current.key }) })
      attempt.current = null
      setCharge({ id, amount: formatDollars(Number(amount)), sentAt: Date.now(), status: "PENDING" })
    }
    catch (err) {
      // The next try is a new sale.
      if (err instanceof ApiError && err.code === "ended") attempt.current = null
      setError(errorMessage(err))
    }
    finally { setBusy(false) }
  }

  async function cancelCharge() {
    if (!charge) return
    setError("")
    try { setCharge({ ...charge, ...await api<ManualCharge>(`/square/terminal/charge/${charge.id}`, { method: "DELETE" }) }) }
    catch (err) { setError(errorMessage(err)) }
  }
  const charging = !!charge && !ENDED.includes(charge.status)

  async function change(path: string, init: RequestInit) {
    setBusy(true); setError("")
    try { setData(await api<SquareFeed>(path, init)) }
    catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  async function disconnect() {
    setError("")
    try {
      await api("/square", { method: "DELETE" })
      setData({ square: null, reader: "phone", terminal: null })
    } catch (err) { setError(errorMessage(err)) }
  }

  const terminal = data?.terminal
  const summary = terminal === "paired" ? (data!.reader === "phone" ? "Paired · card payments go to the iPhone" : health ? healthNote(health) : "Paired")
    : terminal ? "Waiting for the code on the Terminal" : "Not paired"

  return <section className="sheet-connection" aria-labelledby="square-title">
    <h2 id="square-title">Square</h2>
    {error && <p role="alert" className="event-error">{error}</p>}
    {!data && !error && <p role="status" className="event-muted">Loading Square…</p>}
    {data && !data.square && <>
      <p className="event-note">Not connected</p>
      <div className="finance-actions"><Button asChild><a href="/manage/square/connect">Connect Square</a></Button></div>
    </>}
    {data?.square && <>
      <p className="event-note">Connected to {data.square}</p>
      <div className="finance-actions"><ConfirmButton confirmLabel="Confirm disconnect" busyLabel="Disconnecting…" onConfirm={disconnect}>Disconnect</ConfirmButton></div>
      <div className="manage-list">
        {!open
          ? <Button variant="ghost" className="event-row-button" onClick={() => setOpen(true)}>
              <span className="event-row-text"><strong>Square Terminal</strong><span className="event-muted">{summary}</span></span>
            </Button>
          : <div className="normal-event-edit" role="group" aria-label="Square Terminal">
              <div className="normal-event-fields">
                <strong>Square Terminal</strong>
                {terminal === null && <p className="event-note">Sign out on the Terminal first, then pair it here.</p>}
                {terminal && terminal !== "paired" && <div role="status"><p className="event-note">On the Terminal’s sign-in screen, choose Device Code and enter this code by {time(terminal.pairBy)}.</p><p className="event-stat">{terminal.code}</p></div>}
                {terminal === "paired" && <>
                  {health && <p className={health.state === "not responding" ? "event-error" : "event-note"} role="status">{healthNote(health, true)}</p>}
                  <div className="editor-row"><span id="square-reader">Payments</span>
                    <div><ToggleChoice variant="segmented" aria-labelledby="square-reader" value={data.reader} disabled={busy} onValueChange={reader => void change("/square/reader", { method: "PUT", body: JSON.stringify({ reader: reader as CardReader }) })}>
                      <ToggleGroupItem value="terminal">Square Terminal</ToggleGroupItem>
                      <ToggleGroupItem value="phone">iPhone</ToggleGroupItem>
                    </ToggleChoice></div>
                  </div>
                  {data.reader === "terminal" && <p className="event-note">If the Terminal can’t be reached, card payments go to the iPhone.</p>}
                  <form id="terminal-charge" className="contents" onSubmit={event => void sendCharge(event)}>
                    <div className="editor-row"><span>Amount</span><PriceInput label="Amount" placeholder="0" disabled={busy || charging} value={amount} onChange={setAmount} /></div>
                    <label className="editor-row"><span>Item</span><Input maxLength={100} placeholder="Optional" disabled={busy || charging} value={item} onChange={e => setItem(e.target.value)} /></label>
                  </form>
                </>}
              </div>
              <div className="normal-event-actions">
                {terminal === null && <Button disabled={busy} onClick={() => void change("/square/terminal", { method: "POST" })}>{busy ? "Getting a code…" : "Pair Terminal"}</Button>}
                {terminal === "paired" && (charging
                  ? <Button variant="outline" disabled={charge.status === "CANCEL_REQUESTED"} onClick={() => void cancelCharge()}>Cancel charge</Button>
                  : <Button type="submit" form="terminal-charge" disabled={busy || !Number(amount)}>{busy ? "Sending…" : Number(amount) ? `Charge ${formatDollars(Number(amount))}` : "Charge"}</Button>)}
                {terminal && terminal !== "paired"
                  ? <Button variant="outline" disabled={busy} onClick={() => void change("/square/terminal", { method: "DELETE" })}>Cancel pairing</Button>
                  : <Button variant="ghost" onClick={() => setOpen(false)}>Done</Button>}
                {terminal === "paired" && <span className="ml-auto"><ConfirmButton confirmLabel="Confirm unpair" busyLabel="Unpairing…" onConfirm={() => change("/square/terminal", { method: "DELETE" })}>Unpair Terminal</ConfirmButton></span>}
              </div>
              {/* Below the buttons, so they stay put when it appears. */}
              {charge && <p className="event-note mt-3" role="status">{chargeNote(charge)}</p>}
            </div>}
      </div>
    </>}
  </section>
}
