/**
 * Sidebar strip auto-fit — keeps the icon strip (items + footer) inside the
 * available window height without a scrollbar. Every vertical size in the
 * strip is expressed in CSS as `calc(<base> * var(--sb-scale))`; this module
 * measures the content and sets --sb-scale on the strip so it fits. The scale
 * grows back to 1 when there is room again.
 *
 * Loaded from: shell/js/sidebar/index.js
 * window exports: none
 */

export const MIN_SCALE = 0.7;
export const MAX_SCALE = 1;

/**
 * Pure scale computation. Layout in the strip is (almost) linear in the
 * scale, so the content height at the current scale tells us the natural
 * height: needed(s) ≈ s * needed(1).
 *
 * @param {number} available  - strip height in px
 * @param {number} needed     - content height (items + footer) in px at `current`
 * @param {number} current    - scale the content was measured at
 * @returns {number} new scale, clamped to [MIN_SCALE, MAX_SCALE], 2 decimals
 */
export function computeScale(available, needed, current) {
  if (!(available > 0) || !(needed > 0) || !(current > 0)) return current > 0 ? current : MAX_SCALE;
  const natural = needed / current;
  // 2px headroom absorbs fixed 1px borders/separators that do not scale.
  const raw = (available - 2) / natural;
  const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, raw));
  return Math.floor(clamped * 100) / 100;
}

/** Height a flex column needs for its in-flow children (ignores overflow). */
function contentHeight(el) {
  const cs = getComputedStyle(el);
  const kids = [...el.children].filter(k => getComputedStyle(k).display !== 'none');
  let h = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
  for (const k of kids) {
    const ks = getComputedStyle(k);
    h += k.getBoundingClientRect().height + parseFloat(ks.marginTop) + parseFloat(ks.marginBottom);
  }
  h += Math.max(0, kids.length - 1) * (parseFloat(cs.rowGap) || 0);
  return h;
}

export function initSidebarFit() {
  const sidebar = document.getElementById('sidebar');
  const strip = document.getElementById('sidebar-strip');
  const items = document.getElementById('sidebar-items');
  const footer = strip?.querySelector('.sidebar-footer');
  if (!sidebar || !strip || !items || !footer) return () => {};

  let scale = MAX_SCALE;
  let scheduled = false;

  const apply = (s) => {
    scale = s;
    strip.style.setProperty('--sb-scale', String(s));
  };

  const fit = () => {
    scheduled = false;
    if (sidebar.dataset.state === 'hidden') return;
    const available = strip.clientHeight;
    if (!available) return;
    // Measure at the current scale, then correct once more if rounding left
    // the list a few pixels short (or long).
    for (let i = 0; i < 3; i++) {
      const needed = contentHeight(items) + footer.getBoundingClientRect().height;
      const next = computeScale(available, needed, scale);
      if (Math.abs(next - scale) < 0.005) break;
      apply(next);
    }
    // Final guard: still overflowing and room to shrink → step down.
    let guard = 0;
    while (items.scrollHeight > items.clientHeight + 1 && scale > MIN_SCALE && guard++ < 10) {
      apply(Math.max(MIN_SCALE, Math.round((scale - 0.02) * 100) / 100));
    }
  };

  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(fit);
  };

  // Window/strip height changes (resize, fullscreen, display change, zoom).
  new ResizeObserver(schedule).observe(strip);
  // Items re-rendered (workspaces added/removed, items toggled).
  new MutationObserver(schedule).observe(items, { childList: true });
  // Narrow ↔ wide changes which elements are visible (group headers, labels).
  new MutationObserver(schedule).observe(sidebar, { attributes: true, attributeFilter: ['data-state'] });

  schedule();
  return schedule;
}
