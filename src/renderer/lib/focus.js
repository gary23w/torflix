// SPDX-License-Identifier: MIT OR Apache-2.0
/** Misalignment counts this much more than distance, so the control straight ahead wins. */
const OFF_AXIS_WEIGHT = 2;
/** A control that does not line up with the focused one at all must be this much nearer. */
const NOT_ALIGNED_PENALTY = 60;
/** How far two controls may overlap and still be one beyond the other (a focused card grows). */
const OVERLAP_SLACK = 0.25;

/**
 * The candidate to move to from `from` in direction `dir`, or null. Rectangles are
 * `{ left, top, right, bottom }` in the same coordinates; candidates are `{ rect, item }`.
 * A candidate counts if it lies beyond the focused control in that direction (overlapping it by
 * at most a quarter of the smaller of the two). Among those, the nearest wins, where distance
 * along the direction is the gap between the edges and distance across it is the offset of the
 * centres, weighted; one that overlaps the focused control across the direction (the same row
 * or column) is preferred.
 */
export function pickNext(from, candidates, dir) {
  const fx = (from.left + from.right) / 2;
  const fy = (from.top + from.bottom) / 2;
  let best = null;
  let bestScore = Infinity;
  for (const c of candidates) {
    const r = c.rect;
    const cx = (r.left + r.right) / 2;
    const cy = (r.top + r.bottom) / 2;
    let gap;
    let across;
    let overlap;
    if (dir === 'right' || dir === 'left') {
      const slack = Math.min(from.right - from.left, r.right - r.left) * OVERLAP_SLACK;
      gap = dir === 'right' ? r.left - from.right : from.left - r.right;
      if (gap < -slack) continue;
      across = Math.abs(cy - fy);
      overlap = Math.min(from.bottom, r.bottom) - Math.max(from.top, r.top);
    } else {
      const slack = Math.min(from.bottom - from.top, r.bottom - r.top) * OVERLAP_SLACK;
      gap = dir === 'down' ? r.top - from.bottom : from.top - r.bottom;
      if (gap < -slack) continue;
      across = Math.abs(cx - fx);
      overlap = Math.min(from.right, r.right) - Math.max(from.left, r.left);
    }
    gap = Math.max(0, gap);
    const score = gap + across * OFF_AXIS_WEIGHT + (overlap > 0 ? 0 : NOT_ALIGNED_PENALTY);
    if (score < bestScore) {
      bestScore = score;
      best = c.item;
    }
  }
  return best;
}
