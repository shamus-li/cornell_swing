import { useState, type FormEvent } from "react"
import { Button } from "../components/ui/button"
import { Input } from "../components/ui/input"
import { StylePicker } from "../events/StylePicker"
import { SiteDialog } from "./components/SiteDialog"

const blank = { title: "", groupName: "", date: "", startTime: "", endTime: "", location: "", city: "Ithaca", price: "", url: "", email: "" }

// Lets anyone ask for a dance to be listed. Requests wait for an organizer in /manage.
export function RequestEvent() {
  const [open, setOpen] = useState(false)
  return <>
    <Button type="button" variant="outline" aria-label="Request an event" onClick={() => setOpen(true)}><span className="request-long">Request an event</span><span className="request-short">Request</span></Button>
    {open && <RequestDialog onClose={() => setOpen(false)} />}
  </>
}

function RequestDialog({ onClose }: { onClose: () => void }) {
  const [fields, setFields] = useState(blank)
  const [styles, setStyles] = useState<string[]>([])
  const [state, setState] = useState<"idle" | "saving" | "done">("idle")
  const [error, setError] = useState("")
  const field = (name: keyof typeof blank) => ({ name, value: fields[name], onChange: (e: { target: { value: string } }) => setFields(current => ({ ...current, [name]: e.target.value })) })
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setState("saving"); setError("")
    try {
      const response = await fetch("/api/event-requests", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...fields, styles }) })
      const data = await response.json() as { error?: string }
      if (response.ok) { setState("done"); return }
      setError(data.error || "Your request could not be sent. Please try again.")
    } catch { setError("Check your connection and try again.") }
    setState("idle")
  }
  return <SiteDialog labelledBy="request-title" closeLabel="Close request" onClose={onClose}>
      <h2 id="request-title">{state === "done" ? "Thanks for the request!" : "Request an event"}</h2>
      {state === "done" ? <>
        <p className="event-muted">An organizer will review it before it appears on this page.</p>
        <Button type="button" autoFocus size="lg" onClick={onClose}>Done</Button>
      </> : <form onSubmit={submit} className="event-form request-form">
        <label>Event<Input required maxLength={160} {...field("title")} /></label>
        <label>Group or host<Input required maxLength={120} {...field("groupName")} /></label>
        <div className="request-styles"><span>Dance styles</span><StylePicker value={styles} onChange={setStyles} /></div>
        <label>Date<Input type="date" required {...field("date")} /></label>
        <div className="request-times">
          <label>Starts<Input type="time" {...field("startTime")} /></label>
          <label>Ends<Input type="time" {...field("endTime")} /></label>
        </div>
        <div className="request-times">
          <label>Place<Input maxLength={300} {...field("location")} /></label>
          <label>City<Input maxLength={80} {...field("city")} /></label>
        </div>
        <label>Price<Input maxLength={100} {...field("price")} /></label>
        <label>Link<Input type="url" maxLength={2000} placeholder="https://" {...field("url")} /></label>
        <label>Your email<Input type="email" required maxLength={254} autoComplete="email" {...field("email")} /></label>
        {error && <p role="alert" className="event-error">{error}</p>}
        <Button type="submit" size="lg" className="mt-1" disabled={state === "saving"}>{state === "saving" ? "Sending…" : "Send request"}</Button>
      </form>}
  </SiteDialog>
}
