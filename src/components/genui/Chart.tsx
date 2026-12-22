import { useMemo, useState } from 'react'

import type { ChartProps } from '../../lib/genui'

const W = 640, H = 280, M = { top: 14, right: 16, bottom: 34, left: 52 }
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 2 })
const full = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 })
const color = (k: number) => `var(--viz-${(k % 8) + 1})`

function ticks(min: number, max: number, count = 5): number[] {
  if (min === max) { min -= 1; max += 1 }
  const raw = (max - min) / count
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw
  const out: number[] = []
  for (let v = Math.floor(min / step) * step; v <= Math.ceil(max / step) * step + step / 2; v += step) out.push(Number(v.toFixed(10)))
  return out
}

/// Charts drawn as SVG in the app's own palette: bar, line, area, scatter, pie
/// and donut. Hovering reads values; the legend hides and shows series.
export function Chart(props: ChartProps) {
  const [hidden, setHidden] = useState<Set<number>>(new Set())
  const [hover, setHover] = useState<number | null>(null)
  const visible = props.series.map((s, k) => ({ ...s, k })).filter((s) => !hidden.has(s.k))
  const unit = !props.unit ? '' : /^[%°]/.test(props.unit) ? props.unit : ` ${props.unit}`
  const toggle = (k: number) => setHidden((current) => {
    const next = new Set(current)
    if (next.has(k)) next.delete(k)
    else if (next.size < props.series.length - 1) next.add(k)
    return next
  })
  const radial = props.type === 'pie' || props.type === 'donut'
  return (
    <figure className="genui-card genui-chart">
      {props.title && <figcaption>{props.title}</figcaption>}
      {radial ? <Pie {...props} hover={hover} setHover={setHover} unit={unit} />
        : <Cartesian {...props} visible={visible} hover={hover} setHover={setHover} unit={unit} />}
      {!radial && props.series.length > 1 && <div className="genui-legend">
        {props.series.map((s, k) => <button key={k} type="button" aria-pressed={!hidden.has(k)} onClick={() => toggle(k)}>
          <i style={{ background: color(k) }} />{s.name}
        </button>)}
      </div>}
    </figure>
  )
}

type Series = ChartProps['series'][number] & { k: number }

