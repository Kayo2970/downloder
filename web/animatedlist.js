/**
 * animatedlist.js — Vanilla-JS port of the React Bits <AnimatedList /> (JS + CSS variant).
 * Rows spring into view, a selection ring glides between rows, arrow keys navigate,
 * and the list edges fade while scrolling. Styles live in animatedlist.css.
 *
 * Unlike the React original this version is keyed and incremental: call setItems() as often
 * as you like (e.g. on every progress event) — existing rows are patched, not re-animated.
 *
 *   const list = createAnimatedList({ items, onItemSelect, animation: 'pop', theme: 'dark',
 *                                     radius: 18, gap: 6, stagger: 0.04 });
 *   host.appendChild(list.el);
 *   list.setItems(next);
 */

const THEMES = {
  dark: {
    '--al-frame': 'rgba(38, 35, 46, 0.66)',
    '--al-frame-edge': 'rgba(255, 255, 255, 0.08)',
    '--al-frame-highlight': 'rgba(255, 255, 255, 0.07)',
    '--al-frame-shadow': '0 22px 44px -20px rgba(0, 0, 0, 0.8), 0 6px 16px -8px rgba(0, 0, 0, 0.5)',
    '--al-tile': 'linear-gradient(180deg, #3a3644 0%, #27242f 100%)',
    '--al-tile-edge': 'rgba(255, 255, 255, 0.07)',
    '--al-tile-highlight': 'rgba(255, 255, 255, 0.12)',
    '--al-tile-shadow': '0 4px 10px -4px rgba(0, 0, 0, 0.7)',
    '--al-well': 'rgba(255, 255, 255, 0.08)',
    '--al-ink': '#f4f4f5',
    '--al-muted': 'rgba(244, 244, 245, 0.55)',
    '--al-thumb': 'rgba(255, 255, 255, 0.16)',
    '--al-ring': 'rgba(244, 244, 245, 0.3)',
    '--al-ring-fill': 'rgba(244, 244, 245, 0.05)',
    '--al-hover': 'brightness(1.12)',
    '--al-press': 'brightness(0.85)',
    '--al-active': 'brightness(1.16)',
  },
  light: {
    '--al-frame': 'rgba(240, 240, 243, 0.8)',
    '--al-frame-edge': 'rgba(24, 24, 27, 0.07)',
    '--al-frame-highlight': 'rgba(255, 255, 255, 0.95)',
    '--al-frame-shadow': '0 22px 44px -22px rgba(24, 24, 27, 0.3), 0 6px 16px -10px rgba(24, 24, 27, 0.16)',
    '--al-tile': 'linear-gradient(180deg, #ffffff 0%, #f6f6f8 100%)',
    '--al-tile-edge': 'rgba(24, 24, 27, 0.08)',
    '--al-tile-highlight': 'rgba(255, 255, 255, 1)',
    '--al-tile-shadow': '0 4px 10px -5px rgba(24, 24, 27, 0.25)',
    '--al-well': 'rgba(24, 24, 27, 0.05)',
    '--al-ink': '#27272a',
    '--al-muted': 'rgba(39, 39, 42, 0.55)',
    '--al-thumb': 'rgba(24, 24, 27, 0.16)',
    '--al-ring': 'rgba(24, 24, 27, 0.28)',
    '--al-ring-fill': 'transparent',
    '--al-hover': 'brightness(0.97)',
    '--al-press': 'brightness(0.92)',
    '--al-active': 'none',
  },
};

const HIDDEN = {
  pop: { above: 'translate3d(0, -12px, 0) scale(0.8)', below: 'translate3d(0, 12px, 0) scale(0.8)' },
  slide: { above: 'translate3d(0, -28px, 0) scale(0.98)', below: 'translate3d(0, 28px, 0) scale(0.98)' },
  fade: { above: 'translate3d(0, -4px, 0)', below: 'translate3d(0, 4px, 0)' },
};

const SPRING =
  'linear(0, 0.0603, 0.2033, 0.3821, 0.5633, 0.7258, 0.8584, 0.9574, 1.0242, 1.0634, 1.0809, 1.0828, 1.0747, 1.0613, 1.046, 1.0313, 1.0186, 1.0085, 1.0012, 0.9965, 0.994, 0.9931, 0.9933, 0.9941, 0.9953, 0.9966, 0.9978, 0.9988, 1)';

const smootherstep = (t) => t * t * t * (t * (t * 6 - 15) + 10);

const FADE_MASK = (() => {
  const steps = [0, 0.15, 0.3, 0.45, 0.6, 0.75, 0.9, 1];
  const top = steps.map((t) => `rgba(0, 0, 0, ${smootherstep(t).toFixed(3)}) calc(var(--al-fade-top) * ${t})`);
  const bottom = [...steps]
    .reverse()
    .map((t) => `rgba(0, 0, 0, ${smootherstep(t).toFixed(3)}) calc(100% - var(--al-fade-bottom) * ${t})`);
  return `linear-gradient(to bottom, ${[...top, ...bottom].join(', ')})`;
})();

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const px = (v) => (typeof v === 'number' ? `${v}px` : v);

