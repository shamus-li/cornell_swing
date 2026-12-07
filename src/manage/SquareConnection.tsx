import { useEffect, useState } from "react"
import { Button } from "../components/ui/button"
import { ToggleChoice, ToggleGroupItem } from "../components/ui/toggle-group"
import type { CardReader, SquareFeed } from "../events/finance"
import type { TestCharge } from "../events/terminal"
import { api, errorMessage } from "./api"
import { ConfirmButton } from "./ConfirmButton"

const PAIRING_POLL_MS = 3000
const TEST_POLL_MS = 2000
// How long the Terminal gets to show a test charge before the officer is told to check it.
const PICKUP_MS = 15_000
const ENDED = ["CANCELED", "COMPLETED"]

// What a test charge on the Terminal is doing.
function testNote(status: TestCharge["status"], waited: number): string {
  if (status === "COMPLETED") return "The test charge was paid. Refund it in Square."
  if (status === "CANCELED") return "The Terminal canceled the test charge. No money moved."
  if (status === "CANCEL_REQUESTED") return "Canceling…"
  if (status === "IN_PROGRESS") return "The Terminal is showing a $1 test charge. Press Cancel on the Terminal."
  return waited > PICKUP_MS ? "The Terminal hasn’t shown the test charge. Check that it’s on and online." : "Sending a $1 test charge to the Terminal…"
}
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })

// The club's Square account, which the site reads payments from, and the door's Square Terminal.
export function SquareConnection() {
  const [data, setData] = useState<SquareFeed | null>(null)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState("")
  const [test, setTest] = useState<{ id: string; sentAt: number; status: TestCharge["status"] } | null>(null)
  const pairing = typeof data?.terminal === "object" && data.terminal !== null

  useEffect(() => {
    const controller = new AbortController()
    void api<SquareFeed>("/square", { signal: controller.signal }, "Square could not be loaded.").then(setData).catch((err: unknown) => {
      if (!controller.signal.aborted) setError(errorMessage(err))
    })
    return () => controller.abort()
  }, [])

  // The Terminal pairs when the officer enters the code on it, which the site finds out by asking Square.
  useEffect(() => {
    if (!pairing) return
    const interval = window.setInterval(() => void api<SquareFeed>("/square").then(setData).catch((err: unknown) => setError(errorMessage(err))), PAIRING_POLL_MS)
    return () => window.clearInterval(interval)
  }, [pairing])

  // Follows the test charge until the Terminal cancels it or someone pays it.
  useEffect(() => {
    if (!test || ENDED.includes(test.status)) return
    const interval = window.setInterval(() => void api<TestCharge>(`/square/terminal/test/${test.id}`).then(({ status }) => setTest({ ...test, status })).catch((err: unknown) => setError(errorMessage(err))), TEST_POLL_MS)
    return () => window.clearInterval(interval)
  }, [test])

  async function sendTest() {
    setBusy(true); setError(""); setTest(null)
    try { setTest({ id: (await api<{ id: string }>("/square/terminal/test", { method: "POST" })).id, sentAt: Date.now(), status: "PENDING" }) }
    catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  async function cancelTest() {
    if (!test) return
    setError("")
    try { setTest({ ...test, ...await api<TestCharge>(`/square/terminal/test/${test.id}`, { method: "DELETE" }) }) }
    catch (err) { setError(errorMessage(err)) }
  }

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
  const summary = terminal === "paired" ? (data!.reader === "terminal" ? "Takes card payments at the door" : "Paired · card payments go to the iPhone")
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
                  <div className="editor-row"><span id="square-reader">Payments</span>
                    <div><ToggleChoice variant="segmented" aria-labelledby="square-reader" value={data.reader} disabled={busy} onValueChange={reader => void change("/square/reader", { method: "PUT", body: JSON.stringify({ reader: reader as CardReader }) })}>
                      <ToggleGroupItem value="terminal">Square Terminal</ToggleGroupItem>
                      <ToggleGroupItem value="phone">iPhone</ToggleGroupItem>
                    </ToggleChoice></div>
                  </div>
                  {data.reader === "terminal" && <p className="event-note">If the Terminal can’t be reached, card payments go to the iPhone.</p>}
                  {test && <p className={test.status === "COMPLETED" ? "event-error" : "event-note"} role="status">{testNote(test.status, Date.now() - test.sentAt)}</p>}
                </>}
              </div>
              <div className="normal-event-actions">
                {terminal === null && <Button disabled={busy} onClick={() => void change("/square/terminal", { method: "POST" })}>{busy ? "Getting a code…" : "Pair Terminal"}</Button>}
                {terminal === "paired" && (test && !ENDED.includes(test.status)
                  ? <Button variant="outline" disabled={test.status === "CANCEL_REQUESTED"} onClick={() => void cancelTest()}>Cancel test charge</Button>
                  : <Button variant="outline" disabled={busy} onClick={() => void sendTest()}>Send test charge</Button>)}
                {terminal && terminal !== "paired"
                  ? <Button variant="outline" disabled={busy} onClick={() => void change("/square/terminal", { method: "DELETE" })}>Cancel pairing</Button>
                  : <Button variant="ghost" onClick={() => setOpen(false)}>Done</Button>}
                {terminal === "paired" && <span className="ml-auto"><ConfirmButton confirmLabel="Confirm unpair" busyLabel="Unpairing…" onConfirm={() => change("/square/terminal", { method: "DELETE" })}>Unpair Terminal</ConfirmButton></span>}
              </div>
            </div>}
      </div>
    </>}
  </section>
}
