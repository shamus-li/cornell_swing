import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { startDemo } from "../demo"
import Manage from "./Manage"
import type { ManagedEvent } from "../events/model"
import "./manage.css"

// Square's sign-in redirect leaves this on the URL, and the browser keeps it through the callback's redirect.
if (window.location.hash === "#_=_") window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search)

const initialData = JSON.parse(document.getElementById("manage-data")!.textContent!) as { events: ManagedEvent[] } | null

// The page arrives holding the club's real events, which a demo replaces with sample ones.
const demo = await startDemo()

createRoot(document.getElementById("root")!).render(<StrictMode><Manage initialEvents={demo ? undefined : initialData?.events} /></StrictMode>)
