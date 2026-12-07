import { useEffect, useRef, useState } from "react"

import { Button } from "@shared/components/ui/button"
import { eventQuery, isConnectionError, REQUEST_TIMEOUT_MS, type Attendee, type DoorTicket, type NextSteps } from "@/lib/checkin"
import { largeButtonClass } from "@shared/lib/sizes"
import { TimedButton } from "@/TimedButton"

export const formatAmount = (cents: number) => cents ? `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}` : "Free"
const POLL_MS = 2000

type SettleMethod = "cash" | "free" | "waived"
// Where a card charge stands. On the Terminal, ahead counts the people paying before them, including whoever the
// Terminal is showing. unreachable marks a charge sent to the iPhone because the Terminal didn't answer.
type Card = { reader: "phone"; unreachable?: boolean } | { reader: "terminal"; ahead: number; onReader: boolean; canceling: boolean }

async function post(path: string, eventId: string | null, body: unknown): Promise<Response> {
  return fetch(`/check-in/api/door/${path}${eventQuery(eventId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
}

const failure = (error: unknown) =>
  isConnectionError(error) ? "Couldn't reach the server. Check the Wi-Fi connection and try again." : "That didn't go through. Please try again."

// Shown when an event has tickets to buy. The check-in is recorded once the ticket is paid for.
export function Payment({ attendee, eventId, event, tickets, onPaid, onLeave }: { attendee: Attendee; eventId: string | null; event: string; tickets: DoorTicket[]; onPaid: (next: NextSteps | null) => void; onLeave: () => void }) {
  // With one ticket type there is nothing to pick.
  const [ticket, setTicket] = useState<DoorTicket | null>(tickets.length === 1 ? tickets[0] : null)
  const [method, setMethod] = useState<"card" | "cash" | null>(null)
  const [chargeId, setChargeId] = useState<string | null>(null)
  const [card, setCard] = useState<Card | null>(null)
  // The attendee chose to pay another way, so the Terminal letting the charge go isn't news to them.
  const leaving = useRef(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  // The Terminal let the charge go without a payment: the buyer canceled or it waited too long for a card.
  const [failed, setFailed] = useState(false)
  // Sent with cash, free and volunteer check-ins, so retrying after a lost response can't record them twice.
  const settleId = useRef(crypto.randomUUID())

  // Pings the Terminal while they choose, so the site knows whether it answers by the time they choose card.
  useEffect(() => {
    if (ticket && !method) void post("terminal", eventId, {}).catch(console.error)
  }, [ticket, method, eventId])

  useEffect(() => {
    if (!chargeId) return
    const interval = window.setInterval(async () => {
      try {
        const response = await fetch(`/check-in/api/door/charges/${chargeId}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
        const payload = (await response.json()) as { status?: string; next?: NextSteps; reader?: "phone" | "terminal"; ahead?: number; onReader?: boolean }
        if (payload.status === "paid") onPaid(payload.next ?? null)
        else if (payload.status === "canceled") {
          // The volunteer canceled them on the phone.
          if (payload.reader !== "terminal" && !leaving.current) return onLeave()
          // They chose to pay another way, or the Terminal was canceled or waited too long for a card.
          setChargeId(null)
          setCard(null)
          setMethod(null)
          if (!leaving.current) setFailed(true)
        } else if (payload.reader === "phone") setCard((current) => ({ reader: "phone", unreachable: current?.reader === "terminal" || (current?.reader === "phone" && current.unreachable) }))
        else if (payload.reader === "terminal") setCard({ reader: "terminal", ahead: payload.ahead ?? 0, onReader: !!payload.onReader, canceling: payload.status === "canceling" })
      } catch (error) {
        console.error(error)
      }
    }, POLL_MS)
    return () => window.clearInterval(interval)
  }, [chargeId, onPaid, onLeave])

  async function payOnPhone(chosen: DoorTicket) {
    setBusy(true)
    setMessage("")
    setFailed(false)
    try {
      const response = await post("charges", eventId, { ...attendee, ticketId: chosen.id })
      if (response.status === 409) return onPaid(((await response.json()) as { next?: NextSteps }).next ?? null)
      if (!response.ok) throw new Error(`Charge failed with ${response.status}`)
      const charge = (await response.json()) as { id: string; reader: "phone" | "terminal"; unreachable?: boolean }
      leaving.current = false
      setCard(charge.reader === "phone" ? { reader: "phone", unreachable: charge.unreachable } : { reader: "terminal", ahead: 0, onReader: false, canceling: false })
      setChargeId(charge.id)
      setMethod("card")
    } catch (error) {
      console.error(error)
      setMessage(failure(error))
    }
    setBusy(false)
  }

  // Takes them off the iPhone's list so they can pay another way. The Terminal has to let the charge go first, so the
  // laptop keeps asking until it has.
  async function backFromCard() {
    const id = chargeId
    if (card?.reader === "terminal") {
      leaving.current = true
      setCard({ ...card, canceling: true })
    } else {
      setChargeId(null)
      setMethod(null)
    }
    if (id) await fetch(`/check-in/api/door/charges/${id}`, { method: "DELETE" }).catch(console.error)
  }

  async function settle(settleMethod: SettleMethod, ticketId?: string) {
    setBusy(true)
    setMessage("")
    try {
      const response = await post("settle", eventId, { ...attendee, id: settleId.current, method: settleMethod, ticketId })
      if (!response.ok && response.status !== 409) throw new Error(`Settle failed with ${response.status}`)
      return onPaid(((await response.json()) as { next?: NextSteps }).next ?? null)
    } catch (error) {
      console.error(error)
      setMessage(failure(error))
    }
    setBusy(false)
  }

  function choose(chosen: DoorTicket) {
    settleId.current = crypto.randomUUID()
    if (chosen.amount) setTicket(chosen)
    else void settle("free", chosen.id)
  }

  const main = "mx-auto flex min-h-svh w-full max-w-[620px] flex-col justify-center gap-6 px-5 py-12"
  const heading = "text-[length:var(--title-font-size)] leading-tight font-bold"
  const alert = message && <p className="text-destructive text-base" role="alert">{message}</p>
  const volunteer = <Button variant="ghost" className={largeButtonClass} disabled={busy} onClick={() => void settle("waived")}>I'm volunteering</Button>

  if (!ticket) {
    return (
      <main className={main}>
        <div><p className="text-base text-muted-foreground">{event}</p><h1 className={heading}>Choose your ticket</h1></div>
        <div className="flex flex-col gap-3">
          {tickets.map((option) => (
            <button key={option.id} type="button" disabled={busy} className="flex min-h-16 items-center justify-between gap-4 rounded-lg border bg-background px-4 py-3 text-left text-lg transition-colors hover:bg-muted disabled:opacity-50" onClick={() => choose(option)}>
              <span className="min-w-0"><span className="block font-medium">{option.name}</span>{option.days > 1 && <span className="block text-sm text-muted-foreground">{option.days} days</span>}</span>
              <span className="font-semibold tabular-nums">{formatAmount(option.amount)}</span>
            </button>
          ))}
          {volunteer}
        </div>
        {alert}
      </main>
    )
  }

  const price = formatAmount(ticket.amount)

  if (method === "card" && card?.reader === "terminal") {
    return (
      <main className={main}>
        <div>
          <h1 className={heading} role="status">
            {card.canceling ? "Canceling…"
              : card.onReader ? "Waiting for payment"
              : card.ahead ? "Waiting for reader"
              : "Connecting to reader…"}
          </h1>
          {/* Keeps its line when empty so the button doesn't move. */}
          <p className="mt-2 text-lg text-muted-foreground">{!card.canceling && !card.onReader && card.ahead > 0 ? `${card.ahead === 1 ? "1 person" : `${card.ahead} people`} ahead` : "\u00a0"}</p>
        </div>
        <Button variant="outline" className={largeButtonClass} disabled={card.canceling} onClick={() => void backFromCard()}>Pay another way</Button>
      </main>
    )
  }

  if (method === "card") {
    return (
      <main className={main}>
        <div>
          <h1 className={heading}>Almost there, {attendee.name.split(/\s+/)[0]}!</h1>
          <p className="mt-2 text-lg text-muted-foreground">{card?.reader === "phone" && card.unreachable ? "The card reader isn’t responding. " : ""}Please complete payment on the phone.</p>
        </div>
        <div className="flex flex-col gap-3">
          <Button variant="outline" className={largeButtonClass} onClick={() => void backFromCard()}>Pay another way</Button>
          <TimedButton onClick={onLeave}>Check in another person</TimedButton>
        </div>
      </main>
    )
  }

  if (method === "cash") {
    return (
      <main className={main}>
        <div>
          <p className="text-base text-muted-foreground">{price}</p>
          <h1 className={heading}>Pay with cash</h1>
        </div>
        <div className="flex flex-col gap-3">
          <Button className={largeButtonClass} disabled={busy} onClick={() => void settle("cash", ticket.id)}>I've paid</Button>
          <Button variant="outline" className={largeButtonClass} disabled={busy} onClick={() => setMethod(null)}>Back</Button>
        </div>
        {alert}
      </main>
    )
  }

  if (failed) {
    return (
      <main className={main}>
        <div role="alert">
          <p className="text-base text-muted-foreground">{price}</p>
          <h1 className={heading}>Payment not completed</h1>
        </div>
        <div className="flex flex-col gap-3">
          <Button className={largeButtonClass} disabled={busy} onClick={() => void payOnPhone(ticket)}>Try again</Button>
          <Button variant="outline" className={largeButtonClass} disabled={busy} onClick={() => setFailed(false)}>Pay another way</Button>
        </div>
        {alert}
      </main>
    )
  }

  return (
    <main className={main}>
      <div><p className="text-base text-muted-foreground">{price}</p><h1 className={heading}>Choose a payment method</h1></div>
      <div className="flex flex-col gap-3">
        <Button className={largeButtonClass} disabled={busy} onClick={() => void payOnPhone(ticket)}>Card or phone</Button>
        <Button variant="outline" className={largeButtonClass} disabled={busy} onClick={() => setMethod("cash")}>Cash</Button>
        {tickets.length > 1
          ? <Button variant="ghost" className={largeButtonClass} disabled={busy} onClick={() => { settleId.current = crypto.randomUUID(); setTicket(null) }}>Choose a different ticket</Button>
          : volunteer}
      </div>
      {alert}
    </main>
  )
}
