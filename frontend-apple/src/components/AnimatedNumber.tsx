import { useEffect, useRef, useState } from 'react'

type AnimatedNumberProps = {
  value: number
  decimals?: number
  suffix?: string
  prefix?: string
  duration?: number
  className?: string
}

function prefersReducedMotion() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function AnimatedNumber({
  value,
  decimals = 0,
  suffix = '',
  prefix = '',
  duration = 560,
  className,
}: AnimatedNumberProps) {
  const [display, setDisplay] = useState(value)
  const prevRef = useRef<number | null>(null)

  useEffect(() => {
    if (!Number.isFinite(value)) {
      setDisplay(value)
      return
    }
    if (prefersReducedMotion()) {
      prevRef.current = value
      setDisplay(value)
      return
    }
    const from = prevRef.current === null ? 0 : prevRef.current
    prevRef.current = value
    if (from === value) {
      setDisplay(value)
      return
    }
    let rafId = 0
    const started = performance.now()
    const step = (now: number) => {
      const elapsed = now - started
      const t = Math.min(1, elapsed / duration)
      // Smooth Apple-like easeOutCubic
      const eased = 1 - Math.pow(1 - t, 3)
      setDisplay(from + (value - from) * eased)
      if (t < 1) {
        rafId = requestAnimationFrame(step)
      } else {
        setDisplay(value)
      }
    }
    rafId = requestAnimationFrame(step)
    return () => cancelAnimationFrame(rafId)
  }, [value, duration])

  const formatted = Number.isFinite(display)
    ? display.toFixed(decimals)
    : '—'

  return (
    <span className={className ? `lg-anim-num ${className}` : 'lg-anim-num'}>
      {prefix}{formatted}{suffix}
    </span>
  )
}

function compactDecimals(num: number, maxDecimals = 1): number {
  if (!Number.isFinite(num)) return 0
  if (Math.abs(num - Math.round(num)) < 0.005) return 0
  return maxDecimals
}

/**
 * Formats and animates metric value strings such as "100.00%" or "100.00% → 0.00%"
 * into crisp compact percentages ("100%", "100% → 0%").
 * Falls back cleanly to raw text for non-numeric strings.
 */
export function AnimatedMetricValue({ text, className }: { text: string; className?: string }) {
  const arrowMatch = text.match(/^(-?\d+(?:\.\d+)?)(%?)\s*→\s*(-?\d+(?:\.\d+)?)(%?)$/)
  if (arrowMatch) {
    const a = Number(arrowMatch[1])
    const aDec = compactDecimals(a)
    const b = Number(arrowMatch[3])
    const bDec = compactDecimals(b)
    return (
      <span className={className ? `lg-anim-num ${className}` : 'lg-anim-num'}>
        <AnimatedNumber value={a} decimals={aDec} suffix={arrowMatch[2]} duration={520} />
        <span className="lg-metric-arrow" aria-hidden="true"> → </span>
        <AnimatedNumber value={b} decimals={bDec} suffix={arrowMatch[4]} duration={680} />
      </span>
    )
  }

  const singleMatch = text.match(/^(-?\d+(?:\.\d+)?)(.*)$/)
  if (singleMatch) {
    const num = Number(singleMatch[1])
    const dec = compactDecimals(num)
    return <AnimatedNumber value={num} decimals={dec} suffix={singleMatch[2]} className={className} duration={560} />
  }

  return <span className={className}>{text}</span>
}

/**
 * Tactile liquid-glass rhythm spark bars inspired by minimal daily rhythm widgets.
 * Purely decorative (aria-hidden), hidden on mobile (<1024px) via CSS.
 */
export function SparkRhythm({
  bars,
  activeIndex,
  tone = 'blue',
}: {
  bars: number[]
  activeIndex?: number
  tone?: 'blue' | 'green' | 'amber' | 'slate'
}) {
  return (
    <span className={`lg-spark-rhythm tone-${tone}`} aria-hidden="true">
      {bars.map((height, idx) => (
        <i
          key={idx}
          className={idx === activeIndex ? 'is-peak' : undefined}
          style={{
            height: `${Math.max(18, Math.min(100, height))}%`,
            animationDelay: `${idx * 45}ms`,
          }}
        />
      ))}
    </span>
  )
}
