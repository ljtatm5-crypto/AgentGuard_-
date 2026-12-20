type XiaoAnMascotProps = {
  size?: number
  className?: string
  animated?: boolean
}

const MASCOT_SRC = `${import.meta.env.BASE_URL}xiaoan-mascot.png?v=2`

/**
 * 「小安」3D 液态玻璃安全守护灵宝（瓷白晴空灵兽 + 液态玻璃护目镜 + 钢蓝安全盾牌）。
 */
export function XiaoAnMascot({ size = 56, className }: XiaoAnMascotProps) {
  return (
    <img
      src={MASCOT_SRC}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={className ? `xiaoan-mascot-img ${className}` : 'xiaoan-mascot-img'}
    />
  )
}
