// How far the cap curves up, as a share of its half width. Above .5 the curve would hide the edge behind it.
export const ARCH = 0.45

/** The three sides you see of the logo's block, with the middle of its top at 0 0. With an arch, the top is a curved deck. */
export function block(half: number, height: number, arch = 0) {
  const front = half / 2
  const bend = arch * half
  const near = `M${-half} 0Q${-front} ${half / 4 - bend} 0 ${front}`
  return {
    top: `${near}L${half} 0Q${front} ${-half / 4 - bend} 0 ${-front}Z`,
    left: `${near}V${front + height}L${-half} ${height}Z`,
    right: `M${half} 0 0 ${front}V${front + height}L${half} ${height}Z`,
  }
}
