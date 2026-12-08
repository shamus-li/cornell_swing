import { useState, type FormEvent } from "react"
import { Button } from "../components/ui/button"
import { Input } from "../components/ui/input"
import { api, errorMessage, useApi } from "./api"

type Status = { email: string; verified: boolean }

export function AlertEmail() {
  const { data: status, setData: setStatus, error, setError } = useApi<Status>("/alert-email", "The alert email could not be loaded.")
  // The address being typed, or null to show the saved one.
  const [typed, setTyped] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const email = typed ?? status?.email ?? ""

  async function save(e: FormEvent) {
    e.preventDefault()
    setBusy(true); setError("")
    try {
      const saved = await api<Status>("/alert-email", { method: "PUT", body: JSON.stringify({ email }) }, "The alert email could not be saved. Please try again.")
      setStatus(saved); setTyped(null)
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  return <section className="sheet-connection" aria-labelledby="alert-email-title">
    <h2 id="alert-email-title">Alert email</h2>
    {error && <p role="alert" className="event-error">{error}</p>}
    {!status && !error && <p role="status" className="event-muted">Loading alert email…</p>}
    {status && <form className="sheet-connection-form" onSubmit={save}>
      <label><Input type="email" required aria-labelledby="alert-email-title" value={email} onChange={e => setTyped(e.target.value)} disabled={busy} /></label>
      <Button type="submit" variant="outline" disabled={busy || email.trim().toLowerCase() === status.email}>{busy ? "Saving…" : "Save"}</Button>
      <p className="event-note">{status.verified ? `${status.email} is verified.` : `${status.email} is pending. Click the link in the confirmation email from Cloudflare.`}</p>
    </form>}
  </section>
}
