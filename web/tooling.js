/**
 * tooling.js — Friendly Updates & Setup view:
 *   - Updates card with "Check for updates", "Update all", Auto-update toggle,
 *     and official GitHub source links (yt-dlp/yt-dlp, ffmpeg/ffmpeg)
 *   - Clean status cards ("Ready", "Not installed")
 *   - One-click automatic Converter engine install button when missing
 *   - Custom binary paths tucked into collapsed "Advanced paths" section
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
  isToolInstalling,
  triggerToolInstall,
  runUpdateCheck,
  triggerApplyUpdates,
  showWhatsNewModal,
} from './app.js';

let refreshing = false;
let saving = false;

function renderUpdatesCard() {
  const uData = state.updates.data;
  const tools = uData?.tools || {};
  const yInfo = tools.ytdlp || null;
  const fInfo = tools.ffmpeg || null;
  const hasAnyUpdate = Boolean(
    (yInfo?.installed && yInfo?.update_available) ||
    (fInfo?.installed && fInfo?.update_available)
  );
  const autoChecked = state.config.auto_update !== false;
  const checking = state.updates.checking;
  const applying = state.updates.applying;

  const renderRow = (info, fallbackLabel, repoLabel, fallbackUrl) => {
    const installed = Boolean(info?.installed);
    const updateAvail = Boolean(installed && info?.update_available);
    const currentV = info?.current_version ? `v${info.current_version}` : (installed ? 'Installed' : 'Not installed');
    const latestV = info?.latest_version ? `v${info.latest_version}` : '—';
    const releaseUrl = safeUrl(info?.release_url || fallbackUrl);

    let badgeHtml = `<span class="chip">Checking…</span>`;
    if (info?.error) {
      badgeHtml = `<span class="chip chip-warning">Offline</span>`;
    } else if (!installed && uData) {
      badgeHtml = `<span class="chip">Not installed</span>`;
    } else if (updateAvail) {
      badgeHtml = `<span class="chip chip-accent">Update: ${escapeHtml(latestV)}</span>`;
    } else if (uData && installed) {
      badgeHtml = `<span class="chip chip-success">Up to date</span>`;
    }

    return `
      <div class="update-row">
        <div class="update-row-info">
          <span class="update-row-title">${escapeHtml(info?.label || fallbackLabel)}</span>
          <span class="update-row-sub">
            ${escapeHtml(currentV)}
            · Official source:
            <a class="inline-link" href="${escapeHtml(releaseUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(repoLabel)}</a>
          </span>
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          ${badgeHtml}
        </div>
      </div>
    `;
  };

  return `
    <div class="card">
      <div class="card-header" style="flex-wrap:wrap;">
        <div>
          <h2 class="card-title">Updates</h2>
          <p class="card-desc">Checks official GitHub releases automatically so everything stays fast and reliable.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          ${state.updates.pendingWhatsNew?.length > 0 ? `
            <button class="btn btn-ghost btn-sm" type="button" id="upd-whats-new-btn">What's New</button>
          ` : ''}
          <button class="btn btn-secondary btn-sm" type="button" id="upd-check-btn" ${checking || applying ? 'disabled' : ''}>
            ${checking ? '<span class="spinner"></span> Checking…' : 'Check for updates'}
          </button>
          ${hasAnyUpdate ? `
            <button class="btn btn-primary btn-sm" type="button" id="upd-apply-btn" ${applying ? 'disabled' : ''}>
              ${applying ? '<span class="spinner"></span> Updating…' : 'Update all'}
            </button>
          ` : ''}
        </div>
      </div>

      <div style="display:flex;flex-direction:column;gap:10px;">
        ${renderRow(yInfo, 'Video Downloader engine', 'yt-dlp/yt-dlp', 'https://github.com/yt-dlp/yt-dlp/releases')}
        ${renderRow(fInfo, 'Video Converter engine', 'ffmpeg/ffmpeg', 'https://github.com/ffmpeg/ffmpeg')}

        <div class="form-actions" style="padding-top:10px;border-top:1px solid var(--border-subtle);margin-top:4px;">
          <label class="toggle">
            <input type="checkbox" id="cfg-auto-update" ${autoChecked ? 'checked' : ''} />
            <span>Auto-update automatically</span>
          </label>
          <span class="field-hint">
            ${uData?.checked_at ? `Last checked: ${escapeHtml(new Date(uData.checked_at).toLocaleString())}` : 'Checks on startup'}
          </span>
        </div>
      </div>
    </div>
  `;
}

function renderToolCard(key, displayName, installKey, defaultInstallCmd) {
  const info = state.tools[key];
  const found = Boolean(info?.found);
  const installing = installKey ? isToolInstalling(installKey) : false;
  const installEntry = installKey ? state.installingTools[installKey] : null;
  const statusLabel = installing
    ? 'Installing…'
    : !info
      ? 'Checking…'
      : found
        ? 'Ready'
        : 'Not installed';
  const badgeClass = installing
    ? 'chip-warning'
    : !info
      ? ''
      : found
        ? 'chip-success'
        : 'chip-danger';
  const sourceLabel = info?.source === 'custom'
    ? 'Custom path'
    : found
      ? 'Detected automatically'
      : 'Missing';
  const installCmd = info?.install_cmd || defaultInstallCmd;
  const dlUrl = safeUrl(info?.download_url);

  return `
    <div class="tool-card">
      <div class="tool-card-header">
        <span class="tool-card-name">${escapeHtml(displayName)}</span>
        <span class="chip ${badgeClass}">${escapeHtml(statusLabel)}</span>
      </div>

      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
        <span class="chip">${escapeHtml(sourceLabel)}</span>
        ${info?.version ? `<span class="chip">v${escapeHtml(info.version)}</span>` : ''}
      </div>

      ${installing && installEntry ? `
        <div class="progress-wrap">
          <div class="progress-track">
            <div class="progress-fill running" style="width:${Math.max(8, Number(installEntry.progress) || 12)}%"></div>
          </div>
          <div class="progress-stats">
            <span>Installing automatically…</span>
            <span>Please wait</span>
          </div>
        </div>
      ` : ''}

      ${info && !found && !installing ? `
        ${installKey && state.wingetAvailable ? `
          <button class="btn btn-primary btn-sm" type="button" data-install-tool="${escapeHtml(installKey)}" style="width:100%;">
            Install ${escapeHtml(displayName)} Automatically
          </button>
        ` : ''}

        <div class="install-box">
          <code>${escapeHtml(installCmd)}</code>
          <button class="btn btn-secondary btn-sm" type="button" data-copy-cmd="${escapeHtml(installCmd)}">Copy</button>
        </div>

        <div class="field-hint">
          ${state.wingetAvailable ? 'Or run this command in Terminal.' : 'Run in PowerShell / Terminal, then click Check Again.'}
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
  const ffmpegMissing = state.tools.ffmpeg && !state.tools.ffmpeg.found;
  const ffmpegInstalling = isToolInstalling('ffmpeg');

  container.innerHTML = `
    ${renderUpdatesCard()}

    ${ffmpegMissing && state.wingetAvailable ? `
      <div class="banner banner-info">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
          <polyline points="7 10 12 15 17 10"></polyline>
          <line x1="12" y1="15" x2="12" y2="3"></line>
        </svg>
        <div class="banner-body">
          <div class="banner-title">${ffmpegInstalling ? 'Installing Converter engine…' : 'One-click Converter setup'}</div>
          <div>${ffmpegInstalling ? 'Your app will update automatically when done — no restart needed.' : 'Unlocks 1080p+ video merging, MP3/FLAC downloads, and all Video Converter tools.'}</div>
        </div>
        <div class="banner-actions">
          <button class="btn btn-primary btn-sm" type="button" data-install-tool="ffmpeg" ${ffmpegInstalling ? 'disabled' : ''}>
            ${ffmpegInstalling ? '<span class="spinner"></span> Installing…' : 'Install Converter Engine'}
          </button>
        </div>
      </div>
    ` : ''}

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">System Status</h2>
          <p class="card-desc">Background engines powering Video Downloader &amp; Converter.</p>
        </div>
        <button class="btn btn-secondary btn-sm" type="button" id="tool-refresh-btn" ${refreshing ? 'disabled' : ''}>
          ${refreshing ? '<span class="spinner"></span> Checking…' : 'Check Again'}
        </button>
      </div>

      <div class="tool-cards">
        ${renderToolCard('ytdlp', 'Downloader Engine', 'yt-dlp', 'winget install yt-dlp.yt-dlp')}
        ${renderToolCard('ffmpeg', 'Converter Engine', 'ffmpeg', 'winget install Gyan.FFmpeg')}
        ${renderToolCard('ffprobe', 'Media Inspector', null, 'winget install Gyan.FFmpeg')}
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Save Folder &amp; Preferences</h2>
          <p class="card-desc">Choose where your downloaded and converted files are saved.</p>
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

        <details class="advanced-details">
          <summary>Advanced paths (override detected engines)</summary>
          <div class="advanced-body">
            <div class="field-hint">Leave blank to let the app find each engine automatically.</div>

            <div class="field">
              <label class="field-label" for="cfg-ytdlp-path">Custom yt-dlp path</label>
              <input class="input input-mono" id="cfg-ytdlp-path" type="text" value="${escapeHtml(cfg.ytdlp_path || '')}" placeholder="Auto-detect" />
            </div>

            <div class="field">
              <label class="field-label" for="cfg-ffmpeg-path">Custom ffmpeg path</label>
              <input class="input input-mono" id="cfg-ffmpeg-path" type="text" value="${escapeHtml(cfg.ffmpeg_path || '')}" placeholder="Auto-detect" />
            </div>

            <div class="field">
              <label class="field-label" for="cfg-ffprobe-path">Custom ffprobe path</label>
              <input class="input input-mono" id="cfg-ffprobe-path" type="text" value="${escapeHtml(cfg.ffprobe_path || '')}" placeholder="Auto-detect" />
            </div>
          </div>
        </details>

        <div class="form-actions" style="border-top:1px solid var(--border-subtle);padding-top:14px;">
          <span class="field-hint">Saved automatically on this computer.</span>
          <button class="btn btn-primary" type="button" id="cfg-save-btn" ${saving ? 'disabled' : ''}>
            ${saving ? '<span class="spinner"></span> Saving…' : 'Save Preferences'}
          </button>
        </div>
      </div>
    </div>
  `;

  bindToolingEvents(container);
}

function bindToolingEvents(container) {
  container.querySelector('#upd-whats-new-btn')?.addEventListener('click', () => {
    showWhatsNewModal(state.updates.pendingWhatsNew);
  });

  container.querySelector('#upd-check-btn')?.addEventListener('click', async () => {
    const res = await runUpdateCheck(true, false);
    if (res) {
      const tools = res.tools || {};
      const any = (tools.ytdlp?.installed && tools.ytdlp?.update_available) ||
                  (tools.ffmpeg?.installed && tools.ffmpeg?.update_available);
      showToast(any ? 'Updates are available!' : 'Everything is up to date!', 'success');
    }
  });

  container.querySelector('#upd-apply-btn')?.addEventListener('click', () => {
    triggerApplyUpdates(undefined, false);
  });

  container.querySelector('#cfg-auto-update')?.addEventListener('change', async (e) => {
    const enabled = e.target.checked;
    state.config.auto_update = enabled;
    try {
      const updated = await api.updateConfig({ auto_update: enabled });
      state.config = { ...state.config, ...updated };
      showToast(enabled ? 'Auto-update turned on.' : 'Auto-update turned off.', 'success', 2500);
    } catch (err) {
      showToast(`Could not save setting: ${err.message}`, 'error');
    }
  });

  container.querySelectorAll('[data-install-tool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      triggerToolInstall(btn.dataset.installTool || 'ffmpeg');
    });
  });

  container.querySelectorAll('[data-copy-cmd]').forEach((btn) => {
    btn.addEventListener('click', () => {
      copyToClipboard(btn.dataset.copyCmd || '', 'Command copied!');
    });
  });

  container.querySelector('#tool-refresh-btn')?.addEventListener('click', async () => {
    refreshing = true;
    renderToolingView();
    await refreshToolsStatus(true);
    refreshing = false;
    renderToolingView();
    showToast('System status updated.', 'success');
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
      showToast('Preferences saved!', 'success');
    } catch (err) {
      showToast(`Failed to save preferences: ${err.message}`, 'error');
    } finally {
      saving = false;
      renderToolingView();
    }
  });
}

export function initToolingView() {
  renderToolingView();
}
