/**
 * app.js — Shared app state, safe escaping helpers, navigation, toasts,
 *          Downloads & Queue view, one-click tool install trigger,
 *          seamless GitHub auto-update check & "While you were away" modal,
 *          SSE live updates, and bootstrap.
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
    auto_update: true,
  },
  tools: {
    ytdlp: null,
    ffmpeg: null,
    ffprobe: null,
  },
  wingetAvailable: false,
  installingTools: {}, // { ffmpeg?: { jobId, status, progress, error }, 'yt-dlp'?: ... }
  updates: {
    checking: false,
    applying: false,
    updateJobIds: new Set(),
    data: null, // payload from /api/updates/check
    pendingWhatsNew: [],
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
    title: 'Video Downloader',
    subtitle: 'Paste a link to automatically preview details, pick quality, and download.',
  },
  ffmpeg: {
    title: 'Video Converter',
    subtitle: 'Convert, trim, shrink, extract audio, remove sound, make GIFs, or combine clips.',
  },
  queue: {
    title: 'Downloads & Queue',
    subtitle: 'Track live downloads, conversions, and automatic updates.',
  },
  tooling: {
    title: 'Updates & Setup',
    subtitle: 'Automatic updates from official GitHub releases, system status, and save folder.',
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

// --- Updating Banner & "While you were away" Modal ---

function updateBannerVisibility() {
  const banner = document.getElementById('update-banner');
  if (!banner) return;
  banner.classList.toggle('hidden', !state.updates.applying);
}

function parseSummaryBullets(summary) {
  if (!summary) return ['Bug fixes and improvements from the official release.'];
  const lines = String(summary)
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^[-*•]\s*/, '').replace(/^#+\s*/, ''))
    .filter((l) => l.length > 0 && !l.startsWith('http'));
  const clean = lines.slice(0, 4).map((l) => (l.length > 160 ? `${l.slice(0, 157)}…` : l));
  return clean.length > 0 ? clean : ['Latest improvements and fixes from the official release.'];
}

export function showWhatsNewModal(items) {
  const list = Array.isArray(items) ? items : state.updates.pendingWhatsNew;
  if (!list || list.length === 0) return;

  const modal = document.getElementById('whats-new-modal');
  const body = document.getElementById('whats-new-body');
  if (!modal || !body) return;

  body.innerHTML = list.map((item) => {
    const label = item.label || (item.tool === 'ffmpeg' ? 'Video Converter engine' : 'Video Downloader engine');
    const oldV = item.old_version ? `v${item.old_version}` : 'previous';
    const newV = item.new_version ? `v${item.new_version}` : 'latest';
    const bullets = parseSummaryBullets(item.summary);
    const notesUrl = safeUrl(item.notes_url);

    return `
      <div class="whats-new-item">
        <div class="whats-new-item-top">
          <span class="whats-new-name">${escapeHtml(label)}</span>
          <span class="chip chip-success">${escapeHtml(oldV)} → ${escapeHtml(newV)}</span>
        </div>
        <ul class="whats-new-bullets">
          ${bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}
        </ul>
        ${notesUrl ? `<a class="inline-link" style="font-size:12px;" href="${escapeHtml(notesUrl)}" target="_blank" rel="noopener noreferrer">Read release notes on GitHub</a>` : ''}
      </div>
    `;
  }).join('');

  modal.classList.remove('hidden');
}

function hideWhatsNewModal() {
  const modal = document.getElementById('whats-new-modal');
  if (modal) modal.classList.add('hidden');
}