function Cartesian({ type, labels, stacked, visible, hover, setHover, unit }: ChartProps & {
  visible: Series[]; hover: number | null; setHover: (i: number | null) => void; unit: string
}) {
  const scatter = type === 'scatter'
  const count = scatter ? 0 : Math.max(labels.length, ...visible.map((s) => s.data.length))
  const stack = stacked && (type === 'bar' || type === 'area')
  const { y, x, yTicks, xTicks } = useMemo(() => {
    let lo = 0, hi = 0
    if (stack) {
      for (let i = 0; i < count; i++) {
        let pos = 0, neg = 0
        for (const s of visible) { const v = s.data[i] ?? 0; if (v >= 0) pos += v; else neg += v }
        hi = Math.max(hi, pos); lo = Math.min(lo, neg)
      }
    } else {
      const all = visible.flatMap((s) => s.data)
      const min = Math.min(...all)
      lo = type === 'line' || scatter ? min : Math.min(0, min)
      hi = Math.max(...all)
    }
    const yTicks = ticks(lo, hi)
    const [y0, y1] = [yTicks[0], yTicks[yTicks.length - 1]]
    const y = (v: number) => M.top + (H - M.top - M.bottom) * (1 - (v - y0) / (y1 - y0 || 1))
    if (scatter) {
      const xs = visible.flatMap((s) => (s.points ?? []).map((p) => p[0]))
      const xTicks = ticks(Math.min(...xs), Math.max(...xs))
      const [x0, x1] = [xTicks[0], xTicks[xTicks.length - 1]]
      return { y, yTicks, xTicks, x: (v: number) => M.left + (W - M.left - M.right) * ((v - x0) / (x1 - x0 || 1)) }
    }
    const band = (W - M.left - M.right) / Math.max(count, 1)
    return { y, yTicks, xTicks: [], x: (i: number) => M.left + band * (i + 0.5) }
  }, [visible, count, stack, type, scatter])
  const band = (W - M.left - M.right) / Math.max(count, 1)
  const every = Math.ceil(count / 10)
  const zero = y(Math.max(yTicks[0], Math.min(0, yTicks[yTicks.length - 1])))

  const shapes = visible.map((s, n) => {
    const c = color(s.k)
    if (scatter) return <g key={s.k}>{(s.points ?? []).map(([px, py], i) =>
      <circle key={i} cx={x(px)} cy={y(py)} r={4} fill={c} fillOpacity={0.8}><title>{`${s.name}: ${full.format(px)}, ${full.format(py)}${unit}`}</title></circle>)}</g>
    if (type === 'bar') {
      const width = stack ? band * 0.62 : (band * 0.72) / visible.length
      return <g key={s.k}>{s.data.map((v, i) => {
        let base = 0
        if (stack) for (const other of visible.slice(0, n)) { const o = other.data[i] ?? 0; if ((o >= 0) === (v >= 0)) base += o }
        const left = stack ? x(i) - width / 2 : x(i) - (band * 0.72) / 2 + width * n
        const top = y(base + Math.max(v, 0)), bottom = y(base + Math.min(v, 0))
        return <rect key={i} x={left} y={top} width={Math.max(width - 2, 1)} height={Math.max(bottom - top, 0.5)} rx={3} fill={c}
          opacity={hover === null || hover === i ? 1 : 0.45} />
      })}</g>
    }
    const base = (i: number) => {
      if (!stack) return 0
      let sum = 0
      for (const other of visible.slice(0, n)) sum += other.data[i] ?? 0
      return sum
    }
    const points = s.data.map((v, i) => [x(i), y(base(i) + v)] as const)
    const line = points.map(([px, py], i) => `${i ? 'L' : 'M'}${px},${py}`).join('')
    const floor = s.data.map((_, i) => [x(i), stack ? y(base(i)) : zero] as const).reverse()
    return <g key={s.k}>
      {type === 'area' && <path d={line + floor.map(([px, py]) => `L${px},${py}`).join('') + 'Z'} fill={c} fillOpacity={0.22} />}
      <path d={line} fill="none" stroke={c} strokeWidth={2.2} strokeLinejoin="round" strokeLinecap="round" />
      {points.map(([px, py], i) => (hover === i || points.length <= 24) &&
        <circle key={i} cx={px} cy={py} r={hover === i ? 4.5 : 2.8} fill={c} stroke="var(--panel)" strokeWidth={1.5} />)}
    </g>
  })

  return (
    <div className="genui-plot">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${type} chart`}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(event) => {
          if (scatter || !count) return
          const box = event.currentTarget.getBoundingClientRect()
          const at = ((event.clientX - box.left) / box.width) * W
          const i = Math.floor((at - M.left) / band)
          setHover(i >= 0 && i < count ? i : null)
        }}>
        {yTicks.map((t) => <g key={t}>
          <line x1={M.left} x2={W - M.right} y1={y(t)} y2={y(t)} className="genui-grid" />
          <text x={M.left - 8} y={y(t)} className="genui-axis" textAnchor="end" dominantBaseline="middle">{compact.format(t)}</text>
        </g>)}
        {scatter
          ? xTicks.map((t) => <text key={t} x={x(t)} y={H - M.bottom + 18} className="genui-axis" textAnchor="middle">{compact.format(t)}</text>)
          : Array.from({ length: count }, (_, i) => i % every === 0 &&
            <text key={i} x={x(i)} y={H - M.bottom + 18} className="genui-axis" textAnchor="middle">{(labels[i] ?? '').slice(0, 14)}</text>)}
        {hover !== null && type !== 'bar' && <line x1={x(hover)} x2={x(hover)} y1={M.top} y2={H - M.bottom} className="genui-cursor" />}
        {shapes}
      </svg>
      {hover !== null && !scatter && <div className="genui-tip" style={{ left: `${(x(hover) / W) * 100}%` }}>
        <strong>{labels[hover] ?? hover + 1}</strong>
        {visible.map((s) => <span key={s.k}><i style={{ background: color(s.k) }} />{s.name}: {s.data[hover] === undefined ? '—' : full.format(s.data[hover]) + unit}</span>)}
      </div>}
    </div>
  )
}

function Pie({ type, labels, series, hover, setHover, unit }: ChartProps & { hover: number | null; setHover: (i: number | null) => void; unit: string }) {
  const data = series[0].data.map((v) => Math.max(v, 0))
  const total = data.reduce((a, b) => a + b, 0) || 1
  const R = 110, r = type === 'donut' ? 64 : 0, cx = 130, cy = 130
  const starts = data.map((_, i) => -Math.PI / 2 + (data.slice(0, i).reduce((a, b) => a + b, 0) / total) * Math.PI * 2)
  const arcs = data.map((v, i) => {
    const start = starts[i], sweep = (v / total) * Math.PI * 2
    const end = start + Math.min(sweep, Math.PI * 2 - 1e-4)
    const large = sweep > Math.PI ? 1 : 0
    const p = (rad: number, a: number) => `${cx + rad * Math.cos(a)},${cy + rad * Math.sin(a)}`
    const d = r
      ? `M${p(R, start)}A${R},${R} 0 ${large} 1 ${p(R, end)}L${p(r, end)}A${r},${r} 0 ${large} 0 ${p(r, start)}Z`
      : `M${cx},${cy}L${p(R, start)}A${R},${R} 0 ${large} 1 ${p(R, end)}Z`
    return <path key={i} d={d} fill={color(i)} stroke="var(--panel)" strokeWidth={2}
      opacity={hover === null || hover === i ? 1 : 0.5} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} />
  })
  const focus = hover ?? null
  return (
    <div className="genui-pie">
      <svg viewBox="0 0 260 260" role="img" aria-label={`${type} chart`}>
        {arcs}
        {type === 'donut' && <text x={cx} y={cy} textAnchor="middle" dominantBaseline="middle" className="genui-pie-center">
          {focus === null ? compact.format(total) + unit : `${Math.round((data[focus] / total) * 100)}%`}
        </text>}
      </svg>
      <ul>
        {data.map((v, i) => <li key={i} data-active={hover === i || undefined} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
          <i style={{ background: color(i) }} /><span>{labels[i] ?? `Item ${i + 1}`}</span>
          <b>{full.format(v)}{unit}</b><small>{Math.round((v / total) * 100)}%</small>
        </li>)}
      </ul>
    </div>
  )
}
