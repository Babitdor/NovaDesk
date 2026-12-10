import { SHAPES, type ShapeDef } from '../lib/avatarShapes'

/// Ported from Nova-Bot (web/src/avatar/BotAvatar.tsx and lib/colors.ts).
export const BOT_COLORS: Record<string, string> = {
  black: '#1C1C1C', brown: '#A06B39', red: '#FB2B3E', orange: '#FD690F', yellow: '#F59312', green: '#14C16F',
  cyan: '#13B7A2', blue: '#1E86FC', violet: '#8F59F9', magenta: '#F93498', gray: '#959595',
}
export const PICKER_SHAPES = ['blob', 'cloud', 'square', 'sparkle', 'clover', 'heart', 'flower', 'teardrop', 'tablet', 'wedge', 'house', 'star', 'hex']

const VIEW = { x: 8, w: 84 }
const PUPIL_MIN_SIZE = 26

function Eyes({ def, size }: { def: ShapeDef; size: number }) {
  const { y, dx, s } = def.eyes
  const pupils = size >= PUPIL_MIN_SIZE
  return (
    <g>
      {[-1, 1].map((side) => {
        const cx = 50 + side * dx
        return (
          <g key={side}>
            <ellipse cx={cx} cy={y} rx={7 * s} ry={9 * s} fill="#FFFFFF" />
            {pupils && <circle cx={cx + 1.1 * s} cy={y + 2 * s} r={4 * s} fill="#1C1C1C" />}
            {pupils && <circle cx={cx + 2.5 * s} cy={y + 0.5 * s} r={1.4 * s} fill="#FFFFFF" />}
          </g>
        )
      })}
    </g>
  )
}

export function BotAvatar({ shape, color, size, title }: { shape: string; color: string; size: number; title?: string }) {
  const def = SHAPES[shape] ?? SHAPES.blob
  return (
    <svg className="bot-avatar" width={size} height={size} viewBox={`${VIEW.x} ${VIEW.x} ${VIEW.w} ${VIEW.w}`}
      role="img" aria-label={title} style={{ overflow: 'visible', flex: 'none' }}>
      {title && <title>{title}</title>}
      <path d={def.d} fill={BOT_COLORS[color] ?? BOT_COLORS.black} />
      <Eyes def={def} size={size} />
    </svg>
  )
}
