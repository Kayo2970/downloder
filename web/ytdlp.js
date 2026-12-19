/**
 * ytdlp.js — Friendly Download Media view:
 *   - Auto-fetches metadata immediately on URL paste (debounced input fallback)
 *   - Sleek shimmer loading skeleton while fetching
 *   - Interactive playlist track selector (filter, select all/clear, per-song toggle)
 *   - Simple visual quality cards (Best, 1080p, 720p, 480p, MP3, M4A, FLAC)
 *   - Estimated size hints from probed metadata
 *   - Raw format table & expressions tucked into collapsed "Advanced options"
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
  isToolInstalling,
  triggerToolInstall,
} from './app.js';

const QUALITY_CARDS = [
  { id: 'best_mp4', label: 'Best Quality', sub: 'Sharpest video + audio (MP4)' },
  { id: '1080p', label: '1080p Full HD', sub: 'Crisp HD, great balance' },
  { id: '720p', label: '720p HD', sub: 'Good quality, faster download' },
  { id: '480p', label: '480p Data Saver', sub: 'Small file, quick download' },
  { id: 'audio_mp3', label: 'Audio — MP3', sub: 'Music & podcasts' },
  { id: 'audio_m4a', label: 'Audio — M4A', sub: 'Clean Apple/mobile audio' },
  { id: 'audio_flac', label: 'Audio — FLAC', sub: 'Lossless studio quality' },
];

const POST_EDIT_PRESETS = [
  { id: 'none', label: 'None (keep as downloaded)' },
  { id: 'trim', label: 'Trim / Cut segment' },
  { id: 'convert', label: 'Convert format' },
  { id: 'compress', label: 'Shrink file size' },
  { id: 'extract_audio', label: 'Extract audio track' },
  { id: 'mute', label: 'Remove audio (mute)' },
  { id: 'gif', label: 'Create GIF' },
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
  lastProbedUrl: '',
  probing: false,
  submitting: false,
  advancedOpen: false,
  selectedIndices: new Set(),
  postEdit: {
    preset: 'none',
    start: '',
    end: '',
    format: 'mp4',
    crf: 25,
    resolution: 'original',
    audio_format: 'mp3',
    gif_fps: 12,
    gif_width: 480,
  },
  playlistFilter: '',
};

let autoProbeTimer = null;

function getUrlList() {
  return ytdlpState.urlsText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function isValidHttpUrl(str) {
  try {
    const u = new URL(str);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function getPlaylistEntries() {
  const data = ytdlpState.probeData;
  if (!data || !data.is_playlist || !Array.isArray(data.entries)) return [];
  return data.entries;
}

function getDownloadButtonLabel() {
  if (ytdlpState.submitting) return null;
  const entries = getPlaylistEntries();
  if (entries.length > 0) {
    const sel = ytdlpState.selectedIndices.size;
    if (sel === 0) return 'Select songs to download';
    if (sel === entries.length) return `Download all ${entries.length}`;
    return `Download ${sel} selected`;
  }
  const urlCount = getUrlList().length;
  return urlCount > 1 ? `Download ${urlCount} Items` : 'Download Now';
}

function isDownloadDisabled() {
  if (ytdlpState.submitting) return true;
  const entries = getPlaylistEntries();
  if (entries.length > 0 && ytdlpState.selectedIndices.size === 0) return true;
  return false;
}

function estimatePresetSize(presetId) {
  const formats = Array.isArray(ytdlpState.probeData?.formats) ? ytdlpState.probeData.formats : [];
  if (!formats.length) return '';

  const bestAudio = formats
    .filter((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none') && f.filesize)
    .sort((a, b) => (b.filesize || 0) - (a.filesize || 0))[0];

  const audioBytes = bestAudio?.filesize || 0;

  if (presetId.startsWith('audio_')) {
    return audioBytes ? `~${formatBytes(audioBytes)}` : '';
  }

  let videoCandidates = formats.filter((f) => f.vcodec && f.vcodec !== 'none' && f.filesize);
  if (presetId === '1080p') videoCandidates = videoCandidates.filter((f) => (f.height || 0) <= 1080);
  if (presetId === '720p') videoCandidates = videoCandidates.filter((f) => (f.height || 0) <= 720);
  if (presetId === '480p') videoCandidates = videoCandidates.filter((f) => (f.height || 0) <= 480);

  const bestVideo = videoCandidates.sort((a, b) => ((b.height || 0) - (a.height || 0)) || ((b.filesize || 0) - (a.filesize || 0)))[0];
  if (!bestVideo) return '';
  const hasMuxedAudio = bestVideo.acodec && bestVideo.acodec !== 'none';
  const total = (bestVideo.filesize || 0) + (hasMuxedAudio ? 0 : audioBytes);
  return total ? `~${formatBytes(total)}` : '';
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
          <div class="banner-title">Downloader engine isn't installed yet</div>
          <div>Open <button class="inline-link" type="button" data-goto-tools>Updates &amp; Setup</button> to install it or set a custom path.</div>
        </div>
      </div>
    `);
  } else if (ffmpeg && !ffmpeg.found) {
    const installing = isToolInstalling('ffmpeg');
    banners.push(`
      <div class="banner banner-info">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10"></circle>
          <line x1="12" y1="16" x2="12" y2="12"></line>
          <line x1="12" y1="8" x2="12.01" y2="8"></line>
        </svg>
        <div class="banner-body">
          <div class="banner-title">Install Converter Engine for full HD &amp; MP3 support</div>
          <div>Single-file downloads work right now, but merging 1080p+ video or extracting MP3/FLAC needs the converter engine.</div>
        </div>
        <div class="banner-actions">
          ${state.wingetAvailable
            ? `<button class="btn btn-primary btn-sm" type="button" data-install-ffmpeg ${installing ? 'disabled' : ''}>
                ${installing ? '<span class="spinner"></span> Installing…' : 'Install Converter Engine'}
               </button>`
            : `<button class="btn btn-secondary btn-sm" type="button" data-goto-tools>Setup Guide</button>`
          }
        </div>
      </div>
    `);
  }

  return banners.join('');
}

function renderPlaylistPicker() {
  const entries = getPlaylistEntries();
  if (entries.length === 0) return '';

  const filter = ytdlpState.playlistFilter.trim().toLowerCase();
  const visible = filter
    ? entries.filter((e) => {
        const hay = `${e.title || ''} ${e.uploader || ''}`.toLowerCase();
        return hay.includes(filter);
      })
    : entries;

  return `
    <div class="card playlist-picker">
      <div class="card-header" style="margin-bottom:0;flex-wrap:wrap;">
        <div>
          <h2 class="card-title">Playlist Tracks</h2>
          <p class="card-desc" id="ytdlp-playlist-count">${ytdlpState.selectedIndices.size} of ${entries.length} songs selected</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn btn-secondary btn-sm" type="button" id="ytdlp-pl-select-all">Select all</button>
          <button class="btn btn-ghost btn-sm" type="button" id="ytdlp-pl-clear-all">Clear</button>
        </div>
      </div>

      <div class="playlist-toolbar">
        <input
          class="input"
          id="ytdlp-pl-filter"
          type="text"
          placeholder="Filter songs…"
          value="${escapeHtml(ytdlpState.playlistFilter)}"
        />
      </div>

      <div class="playlist-list" id="ytdlp-playlist-list">
        ${visible.length > 0
          ? visible.map((entry, pos) => {
              const idx = Number(entry.index) || (pos + 1);
              const checked = ytdlpState.selectedIndices.has(idx);
              const thumb = safeUrl(entry.thumbnail);
              const dur = entry.duration ? formatDuration(entry.duration) : '';
              return `
                <div class="playlist-row ${checked ? 'is-selected' : ''}" data-pl-idx="${idx}" role="checkbox" aria-checked="${checked ? 'true' : 'false'}" tabindex="0">
                  <input type="checkbox" ${checked ? 'checked' : ''} data-pl-checkbox="${idx}" aria-label="Select track ${idx}" />
                  <span class="playlist-idx">${String(idx).padStart(2, '0')}</span>
                  ${thumb ? `<img class="playlist-thumb" src="${escapeHtml(thumb)}" alt="" loading="lazy" />` : ''}
                  <div class="playlist-track-info">
                    <span class="playlist-track-title">${escapeHtml(entry.title || `Track ${idx}`)}</span>
                    ${entry.uploader ? `<span class="playlist-track-sub">${escapeHtml(entry.uploader)}</span>` : ''}
                  </div>
                  ${dur ? `<span class="playlist-track-dur">${escapeHtml(dur)}</span>` : ''}
                </div>
              `;
            }).join('')
          : '<div class="empty-state" style="padding:18px;">No songs match your filter.</div>'
        }
      </div>
    </div>
  `;
}

function renderPreviewSection() {
  if (ytdlpState.probing) {
    return `
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Loading preview…</h2>
          <span class="chip chip-accent"><span class="spinner" style="width:11px;height:11px;border-width:1.5px;"></span> Fetching info</span>
        </div>
        <div class="skeleton-card">
          <div class="skeleton skeleton-thumb"></div>
          <div class="skeleton-lines">
            <div class="skeleton skeleton-line"></div>
            <div class="skeleton skeleton-line short"></div>
            <div class="skeleton skeleton-line short" style="width:28%;"></div>
          </div>
        </div>
      </div>
    `;
  }

  const data = ytdlpState.probeData;
  if (!data) return '';

  const thumb = safeUrl(data.thumbnail);
  const subsList = Array.isArray(data.subtitles) ? data.subtitles : [];

  return `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Ready to download</h2>
          <p class="card-desc">${data.is_playlist ? 'Playlist preview' : 'Video preview'}</p>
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
              ? `<span class="chip">Captions available</span>`
              : ''}
          </div>
        </div>
      </div>
    </div>
    ${renderPlaylistPicker()}
  `;
}

function renderAdvancedSection() {
  const formats = Array.isArray(ytdlpState.probeData?.formats) ? ytdlpState.probeData.formats : [];
  const isCustomActive = ytdlpState.preset === 'custom';

  return `
    <details class="advanced-details" id="ytdlp-advanced" ${ytdlpState.advancedOpen ? 'open' : ''}>
      <summary>Advanced options (custom format &amp; raw table)</summary>
      <div class="advanced-body">
        <div class="toggle-row">
          <label class="toggle">
            <input type="checkbox" id="ytdlp-use-custom" ${isCustomActive ? 'checked' : ''} />
            <span>Use custom format ID or expression instead of quality card</span>
          </label>
        </div>

        <div class="grid-2">
          <div class="field">
            <label class="field-label" for="ytdlp-format-id">Format ID</label>
            <input class="input input-mono" id="ytdlp-format-id" type="text" placeholder="e.g. 137 or 18" value="${escapeHtml(ytdlpState.selectedFormatId)}" />
          </div>
          <div class="field">
            <label class="field-label" for="ytdlp-custom-format">Format Expression (optional)</label>
            <input class="input input-mono" id="ytdlp-custom-format" type="text" placeholder="e.g. bestvideo[height<=1080]+bestaudio/best" value="${escapeHtml(ytdlpState.customFormat)}" />
          </div>
        </div>

        ${formats.length > 0 ? `
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Ext</th>
                  <th>Resolution</th>
                  <th>FPS</th>
                  <th>Codecs</th>
                  <th>Size</th>
                </tr>
              </thead>
              <tbody>
                ${formats.map((f) => `
                  <tr class="${ytdlpState.selectedFormatId === String(f.format_id) ? 'selected' : ''}" data-format-id="${escapeHtml(f.format_id)}" style="cursor:pointer;">
                    <td style="font-family:var(--font-mono);font-weight:600;">${escapeHtml(f.format_id)}</td>
                    <td>${escapeHtml(f.ext || '—')}</td>
                    <td>${escapeHtml(f.resolution || (f.height ? `${f.height}p` : 'audio only'))}</td>
                    <td>${escapeHtml(f.fps || '—')}</td>
                    <td style="font-family:var(--font-mono);font-size:11px;">${escapeHtml(f.vcodec || 'none')} / ${escapeHtml(f.acodec || 'none')}</td>
                    <td>${escapeHtml(formatBytes(f.filesize))}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        ` : '<div class="field-hint">Paste a link above to load the full list of available streams here.</div>'}
      </div>
    </details>
  `;
}

export function renderYtdlpView() {
  const container = document.getElementById('view-ytdlp');
  if (!container) return;

  const effectiveOutDir = ytdlpState.outputDir || state.config.output_dir || '';
  const urlCount = getUrlList().length;
  const dlLabel = getDownloadButtonLabel();

  container.innerHTML = `
    <div id="ytdlp-banners" style="display:flex;flex-direction:column;gap:10px;">
      ${renderBanner()}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Paste a link</h2>
          <p class="card-desc">Details load automatically as soon as you paste. Paste one link per line for batch downloads.</p>
        </div>
        ${urlCount > 1 ? `<span class="chip chip-accent" id="ytdlp-url-count">${urlCount} links ready</span>` : `<span class="chip hidden" id="ytdlp-url-count"></span>`}
      </div>

      <div style="display:flex;flex-direction:column;gap:12px;">
        <textarea
          class="textarea textarea-url"
          id="ytdlp-urls"
          rows="2"
          placeholder="Paste a YouTube, Vimeo, X, or media link here…"
        >${escapeHtml(ytdlpState.urlsText)}</textarea>

        <div class="form-actions">
          <div class="toggle-row">
            <label class="toggle">
              <input type="checkbox" id="ytdlp-allow-playlist" ${ytdlpState.allowPlaylist ? 'checked' : ''} />
              <span>Whole playlist</span>
            </label>
          </div>
          <button class="btn btn-ghost btn-sm" type="button" id="ytdlp-fetch-btn" ${ytdlpState.probing ? 'disabled' : ''}>
            ${ytdlpState.probing ? '<span class="spinner"></span> Refreshing…' : 'Refresh preview'}
          </button>
        </div>
      </div>
    </div>

    <div id="ytdlp-preview-wrap" style="display:flex;flex-direction:column;gap:18px;">
      ${renderPreviewSection()}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Choose quality</h2>
          <p class="card-desc">Pick the format that works best for you.</p>
        </div>
      </div>

      <div class="preset-grid" id="ytdlp-preset-grid">
        ${QUALITY_CARDS.map((p) => {
          const est = estimatePresetSize(p.id);
          return `
            <button
              class="preset-card ${ytdlpState.preset === p.id ? 'selected' : ''}"
              type="button"
              data-preset="${escapeHtml(p.id)}"
            >
              <span class="preset-card-title">${escapeHtml(p.label)}</span>
              <span class="preset-card-sub">${escapeHtml(p.sub)}</span>
              ${est ? `<span class="preset-card-size">${escapeHtml(est)}</span>` : ''}
            </button>
          `;
        }).join('')}
      </div>

      <div style="height:16px;"></div>

      <div class="grid-2">
        <div class="field">
          <span class="field-label">Subtitles / Captions</span>
          <div class="toggle-row" style="min-height:38px;">
            <label class="toggle">
              <input type="checkbox" id="ytdlp-subtitles" ${ytdlpState.subtitles ? 'checked' : ''} />
              <span>Download captions</span>
            </label>
            <label class="toggle">
              <input type="checkbox" id="ytdlp-embed-subs" ${ytdlpState.embedSubs ? 'checked' : ''} ${ytdlpState.subtitles ? '' : 'disabled'} />
              <span>Embed in video</span>
            </label>
          </div>
        </div>

        <div class="field">
          <label class="field-label" for="ytdlp-sub-langs">Language</label>
          <input
            class="input"
            id="ytdlp-sub-langs"
            type="text"
            placeholder="en"
            value="${escapeHtml(ytdlpState.subtitleLangs)}"
            ${ytdlpState.subtitles ? '' : 'disabled'}
          />
        </div>
      </div>

      <div style="height:14px;"></div>

      <div class="field">
        <label class="field-label" for="ytdlp-output-dir">Save to folder</label>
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

      <div style="height:14px;"></div>

      ${renderPostEditSection()}

      <div style="height:14px;"></div>

      ${renderAdvancedSection()}

      <div class="form-actions" style="margin-top:18px;border-top:1px solid var(--border-subtle);padding-top:16px;flex-wrap:wrap;">
        <button class="btn btn-ghost" type="button" id="ytdlp-view-queue-btn">View Queue</button>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button class="btn btn-secondary btn-lg" type="button" id="ytdlp-queue-btn" ${isDownloadDisabled() ? 'disabled' : ''}>
            Add to Queue
          </button>
          <button class="btn btn-primary btn-lg" type="button" id="ytdlp-download-btn" ${isDownloadDisabled() ? 'disabled' : ''}>
            ${ytdlpState.submitting ? '<span class="spinner"></span> Starting…' : escapeHtml(dlLabel)}
          </button>
        </div>
      </div>
    </div>
  `;

  bindYtdlpEvents(container);
}

function renderPostEditSection() {
  const pe = ytdlpState.postEdit;
  const ffmpegMissing = state.tools.ffmpeg && !state.tools.ffmpeg.found;
  let extra = '';

  if (pe.preset === 'trim') {
    extra = `
      <div class="post-edit-grid">
        <div class="field">
          <label class="field-label" for="yt-pe-start">Start time</label>
          <input class="input input-mono" id="yt-pe-start" type="text" placeholder="00:00:10" value="${escapeHtml(pe.start)}" />
        </div>
        <div class="field">
          <label class="field-label" for="yt-pe-end">End time</label>
          <input class="input input-mono" id="yt-pe-end" type="text" placeholder="00:01:00" value="${escapeHtml(pe.end)}" />
        </div>
      </div>
      <div class="field-hint">Only this segment will be kept right after download completes.</div>
    `;
  } else if (pe.preset === 'convert') {
    extra = `
      <div class="field" style="max-width:240px;">
        <label class="field-label" for="yt-pe-format">Target format</label>
        <select class="select" id="yt-pe-format">
          ${['mp4', 'mkv', 'webm', 'mov', 'mp3', 'm4a', 'wav', 'flac', 'aac'].map(
            (f) => `<option value="${f}" ${pe.format === f ? 'selected' : ''}>${f.toUpperCase()}</option>`
          ).join('')}
        </select>
      </div>
    `;
  } else if (pe.preset === 'compress') {
    extra = `
      <div class="post-edit-grid">
        <div class="field">
          <label class="field-label" for="yt-pe-crf">Quality</label>
          <select class="select" id="yt-pe-crf">
            <option value="20" ${Number(pe.crf) <= 21 ? 'selected' : ''}>High Quality</option>
            <option value="25" ${Number(pe.crf) > 21 && Number(pe.crf) <= 27 ? 'selected' : ''}>Balanced</option>
            <option value="30" ${Number(pe.crf) > 27 ? 'selected' : ''}>Small File</option>
          </select>
        </div>
        <div class="field">
          <label class="field-label" for="yt-pe-res">Resolution</label>
          <select class="select" id="yt-pe-res">
            ${[['original', 'Original'], ['1080p', '1080p Full HD'], ['720p', '720p HD'], ['480p', '480p SD']].map(
              ([val, lbl]) => `<option value="${val}" ${pe.resolution === val ? 'selected' : ''}>${lbl}</option>`
            ).join('')}
          </select>
        </div>
      </div>
    `;
  } else if (pe.preset === 'extract_audio') {
    extra = `
      <div class="post-edit-grid">
        <div class="field">
          <label class="field-label" for="yt-pe-audio-fmt">Audio format</label>
          <select class="select" id="yt-pe-audio-fmt">
            ${['mp3', 'm4a', 'wav', 'flac', 'aac'].map(
              (f) => `<option value="${f}" ${pe.audio_format === f ? 'selected' : ''}>${f.toUpperCase()}</option>`
            ).join('')}
          </select>
        </div>
        <div class="field">
          <label class="field-label" for="yt-pe-start">Start (optional)</label>
          <input class="input input-mono" id="yt-pe-start" type="text" placeholder="00:00:00" value="${escapeHtml(pe.start)}" />
        </div>
        <div class="field">
          <label class="field-label" for="yt-pe-end">End (optional)</label>
          <input class="input input-mono" id="yt-pe-end" type="text" placeholder="End" value="${escapeHtml(pe.end)}" />
        </div>
      </div>
    `;
  } else if (pe.preset === 'mute') {
    extra = `<div class="field-hint">Removes all audio immediately after downloading, keeping original video quality.</div>`;
  } else if (pe.preset === 'gif') {
    extra = `
      <div class="post-edit-grid">
        <div class="field">
          <label class="field-label" for="yt-pe-start">Start time</label>
          <input class="input input-mono" id="yt-pe-start" type="text" placeholder="00:00:00" value="${escapeHtml(pe.start)}" />
        </div>
        <div class="field">
          <label class="field-label" for="yt-pe-end">End time</label>
          <input class="input input-mono" id="yt-pe-end" type="text" placeholder="00:00:08" value="${escapeHtml(pe.end)}" />
        </div>
        <div class="field">
          <label class="field-label" for="yt-pe-gif-fps">FPS</label>
          <input class="input input-mono" id="yt-pe-gif-fps" type="number" min="4" max="30" value="${escapeHtml(pe.gif_fps)}" />
        </div>
        <div class="field">
          <label class="field-label" for="yt-pe-gif-width">Width (px)</label>
          <input class="input input-mono" id="yt-pe-gif-width" type="number" min="120" max="1280" step="20" value="${escapeHtml(pe.gif_width)}" />
        </div>
      </div>
    `;
  }

  return `
    <div class="post-edit-box">
      <div class="field" style="max-width:320px;">
        <label class="field-label" for="yt-pe-preset">Edit / Convert after download</label>
        <select class="select" id="yt-pe-preset">
          ${POST_EDIT_PRESETS.map(
            (p) => `<option value="${p.id}" ${pe.preset === p.id ? 'selected' : ''}>${escapeHtml(p.label)}</option>`
          ).join('')}
        </select>
      </div>
      ${extra}
      ${pe.preset !== 'none' && ffmpegMissing ? '<div class="field-hint" style="color:var(--warning);">Converter engine is required for post-download edits. Install it from Updates &amp; Setup.</div>' : ''}
    </div>
  `;
}

let probeSeq = 0;

async function runProbe(url, silent = false) {
  if (!url || !isValidHttpUrl(url)) return;
  const seq = ++probeSeq;
  ytdlpState.probing = true;
  ytdlpState.lastProbedUrl = url;
  renderPreviewOnly();

  try {
    const info = await api.ytdlpProbe(url, ytdlpState.allowPlaylist);
    if (seq !== probeSeq) return; // superseded by a newer paste or toggle
    ytdlpState.probeData = info;
    ytdlpState.playlistFilter = '';
    if (info?.is_playlist && Array.isArray(info.entries)) {
      ytdlpState.selectedIndices = new Set(
        info.entries.map((e, i) => Number(e.index) || (i + 1))
      );
    } else {
      ytdlpState.selectedIndices = new Set();
    }
    if (!silent) showToast(`Ready: ${info.title || 'media loaded'}`, 'success', 2800);
  } catch (err) {
    if (seq !== probeSeq) return;
    if (!silent) showToast(`Could not load preview: ${err.message}`, 'warning');
  } finally {
    if (seq === probeSeq) {
      ytdlpState.probing = false;
      renderYtdlpView();
    }
  }
}

function renderPreviewOnly() {
  const wrap = document.getElementById('ytdlp-preview-wrap');
  if (wrap) wrap.innerHTML = renderPreviewSection();
  const fetchBtn = document.getElementById('ytdlp-fetch-btn');
  if (fetchBtn) {
    fetchBtn.disabled = ytdlpState.probing;
    fetchBtn.innerHTML = ytdlpState.probing ? '<span class="spinner"></span> Refreshing…' : 'Refresh preview';
  }
}

function updatePlaylistSelectionUI() {
  const entries = getPlaylistEntries();
  const countEl = document.getElementById('ytdlp-playlist-count');
  if (countEl) {
    countEl.textContent = `${ytdlpState.selectedIndices.size} of ${entries.length} songs selected`;
  }
  const dlBtn = document.getElementById('ytdlp-download-btn');
  if (dlBtn && !ytdlpState.submitting) {
    dlBtn.textContent = getDownloadButtonLabel();
    dlBtn.disabled = isDownloadDisabled();
  }
}

function bindPlaylistEvents(container) {
  container.querySelector('#ytdlp-pl-select-all')?.addEventListener('click', () => {
    const entries = getPlaylistEntries();
    ytdlpState.selectedIndices = new Set(entries.map((e, i) => Number(e.index) || (i + 1)));
    container.querySelectorAll('.playlist-row').forEach((row) => {
      row.classList.add('is-selected');
      row.setAttribute('aria-checked', 'true');
      const cb = row.querySelector('input[type="checkbox"]');
      if (cb) cb.checked = true;
    });
    updatePlaylistSelectionUI();
  });

  container.querySelector('#ytdlp-pl-clear-all')?.addEventListener('click', () => {
    ytdlpState.selectedIndices.clear();
    container.querySelectorAll('.playlist-row').forEach((row) => {
      row.classList.remove('is-selected');
      row.setAttribute('aria-checked', 'false');
      const cb = row.querySelector('input[type="checkbox"]');
      if (cb) cb.checked = false;
    });
    updatePlaylistSelectionUI();
  });

  const filterEl = container.querySelector('#ytdlp-pl-filter');
  filterEl?.addEventListener('input', () => {
    ytdlpState.playlistFilter = filterEl.value;
    const caret = filterEl.selectionStart;
    renderYtdlpView();
    const nextFilter = document.getElementById('ytdlp-pl-filter');
    if (nextFilter) {
      nextFilter.focus();
      try {
        nextFilter.setSelectionRange(caret, caret);
      } catch {
        // ignore selection errors
      }
    }
  });

  const toggleIndex = (idx, row) => {
    if (ytdlpState.selectedIndices.has(idx)) {
      ytdlpState.selectedIndices.delete(idx);
    } else {
      ytdlpState.selectedIndices.add(idx);
    }
    const checked = ytdlpState.selectedIndices.has(idx);
    row.classList.toggle('is-selected', checked);
    row.setAttribute('aria-checked', checked ? 'true' : 'false');
    const cb = row.querySelector('input[type="checkbox"]');
    if (cb) cb.checked = checked;
    updatePlaylistSelectionUI();
  };

  container.querySelectorAll('.playlist-row').forEach((row) => {
    const idx = Number(row.dataset.plIdx);
    row.addEventListener('click', (e) => {
      if (e.target && e.target.matches('input[type="checkbox"]')) return;
      toggleIndex(idx, row);
    });
    row.addEventListener('keydown', (e) => {
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        toggleIndex(idx, row);
      }
    });
    const cb = row.querySelector('input[type="checkbox"]');
    cb?.addEventListener('change', () => {
      if (cb.checked) {
        ytdlpState.selectedIndices.add(idx);
      } else {
        ytdlpState.selectedIndices.delete(idx);
      }
      row.classList.toggle('is-selected', cb.checked);
      row.setAttribute('aria-checked', cb.checked ? 'true' : 'false');
      updatePlaylistSelectionUI();
    });
  });
}

function updateUrlMeta() {
  const count = getUrlList().length;
  const countEl = document.getElementById('ytdlp-url-count');
  if (countEl) {
    if (count > 1) {
      countEl.textContent = `${count} links ready`;
      countEl.className = 'chip chip-accent';
    } else {
      countEl.className = 'chip hidden';
    }
  }
  const dlBtn = document.getElementById('ytdlp-download-btn');
  if (dlBtn && !ytdlpState.submitting) {
    dlBtn.textContent = getDownloadButtonLabel();
    dlBtn.disabled = isDownloadDisabled();
  }
}

function scheduleAutoProbe(delayMs = 550) {
  if (autoProbeTimer) clearTimeout(autoProbeTimer);
  autoProbeTimer = setTimeout(() => {
    const urls = getUrlList();
    if (urls.length === 0) return;
    const first = urls[0];
    if (isValidHttpUrl(first) && first !== ytdlpState.lastProbedUrl) {
      runProbe(first, true);
    }
  }, delayMs);
}

function bindYtdlpEvents(container) {
  container.querySelectorAll('[data-goto-tools]').forEach((btn) => {
    btn.addEventListener('click', () => switchView('tooling'));
  });

  container.querySelectorAll('[data-install-ffmpeg]').forEach((btn) => {
    btn.addEventListener('click', () => triggerToolInstall('ffmpeg'));
  });

  const urlsEl = container.querySelector('#ytdlp-urls');
  urlsEl?.addEventListener('input', () => {
    ytdlpState.urlsText = urlsEl.value;
    updateUrlMeta();
    scheduleAutoProbe(550);
  });
  urlsEl?.addEventListener('paste', () => {
    setTimeout(() => {
      ytdlpState.urlsText = urlsEl.value;
      updateUrlMeta();
      const first = getUrlList()[0];
      if (first && isValidHttpUrl(first) && first !== ytdlpState.lastProbedUrl) {
        if (autoProbeTimer) clearTimeout(autoProbeTimer);
        runProbe(first, true);
      }
    }, 20);
  });

  container.querySelector('#ytdlp-allow-playlist')?.addEventListener('change', (e) => {
    ytdlpState.allowPlaylist = e.target.checked;
    const first = getUrlList()[0];
    if (first && isValidHttpUrl(first)) {
      if (ytdlpState.allowPlaylist && !ytdlpState.probeData?.is_playlist) {
        runProbe(first, true);
      } else if (!ytdlpState.allowPlaylist && ytdlpState.probeData?.is_playlist) {
        ytdlpState.selectedIndices = new Set();
        ytdlpState.playlistFilter = '';
        runProbe(first, true);
      }
    }
  });

  container.querySelector('#ytdlp-fetch-btn')?.addEventListener('click', async () => {
    const urls = getUrlList();
    if (urls.length === 0) {
      showToast('Paste a link first.', 'warning');
      return;
    }
    await runProbe(urls[0], false);
  });

  container.querySelector('#ytdlp-clear-probe')?.addEventListener('click', () => {
    ytdlpState.probeData = null;
    ytdlpState.lastProbedUrl = '';
    ytdlpState.selectedIndices = new Set();
    ytdlpState.playlistFilter = '';
    renderYtdlpView();
  });

  bindPlaylistEvents(container);

  container.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ytdlpState.preset = btn.dataset.preset;
      renderYtdlpView();
    });
  });

  const advEl = container.querySelector('#ytdlp-advanced');
  advEl?.addEventListener('toggle', () => {
    ytdlpState.advancedOpen = advEl.open;
  });

  container.querySelector('#ytdlp-use-custom')?.addEventListener('change', (e) => {
    ytdlpState.preset = e.target.checked ? 'custom' : 'best_mp4';
    ytdlpState.advancedOpen = true;
    renderYtdlpView();
  });

  container.querySelector('#ytdlp-format-id')?.addEventListener('input', (e) => {
    ytdlpState.selectedFormatId = e.target.value.trim();
    if (ytdlpState.selectedFormatId) ytdlpState.preset = 'custom';
  });

  container.querySelector('#ytdlp-custom-format')?.addEventListener('input', (e) => {
    ytdlpState.customFormat = e.target.value.trim();
    if (ytdlpState.customFormat) ytdlpState.preset = 'custom';
  });

  container.querySelectorAll('tr[data-format-id]').forEach((row) => {
    row.addEventListener('click', () => {
      ytdlpState.selectedFormatId = row.dataset.formatId || '';
      ytdlpState.preset = 'custom';
      ytdlpState.advancedOpen = true;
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

  container.querySelector('#yt-pe-preset')?.addEventListener('change', (e) => {
    ytdlpState.postEdit.preset = e.target.value;
    renderYtdlpView();
  });
  container.querySelector('#yt-pe-start')?.addEventListener('input', (e) => {
    ytdlpState.postEdit.start = e.target.value;
  });
  container.querySelector('#yt-pe-end')?.addEventListener('input', (e) => {
    ytdlpState.postEdit.end = e.target.value;
  });
  container.querySelector('#yt-pe-format')?.addEventListener('change', (e) => {
    ytdlpState.postEdit.format = e.target.value;
  });
  container.querySelector('#yt-pe-crf')?.addEventListener('change', (e) => {
    ytdlpState.postEdit.crf = Number(e.target.value) || 25;
  });
  container.querySelector('#yt-pe-res')?.addEventListener('change', (e) => {
    ytdlpState.postEdit.resolution = e.target.value;
  });
  container.querySelector('#yt-pe-audio-fmt')?.addEventListener('change', (e) => {
    ytdlpState.postEdit.audio_format = e.target.value;
  });
  container.querySelector('#yt-pe-gif-fps')?.addEventListener('input', (e) => {
    ytdlpState.postEdit.gif_fps = Number(e.target.value) || 12;
  });
  container.querySelector('#yt-pe-gif-width')?.addEventListener('input', (e) => {
    ytdlpState.postEdit.gif_width = Number(e.target.value) || 480;
  });

  const submitYtdlp = async (startImmediately) => {
    const urls = getUrlList();
    if (urls.length === 0) {
      showToast('Paste a link to download first.', 'warning');
      return;
    }

    const entries = getPlaylistEntries();
    if (entries.length > 0 && ytdlpState.selectedIndices.size === 0) {
      showToast('Select at least one song to download.', 'warning');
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
      start_immediately: startImmediately,
      output_dir: ytdlpState.outputDir.trim() || state.config.output_dir || '',
    };

    if (ytdlpState.postEdit.preset !== 'none') {
      const pe = ytdlpState.postEdit;
      payload.post_convert = {
        preset: pe.preset,
        options: {
          start: pe.start.trim(),
          end: pe.end.trim(),
          format: pe.format,
          crf: Number(pe.crf) || 25,
          resolution: pe.resolution,
          audio_format: pe.audio_format,
          gif_fps: Number(pe.gif_fps) || 12,
          gif_width: Number(pe.gif_width) || 480,
        },
      };
    }

    if (entries.length > 0 && ytdlpState.selectedIndices.size < entries.length) {
      payload.playlist_items = Array.from(ytdlpState.selectedIndices).sort((a, b) => a - b);
    }

    // Reuse the thumbnail/title we already fetched for the previewed URL.
    const probed = ytdlpState.probeData;
    if (probed && probed.thumbnail && urls.length === 1) {
      payload.hints = { [urls[0]]: { thumbnail: probed.thumbnail, title: probed.title || '' } };
    }

    ytdlpState.submitting = true;
    renderYtdlpView();
    try {
      const res = await api.ytdlpDownload(payload);
      const count = Array.isArray(res?.jobs) ? res.jobs.length : urls.length;
      if (startImmediately) {
        (res?.jobs || []).forEach(trayJobUpdate);
        showToast(`Started ${count} download${count === 1 ? '' : 's'}.`, 'success');
      } else {
        showToast(`Added ${count} item${count === 1 ? '' : 's'} to Queue! Start all from Downloads & Queue.`, 'success');
      }
    } catch (err) {
      showToast(`Could not start download: ${err.message}`, 'error');
    } finally {
      ytdlpState.submitting = false;
      renderYtdlpView();
    }
  };

  container.querySelector('#ytdlp-download-btn')?.addEventListener('click', () => submitYtdlp(true));
  container.querySelector('#ytdlp-queue-btn')?.addEventListener('click', () => submitYtdlp(false));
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
    bannersEl.querySelectorAll('[data-install-ffmpeg]').forEach((btn) => {
      btn.addEventListener('click', () => triggerToolInstall('ffmpeg'));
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
