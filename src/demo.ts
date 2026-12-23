// Demo mode runs the live pages on sample data. Opening any page with ?demo starts it, and it lasts until Exit or the tab
// closes, since the site's own links and reloads leave ?demo off the address.
const KEY = "demo"

export const demoOptions = () => (sessionStorage.getItem(KEY) ?? "").split(",")
export const endDemo = () => sessionStorage.removeItem(KEY)

function isOn() {
  // A browser that blocks site storage throws here, and its visitors still need the page.
  try { return sessionStorage.getItem(KEY) !== null } catch { return false }
}

// Waits for the sample data before the page starts. If it can't load, the page stays blank instead of opening for real.
export async function startDemo(): Promise<boolean> {
  const chosen = new URLSearchParams(window.location.search).get(KEY)
  if (chosen !== null) sessionStorage.setItem(KEY, chosen)
  const started = isOn()
  // Back can bring up a page as it was before the demo started or ended.
  window.addEventListener("pageshow", ({ persisted }) => { if (persisted && isOn() !== started) window.location.reload() })
  if (!started) return false
  const { installDemo } = await import("../dev/demo")
  installDemo()
  return true
}
