/**
 * app.js — Shared app state, safe escaping helpers, navigation, toasts,
 *          Queue & History view, SSE live updates, and bootstrap.
 */

import { api, createEventStream } from './api.js';
import { initYtdlpView, onYtdlpConfigOrToolsChange } from './ytdlp.js';
import { initFfmpegView, onFfmpegConfigOrToolsChange, onFfmpegJobUpdate, onFfmpegJobLog } from './ffmpeg.js';
import { initToolingView, renderToolingView } from './tooling.js';
import { trayJobUpdate, trayJobRemoved, trayViewChanged, traySyncFromState } from './downloadtray.js';

export const state = {
  config: {
    output_dir: '',
    ytdlp_path: '',
    ffmpeg_path: '',
    ffprobe_path: '',
  },
  tools: {
    ytdlp: null,
    ffmpeg: null,
    ffprobe: null,
  },
  jobs: [],
  history: [],
  activeView: 'ytdlp',
  queueSubtab: 'queue',
  expandedLogs: new Set(),
  sseConnected: false,
};

const VIEW_META = {
  ytdlp: {
    title: 'yt-dlp Downloader',
    subtitle: 'Fetch metadata, choose formats, and download videos or audio.',
  },
  ffmpeg: {
    title: 'FFmpeg Studio',
    subtitle: 'Inspect media files, convert formats, trim, compress, extract audio, create GIFs, or merge.',
  },
  queue: {
    title: 'Queue & History',
    subtitle: 'Monitor live download and conversion jobs, view logs, and manage past runs.',
  },
  tooling: {
    title: 'Setup / Tools',
    subtitle: 'Detect binaries, configure custom paths, and set your default output folder.',
  },
};

// --- Safety & Formatting Helpers ---

export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeUrl(url) {
  if (!url) return '';
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
  } catch {
    // ignore invalid URLs
  }
  return '';
}

