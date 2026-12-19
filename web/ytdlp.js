/**
 * ytdlp.js — yt-dlp Downloader view: URLs, metadata probe, preview card,
 *            format presets, custom format picker, subtitles, playlist toggle,
 *            output folder picker, and queue submission.
 */

import { trayJobUpdate } from './downloadtray.js';
import { api } from './api.js';
import {
  state,
  escapeHtml,
  safeUrl,
  formatBytes,
  formatDuration,
  showToast,
  switchView,
} from './app.js';

const PRESETS = [
  { id: 'best_mp4', label: 'Best Video + Audio (MP4)', sub: 'Highest quality MP4' },
  { id: 'audio_mp3', label: 'Audio Only (MP3)', sub: 'Extract MP3 audio' },
  { id: 'audio_m4a', label: 'Audio Only (M4A)', sub: 'Extract M4A audio' },
  { id: 'audio_flac', label: 'Audio Only (FLAC)', sub: 'Lossless FLAC audio' },
  { id: 'custom', label: 'Custom Format', sub: 'Pick from table or expression' },
];

const ytdlpState = {
  urlsText: '',
  preset: 'best_mp4',
  selectedFormatId: '',
  customFormat: '',
  subtitles: false,
  subtitleLangs: 'en',
  embedSubs: false,
  allowPlaylist: false,
  outputDir: '',
  probeData: null,
  probing: false,
  submitting: false,
};

