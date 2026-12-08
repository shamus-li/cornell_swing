import type { ReactNode } from "react"

import { SiteBrand } from "@shared/site/components/SiteBrand"
import { cn } from "@shared/lib/utils"

export const titleClass = "text-[length:var(--title-font-size)] leading-tight font-bold"

// A kiosk screen under the site header.
export function KioskPage({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div className="mx-auto min-h-svh w-full max-w-[620px] px-5 pb-12">
      <header className="flex h-16 items-center">
        <SiteBrand link={false} />
      </header>
      <main className="pt-12">
        {title && <h1 className={cn("mb-6", titleClass)}>{title}</h1>}
        {children}
      </main>
    </div>
  )
}

// A screen asking one question, centered without the site header: the title with a line above or below it, then the buttons.
export function KioskQuestion({ eyebrow, title, detail, role, className, children }: { eyebrow?: string; title: string; detail?: string; role?: "alert" | "status"; className?: string; children: ReactNode }) {
  return (
    <main className={cn("mx-auto flex min-h-svh w-full max-w-[620px] flex-col justify-center gap-6 px-5 py-12", className)}>
      <div role={role}>
        {eyebrow && <p className="text-base text-muted-foreground">{eyebrow}</p>}
        <h1 className={titleClass}>{title}</h1>
        {detail !== undefined && <p className="mt-2 text-lg text-muted-foreground">{detail}</p>}
      </div>
      {children}
    </main>
  )
}
