import { ARCH, block } from './block'

export type Layer = { title: string; note: string; state: 'waiting' | 'active' | 'done' }

// The logo, built up: each layer settles into the berth once that part is really done.
const FACES = [
  { top: '#f2faf7', left: '#c5d8d2', right: '#a9c1ba' },
  { top: '#31caa7', left: '#23a88a', right: '#1a8f76' },
  { top: '#8ef5cb', left: '#62dbb1', right: '#47c49b' },
]
const LIFT = { waiting: 30, active: 14, done: 0 }

export function Stack({ layers, labels, className }: { layers: Layer[]; labels?: boolean; className?: string }) {
  let raised = 0
  return (
    <svg viewBox={labels ? '0 0 430 340' : '0 20 260 312'} className={className} aria-hidden="true">
      <path d="M130 202 254 264 130 326 6 264Z" fill="#fff" fillOpacity=".03" stroke="#fff" strokeOpacity=".1" />
      <path d="M110 212 130 202 150 212M234 254 254 264 234 274M150 316 130 326 110 316M26 274 6 264 26 254" fill="none" stroke="#8ef5cb" strokeOpacity=".75" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      {layers.map((layer, i) => {
        // A layer never sits below the one under it, so lifts add up.
        raised += LIFT[layer.state]
        const { top, left, right } = FACES[i]
        const shape = block(100, 12, i === 2 ? ARCH : 0)
        const solid = layer.state === 'done'
        return (
          <g key={i} className="berth-layer" style={{ translate: `0 ${258 - i * 44 - raised}px`, transitionDelay: `${i * 60}ms` }}>
            <g className={layer.state === 'active' ? 'berth-hover' : undefined}>
              <g strokeLinejoin="round" strokeWidth="1.5" transform="translate(130)" className="berth-face" style={{ stroke: solid ? 'transparent' : layer.state === 'active' ? '#8ef5cb' : 'rgb(255 255 255 / .28)' }}>
                <path d={shape.left} className="berth-face" style={{ fill: solid ? left : '#15343b' }} />
                <path d={shape.right} className="berth-face" style={{ fill: solid ? right : '#122e35' }} />
                <path d={shape.top} className="berth-face" style={{ fill: solid ? top : '#193c44' }} />
              </g>
              {labels && (
                <g>
                  <path d={i ? 'M242 6H262' : 'M258 6H264'} stroke="#fff" strokeOpacity={layer.state === 'waiting' ? 0.18 : 0.4} />
                  <text x="272" y="3" fontSize="14" fontWeight="600" fill="#fff" fillOpacity={layer.state === 'waiting' ? 0.62 : 1}>
                    {layer.title}
                  </text>
                  <text x="272" y="20" fontSize="12" fill="#fff" fillOpacity=".62">
                    {layer.note}
                  </text>
                </g>
              )}
            </g>
          </g>
        )
      })}
    </svg>
  )
}
