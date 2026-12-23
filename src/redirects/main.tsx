import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { startDemo } from "../demo"
import Redirects from "./Redirects"
import "./redirects.css"

await startDemo()

createRoot(document.getElementById("root")!).render(<StrictMode><Redirects /></StrictMode>)
