import useEmblaCarousel from "embla-carousel-react"
import { useCallback, useEffect, useRef, useState } from "react"

import { siteContent } from "../content"

const AUTOPLAY_DELAY = 6000
const slideCount = siteContent.hero.slides.length
const imageSizes =
  "(max-width: 632px) calc(100vw - 32px), (max-width: 760px) 600px, (max-width: 960px) calc(100vw - 40px), 920px"

export function HeroCarousel() {
  const firstImage = useRef<HTMLImageElement>(null)
  const [loadImages, setLoadImages] = useState(() =>
    siteContent.hero.slides.map((_, index) => index === 0),
  )
  const [viewport, api] = useEmblaCarousel({ loop: true })
  const [current, setCurrent] = useState(0)
  const [restart, setRestart] = useState(0)
  const [reduceMotion, setReduceMotion] = useState(false)

  const requestImages = useCallback((...indices: number[]) => {
    setLoadImages((current) => {
      if (indices.every((index) => current[index])) return current
      const next = [...current]
      for (const index of indices) next[index] = true
      return next
    })
  }, [])

  useEffect(() => {
    const image = firstImage.current!
    const loadNext = () => requestImages(1)

    // Native lazy loading also fetches nearby horizontal slides. Keep their
    // requests out of the first photo's loading path, including before hydration.
    if (image.complete) loadNext()
    image.addEventListener("load", loadNext)
    image.addEventListener("error", loadNext)
    return () => {
      image.removeEventListener("load", loadNext)
      image.removeEventListener("error", loadNext)
    }
  }, [requestImages])

  useEffect(() => {
    if (!api) return

    // Show the selected photo and start loading the one after it.
    const select = () => {
      const selected = api.selectedScrollSnap()
      setCurrent(selected)
      requestImages(selected, (selected + 1) % slideCount)
    }

    setCurrent(api.selectedScrollSnap())
    api.on("select", select)
    return () => { api.off("select", select) }
  }, [api, requestImages])

  useEffect(() => {
    const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)")
    const updatePreference = () => setReduceMotion(mediaQuery.matches)

    updatePreference()
    mediaQuery.addEventListener("change", updatePreference)
    return () => mediaQuery.removeEventListener("change", updatePreference)
  }, [])

  useEffect(() => {
    if (!api || reduceMotion) return

    let timer: number | undefined
    const onVisibilityChange = () => {
      window.clearTimeout(timer)
      if (!document.hidden) setRestart((value) => value + 1)
    }

    if (!document.hidden) {
      timer = window.setTimeout(() => {
        if (!document.hidden) api.scrollNext()
      }, AUTOPLAY_DELAY)
    }
    document.addEventListener("visibilitychange", onVisibilityChange)

    return () => {
      window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [api, current, reduceMotion, restart])

  const selectSlide = (index: number) => {
    setRestart((value) => value + 1)
    requestImages(index)
    api?.scrollTo(index)
  }

  return (
    <div className="hero-carousel-root">
      <div
        className="hero-carousel relative"
        role="region"
        aria-roledescription="carousel"
        aria-label="Swing dance photos"
        onKeyDownCapture={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
          event.preventDefault()
          if (event.key === "ArrowLeft") api?.scrollPrev()
          else api?.scrollNext()
        }}
      >
        <div ref={viewport} className="hero-carousel-viewport overflow-hidden">
          <div className="flex">
            {siteContent.hero.slides.map((slide, index) => (
              <div
                key={slide.src}
                className="min-w-0 shrink-0 grow-0 basis-full"
                role="group"
                aria-roledescription="slide"
                aria-label={`${index + 1} of ${siteContent.hero.slides.length}`}
              >
                <img
                  ref={index === 0 ? firstImage : undefined}
                  src={loadImages[index] ? slide.src : undefined}
                  srcSet={loadImages[index] ? slide.srcSet : undefined}
                  sizes={imageSizes}
                  alt={slide.alt}
                  style={{ objectPosition: slide.objectPosition }}
                  width={slide.width}
                  height={slide.height}
                  loading={index === 0 ? "eager" : "lazy"}
                  fetchPriority={index === 0 ? "high" : "low"}
                  decoding={index === 0 ? "sync" : "async"}
                />
              </div>
            ))}
          </div>
        </div>

        <div
          className="hero-carousel-dots"
          role="group"
          aria-label="Choose a photo"
        >
          {siteContent.hero.slides.map((_, index) => {
            const active = index === current

            return (
              <button
                key={index}
                type="button"
                className="hero-carousel-dot"
                data-active={active || undefined}
                onClick={() => selectSlide(index)}
                aria-label={`Go to photo ${index + 1}`}
                aria-current={active ? "true" : undefined}
              >
                <span className="hero-carousel-dot-track">
                  {active && (
                    <span
                      key={`${current}-${restart}`}
                      className="hero-carousel-dot-progress"
                    />
                  )}
                </span>
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