export async function runUpdateCheck(force = false, allowAutoApply = false) {
  if (state.updates.checking) return state.updates.data;
  state.updates.checking = true;
  if (state.activeView === 'tooling') renderToolingView();

  try {
    const res = await api.checkUpdates(force);
    state.updates.data = res;
    if (typeof res?.auto_update === 'boolean') {
      state.config.auto_update = res.auto_update;
    }
    const pending = Array.isArray(res?.pending_whats_new) ? res.pending_whats_new : [];
    state.updates.pendingWhatsNew = pending;
    if (pending.length > 0) {
      showWhatsNewModal(pending);
    }

    // Automatically apply updates if enabled and installed components have updates
    if (allowAutoApply && state.config.auto_update) {
      const toolsObj = res?.tools || {};
      const updatable = [];
      if (toolsObj.ytdlp?.installed && toolsObj.ytdlp?.update_available) updatable.push('yt-dlp');
      if (toolsObj.ffmpeg?.installed && toolsObj.ffmpeg?.update_available) updatable.push('ffmpeg');
      if (updatable.length > 0) {
        await triggerApplyUpdates(updatable, true);
      }
    }
    return res;
  } catch {
    // Non-blocking: silently ignore offline check failures on startup
    if (force) showToast('Could not reach GitHub right now. Try again later.', 'warning');
    return null;
  } finally {
    state.updates.checking = false;
    if (state.activeView === 'tooling') renderToolingView();
  }
}

export async function triggerApplyUpdates(tools = undefined, silent = false) {
  if (state.updates.applying) return;
  state.updates.applying = true;
  updateBannerVisibility();
  if (state.activeView === 'tooling') renderToolingView();

  try {
    const res = await api.applyUpdates(tools);
    const jobs = Array.isArray(res?.jobs) ? res.jobs : [];
    if (jobs.length === 0) {
      state.updates.applying = false;
      updateBannerVisibility();
      if (!silent) showToast(res?.message || 'Everything is already up to date!', 'success');
      if (state.activeView === 'tooling') renderToolingView();
      return;
    }
    state.updates.updateJobIds = new Set(jobs.map((j) => j.id).filter(Boolean));
    if (!silent) showToast('Updating software from official GitHub sources…', 'info');
  } catch (err) {
    state.updates.applying = false;
    updateBannerVisibility();
    if (!silent) showToast(`Update could not start: ${err.message}`, 'error');
    if (state.activeView === 'tooling') renderToolingView();
  }
}

// --- Tool Status & One-Click Install ---

export function applyToolsPayload(data) {
  if (!data) return;
  state.tools = {
    ytdlp: data.ytdlp || null,
    ffmpeg: data.ffmpeg || null,
    ffprobe: data.ffprobe || null,
  };
  if (typeof data.winget_available === 'boolean') {
    state.wingetAvailable = data.winget_available;
  }

  if (state.tools.ffmpeg?.found && state.installingTools.ffmpeg) {
    delete state.installingTools.ffmpeg;
    showToast('Converter engine installed and ready to use!', 'success', 5000);
  }
  if (state.tools.ytdlp?.found && state.installingTools['yt-dlp']) {
    delete state.installingTools['yt-dlp'];
    showToast('Downloader engine installed and ready to use!', 'success', 5000);
  }

  updateToolPills();
  renderToolingView();
}

export function isToolInstalling(toolName) {
  const entry = state.installingTools[toolName];
  return Boolean(entry && (entry.status === 'starting' || entry.status === 'queued' || entry.status === 'running'));
}

export async function triggerToolInstall(toolName = 'ffmpeg') {
  if (isToolInstalling(toolName)) return;

  state.installingTools[toolName] = {
    jobId: null,
    status: 'starting',
    progress: 0,
    error: null,
  };
  updateToolPills();
  renderToolingView();

  try {
    const res = await api.installTool(toolName);
    const job = res?.job || null;
    state.installingTools[toolName] = {
      jobId: job?.id || null,
      status: job?.status || 'queued',
      progress: Number(job?.progress) || 5,
      error: null,
    };
    const friendly = toolName === 'ffmpeg' ? 'Converter engine' : 'Downloader engine';
    showToast(`Installing ${friendly} automatically…`, 'info', 4500);
    updateToolPills();
    renderToolingView();
  } catch (err) {
    delete state.installingTools[toolName];
    showToast(`Auto-install could not start: ${err.message}`, 'error', 5500);
    updateToolPills();
    renderToolingView();
  }
}

