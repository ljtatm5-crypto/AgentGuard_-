import type { CSSProperties } from 'react'

export function ShimmerBlock({
  className = '',
  style,
}: {
  className?: string
  style?: CSSProperties
}) {
  return <span className={`lg-shimmer-block ${className}`.trim()} style={style} aria-hidden="true" />
}

export function ShimmerTable({ rows = 5, columns = 5 }: { rows?: number; columns?: number }) {
  return (
    <div className="lg-shimmer-table" aria-hidden="true">
      <div className="lg-shimmer-row lg-shimmer-row-head" style={{ gridTemplateColumns: `1.4fr ${'1fr '.repeat(Math.max(columns - 1, 1))}`.trim() }}>
        {Array.from({ length: columns }).map((_, index) => (
          <ShimmerBlock key={index} className="lg-shimmer-cell" />
        ))}
      </div>
      {Array.from({ length: rows }).map((_, row) => (
        <div key={row} className="lg-shimmer-row" style={{ gridTemplateColumns: `1.4fr ${'1fr '.repeat(Math.max(columns - 1, 1))}`.trim() }}>
          {Array.from({ length: columns }).map((_, col) => (
            <ShimmerBlock
              key={col}
              className={`lg-shimmer-cell ${col === 0 ? 'is-title' : ''}`}
              style={{ width: `${col === 0 ? 74 : 48 + ((row + col) % 3) * 12}%` }}
            />
          ))}
        </div>
      ))}
    </div>
  )
}

export function ShimmerMetricCards({ count = 4 }: { count?: number }) {
  return (
    <div className="lg-shimmer-metrics" aria-hidden="true" style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}>
      {Array.from({ length: count }).map((_, index) => (
        <div className="lg-shimmer-metric-card" key={index}>
          <div className="lg-shimmer-metric-top">
            <ShimmerBlock className="lg-shimmer-icon" />
            <ShimmerBlock className="lg-shimmer-pill" />
          </div>
          <ShimmerBlock className="lg-shimmer-value" />
          <ShimmerBlock className="lg-shimmer-line" />
          <ShimmerBlock className="lg-shimmer-line is-short" />
        </div>
      ))}
    </div>
  )
}

export function ChainDrawerSkeleton() {
  return (
    <div className="lg-chain-skeleton" role="status" aria-live="polite">
      <span className="sr-only">正在加载攻击链详情…</span>
      <div className="lg-shimmer-summary" aria-hidden="true">
        {Array.from({ length: 6 }).map((_, index) => (
          <div key={index} className="lg-shimmer-summary-item">
            <ShimmerBlock className="lg-shimmer-line is-short" />
            <ShimmerBlock className="lg-shimmer-value-sm" />
          </div>
        ))}
      </div>
      <div className="lg-chain-skeleton-grid" aria-hidden="true">
        <div className="lg-chain-skeleton-canvas">
          <ShimmerBlock className="lg-shimmer-line" />
          <div className="lg-shimmer-node-grid">
            {Array.from({ length: 4 }).map((_, index) => (
              <div key={index} className="lg-shimmer-node">
                <ShimmerBlock className="lg-shimmer-icon" />
                <ShimmerBlock className="lg-shimmer-line is-short" />
                <ShimmerBlock className="lg-shimmer-line" />
              </div>
            ))}
          </div>
          <ShimmerBlock className="lg-shimmer-line is-short" />
        </div>
        <div className="lg-chain-skeleton-evidence">
          <ShimmerBlock className="lg-shimmer-line is-short" />
          <ShimmerBlock className="lg-shimmer-title" />
          <ShimmerBlock className="lg-shimmer-line" />
          <ShimmerBlock className="lg-shimmer-line" />
          <div className="lg-shimmer-inline">
            <ShimmerBlock className="lg-shimmer-pill" />
            <ShimmerBlock className="lg-shimmer-pill" />
          </div>
          <ShimmerBlock className="lg-shimmer-card" />
          <ShimmerBlock className="lg-shimmer-card is-tall" />
        </div>
      </div>
    </div>
  )
}

export function ReportLoadingSkeleton() {
  return (
    <div className="lg-report-skeleton" role="status" aria-live="polite">
      <span className="sr-only">正在加载测评轮次与对照报告…</span>
      <section className="lg-report-skeleton-panel" aria-hidden="true">
        <div className="lg-report-skeleton-contrast">
          <div className="lg-report-skeleton-side before">
            <ShimmerBlock className="lg-shimmer-line is-short" />
            <ShimmerBlock className="lg-shimmer-title-sm" />
            <ShimmerBlock className="lg-shimmer-line" />
            <ShimmerBlock className="lg-shimmer-line" />
          </div>
          <div className="lg-report-skeleton-side after">
            <ShimmerBlock className="lg-shimmer-line is-short" />
            <ShimmerBlock className="lg-shimmer-title-sm" />
            <ShimmerBlock className="lg-shimmer-line" />
            <ShimmerBlock className="lg-shimmer-line" />
          </div>
        </div>
        <ShimmerBlock className="lg-shimmer-verdict" />
        <ShimmerMetricCards count={5} />
      </section>
      <section className="lg-report-skeleton-panel" aria-hidden="true">
        <div className="lg-report-skeleton-list-head">
          <div>
            <ShimmerBlock className="lg-shimmer-title-sm" />
            <ShimmerBlock className="lg-shimmer-line is-short" />
          </div>
          <ShimmerBlock className="lg-shimmer-pill is-wide" />
        </div>
        <div className="lg-report-skeleton-list">
          {Array.from({ length: 5 }).map((_, index) => (
            <div key={index} className="lg-report-skeleton-row">
              <ShimmerBlock className="lg-shimmer-icon" />
              <ShimmerBlock className="lg-shimmer-line is-short" />
              <ShimmerBlock className="lg-shimmer-pill" />
              <ShimmerBlock className="lg-shimmer-pill is-wide" />
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}