function getUrlList() {
  return ytdlpState.urlsText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function renderBanner() {
  const ytdlp = state.tools.ytdlp;
  const ffmpeg = state.tools.ffmpeg;
  const banners = [];

  if (ytdlp && !ytdlp.found) {
    banners.push(`
      <div class="banner banner-danger">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10"></circle>
          <line x1="12" y1="8" x2="12" y2="12"></line>
          <line x1="12" y1="16" x2="12.01" y2="16"></line>
        </svg>
        <div class="banner-body">
          <div class="banner-title">yt-dlp was not detected</div>
          <div>Configure its path or install it in <button class="inline-link" type="button" data-goto-tools>Setup / Tools</button>.</div>
        </div>
      </div>
    `);
  } else if (ffmpeg && !ffmpeg.found) {
    banners.push(`
      <div class="banner banner-warn">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
          <line x1="12" y1="9" x2="12" y2="13"></line>
          <line x1="12" y1="17" x2="12.01" y2="17"></line>
        </svg>
        <div class="banner-body">
          <div class="banner-title">FFmpeg is missing (optional for single-file downloads)</div>
          <div>Merging separate high-res video+audio streams or extracting MP3/FLAC requires FFmpeg. <button class="inline-link" type="button" data-goto-tools>View install guide</button>.</div>
        </div>
      </div>
    `);
  }

  return banners.join('');
}

function renderPreviewCard() {
  const data = ytdlpState.probeData;
  if (!data) return '';

  const thumb = safeUrl(data.thumbnail);
  const subsList = Array.isArray(data.subtitles) ? data.subtitles : [];

  return `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Fetched Media Info</h2>
          <p class="card-desc">${data.is_playlist ? 'Playlist metadata summary' : 'Single video metadata summary'}</p>
        </div>
        <button class="btn btn-ghost btn-sm" type="button" id="ytdlp-clear-probe">Clear</button>
      </div>
      <div class="media-preview">
        ${thumb
          ? `<img class="media-thumb" src="${escapeHtml(thumb)}" alt="Thumbnail" loading="lazy" />`
          : `<div class="media-thumb-placeholder">No thumbnail</div>`
        }
        <div class="media-meta">
          <h3 class="media-title">${escapeHtml(data.title || 'Untitled')}</h3>
          <div class="meta-chips">
            ${data.uploader ? `<span class="chip chip-accent">${escapeHtml(data.uploader)}</span>` : ''}
            ${data.duration_string || data.duration
              ? `<span class="chip">${escapeHtml(data.duration_string || formatDuration(data.duration))}</span>`
              : ''}
            ${data.is_playlist
              ? `<span class="chip chip-warning">Playlist · ${escapeHtml(data.entry_count || 0)} items</span>`
              : ''}
            ${subsList.length > 0
              ? `<span class="chip">Subs: ${escapeHtml(subsList.slice(0, 6).join(', '))}${subsList.length > 6 ? '…' : ''}</span>`
              : ''}
          </div>
          ${data.url ? `<div class="field-hint" style="font-family:var(--font-mono);word-break:break-all;margin-top:4px;">${escapeHtml(data.url)}</div>` : ''}
        </div>
      </div>
    </div>
  `;
}

function renderFormatPicker() {
  if (ytdlpState.preset !== 'custom') return '';
  const formats = Array.isArray(ytdlpState.probeData?.formats) ? ytdlpState.probeData.formats : [];

  return `
    <div style="display:flex;flex-direction:column;gap:12px;margin-top:12px;">
      <div class="grid-2">
        <div class="field">
          <label class="field-label" for="ytdlp-format-id">Selected Format ID</label>
          <input class="input input-mono" id="ytdlp-format-id" type="text" placeholder="e.g. 137 or 18" value="${escapeHtml(ytdlpState.selectedFormatId)}" />
        </div>
        <div class="field">
          <label class="field-label" for="ytdlp-custom-format">Custom Format Expression (overrides ID)</label>
          <input class="input input-mono" id="ytdlp-custom-format" type="text" placeholder="e.g. bestvideo[height<=1080]+bestaudio/best" value="${escapeHtml(ytdlpState.customFormat)}" />
        </div>
      </div>

      ${formats.length > 0 ? `
        <div class="field">
          <span class="field-label">Available Formats (click a row to select)</span>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Ext</th>
                  <th>Resolution</th>
                  <th>FPS</th>
                  <th>Video / Audio</th>
                  <th>Size</th>
                  <th>Note</th>
                </tr>
              </thead>
              <tbody>
                ${formats.map((f) => `
                  <tr class="${ytdlpState.selectedFormatId === String(f.format_id) ? 'selected' : ''}" data-format-id="${escapeHtml(f.format_id)}" style="cursor:pointer;">
                    <td style="font-family:var(--font-mono);font-weight:600;">${escapeHtml(f.format_id)}</td>
                    <td>${escapeHtml(f.ext || '—')}</td>
                    <td>${escapeHtml(f.resolution || (f.height ? `${f.height}p` : 'audio only'))}</td>
                    <td>${escapeHtml(f.fps || '—')}</td>
                    <td style="font-family:var(--font-mono);font-size:11.5px;">${escapeHtml(f.vcodec || 'none')} / ${escapeHtml(f.acodec || 'none')}</td>
                    <td>${escapeHtml(formatBytes(f.filesize))}</td>
                    <td>${escapeHtml(f.note || '')}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      ` : '<div class="field-hint">Tip: click "Fetch Info" on a URL above to populate available formats here.</div>'}
    </div>
  `;
}

export function renderYtdlpView() {
  const container = document.getElementById('view-ytdlp');
  if (!container) return;

  const effectiveOutDir = ytdlpState.outputDir || state.config.output_dir || '';
  const urlCount = getUrlList().length;

  container.innerHTML = `
    <div id="ytdlp-banners" style="display:flex;flex-direction:column;gap:10px;">
      ${renderBanner()}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Video or Playlist URL(s)</h2>
          <p class="card-desc">Paste one URL per line to queue multiple downloads at once.</p>
        </div>
      </div>

      <div style="display:flex;flex-direction:column;gap:12px;">
        <textarea
          class="textarea"
          id="ytdlp-urls"
          rows="3"
          placeholder="https://www.youtube.com/watch?v=..."
        >${escapeHtml(ytdlpState.urlsText)}</textarea>

        <div class="form-actions">
          <div class="toggle-row">
            <label class="toggle">
              <input type="checkbox" id="ytdlp-allow-playlist" ${ytdlpState.allowPlaylist ? 'checked' : ''} />
              <span>Allow playlists</span>
            </label>
          </div>
          <div style="display:flex;gap:8px;align-items:center;">
            <span class="field-hint" id="ytdlp-url-count">${urlCount > 0 ? `${urlCount} URL${urlCount === 1 ? '' : 's'} ready` : ''}</span>
            <button class="btn btn-secondary" type="button" id="ytdlp-fetch-btn" ${ytdlpState.probing ? 'disabled' : ''}>
              ${ytdlpState.probing ? '<span class="spinner"></span> Fetching…' : 'Fetch Info'}
            </button>
          </div>
        </div>
      </div>
    </div>

    ${renderPreviewCard()}

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Download Preset &amp; Options</h2>
          <p class="card-desc">Choose quality, subtitles, and destination folder.</p>
        </div>
      </div>

      <div class="preset-grid" id="ytdlp-preset-grid">
        ${PRESETS.map((p) => `
          <button
            class="preset-card ${ytdlpState.preset === p.id ? 'selected' : ''}"
            type="button"
            data-preset="${escapeHtml(p.id)}"
          >
            <span class="preset-card-title">${escapeHtml(p.label)}</span>
            <span class="preset-card-sub">${escapeHtml(p.sub)}</span>
          </button>
        `).join('')}
      </div>

      ${renderFormatPicker()}

      <div style="height:16px;"></div>

      <div class="grid-2">
        <div class="field">
          <span class="field-label">Subtitles</span>
          <div class="toggle-row" style="min-height:38px;">
            <label class="toggle">
              <input type="checkbox" id="ytdlp-subtitles" ${ytdlpState.subtitles ? 'checked' : ''} />
              <span>Download subtitles</span>
            </label>
            <label class="toggle">
              <input type="checkbox" id="ytdlp-embed-subs" ${ytdlpState.embedSubs ? 'checked' : ''} ${ytdlpState.subtitles ? '' : 'disabled'} />
              <span>Embed in video</span>
            </label>
          </div>
        </div>

        <div class="field">
          <label class="field-label" for="ytdlp-sub-langs">Subtitle Languages</label>
          <input
            class="input input-mono"
            id="ytdlp-sub-langs"
            type="text"
            placeholder="en,es"
            value="${escapeHtml(ytdlpState.subtitleLangs)}"
            ${ytdlpState.subtitles ? '' : 'disabled'}
          />
        </div>
      </div>

      <div style="height:14px;"></div>

      <div class="field">
        <label class="field-label" for="ytdlp-output-dir">Output Folder</label>
        <div class="input-row">
          <input
            class="input input-mono"
            id="ytdlp-output-dir"
            type="text"
            placeholder="Default downloads folder"
            value="${escapeHtml(effectiveOutDir)}"
          />
          <button class="btn btn-secondary" type="button" id="ytdlp-browse-btn">Browse…</button>
        </div>
      </div>

      <div class="form-actions" style="margin-top:16px;border-top:1px solid var(--border-subtle);padding-top:14px;">
        <button class="btn btn-ghost" type="button" id="ytdlp-view-queue-btn">View Queue</button>
        <button class="btn btn-primary btn-lg" type="button" id="ytdlp-download-btn" ${ytdlpState.submitting ? 'disabled' : ''}>
          ${ytdlpState.submitting ? '<span class="spinner"></span> Queueing…' : 'Add to Queue / Download'}
        </button>
      </div>
    </div>
  `;

  bindYtdlpEvents(container);
}

function bindYtdlpEvents(container) {
  container.querySelectorAll('[data-goto-tools]').forEach((btn) => {
    btn.addEventListener('click', () => switchView('tooling'));
  });

  const urlsEl = container.querySelector('#ytdlp-urls');
  const countEl = container.querySelector('#ytdlp-url-count');
  urlsEl?.addEventListener('input', () => {
    ytdlpState.urlsText = urlsEl.value;
    const count = getUrlList().length;
    if (countEl) {
      countEl.textContent = count > 0 ? `${count} URL${count === 1 ? '' : 's'} ready` : '';
    }
  });

  container.querySelector('#ytdlp-allow-playlist')?.addEventListener('change', (e) => {
    ytdlpState.allowPlaylist = e.target.checked;
  });

  container.querySelector('#ytdlp-fetch-btn')?.addEventListener('click', async () => {
    const urls = getUrlList();
    if (urls.length === 0) {
      showToast('Paste at least one URL first.', 'warning');
      return;
    }
    ytdlpState.probing = true;
    renderYtdlpView();
    try {
      const info = await api.ytdlpProbe(urls[0], ytdlpState.allowPlaylist);
      ytdlpState.probeData = info;
      showToast(`Fetched info for: ${info.title || 'media'}`, 'success');
    } catch (err) {
      showToast(`Fetch failed: ${err.message}`, 'error');
    } finally {
      ytdlpState.probing = false;
      renderYtdlpView();
    }
  });

  container.querySelector('#ytdlp-clear-probe')?.addEventListener('click', () => {
    ytdlpState.probeData = null;
    renderYtdlpView();
  });

  container.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ytdlpState.preset = btn.dataset.preset;
      renderYtdlpView();
    });
  });

  container.querySelector('#ytdlp-format-id')?.addEventListener('input', (e) => {
    ytdlpState.selectedFormatId = e.target.value.trim();
  });

  container.querySelector('#ytdlp-custom-format')?.addEventListener('input', (e) => {
    ytdlpState.customFormat = e.target.value.trim();
  });

  container.querySelectorAll('tr[data-format-id]').forEach((row) => {
    row.addEventListener('click', () => {
      ytdlpState.selectedFormatId = row.dataset.formatId || '';
      renderYtdlpView();
    });
  });

  container.querySelector('#ytdlp-subtitles')?.addEventListener('change', (e) => {
    ytdlpState.subtitles = e.target.checked;
    if (!ytdlpState.subtitles) ytdlpState.embedSubs = false;
    renderYtdlpView();
  });

  container.querySelector('#ytdlp-embed-subs')?.addEventListener('change', (e) => {
    ytdlpState.embedSubs = e.target.checked;
  });

  container.querySelector('#ytdlp-sub-langs')?.addEventListener('input', (e) => {
    ytdlpState.subtitleLangs = e.target.value;
  });

  container.querySelector('#ytdlp-output-dir')?.addEventListener('input', (e) => {
    ytdlpState.outputDir = e.target.value;
  });

  container.querySelector('#ytdlp-browse-btn')?.addEventListener('click', async () => {
    try {
      const res = await api.pickFolder(ytdlpState.outputDir || state.config.output_dir || '');
      if (res?.path) {
        ytdlpState.outputDir = res.path;
        renderYtdlpView();
      }
    } catch (err) {
      showToast(`Folder picker error: ${err.message}`, 'error');
    }
  });

  container.querySelector('#ytdlp-view-queue-btn')?.addEventListener('click', () => {
    state.queueSubtab = 'queue';
    switchView('queue');
  });

  container.querySelector('#ytdlp-download-btn')?.addEventListener('click', async () => {
    const urls = getUrlList();
    if (urls.length === 0) {
      showToast('Paste at least one URL to download.', 'warning');
      return;
    }

    const payload = {
      urls,
      preset: ytdlpState.preset,
      format_id: ytdlpState.preset === 'custom' ? ytdlpState.selectedFormatId : '',
      custom_format: ytdlpState.preset === 'custom' ? ytdlpState.customFormat : '',
      subtitles: ytdlpState.subtitles,
      subtitle_langs: ytdlpState.subtitleLangs.trim() || 'en',
      embed_subs: ytdlpState.subtitles && ytdlpState.embedSubs,
      allow_playlist: ytdlpState.allowPlaylist,
      output_dir: ytdlpState.outputDir.trim() || state.config.output_dir || '',
    };

    // Reuse the thumbnail/title we already fetched for the previewed URL.
    const probed = ytdlpState.probeData;
    if (probed && probed.thumbnail && urls.length === 1) {
      payload.hints = { [urls[0]]: { thumbnail: probed.thumbnail, title: probed.title || '' } };
    }

    ytdlpState.submitting = true;
    renderYtdlpView();
    try {
      const res = await api.ytdlpDownload(payload);
      // The lower-left tray ("On it — downloading…") takes over from here; stay on this page.
      (res?.jobs || []).forEach(trayJobUpdate);
    } catch (err) {
      showToast(`Could not start download: ${err.message}`, 'error');
    } finally {
      ytdlpState.submitting = false;
      renderYtdlpView();
    }
  });
}

export function onYtdlpConfigOrToolsChange() {
  if (!ytdlpState.outputDir && state.config.output_dir) {
    ytdlpState.outputDir = state.config.output_dir;
  }
  const bannersEl = document.getElementById('ytdlp-banners');
  if (bannersEl) {
    bannersEl.innerHTML = renderBanner();
    bannersEl.querySelectorAll('[data-goto-tools]').forEach((btn) => {
      btn.addEventListener('click', () => switchView('tooling'));
    });
  }
  const outEl = document.getElementById('ytdlp-output-dir');
  if (outEl && !outEl.value && state.config.output_dir) {
    outEl.value = state.config.output_dir;
  }
}

export function initYtdlpView() {
  renderYtdlpView();
}
