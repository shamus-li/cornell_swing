import { useEffect, useRef, type ReactNode } from "react"
import { XIcon } from "lucide-react"
import { Button } from "../../components/ui/button"

// A modal on the public site. It opens on its first field, closes on Escape, the X or a click on the dimmed page,
// and hands focus back to the button that opened it.
export function SiteDialog({ labelledBy, closeLabel, onClose, children }: { labelledBy: string; closeLabel: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current!
    // React removes the dialog before the browser can return focus, so focus goes back by hand.
    const opener = document.activeElement as HTMLElement | null
    element.showModal()
    // showModal focuses the first control, the close button; start on the first field instead.
    element.querySelector("input")?.focus()
    const previous = document.body.style.overflow
    document.body.style.overflow = "hidden"
    return () => { element.close(); document.body.style.overflow = previous; opener?.focus() }
  }, [])
  return <dialog ref={dialog} className="event-dialog" aria-labelledby={labelledBy} onCancel={onClose} onClick={e => { if (e.target === dialog.current) onClose() }}>
    {/* The padding lives on this wrapper so only clicks on the backdrop reach the dialog itself. */}
    <div className="event-dialog-body">
      <Button type="button" variant="ghost" size="icon" className="dialog-close" aria-label={closeLabel} onClick={onClose}><XIcon /></Button>
      {children}
    </div>
  </dialog>
}