export function updateToolPills() {
  const pillYtdlp = document.getElementById('pill-ytdlp');
  const pillFfmpeg = document.getElementById('pill-ffmpeg');

  const applyPill = (el, info, installKey, friendlyLabel) => {
    if (!el) return;
    const dot = el.querySelector('.status-dot');
    const stateEl = el.querySelector('.tool-pill-state');
    if (isToolInstalling(installKey)) {
      dot.className = 'status-dot dot-warn';
      stateEl.textContent = 'Installing…';
      el.title = `Installing ${friendlyLabel}…`;
      return;
    }
    if (!info) {
      dot.className = 'status-dot dot-pending';
      stateEl.textContent = 'Checking…';
      return;
    }
    if (info.found) {
      dot.className = 'status-dot dot-ok';
      stateEl.textContent = 'Ready';
    } else {
      dot.className = 'status-dot dot-err';
      stateEl.textContent = 'Not installed';
    }
    el.title = info.found
      ? `${friendlyLabel} is ready`
      : `${friendlyLabel} is not installed — click to install`;
  };

  applyPill(pillYtdlp, state.tools.ytdlp, 'yt-dlp', 'Downloader');
  applyPill(pillFfmpeg, state.tools.ffmpeg, 'ffmpeg', 'Converter');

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
    applyToolsPayload(data);
    return state.tools;
  } catch (err) {
    showToast(`Failed to check status: ${err.message}`, 'error');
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
    showToast(`Failed to load preferences: ${err.message}`, 'error');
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

// --- Downloads & Queue View ---

function renderJobCard(job, isHistory = false) {
  const pct = Math.max(0, Math.min(100, Number(job.progress) || 0));
  const logs = Array.isArray(job.logs) ? job.logs : [];
  const isExpanded = state.expandedLogs.has(job.id);
  const canCancel = !isHistory && (job.status === 'queued' || job.status === 'running');
  const canDelete = !isHistory && !canCancel;
  const openTarget = job.output_path || job.output_dir || '';
  const toolLabel = job.tool === 'ffmpeg'
    ? 'Converter'
    : (job.tool === 'installer' || job.tool === 'updater')
      ? 'Update'
      : 'Downloader';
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
            <span class="job-title">${escapeHtml(job.title || job.kind || 'Task')}</span>
          </div>
          <div class="job-meta">
            ${job.kind ? `<span>${escapeHtml(job.kind)}</span>` : ''}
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
  const stagedCount = state.jobs.filter((j) => j.status === 'queued' && j.meta?.staged).length;
  const activeCount = state.jobs.filter((j) => j.status === 'queued' || j.status === 'running').length;
  const finishedCount = state.jobs.filter((j) => j.status !== 'queued' && j.status !== 'running').length;

  container.innerHTML = `
    ${isQueue && stagedCount > 0 ? `
      <div class="staged-banner">
        <span class="staged-banner-text"><strong>${stagedCount} item${stagedCount === 1 ? '' : 's'} waiting in your queue</strong> — ready to download and convert together.</span>
        <button class="btn btn-primary btn-sm" type="button" id="btn-start-queue">Start Queue (${stagedCount})</button>
      </div>
    ` : ''}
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
              : '<div class="empty-state">Your queue is empty. Paste a link in Video Downloader or drop a file in Video Converter.</div>')
          : (state.history.length
              ? state.history.map((h) => renderJobCard(h, true)).join('')
              : '<div class="empty-state">No past runs yet.</div>')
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

  container.querySelector('#btn-start-queue')?.addEventListener('click', async () => {
    try {
      const res = await api.startQueue();
      const count = res?.count || 0;
      await loadJobs();
      showToast(count > 0 ? `Started ${count} queued item${count === 1 ? '' : 's'}!` : 'Queue is already running.', 'success');
    } catch (err) {
      showToast(`Failed to start queue: ${err.message}`, 'error');
    }
  });

  container.querySelector('#btn-clear-finished')?.addEventListener('click', async () => {
    try {
      await api.clearFinishedJobs();
      await loadJobs();
      showToast('Finished items cleared.', 'success');
    } catch (err) {
      showToast(`Failed to clear finished items: ${err.message}`, 'error');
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
            // History item may no longer be in active jobs map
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
    const existingLogs = state.jobs[idx].logs || [];
    state.jobs[idx] = {
      ...state.jobs[idx],
      ...job,
      logs: Array.isArray(job.logs) && job.logs.length > 0 ? job.logs : existingLogs,
    };
  } else {
    state.jobs.unshift({ ...job, logs: Array.isArray(job.logs) ? job.logs : [] });
  }

  for (const [toolKey, entry] of Object.entries(state.installingTools)) {
    if (entry.jobId && entry.jobId === job.id) {
      entry.status = job.status;
      entry.progress = Number(job.progress) || entry.progress;
      entry.error = job.error || null;
      if (job.status === 'failed' || job.status === 'cancelled') {
        showToast(`${toolKey} install ${job.status}: ${job.error || 'See Queue logs for details.'}`, 'error', 6000);
        delete state.installingTools[toolKey];
      }
      updateToolPills();
      renderToolingView();
    }
  }

  if (state.updates.updateJobIds.has(job.id) &&
      (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled')) {
    state.updates.updateJobIds.delete(job.id);
    if (state.updates.updateJobIds.size === 0) {
      state.updates.applying = false;
      updateBannerVisibility();
      if (state.activeView === 'tooling') renderToolingView();
    }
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

function handleUpdatesEvent(payload) {
  if (!payload) return;
  const pending = Array.isArray(payload.pending_whats_new) ? payload.pending_whats_new : [];
  if (pending.length > 0) {
    state.updates.pendingWhatsNew = pending;
    state.updates.applying = false;
    updateBannerVisibility();
    showWhatsNewModal(pending);
  }
  if (payload.tools) {
    state.updates.data = {
      ...(state.updates.data || {}),
      tools: payload.tools,
    };
  }
  if (state.activeView === 'tooling') {
    renderToolingView();
  }
}

// --- Bootstrap ---

function applyTheme(theme) {
  const isLight = theme === 'light';
  document.documentElement.setAttribute('data-theme', isLight ? 'light' : 'dark');
  const label = document.getElementById('theme-toggle-label');
  if (label) label.textContent = isLight ? 'Dark Mode' : 'Light Mode';
  document.querySelector('.theme-icon-sun')?.classList.toggle('hidden', !isLight);
  document.querySelector('.theme-icon-moon')?.classList.toggle('hidden', isLight);
}

async function bootstrap() {
  const savedTheme = (() => {
    try {
      return localStorage.getItem('vdc_theme') || 'dark';
    } catch {
      return 'dark';
    }
  })();
  applyTheme(savedTheme);

  document.getElementById('btn-theme-toggle')?.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    applyTheme(next);
    try {
      localStorage.setItem('vdc_theme', next);
    } catch {
      // ignore storage errors
    }
  });

  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  document.querySelectorAll('[data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.goto));
  });

  document.getElementById('btn-topbar-open-out')?.addEventListener('click', () => {
    openPathInExplorer(state.config.output_dir);
  });

  document.getElementById('whats-new-got-it')?.addEventListener('click', async () => {
    hideWhatsNewModal();
    state.updates.pendingWhatsNew = [];
    try {
      await api.acknowledgeUpdates();
    } catch {
      // ignore acknowledge errors
    }
  });

  initYtdlpView();
  initFfmpegView();
  initToolingView();
  renderQueueView();

  await Promise.all([
    loadConfig(),
    refreshToolsStatus(false),
    loadJobs(),
    loadHistory(),
  ]);
  traySyncFromState();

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
    onToolsUpdate: (data) => {
      applyToolsPayload(data);
    },
    onUpdatesEvent: handleUpdatesEvent,
    onConnectionChange: updateSseIndicator,
  });

  // Non-blocking startup update check from official GitHub releases
  setTimeout(() => {
    runUpdateCheck(false, true);
  }, 600);
}

document.addEventListener('DOMContentLoaded', bootstrap);