export function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let val = num;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i += 1;
  }
  return `${val >= 10 || i === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
}

export function formatDuration(seconds) {
  const num = Number(seconds);
  if (!Number.isFinite(num) || num <= 0) return '—';
  const total = Math.floor(num);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function formatTimestamp(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString();
  } catch {
    return String(iso);
  }
}

export function statusChipClass(status) {
  switch (status) {
    case 'completed': return 'chip-success';
    case 'running': return 'chip-accent';
    case 'queued': return 'chip-warning';
    case 'failed':
    case 'cancelled': return 'chip-danger';
    default: return '';
  }
}

export function showToast(message, type = 'info', durationMs = 4200) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.textContent = String(message);
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, durationMs);
}

export async function copyToClipboard(text, label = 'Copied to clipboard') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label, 'success', 2500);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast(label, 'success', 2500);
    } catch {
      showToast('Could not copy automatically. Select and copy manually.', 'warning');
    } finally {
      ta.remove();
    }
  }
}

// --- Navigation ---

export function switchView(viewName) {
  if (!VIEW_META[viewName]) return;
  state.activeView = viewName;

  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });

  document.querySelectorAll('.view').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });

  const meta = VIEW_META[viewName];
  const titleEl = document.getElementById('page-title');
  const subEl = document.getElementById('page-subtitle');
  if (titleEl) titleEl.textContent = meta.title;
  if (subEl) subEl.textContent = meta.subtitle;

  trayViewChanged();

  if (viewName === 'queue') {
    renderQueueView();
  } else if (viewName === 'tooling') {
    renderToolingView();
  }
}

// --- Sidebar Tool Pills & SSE Indicator ---

export function updateToolPills() {
  const pillYtdlp = document.getElementById('pill-ytdlp');
  const pillFfmpeg = document.getElementById('pill-ffmpeg');

  const applyPill = (el, info, fallbackLabel) => {
    if (!el) return;
    const dot = el.querySelector('.status-dot');
    const stateEl = el.querySelector('.tool-pill-state');
    if (!info) {
      dot.className = 'status-dot dot-pending';
      stateEl.textContent = 'Checking…';
      return;
    }
    if (info.found) {
      dot.className = 'status-dot dot-ok';
      stateEl.textContent = info.version ? `v${info.version}` : 'Ready';
    } else {
      dot.className = 'status-dot dot-err';
      stateEl.textContent = 'Missing';
    }
    el.title = info.found
      ? `${fallbackLabel}: ${info.path || 'found'}`
      : `${fallbackLabel} missing — click to configure`;
  };

  applyPill(pillYtdlp, state.tools.ytdlp, 'yt-dlp');
  applyPill(pillFfmpeg, state.tools.ffmpeg, 'FFmpeg');

  onYtdlpConfigOrToolsChange();
  onFfmpegConfigOrToolsChange();
}

function updateSseIndicator(connected) {
  state.sseConnected = connected;
  const el = document.getElementById('sse-indicator');
  if (!el) return;
  const dot = el.querySelector('.status-dot');
  const label = el.querySelector('span:last-child');
  if (connected) {
    dot.className = 'status-dot dot-ok';
    label.textContent = 'Live updates on';
  } else {
    dot.className = 'status-dot dot-warn';
    label.textContent = 'Reconnecting…';
  }
}

function updateQueueBadge() {
  const badge = document.getElementById('nav-queue-badge');
  if (!badge) return;
  const activeCount = state.jobs.filter(
    (j) => j.status === 'queued' || j.status === 'running'
  ).length;
  if (activeCount > 0) {
    badge.textContent = String(activeCount);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

// --- Data Loaders ---

export async function refreshToolsStatus(force = false) {
  try {
    const data = force ? await api.refreshTools() : await api.getToolsStatus();
    state.tools = {
      ytdlp: data.ytdlp || null,
      ffmpeg: data.ffmpeg || null,
      ffprobe: data.ffprobe || null,
    };
    updateToolPills();
    renderToolingView();
    return state.tools;
  } catch (err) {
    showToast(`Failed to detect tools: ${err.message}`, 'error');
    return state.tools;
  }
}

export async function loadConfig() {
  try {
    const cfg = await api.getConfig();
    state.config = { ...state.config, ...cfg };
    onYtdlpConfigOrToolsChange();
    onFfmpegConfigOrToolsChange();
    renderToolingView();
  } catch (err) {
    showToast(`Failed to load config: ${err.message}`, 'error');
  }
}

export async function loadJobs() {
  try {
    const data = await api.getJobs();
    state.jobs = Array.isArray(data.jobs) ? data.jobs : [];
    updateQueueBadge();
    if (state.activeView === 'queue') renderQueueView();
  } catch (err) {
    showToast(`Failed to load queue: ${err.message}`, 'error');
  }
}

export async function loadHistory() {
  try {
    const data = await api.getHistory();
    state.history = Array.isArray(data.items) ? data.items : [];
    if (state.activeView === 'queue') renderQueueView();
  } catch (err) {
    showToast(`Failed to load history: ${err.message}`, 'error');
  }
}

export async function openPathInExplorer(path) {
  const target = path || state.config.output_dir;
  if (!target) {
    showToast('No folder path configured yet.', 'warning');
    return;
  }
  try {
    await api.openFolder(target);
  } catch (err) {
    showToast(`Could not open folder: ${err.message}`, 'error');
  }
}

// --- Queue & History View ---

function renderJobCard(job, isHistory = false) {
  const pct = Math.max(0, Math.min(100, Number(job.progress) || 0));
  const logs = Array.isArray(job.logs) ? job.logs : [];
  const isExpanded = state.expandedLogs.has(job.id);
  const canCancel = !isHistory && (job.status === 'queued' || job.status === 'running');
  const canDelete = !isHistory && !canCancel;
  const openTarget = job.output_path || job.output_dir || '';
  const toolLabel = job.tool === 'ffmpeg' ? 'FFmpeg' : 'yt-dlp';
  const speedEta = [
    job.speed ? `${job.speed}` : '',
    job.eta ? `ETA ${job.eta}` : '',
  ].filter(Boolean).join(' · ');

  return `
    <div class="job-card" data-job-id="${escapeHtml(job.id)}">
      <div class="job-top">
        ${job.tool !== 'ffmpeg' && safeUrl(job.meta?.thumbnail || '')
          ? `<img class="job-thumb" src="${escapeHtml(safeUrl(job.meta.thumbnail))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()" />`
          : ''}
        <div class="job-info">
          <div class="job-title-row">
            <span class="chip">${escapeHtml(toolLabel)}</span>
            <span class="chip ${statusChipClass(job.status)}">${escapeHtml(job.status)}</span>
            <span class="job-title">${escapeHtml(job.title || job.kind || 'Job')}</span>
          </div>
          <div class="job-meta">
            ${job.kind ? `<span>Preset: ${escapeHtml(job.kind)}</span>` : ''}
            ${job.created_at ? `<span>${escapeHtml(formatTimestamp(job.created_at))}</span>` : ''}
            ${speedEta ? `<span>${escapeHtml(speedEta)}</span>` : ''}
          </div>
          ${job.error ? `<div class="field-hint" style="color:#fca5a5;margin-top:4px;">${escapeHtml(job.error)}</div>` : ''}
          ${job.output_path ? `<div class="field-hint" style="font-family:var(--font-mono);margin-top:3px;word-break:break-all;">${escapeHtml(job.output_path)}</div>` : ''}
        </div>
        <div class="job-actions">
          ${openTarget ? `<button class="btn btn-ghost btn-sm" type="button" data-action="open" data-path="${escapeHtml(openTarget)}">Open Folder</button>` : ''}
          <button class="btn btn-ghost btn-sm" type="button" data-action="toggle-log" data-id="${escapeHtml(job.id)}">${isExpanded ? 'Hide Logs' : 'Logs'}</button>
          ${canCancel ? `<button class="btn btn-danger btn-sm" type="button" data-action="cancel" data-id="${escapeHtml(job.id)}">Cancel</button>` : ''}
          ${canDelete ? `<button class="btn btn-ghost btn-sm" type="button" data-action="delete" data-id="${escapeHtml(job.id)}">Remove</button>` : ''}
          ${isHistory ? `<button class="btn btn-ghost btn-sm" type="button" data-action="delete-history" data-id="${escapeHtml(job.id)}">Remove</button>` : ''}
        </div>
      </div>

      ${!isHistory || job.status === 'completed' ? `
        <div class="progress-wrap">
          <div class="progress-track">
            <div class="progress-fill ${escapeHtml(job.status)}" style="width: ${pct.toFixed(1)}%"></div>
          </div>
          <div class="progress-stats">
            <span>${pct.toFixed(1)}%</span>
            <span>${escapeHtml(speedEta || (job.status === 'completed' ? 'Done' : job.status))}</span>
          </div>
        </div>
      ` : ''}

      <div class="log-drawer ${isExpanded ? '' : 'hidden'}" id="log-drawer-${escapeHtml(job.id)}">
        <div class="log-viewer" id="log-viewer-${escapeHtml(job.id)}">${
          logs.length
            ? logs.map((l) => escapeHtml(l)).join('\n')
            : '<span class="log-empty">No log output yet.</span>'
        }</div>
      </div>
    </div>
  `;
}

export function renderQueueView() {
  const container = document.getElementById('view-queue');
  if (!container) return;

  const isQueue = state.queueSubtab === 'queue';
  const activeCount = state.jobs.filter((j) => j.status === 'queued' || j.status === 'running').length;
  const finishedCount = state.jobs.filter((j) => j.status !== 'queued' && j.status !== 'running').length;

  container.innerHTML = `
    <div class="card">
      <div class="card-header" style="flex-wrap:wrap;">
        <div class="subtabs" role="tablist">
          <button class="subtab ${isQueue ? 'active' : ''}" type="button" data-subtab="queue">
            Active Queue (${state.jobs.length})
          </button>
          <button class="subtab ${!isQueue ? 'active' : ''}" type="button" data-subtab="history">
            History (${state.history.length})
          </button>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          ${isQueue ? `
            <span class="chip ${activeCount > 0 ? 'chip-accent' : ''}">${activeCount} active</span>
            <button class="btn btn-secondary btn-sm" type="button" id="btn-clear-finished" ${finishedCount === 0 ? 'disabled' : ''}>
              Clear Finished
            </button>
          ` : `
            <button class="btn btn-danger btn-sm" type="button" id="btn-clear-history" ${state.history.length === 0 ? 'disabled' : ''}>
              Clear All History
            </button>
          `}
        </div>
      </div>

      <div class="job-list" id="queue-job-list">
        ${isQueue
          ? (state.jobs.length
              ? state.jobs.map((j) => renderJobCard(j, false)).join('')
              : '<div class="empty-state">No jobs in the queue yet. Start a download in yt-dlp Downloader or a task in FFmpeg Studio.</div>')
          : (state.history.length
              ? state.history.map((h) => renderJobCard(h, true)).join('')
              : '<div class="empty-state">No completed jobs in history yet.</div>')
        }
      </div>
    </div>
  `;

  container.querySelectorAll('[data-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.queueSubtab = btn.dataset.subtab;
      renderQueueView();
    });
  });

  container.querySelector('#btn-clear-finished')?.addEventListener('click', async () => {
    try {
      await api.clearFinishedJobs();
      await loadJobs();
      showToast('Finished jobs cleared.', 'success');
    } catch (err) {
      showToast(`Failed to clear finished jobs: ${err.message}`, 'error');
    }
  });

  container.querySelector('#btn-clear-history')?.addEventListener('click', async () => {
    try {
      await api.clearHistory();
      state.history = [];
      renderQueueView();
      showToast('History cleared.', 'success');
    } catch (err) {
      showToast(`Failed to clear history: ${err.message}`, 'error');
    }
  });

  container.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.action;
      const id = btn.dataset.id;
      const path = btn.dataset.path;

      if (action === 'open') {
        await openPathInExplorer(path);
      } else if (action === 'toggle-log') {
        if (state.expandedLogs.has(id)) {
          state.expandedLogs.delete(id);
      trayJobRemoved(id);
        } else {
          state.expandedLogs.add(id);
          try {
            const res = await api.getJob(id);
            if (res?.job) {
              const target = state.jobs.find((j) => j.id === id);
              if (target) target.logs = res.job.logs || [];
              const hTarget = state.history.find((h) => h.id === id);
              if (hTarget && Array.isArray(res.job.logs)) hTarget.logs = res.job.logs;
            }
          } catch {
            // History item may no longer be in active jobs map — keep existing logs
          }
        }
        renderQueueView();
      } else if (action === 'cancel') {
        try {
          await api.cancelJob(id);
          showToast('Cancel requested.', 'info');
        } catch (err) {
          showToast(`Cancel failed: ${err.message}`, 'error');
        }
      } else if (action === 'delete') {
        try {
          await api.deleteJob(id);
          state.jobs = state.jobs.filter((j) => j.id !== id);
          state.expandedLogs.delete(id);
          updateQueueBadge();
          renderQueueView();
        } catch (err) {
          showToast(`Remove failed: ${err.message}`, 'error');
        }
      } else if (action === 'delete-history') {
        try {
          await api.deleteHistoryItem(id);
          state.history = state.history.filter((h) => h.id !== id);
          state.expandedLogs.delete(id);
          renderQueueView();
        } catch (err) {
          showToast(`Remove failed: ${err.message}`, 'error');
        }
      }
    });
  });
}

// --- Real-time SSE Handlers ---

function upsertJob(job) {
  if (!job || !job.id) return;
  const idx = state.jobs.findIndex((j) => j.id === job.id);
  if (idx >= 0) {
    // Preserve logs if the update event omits them
    const existingLogs = state.jobs[idx].logs || [];
    state.jobs[idx] = {
      ...state.jobs[idx],
      ...job,
      logs: Array.isArray(job.logs) && job.logs.length > 0 ? job.logs : existingLogs,
    };
  } else {
    state.jobs.unshift({ ...job, logs: Array.isArray(job.logs) ? job.logs : [] });
  }
  updateQueueBadge();
  onFfmpegJobUpdate(job);
  trayJobUpdate(job);

  if (state.activeView === 'queue' && state.queueSubtab === 'queue') {
    renderQueueView();
  }
}

function appendJobLog(payload) {
  if (!payload || !payload.id || payload.line === undefined) return;
  const job = state.jobs.find((j) => j.id === payload.id);
  if (job) {
    if (!Array.isArray(job.logs)) job.logs = [];
    job.logs.push(payload.line);
    if (job.logs.length > 500) job.logs.shift();
  }
  onFfmpegJobLog(payload);

  if (state.activeView === 'queue' && state.expandedLogs.has(payload.id)) {
    const viewer = document.getElementById(`log-viewer-${payload.id}`);
    if (viewer) {
      if (viewer.querySelector('.log-empty')) {
        viewer.textContent = '';
      }
      viewer.textContent += (viewer.textContent ? '\n' : '') + String(payload.line);
      viewer.scrollTop = viewer.scrollHeight;
    }
  }
}

// --- Bootstrap ---

async function bootstrap() {
  // Sidebar navigation
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  document.querySelectorAll('[data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.goto));
  });

  document.getElementById('btn-topbar-open-out')?.addEventListener('click', () => {
    openPathInExplorer(state.config.output_dir);
  });

  // Initialize views
  initYtdlpView();
  initFfmpegView();
  initToolingView();
  renderQueueView();

  // Load initial data in parallel
  await Promise.all([
    loadConfig(),
    refreshToolsStatus(false),
    loadJobs(),
    loadHistory(),
  ]);
  traySyncFromState();

  // Connect SSE stream
  createEventStream({
    onJobUpdate: upsertJob,
    onJobLog: appendJobLog,
    onJobRemoved: ({ id }) => {
      state.jobs = state.jobs.filter((j) => j.id !== id);
      state.expandedLogs.delete(id);
      updateQueueBadge();
      if (state.activeView === 'queue') renderQueueView();
    },
    onHistoryUpdate: () => {
      loadHistory();
    },
    onConnectionChange: updateSseIndicator,
  });
}

document.addEventListener('DOMContentLoaded', bootstrap);
