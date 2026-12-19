/**
 * downloadtray.js — Lower-left "On it — downloading…" popup.
 * Shows every yt-dlp download that started in this session as an AnimatedList row
 * (video thumbnail as the icon + live progress bar). Click a row for details,
 * or the header / "Open Downloads" button to jump to the Queue & History page.
 */

import { state, escapeHtml, safeUrl, switchView, openPathInExplorer } from './app.js';
import { api } from './api.js';
import { createAnimatedList } from './animatedlist.js';

const jobs = new Map(); // id -> job (yt-dlp downloads tracked by the tray)
let tray = null; // { el, list, ...refs }
let detailId = null;
let hideTimer = 0;
let dismissed = new Set();

const isActive = (j) => j.status === 'queued' || j.status === 'running';
const pctOf = (j) => (j.status === 'completed' ? 100 : Math.max(0, Math.min(100, Number(j.progress) || 0)));
const thumbOf = (j) => safeUrl(j.meta?.thumbnail || '');

function statusLine(j) {
  switch (j.status) {
    case 'queued':
      return 'Waiting to start…';
    case 'running': {
      const bits = [j.speed, j.eta ? `ETA ${j.eta}` : ''].filter(Boolean);
      return bits.length ? bits.join(' · ') : 'Starting…';
    }
    case 'completed':
      return 'Done · thumbnail embedded';
    case 'cancelled':
      return 'Cancelled';
    default:
      return j.error || 'Failed';
  }
}

const THUMB_FALLBACK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3z"/></svg>`;