function defaultRow(item) {
  const e = item !== null && typeof item === 'object' ? item : { title: item };
  return `
    ${e.image ? `<span class="animated-list__lead"><img src="${esc(e.image)}" alt="" draggable="false"></span>` : ''}
    <span class="animated-list__text">
      <span class="animated-list__title">${esc(e.title)}</span>
      ${e.description ? `<span class="animated-list__description">${esc(e.description)}</span>` : ''}
    </span>
    ${e.meta ? `<span class="animated-list__meta">${esc(e.meta)}</span>` : ''}`;
}

export function createAnimatedList({
  items = [],
  onItemSelect,
  renderItem = defaultRow,
  signature, // (item) => string; row markup is rebuilt only when this changes (default: always)
  update, // (rowContentEl, item, index, selected) => void, called for existing rows on every setItems
  selectOnHover = true,
  enableArrowNavigation = true,
  loop = false,
  animation = 'pop',
  stagger = 0.05,
  showGradients = true,
  fadeSize = 56,
  displayScrollbar = true,
  frame = true,
  theme = 'dark',
  accentColor,
  radius = 14,
  gap = 8,
  width = 420,
  maxHeight = 440,
  className = '',
  itemClassName = '',
} = {}) {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const mode = animation === 'none' || !HIDDEN[animation] ? 'none' : reduced ? 'fade' : animation;
  const springEase = CSS.supports?.('transition-timing-function', 'linear(0, 1)')
    ? SPRING
    : 'cubic-bezier(0.34, 1.4, 0.64, 1)';
  const transition = `transform 620ms ${springEase}, opacity 300ms cubic-bezier(0.22, 1, 0.36, 1), filter 200ms ease`;

  const root = document.createElement('div');
  root.className = `animated-list${frame ? ' animated-list--framed' : ''} ${className}`.trim();
  if (mode !== 'none') root.setAttribute('data-animated', '');
  Object.entries(THEMES[theme] ?? THEMES.dark).forEach(([k, v]) => root.style.setProperty(k, v));
  root.style.setProperty('--al-radius', `${Math.max(0, radius)}px`);
  root.style.setProperty('--al-gap', `${Math.max(0, gap)}px`);
  root.style.setProperty('--al-width', px(width));
  root.style.setProperty('--al-accent', accentColor || 'var(--al-ink)');
  if (accentColor) {
    root.style.setProperty('--al-ring', accentColor);
    root.style.setProperty('--al-ring-fill', `color-mix(in srgb, ${accentColor} 8%, transparent)`);
  }
  root.innerHTML = `
    <div class="animated-list__viewport${displayScrollbar ? '' : ' animated-list__viewport--bare'}" role="listbox" tabindex="0">
      <div class="animated-list__track">
        <span class="animated-list__indicator" aria-hidden="true"><span class="animated-list__ring"></span></span>
      </div>
    </div>
    ${frame ? '<span class="animated-list__frame-rim" aria-hidden="true"></span>' : ''}`;

  const viewport = root.querySelector('.animated-list__viewport');
  const track = root.querySelector('.animated-list__track');
  const indicator = root.querySelector('.animated-list__indicator');
  const ring = root.querySelector('.animated-list__ring');
  viewport.style.maxHeight = px(maxHeight);
  if (showGradients) viewport.style.maskImage = viewport.style.webkitMaskImage = FADE_MASK;

  /** key -> { el, content, item, sig } */
  const rows = new Map();
  let current = []; // items in order
  let selectedKey = null;
  let engaged = false;
  let navigating = false;
  let pointer = [0, 0];
  let leaving = 0;

  // -------------------------------------------------- pose helpers
  const pose = (el, state) => {
    el.dataset.state = state;
    const t = mode !== 'none' && state !== 'in' ? HIDDEN[mode][state] : '';
    el.style.transform = t;
    el.style.opacity = t ? '0' : '';
  };

  // -------------------------------------------------- selection indicator (critically-damped-ish spring)
  const motion = { y: 0, h: 0, vy: 0, vh: 0, ty: 0, th: 0, ready: false };
  let raf = 0;
  let last = 0;
  const write = () => {
    indicator.style.transform = `translate3d(0, ${motion.y.toFixed(2)}px, 0)`;
    indicator.style.height = `${motion.h.toFixed(2)}px`;
  };
  const tick = (now) => {
    raf = 0;
    const dt = Math.min(0.05, (now - last) / 1000 || 0);
    last = now;
    const omega = 30;
    const zeta = 0.78;
    const steps = Math.max(1, Math.ceil(dt / (1 / 240)));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      motion.vy += (omega * omega * (motion.ty - motion.y) - 2 * zeta * omega * motion.vy) * h;
      motion.vh += (omega * omega * (motion.th - motion.h) - 2 * zeta * omega * motion.vh) * h;
      motion.y += motion.vy * h;
      motion.h += motion.vh * h;
    }
    const moving =
      Math.abs(motion.ty - motion.y) > 0.05 ||
      Math.abs(motion.th - motion.h) > 0.05 ||
      Math.abs(motion.vy) + Math.abs(motion.vh) > 0.5;
    if (!moving) {
      motion.y = motion.ty;
      motion.h = motion.th;
      motion.vy = motion.vh = 0;
    }
    write();
    if (moving) raf = requestAnimationFrame(tick);
  };
  function place(snap) {
    const row = selectedKey !== null ? rows.get(selectedKey) : null;
    if (!row || row.leaving) {
      indicator.style.opacity = '0';
      motion.ready = false;
      return;
    }
    indicator.style.opacity = '1';
    motion.ty = row.el.offsetTop;
    motion.th = row.el.offsetHeight;
    if (snap || reduced || !motion.ready) {
      Object.assign(motion, { y: motion.ty, h: motion.th, vy: 0, vh: 0, ready: true });
      write();
      return;
    }
    if (!raf) {
      last = performance.now();
      raf = requestAnimationFrame(tick);
    }
  }

  // -------------------------------------------------- scroll fades
  const fades = { top: '', bottom: '' };
  function updateFades() {
    const span = Math.max(1, fadeSize);
    const { scrollTop, scrollHeight, clientHeight } = viewport;
    const top = showGradients ? Math.min(span, Math.max(0, scrollTop)) : 0;
    const bottom = showGradients ? Math.min(span, Math.max(0, scrollHeight - clientHeight - scrollTop)) : 0;
    const nt = `${top.toFixed(1)}px`;
    const nb = `${bottom.toFixed(1)}px`;
    if (nt !== fades.top) viewport.style.setProperty('--al-fade-top', (fades.top = nt));
    if (nb !== fades.bottom) viewport.style.setProperty('--al-fade-bottom', (fades.bottom = nb));
  }

  // -------------------------------------------------- selection
  const keyOf = (item, index) => (item && typeof item === 'object' && item.id !== undefined ? String(item.id) : `#${index}`);

  function applySelectionAttrs() {
    current.forEach((item, i) => {
      const row = rows.get(keyOf(item, i));
      if (!row) return;
      const on = keyOf(item, i) === selectedKey;
      row.el.setAttribute('aria-selected', String(on));
      if (on) row.el.setAttribute('data-selected', '');
      else row.el.removeAttribute('data-selected');
    });
  }

  function select(key, { scroll = false } = {}) {
    if (key === selectedKey) return;
    selectedKey = key;
    applySelectionAttrs();
    place(false);
    const row = key !== null ? rows.get(key) : null;
    if (scroll && row) {
      const top = row.el.offsetTop + track.offsetTop;
      const bottom = top + row.el.offsetHeight;
      const room = Math.max(0, (viewport.clientHeight - row.el.offsetHeight) / 2);
      const margin = Math.min(showGradients ? Math.max(12, fadeSize) : 12, room);
      if (top < viewport.scrollTop + margin) viewport.scrollTo({ top: Math.max(0, top - margin), behavior: 'smooth' });
      else if (bottom > viewport.scrollTop + viewport.clientHeight - margin)
        viewport.scrollTo({ top: bottom - viewport.clientHeight + margin, behavior: 'smooth' });
    }
  }

  const indexOfKey = (key) => current.findIndex((it, i) => keyOf(it, i) === key);

  // -------------------------------------------------- rows
  function makeRow(item, index, key) {
    const el = document.createElement('div');
    el.className = `animated-list__item ${itemClassName}`.trim();
    el.setAttribute('role', 'option');
    el.setAttribute('aria-selected', 'false');
    el.dataset.key = key;
    el.innerHTML = `<span class="al-content" style="display:contents"></span><span class="animated-list__rim" aria-hidden="true"></span>`;
    const content = el.firstElementChild;
    content.innerHTML = renderItem(item, index, false);
    const row = { el, content, item, sig: signature ? signature(item) : null, leaving: false };
    el.addEventListener('click', () => {
      select(key);
      const i = indexOfKey(key);
      if (i >= 0) onItemSelect?.(current[i], i);
    });
    if (selectOnHover) {
      el.addEventListener('pointerenter', () => {
        if (!navigating) select(key);
      });
    }
    return row;
  }

  function setItems(next) {
    current = Array.isArray(next) ? next : [];
    const wanted = new Set();
    let order = 0;
    let cursor = track.firstElementChild; // walks the DOM in step with `current`; indicator is always last
    const skipLeaving = () => {
      while (cursor && cursor !== indicator && rows.get(cursor.dataset.key)?.leaving) cursor = cursor.nextElementSibling;
    };

    current.forEach((item, index) => {
      const key = keyOf(item, index);
      wanted.add(key);
      let row = rows.get(key);
      let fresh = false;
      if (!row || row.leaving) {
        if (row) {
          row.el.remove();
          row.leaving = false;
        }
        row = makeRow(item, index, key);
        rows.set(key, row);
        fresh = true;
      } else {
        const sig = signature ? signature(item) : null;
        if (!signature || sig !== row.sig) {
          row.content.innerHTML = renderItem(item, index, key === selectedKey);
          row.sig = sig;
        }
        row.item = item;
        update?.(row.content, item, index, key === selectedKey);
      }

      skipLeaving();
      if (row.el === cursor) cursor = cursor.nextElementSibling;
      else track.insertBefore(row.el, cursor || indicator);

      if (fresh) {
        if (mode !== 'none') {
          row.el.style.transition = 'none';
          pose(row.el, 'below');
          void row.el.offsetHeight;
          row.el.style.transition = transition;
          const delay = (order++ * Math.max(0, stagger)).toFixed(3);
          row.el.style.transitionDelay = `${delay}s, ${delay}s, 0s`;
          requestAnimationFrame(() => {
            pose(row.el, 'in');
            setTimeout(() => (row.el.style.transitionDelay = ''), 900);
          });
        } else {
          pose(row.el, 'in');
        }
      }
    });

    // leaving rows
    for (const [key, row] of rows) {
      if (wanted.has(key) || row.leaving) continue;
      row.leaving = true;
      leaving++;
      row.el.style.pointerEvents = 'none';
      if (mode !== 'none') pose(row.el, 'above');
      else row.el.style.opacity = '0';
      const done = () => {
        row.el.remove();
        rows.delete(key);
        leaving--;
        if (selectedKey === key) {
          selectedKey = null;
        }
        place(true);
        updateFades();
      };
      setTimeout(done, mode === 'none' ? 0 : 320);
    }

    if (selectedKey !== null && !wanted.has(selectedKey)) selectedKey = null;
    applySelectionAttrs();
    place(false);
    updateFades();
  }

  // -------------------------------------------------- events
  const onKey = (e) => {
    if (!enableArrowNavigation || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    if (!root.isConnected) return;
    const active = document.activeElement;
    const focused = active === viewport;
    const idle = !active || active === document.body || active === document.documentElement;
    if (!focused && !(engaged && idle)) return;
    const count = current.length;
    if (!count) return;
    const index = selectedKey === null ? -1 : indexOfKey(selectedKey);
    let nextIndex = null;
    if (e.key === 'ArrowDown') nextIndex = index < 0 ? 0 : index + 1;
    else if (e.key === 'ArrowUp') nextIndex = index < 0 ? count - 1 : index - 1;
    else if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = count - 1;
    else if ((e.key === 'Enter' || (focused && e.key === ' ')) && index >= 0) {
      e.preventDefault();
      onItemSelect?.(current[index], index);
      return;
    }
    if (nextIndex === null) return;
    e.preventDefault();
    nextIndex = loop ? (nextIndex + count) % count : Math.min(count - 1, Math.max(0, nextIndex));
    navigating = true;
    select(keyOf(current[nextIndex], nextIndex), { scroll: true });
  };
  const onPointerMove = (e) => {
    const moved = e.clientX !== pointer[0] || e.clientY !== pointer[1];
    pointer = [e.clientX, e.clientY];
    if (!navigating || !moved) return;
    navigating = false;
    const row = e.target instanceof Element ? e.target.closest('[data-key]') : null;
    if (row && root.contains(row) && selectOnHover) select(row.dataset.key);
  };
  viewport.addEventListener('scroll', updateFades, { passive: true });
  window.addEventListener('keydown', onKey);
  root.addEventListener('pointerenter', () => (engaged = true));
  root.addEventListener('pointerleave', () => (engaged = false));
  root.addEventListener('pointermove', onPointerMove);
  const resizeObserver = new ResizeObserver(() => {
    place(true);
    updateFades();
  });
  resizeObserver.observe(viewport);
  resizeObserver.observe(track);

  setItems(items);

  return {
    el: root,
    setItems,
    select: (index) => {
      const it = current[index];
      if (it !== undefined) select(keyOf(it, index), { scroll: true });
    },
    getSelectedIndex: () => (selectedKey === null ? -1 : indexOfKey(selectedKey)),
    getRowContent: (id) => rows.get(String(id))?.content || null,
    destroy: () => {
      cancelAnimationFrame(raf);
      resizeObserver.disconnect();
      window.removeEventListener('keydown', onKey);
      root.remove();
    },
  };
}
