/**
 * tooling.js — Setup / Tools view: detected paths & versions for yt-dlp,
 *              ffmpeg, ffprobe; refresh button; custom path overrides;
 *              default output folder; copyable install commands.
 */

import { api } from './api.js';
import {
  state,
  escapeHtml,
  safeUrl,
  showToast,
  copyToClipboard,
  refreshToolsStatus,
  loadConfig,
} from './app.js';

let refreshing = false;
let saving = false;

function renderToolCard(key, fallbackName, defaultInstallCmd) {
  const info = state.tools[key];
  const found = Boolean(info?.found);
  const version = info?.version ? `v${info.version}` : (found ? 'Installed' : 'Not found');
  const source = info?.source || 'checking';
  const pathText = info?.path || (info ? 'Not detected' : 'Checking…');
  const installCmd = info?.install_cmd || defaultInstallCmd;
  const dlUrl = safeUrl(info?.download_url);

  const badgeClass = !info ? '' : (found ? 'chip-success' : 'chip-danger');
  const sourceLabel = source === 'custom' ? 'Custom path' : source === 'path' ? 'PATH' : source === 'winget' ? 'WinGet' : source;

  return `
    <div class="tool-card">
      <div class="tool-card-header">
        <span class="tool-card-name">${escapeHtml(info?.name || fallbackName)}</span>
        <span class="chip ${badgeClass}">${escapeHtml(info ? version : 'Checking…')}</span>
      </div>

      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <span class="chip">${escapeHtml(found ? `Source: ${sourceLabel}` : 'Missing')}</span>
      </div>

      <div class="tool-card-path">${escapeHtml(pathText)}</div>

      ${info && !found && info.error ? `<div class="field-hint" style="color:#fca5a5;">${escapeHtml(info.error)}</div>` : ''}

      ${info && !found ? `
        <div class="install-box">
          <code>${escapeHtml(installCmd)}</code>
          <button class="btn btn-secondary btn-sm" type="button" data-copy-cmd="${escapeHtml(installCmd)}">Copy</button>
        </div>
        <div class="field-hint">
          Run in PowerShell / Terminal, then click <strong>Refresh Detection</strong>.
          ${dlUrl ? ` · <a class="inline-link" href="${escapeHtml(dlUrl)}" target="_blank" rel="noopener noreferrer">Download page</a>` : ''}
        </div>
      ` : ''}
    </div>
  `;
}

export function renderToolingView() {
  const container = document.getElementById('view-tooling');
  if (!container) return;

  const cfg = state.config || {};

  container.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Detected Binaries</h2>
          <p class="card-desc">Status of yt-dlp, ffmpeg, and ffprobe on this machine.</p>
        </div>
        <button class="btn btn-secondary btn-sm" type="button" id="tool-refresh-btn" ${refreshing ? 'disabled' : ''}>
          ${refreshing ? '<span class="spinner"></span> Checking…' : 'Refresh Detection'}
        </button>
      </div>

      <div class="tool-cards">
        ${renderToolCard('ytdlp', 'yt-dlp', 'winget install yt-dlp.yt-dlp')}
        ${renderToolCard('ffmpeg', 'ffmpeg', 'winget install Gyan.FFmpeg')}
        ${renderToolCard('ffprobe', 'ffprobe', 'winget install Gyan.FFmpeg')}
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Paths &amp; Preferences</h2>
          <p class="card-desc">Leave custom binary paths blank to auto-detect on PATH or common WinGet folders.</p>
        </div>
      </div>

      <div style="display:flex;flex-direction:column;gap:14px;">
        <div class="field">
          <label class="field-label" for="cfg-output-dir">Default Output Folder</label>
          <div class="input-row">
            <input class="input input-mono" id="cfg-output-dir" type="text" value="${escapeHtml(cfg.output_dir || '')}" placeholder="C:\\Users\\...\\Downloads" />
            <button class="btn btn-secondary" type="button" id="cfg-browse-out">Browse…</button>
          </div>
        </div>

        <div class="field">
          <label class="field-label" for="cfg-ytdlp-path">Custom yt-dlp Path (optional)</label>
          <input class="input input-mono" id="cfg-ytdlp-path" type="text" value="${escapeHtml(cfg.ytdlp_path || '')}" placeholder="Auto-detect" />
        </div>

        <div class="field">
          <label class="field-label" for="cfg-ffmpeg-path">Custom ffmpeg Path (optional)</label>
          <input class="input input-mono" id="cfg-ffmpeg-path" type="text" value="${escapeHtml(cfg.ffmpeg_path || '')}" placeholder="Auto-detect" />
        </div>

        <div class="field">
          <label class="field-label" for="cfg-ffprobe-path">Custom ffprobe Path (optional)</label>
          <input class="input input-mono" id="cfg-ffprobe-path" type="text" value="${escapeHtml(cfg.ffprobe_path || '')}" placeholder="Auto-detect" />
        </div>

        <div class="form-actions" style="border-top:1px solid var(--border-subtle);padding-top:14px;">
          <span class="field-hint">Settings are persisted in <code>.data/config.json</code>.</span>
          <button class="btn btn-primary" type="button" id="cfg-save-btn" ${saving ? 'disabled' : ''}>
            ${saving ? '<span class="spinner"></span> Saving…' : 'Save Settings'}
          </button>
        </div>
      </div>
    </div>
  `;

  bindToolingEvents(container);
}

function bindToolingEvents(container) {
  container.querySelectorAll('[data-copy-cmd]').forEach((btn) => {
    btn.addEventListener('click', () => {
      copyToClipboard(btn.dataset.copyCmd || '', 'Install command copied');
    });
  });

  container.querySelector('#tool-refresh-btn')?.addEventListener('click', async () => {
    refreshing = true;
    renderToolingView();
    await refreshToolsStatus(true);
    refreshing = false;
    renderToolingView();
    showToast('Tool detection refreshed.', 'success');
  });

  container.querySelector('#cfg-browse-out')?.addEventListener('click', async () => {
    const outEl = container.querySelector('#cfg-output-dir');
    try {
      const res = await api.pickFolder(outEl?.value || state.config.output_dir || '');
      if (res?.path && outEl) {
        outEl.value = res.path;
      }
    } catch (err) {
      showToast(`Folder picker error: ${err.message}`, 'error');
    }
  });

  container.querySelector('#cfg-save-btn')?.addEventListener('click', async () => {
    const patch = {
      output_dir: container.querySelector('#cfg-output-dir')?.value.trim() || '',
      ytdlp_path: container.querySelector('#cfg-ytdlp-path')?.value.trim() || '',
      ffmpeg_path: container.querySelector('#cfg-ffmpeg-path')?.value.trim() || '',
      ffprobe_path: container.querySelector('#cfg-ffprobe-path')?.value.trim() || '',
    };

    saving = true;
    renderToolingView();
    try {
      const updated = await api.updateConfig(patch);
      state.config = { ...state.config, ...updated };
      await refreshToolsStatus(true);
      await loadConfig();
      showToast('Settings saved and tools re-checked.', 'success');
    } catch (err) {
      showToast(`Failed to save settings: ${err.message}`, 'error');
    } finally {
      saving = false;
      renderToolingView();
    }
  });
}

export function initToolingView() {
  renderToolingView();
}