function rowMarkup(j) {
  const thumb = thumbOf(j);
  return `
    <span class="animated-list__lead dl-lead">
      ${thumb ? `<img src="${escapeHtml(thumb)}" alt="" referrerpolicy="no-referrer" draggable="false" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'dl-fallback',innerHTML:this.dataset.fb}))" data-fb="${escapeHtml(THUMB_FALLBACK)}">` : `<span class="dl-fallback">${THUMB_FALLBACK}</span>`}
    </span>
    <span class="animated-list__text">
      <span class="animated-list__title">${escapeHtml(j.title || 'Download')}</span>
      <span class="dl-bar"><i data-fill></i></span>
      <span class="animated-list__description" data-sub></span>
    </span>
    <span class="animated-list__meta dl-pct" data-pct></span>`;
}

function patchRow(content, j) {
  const pct = pctOf(j);
  const fill = content.querySelector('[data-fill]');
  if (fill) {
    fill.style.width = `${pct.toFixed(1)}%`;
    fill.parentElement.className = `dl-bar is-${j.status}`;
  }
  const sub = content.querySelector('[data-sub]');
  if (sub) sub.textContent = statusLine(j);
  const pc = content.querySelector('[data-pct]');
  if (pc) pc.textContent = j.status === 'completed' ? '✓' : j.status === 'queued' ? '' : `${Math.round(pct)}%`;
}

function sorted() {
  return [...jobs.values()].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

function build() {
  if (tray) return tray;
  const el = document.createElement('aside');
  el.className = 'dl-tray';
  el.hidden = true;
  el.setAttribute('aria-label', 'Active downloads');
  el.innerHTML = `
    <div class="dl-head" role="button" tabindex="0" title="Open Downloads page">
      <span class="dl-head-icon" data-icon></span>
      <span class="dl-head-text"><strong data-title></strong><small data-sub></small></span>
      <button type="button" class="dl-x" data-close aria-label="Dismiss">×</button>
    </div>
    <div class="dl-overall"><i data-overall></i></div>
    <div class="dl-list-host"></div>
    <div class="dl-detail" hidden></div>`;
  const list = createAnimatedList({
    items: [],
    animation: 'pop',
    theme: 'dark',
    radius: 14,
    gap: 6,
    stagger: 0.04,
    frame: false,
    width: '100%',
    maxHeight: 240,
    fadeSize: 28,
    accentColor: '#60a5fa',
    renderItem: (j) => rowMarkup(j),
    signature: (j) => `${j.title}|${thumbOf(j)}`,
    update: (content, j) => patchRow(content, j),
    onItemSelect: (j) => {
      detailId = detailId === j.id ? null : j.id;
      renderDetail();
    },
  });
  el.querySelector('.dl-list-host').appendChild(list.el);

  const goDownloads = () => {
    state.queueSubtab = 'queue';
    switchView('queue');
  };
  const head = el.querySelector('.dl-head');
  head.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) return;
    goDownloads();
  });
  head.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target === head) {
      e.preventDefault();
      goDownloads();
    }
  });
  el.querySelector('[data-close]').addEventListener('click', dismiss);
  el.addEventListener('pointerenter', () => clearTimeout(hideTimer));
  el.addEventListener('pointerleave', scheduleHide);
  el.querySelector('.dl-detail').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const j = jobs.get(detailId);
    if (btn.dataset.act === 'open') goDownloads();
    else if (btn.dataset.act === 'folder' && j) openPathInExplorer(j.output_path || j.output_dir);
    else if (btn.dataset.act === 'cancel' && j) {
      try {
        await api.cancelJob(j.id);
      } catch {
        /* surfaced via job status */
      }
    }
  });

  document.body.appendChild(el);
  tray = { el, list };
  return tray;
}

function renderDetail() {
  if (!tray) return;
  const box = tray.el.querySelector('.dl-detail');
  const j = detailId ? jobs.get(detailId) : null;
  if (!j) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  const path = j.output_path || '';
  const rows = [
    ['Status', j.status],
    j.speed ? ['Speed', j.speed] : null,
    j.eta ? ['ETA', j.eta] : null,
    j.kind ? ['Preset', j.kind] : null,
    path ? ['File', path] : null,
    j.error ? ['Error', j.error] : null,
  ].filter(Boolean);
  box.hidden = false;
  box.innerHTML = `
    <div class="dl-detail-title">${escapeHtml(j.title || 'Download')}</div>
    <dl>${rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('')}</dl>
    <div class="dl-detail-actions">
      <button type="button" class="btn btn-primary btn-sm" data-act="open">Open Downloads ▸</button>
      ${j.status === 'completed' ? '<button type="button" class="btn btn-ghost btn-sm" data-act="folder">Show in folder</button>' : ''}
      ${isActive(j) ? '<button type="button" class="btn btn-danger btn-sm" data-act="cancel">Cancel</button>' : ''}
    </div>`;
}

function render() {
  const items = sorted().filter((j) => !dismissed.has(j.id));
  const onQueuePage = state.activeView === 'queue';
  if (items.length === 0 || onQueuePage) {
    if (tray) tray.el.hidden = true;
    if (items.length === 0) detailId = null;
    return;
  }
  const t = build();
  const wasHidden = t.el.hidden;
  t.el.hidden = false;
  if (wasHidden) {
    t.el.classList.remove('is-in');
    void t.el.offsetWidth;
    t.el.classList.add('is-in');
  }

  const active = items.filter(isActive);
  const failed = items.filter((j) => j.status === 'failed').length;
  const done = items.filter((j) => j.status === 'completed').length;
  const overall = items.reduce((sum, j) => sum + pctOf(j), 0) / items.length;

  const title = t.el.querySelector('[data-title]');
  const sub = t.el.querySelector('[data-sub]');
  const icon = t.el.querySelector('[data-icon]');
  if (active.length) {
    title.textContent = `On it — downloading ${active.length === 1 ? 'your video' : `${active.length} videos`}`;
    sub.textContent = `${Math.round(overall)}% overall · click for Downloads`;
    icon.innerHTML = '<span class="dl-spin"></span>';
  } else {
    title.textContent = failed && !done ? 'Download failed' : 'All done';
    sub.textContent = `${done} finished${failed ? ` · ${failed} failed` : ''} · click for Downloads`;
    icon.innerHTML = failed && !done ? '✕' : '✓';
  }
  t.el.classList.toggle('is-done', active.length === 0);
  t.el.querySelector('[data-overall]').style.width = `${overall.toFixed(1)}%`;

  t.list.setItems(items);
  renderDetail();
  if (active.length === 0) scheduleHide();
  else clearTimeout(hideTimer);
}

function scheduleHide() {
  clearTimeout(hideTimer);
  if ([...jobs.values()].some(isActive)) return;
  hideTimer = setTimeout(dismiss, 9000);
}

function dismiss() {
  clearTimeout(hideTimer);
  for (const j of jobs.values()) {
    if (!isActive(j)) dismissed.add(j.id);
  }
  for (const id of [...jobs.keys()]) {
    if (dismissed.has(id)) jobs.delete(id);
  }
  detailId = null;
  if (tray) tray.el.hidden = jobs.size === 0;
  render();
}

// ---- public hooks --------------------------------------------------------

/** Called for every SSE job update (and with the jobs returned right after submitting). */
export function trayJobUpdate(job) {
  if (!job?.id || job.tool !== 'ytdlp' || dismissed.has(job.id)) return;
  if (!jobs.has(job.id) && !isActive(job)) return; // only start tracking jobs that are in flight
  jobs.set(job.id, { ...(jobs.get(job.id) || {}), ...job });
  render();
}

export function trayJobRemoved(id) {
  if (jobs.delete(id)) render();
}

export function trayViewChanged() {
  render();
}

export function traySyncFromState() {
  for (const j of state.jobs) trayJobUpdate(j);
}
