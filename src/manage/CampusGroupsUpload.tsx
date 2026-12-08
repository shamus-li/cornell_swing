import { useState, type ChangeEvent } from "react"
import { api, errorMessage, useApi } from "./api"
import { parseCsv } from "./csv"
import { Button } from "../components/ui/button"
import type { CampusGroupsSummary } from "../events/campusgroups"

const uploadedDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/New_York" })
const columns = ["Email", "Member Type", "User Tags"]

export function CampusGroupsUpload() {
  const { data: summary, setData: setSummary, error, setError } = useApi<CampusGroupsSummary>("/campusgroups", "The member list could not be loaded.")
  const [busy, setBusy] = useState(false)

  async function upload(e: ChangeEvent<HTMLInputElement>) {
    const input = e.currentTarget
    const file = input.files?.[0]
    if (!file) return
    setBusy(true); setError("")
    try {
      const rows = (await parseCsv(file, columns, "Upload the member export CSV from CampusGroups.")).map(row => ({ email: row.Email ?? "", memberType: row["Member Type"] ?? "", tags: row["User Tags"] ?? "" }))
      setSummary(await api<CampusGroupsSummary>("/campusgroups", { method: "PUT", body: JSON.stringify({ rows }) }, "The member list could not be uploaded. Please try again."))
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false); input.value = "" }
  }

  return <section className="sheet-connection" aria-labelledby="campusgroups-title">
    <h2 id="campusgroups-title">CampusGroups members</h2>
    <ol className="event-note campusgroups-steps">
      <li>Open <a href="https://cornell.campusgroups.com/members_list" target="_blank" rel="noreferrer">Members</a> in CampusGroups.</li>
      <li>Filter to all members and select all.</li>
      <li>Click Get Report and upload the CSV here.</li>
    </ol>
    {error && <p role="alert" className="event-error">{error}</p>}
    {!summary && !error && <p role="status" className="event-muted">Loading member list…</p>}
    {busy && <p role="status" className="event-muted">Uploading…</p>}
    {summary && <p className="event-note">{summary.uploadedAt ? `Uploaded ${uploadedDate.format(new Date(summary.uploadedAt))} · ${summary.count} people · ${summary.members} members · ${summary.generalRisk} General Risk waivers` : "No member list uploaded."}</p>}
    <div className="sheet-connection-actions">
      <Button asChild variant="outline"><label>Upload member CSV<input className="sr-only" type="file" accept=".csv,text/csv" disabled={busy} onChange={e => void upload(e)} /></label></Button>
    </div>
  </section>
}
