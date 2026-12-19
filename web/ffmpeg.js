/**
 * ffmpeg.js — Friendly FFmpeg Studio view:
 *   - All 7 presets: convert, trim, compress, extract_audio, mute, gif, merge
 *   - Plain-English labels & friendly quality choices (raw CRF tucked in Advanced)
 *   - One-click automatic FFmpeg install banner when missing
 *   - Drag-and-drop upload + native Windows file picker + ffprobe summary + live logs
 */

import { api } from './api.js';
import {
  state,
  escapeHtml,
  formatBytes,
  formatDuration,
  statusChipClass,
  showToast,
  switchView,
  openPathInExplorer,
  isToolInstalling,
  triggerToolInstall,
} from './app.js';
import { createTrimRange, formatTimestamp, parseTimestamp } from './trimrange.js';

const PRESETS = [
  { id: 'convert', label: 'Convert Format', sub: 'Save as MP4, MKV, MP3…' },
  { id: 'trim', label: 'Trim / Cut', sub: 'Visual video & audio trimmer' },
  { id: 'compress', label: 'Shrink File Size', sub: 'Smaller file or resolution' },
  { id: 'extract_audio', label: 'Extract Audio', sub: 'Turn video into MP3/WAV · optional trim' },
  { id: 'mute', label: 'Remove Audio', sub: 'Instant silent video copy' },
  { id: 'gif', label: 'Create GIF', sub: 'Short looping animation' },
  { id: 'merge', label: 'Combine Files', sub: 'Join 2 or more clips' },
];

const QUALITY_CHOICES = [
  { id: 'high', label: 'High Quality', sub: 'Looks crisp, larger file', crf: 20 },
  { id: 'balanced', label: 'Balanced', sub: 'Great look, smaller file', crf: 25 },
  { id: 'small', label: 'Small File', sub: 'Best for sharing quickly', crf: 30 },
];

const TRIM_PRESETS = new Set(['trim', 'gif', 'extract_audio']);

const trimMedia = { path: null, token: 0 };
let trimComponent = null;

const ffmpegState = {
  files: [], // [{ path, name, size? }]
  probe: null,
  probing: false,
  uploading: false,
  preset: 'convert',
  outputDir: '',
  outputName: '',
  options: {
    format: 'mp4',
    start: '00:00:00',
    end: '',
    crf: 25,
    resolution: 'keep',
    audio_format: 'mp3',
    gif_fps: 12,
    gif_width: 480,
  },
  submitting: false,
  activeJobId: null,
  activeJob: null,
  activeLogs: [],
};

function renderMissingBanner() {
  const ffmpeg = state.tools.ffmpeg;
  if (!ffmpeg || ffmpeg.found) return '';

  const installing = isToolInstalling('ffmpeg');

  return `
    <div class="banner banner-warn">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
        <line x1="12" y1="9" x2="12" y2="13"></line>
        <line x1="12" y1="17" x2="12.01" y2="17"></line>
      </svg>
      <div class="banner-body">
        <div class="banner-title">${installing ? 'Installing Converter engine…' : 'Converter engine needs to be installed'}</div>
        <div>
          ${installing
            ? 'Hang tight — Video Converter will switch to Ready automatically as soon as installation finishes.'
            : 'Click below to install the Converter engine automatically with one click (no terminal required).'
          }
        </div>
      </div>
      <div class="banner-actions">
        ${state.wingetAvailable
          ? `<button class="btn btn-primary btn-sm" type="button" data-install-ffmpeg ${installing ? 'disabled' : ''}>
              ${installing ? '<span class="spinner"></span> Installing…' : 'Install Converter Engine'}
             </button>`
          : ''
        }
        <button class="btn btn-secondary btn-sm" type="button" data-goto-tools>${state.wingetAvailable ? 'Manual Options' : 'Setup Guide'}</button>
      </div>
    </div>
  `;
}

function renderProbePanel() {
  if (ffmpegState.probing) {
    return `
      <div class="card">
        <div style="display:flex;align-items:center;gap:10px;color:var(--text-muted);">
          <span class="spinner"></span>
          <span>Reading file details…</span>
        </div>
      </div>
    `;
  }
  const p = ffmpegState.probe;
  if (!p) return '';

  const streams = Array.isArray(p.streams) ? p.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  return `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">File Details</h2>
          <p class="card-desc">${escapeHtml(p.filename || p.path || '')}</p>
        </div>
      </div>
      <div class="probe-grid">
        <div class="probe-stat">
          <div class="probe-stat-label">Length</div>
          <div class="probe-stat-val">${escapeHtml(p.duration_string || formatDuration(p.duration))}</div>
        </div>
        <div class="probe-stat">
          <div class="probe-stat-label">Size</div>
          <div class="probe-stat-val">${escapeHtml(formatBytes(p.size))}</div>
        </div>
        <div class="probe-stat">
          <div class="probe-stat-label">Video</div>
          <div class="probe-stat-val">${escapeHtml(videoStream && videoStream.width ? `${videoStream.width}×${videoStream.height}` : 'None')}</div>
        </div>
        <div class="probe-stat">
          <div class="probe-stat-label">Audio</div>
          <div class="probe-stat-val">${escapeHtml(audioStream ? (audioStream.codec_name || 'Yes').toUpperCase() : 'None')}</div>
        </div>
      </div>

      <details class="advanced-details">
        <summary>Technical stream details</summary>
        <div class="advanced-body">
          <div class="field-hint">Container: ${escapeHtml(p.format_name || '—')} · Bit rate: ${p.bit_rate ? `${Math.round(Number(p.bit_rate) / 1000)} kbps` : '—'}</div>
          <div class="stream-list">
            ${streams.map((s) => {
              const parts = [
                s.codec_type ? s.codec_type.toUpperCase() : 'STREAM',
                s.codec_name || 'unknown',
              ];
              if (s.width && s.height) parts.push(`${s.width}x${s.height}`);
              if (s.fps) parts.push(`${s.fps} fps`);
              if (s.sample_rate) parts.push(`${s.sample_rate} Hz`);
              if (s.channels) parts.push(`${s.channels} ch`);
              return `
                <div class="stream-row">
                  <span class="chip ${s.codec_type === 'video' ? 'chip-accent' : ''}">#${escapeHtml(s.index)}</span>
                  <span>${escapeHtml(parts.join(' · '))}</span>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </details>
    </div>
  `;
}

function renderTrimSlot() {
  const hint = ffmpegState.files.length === 0
    ? '<div class="field-hint">Add a media file above to trim it visually.</div>'
    : '';
  return `<div class="trim-slot" id="ff-trim-slot">${hint}</div>`;
}

function renderTimeFields(optional = false) {
  const o = ffmpegState.options;
  return `
    <div class="grid-2">
      <div class="field">
        <label class="field-label" for="ff-opt-start">Start Time${optional ? ' (optional)' : ''} — HH:MM:SS or seconds</label>
        <input class="input input-mono" id="ff-opt-start" type="text" placeholder="00:00:00" value="${escapeHtml(o.start)}" />
      </div>
      <div class="field">
        <label class="field-label" for="ff-opt-end">End Time${optional ? ' (optional)' : ''} — blank = end of file</label>
        <input class="input input-mono" id="ff-opt-end" type="text" placeholder="end of file" value="${escapeHtml(o.end)}" />
      </div>
    </div>
  `;
}

function renderPresetOptions() {
  const o = ffmpegState.options;
  switch (ffmpegState.preset) {
    case 'convert':
      return `
        <div class="field" style="max-width:280px;">
          <label class="field-label" for="ff-opt-format">Save as format</label>
          <select class="select" id="ff-opt-format">
            ${['mp4', 'mkv', 'webm', 'mov', 'mp3', 'wav', 'aac', 'flac'].map(
              (fmt) => `<option value="${fmt}" ${o.format === fmt ? 'selected' : ''}>${fmt.toUpperCase()}</option>`
            ).join('')}
          </select>
        </div>
      `;
    case 'trim':
      return `
        ${renderTrimSlot()}
        ${renderTimeFields()}
        <div class="trim-hint">Drag the grips to set start/end · drag inside the selection to move it · click it to cue the preview · ←/→ nudge a grip, Shift moves both.</div>
      `;
    case 'compress':
      return `
        <div style="display:flex;flex-direction:column;gap:14px;">
          <div class="field">
            <span class="field-label">Quality level</span>
            <div class="choice-grid">
              ${QUALITY_CHOICES.map((q) => {
                const isSelected = Math.abs(Number(o.crf) - q.crf) <= 2;
                return `
                  <button class="preset-card ${isSelected ? 'selected' : ''}" type="button" data-quality-crf="${q.crf}">
                    <span class="preset-card-title">${escapeHtml(q.label)}</span>
                    <span class="preset-card-sub">${escapeHtml(q.sub)}</span>
                  </button>
                `;
              }).join('')}
            </div>
          </div>

          <div class="field" style="max-width:280px;">
            <label class="field-label" for="ff-opt-res">Video size (resolution)</label>
            <select class="select" id="ff-opt-res">
              <option value="keep" ${o.resolution === 'keep' ? 'selected' : ''}>Keep original size</option>
              <option value="1080" ${o.resolution === '1080' ? 'selected' : ''}>1080p Full HD</option>
              <option value="720" ${o.resolution === '720' ? 'selected' : ''}>720p HD</option>
              <option value="480" ${o.resolution === '480' ? 'selected' : ''}>480p Compact</option>
              <option value="360" ${o.resolution === '360' ? 'selected' : ''}>360p Tiny</option>
            </select>
          </div>

          <details class="advanced-details">
            <summary>Advanced options (fine-tune CRF)</summary>
            <div class="advanced-body">
              <div class="field">
                <label class="field-label" for="ff-opt-crf">Exact compression level (CRF — lower means higher quality)</label>
                <div class="range-row">
                  <input id="ff-opt-crf" type="range" min="16" max="36" step="1" value="${escapeHtml(o.crf)}" />
                  <span class="range-val" id="ff-opt-crf-val">${escapeHtml(o.crf)}</span>
                </div>
              </div>
            </div>
          </details>
        </div>
      `;
    case 'extract_audio':
      return `
        <div class="field" style="max-width:280px;margin-bottom:16px;">
          <label class="field-label" for="ff-opt-audio-fmt">Audio format</label>
          <select class="select" id="ff-opt-audio-fmt">
            ${['mp3', 'm4a', 'wav', 'flac', 'aac'].map(
              (fmt) => `<option value="${fmt}" ${o.audio_format === fmt ? 'selected' : ''}>${fmt.toUpperCase()}</option>`
            ).join('')}
          </select>
        </div>
        ${renderTrimSlot()}
        ${renderTimeFields(true)}
      `;
    case 'mute':
      return `<div class="field-hint">Removes all sound instantly without re-encoding the video, so quality stays identical.</div>`;
    case 'gif':
      return `
        ${renderTrimSlot()}
        ${renderTimeFields(true)}
        <div class="grid-2" style="margin-top:14px;">
          <div class="field">
            <label class="field-label" for="ff-opt-gif-fps">Smoothness (FPS)</label>
            <input class="input input-mono" id="ff-opt-gif-fps" type="number" min="4" max="30" value="${escapeHtml(o.gif_fps)}" />
          </div>
          <div class="field">
            <label class="field-label" for="ff-opt-gif-width">Width (pixels)</label>
            <input class="input input-mono" id="ff-opt-gif-width" type="number" min="120" max="1280" step="20" value="${escapeHtml(o.gif_width)}" />
          </div>
        </div>
      `;
    case 'merge':
      return `
        <div class="field-hint">
          Joins all selected files into one video in the order shown above (add <strong>2 or more files</strong>).
        </div>
      `;
    default:
      return '';
  }
}

function renderActiveJobDrawer() {
  const job = ffmpegState.activeJob;
  if (!job) return '';
  const pct = Math.max(0, Math.min(100, Number(job.progress) || 0));
  const openTarget = job.output_path || job.output_dir || ffmpegState.outputDir || state.config.output_dir;

  return `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Live Progress</h2>
          <p class="card-desc">
            <span class="chip ${statusChipClass(job.status)}">${escapeHtml(job.status)}</span>
            <span style="margin-left:6px;">${escapeHtml(job.title || job.kind || 'FFmpeg job')}</span>
          </p>
        </div>
        <div style="display:flex;gap:8px;">
          ${(job.status === 'queued' || job.status === 'running')
            ? `<button class="btn btn-danger btn-sm" type="button" id="ff-cancel-job">Cancel</button>`
            : ''}
          ${openTarget
            ? `<button class="btn btn-secondary btn-sm" type="button" id="ff-open-job-folder">Open Output Folder</button>`
            : ''}
        </div>
      </div>

      <div class="progress-wrap" style="margin-bottom:10px;">
        <div class="progress-track">
          <div class="progress-fill ${escapeHtml(job.status)}" style="width:${pct.toFixed(1)}%"></div>
        </div>
        <div class="progress-stats">
          <span>${pct.toFixed(1)}%</span>
          <span>${escapeHtml(job.speed || (job.status === 'completed' ? 'Done' : job.status))}</span>
        </div>
      </div>

      ${job.error ? `<div class="field-hint" style="color:#fca5a5;margin-bottom:8px;">${escapeHtml(job.error)}</div>` : ''}

      <details class="advanced-details">
        <summary>View technical log output</summary>
        <div class="advanced-body">
          <div class="log-viewer" id="ff-live-log-viewer">${
            ffmpegState.activeLogs.length
              ? ffmpegState.activeLogs.map((l) => escapeHtml(l)).join('\n')
              : '<span class="log-empty">Waiting for output…</span>'
          }</div>
        </div>
      </details>
    </div>
  `;
}

export function renderFfmpegView() {
  const container = document.getElementById('view-ffmpeg');
  if (!container) return;

  const effectiveOutDir = ffmpegState.outputDir || state.config.output_dir || '';

  container.innerHTML = `
    <div id="ffmpeg-banner-wrap">${renderMissingBanner()}</div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Choose media file(s)</h2>
          <p class="card-desc">Drop files here or pick them directly from your computer.</p>
        </div>
        ${ffmpegState.files.length > 0
          ? `<button class="btn btn-ghost btn-sm" type="button" id="ff-clear-files">Clear All</button>`
          : ''}
      </div>

      <div class="dropzone" id="ff-dropzone">
        <input type="file" id="ff-file-input" multiple class="hidden" accept="video/*,audio/*,image/*,.mkv,.avi,.mov,.webm,.flv,.ts,.m4a,.flac,.wav,.ogg,.aac" />
        <div class="dropzone-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="17 8 12 3 7 8"></polyline>
            <line x1="12" y1="3" x2="12" y2="15"></line>
          </svg>
        </div>
        <div class="dropzone-title">${ffmpegState.uploading ? 'Adding your file…' : 'Drop video or audio files here'}</div>
        <div class="dropzone-sub">Fast native file picker handles large videos instantly</div>
        <div class="dropzone-actions">
          <button class="btn btn-primary btn-sm" type="button" id="ff-native-browse">Browse Computer</button>
          <button class="btn btn-secondary btn-sm" type="button" id="ff-upload-browse">Upload File…</button>
        </div>
      </div>

      ${ffmpegState.files.length > 0 ? `
        <div class="file-list" style="margin-top:14px;">
          ${ffmpegState.files.map((f, idx) => `
            <div class="file-item">
              <span class="chip">${idx + 1}</span>
              <div class="file-item-info">
                <div class="file-item-name">${escapeHtml(f.name)}</div>
                <div class="file-item-path">${escapeHtml(f.path)}</div>
              </div>
              <button class="btn btn-ghost btn-sm" type="button" data-probe-idx="${idx}">Details</button>
              <button class="btn btn-ghost btn-sm" type="button" data-remove-idx="${idx}">Remove</button>
            </div>
          `).join('')}
        </div>
      ` : ''}
    </div>

    ${renderProbePanel()}

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">What would you like to do?</h2>
          <p class="card-desc">Pick an action and customize the options below.</p>
        </div>
      </div>

      <div class="preset-grid">
        ${PRESETS.map((p) => `
          <button class="preset-card ${ffmpegState.preset === p.id ? 'selected' : ''}" type="button" data-ff-preset="${escapeHtml(p.id)}">
            <span class="preset-card-title">${escapeHtml(p.label)}</span>
            <span class="preset-card-sub">${escapeHtml(p.sub)}</span>
          </button>
        `).join('')}
      </div>

      <div style="margin-top:18px;padding-top:16px;border-top:1px solid var(--border-subtle);">
        ${renderPresetOptions()}
      </div>

      <div style="height:16px;"></div>

      <div class="grid-2">
        <div class="field">
          <label class="field-label" for="ff-output-dir">Save to folder</label>
          <div class="input-row">
            <input class="input input-mono" id="ff-output-dir" type="text" placeholder="Default downloads folder" value="${escapeHtml(effectiveOutDir)}" />
            <button class="btn btn-secondary" type="button" id="ff-browse-out">Browse…</button>
          </div>
        </div>
        <div class="field">
          <label class="field-label" for="ff-output-name">File name (optional)</label>
          <input class="input" id="ff-output-name" type="text" placeholder="Leave blank for automatic name" value="${escapeHtml(ffmpegState.outputName)}" />
        </div>
      </div>

      <div class="form-actions" style="margin-top:18px;border-top:1px solid var(--border-subtle);padding-top:16px;flex-wrap:wrap;">
        <button class="btn btn-ghost" type="button" id="ff-open-out-btn">Open Output Folder</button>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button class="btn btn-secondary btn-lg" type="button" id="ff-queue-btn" ${ffmpegState.submitting ? 'disabled' : ''}>
            Add to Queue
          </button>
          <button class="btn btn-primary btn-lg" type="button" id="ff-run-btn" ${ffmpegState.submitting ? 'disabled' : ''}>
            ${ffmpegState.submitting ? '<span class="spinner"></span> Starting…' : 'Start Processing'}
          </button>
        </div>
      </div>
    </div>

    ${renderActiveJobDrawer()}
  `;

  mountTrimSlot(container);
  bindFfmpegEvents(container);
}

// ---------------------------------------------------------------------------
// Visual trimmer: one persistent component instance, re-parented on each render
// so playback / drag state survives the view's full re-renders.
// ---------------------------------------------------------------------------

function syncTrimInputs() {
  const startEl = document.getElementById('ff-opt-start');
  const endEl = document.getElementById('ff-opt-end');
  if (startEl && startEl.value !== ffmpegState.options.start) startEl.value = ffmpegState.options.start;
  if (endEl && endEl.value !== ffmpegState.options.end) endEl.value = ffmpegState.options.end;
}

function onTrimRangeChange([start, end]) {
  const duration = trimComponent?.getDuration() || 0;
  ffmpegState.options.start = start <= 0 ? '00:00:00' : formatTimestamp(start);
  ffmpegState.options.end = duration && end >= duration - 0.0005 ? '' : formatTimestamp(end);
  syncTrimInputs();
}

function ensureTrimComponent() {
  if (!trimComponent) {
    trimComponent = createTrimRange({ step: 0.1, minLength: 0.2, onChange: onTrimRangeChange });
  }
  return trimComponent;
}

function pushOptionsToTrim() {
  if (!trimComponent?.isReady()) return;
  const duration = trimComponent.getDuration();
  const s = parseTimestamp(ffmpegState.options.start);
  const e = parseTimestamp(ffmpegState.options.end);
  const from = s !== null && s >= 0 && s < duration ? s : 0;
  const to = e !== null && e > from ? Math.min(e, duration) : duration;
  trimComponent.setRange([from, to]);
}

async function loadTrimMedia(path) {
  const token = ++trimMedia.token;
  trimMedia.path = path;
  const comp = ensureTrimComponent();
  comp.setLoading();
  ffmpegState.options.start = '00:00:00';
  ffmpegState.options.end = '';
  syncTrimInputs();

  const stale = () => token !== trimMedia.token;
  let info;
  try {
    info = await api.ffmpegProbe(path);
  } catch (err) {
    if (!stale()) comp.setError(`Couldn't read this file: ${err.message}`);
    return;
  }
  if (stale()) return;
  const duration = Number(info?.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    comp.setError('No duration found (image or unsupported file) — use the time fields below.');
    return;
  }
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const hasVideo = streams.some((st) => st.codec_type === 'video' && !st.attached_pic);
  const hasAudio = streams.some((st) => st.codec_type === 'audio');

  comp.setMedia({ duration, hasVideo, src: api.ffmpegStreamUrl(path), peaks: null, thumbs: null });
  pushOptionsToTrim();

  const jobs = [];
  if (hasAudio) {
    jobs.push(
      api.ffmpegWaveform(path, 160)
        .then((res) => { if (!stale()) comp.setMedia({ peaks: res?.peaks || [] }); })
        .catch(() => { if (!stale()) comp.setMedia({ peaks: [] }); })
    );
  } else {
    comp.setMedia({ peaks: [] });
  }
  if (hasVideo) {
    jobs.push(
      api.ffmpegThumbnails(path, 12, 160)
        .then((res) => { if (!stale()) comp.setMedia({ thumbs: res?.frames || [] }); })
        .catch(() => { if (!stale()) comp.setMedia({ thumbs: [] }); })
    );
  }
  await Promise.allSettled(jobs);
}

function mountTrimSlot(container) {
  const slot = container.querySelector('#ff-trim-slot');
  if (!slot) {
    trimComponent?.pause();
    return;
  }
  const primary = ffmpegState.files[0]?.path || null;
  if (!primary) {
    trimComponent?.pause();
    trimMedia.path = null;
    trimMedia.token++;
    return;
  }
  const comp = ensureTrimComponent();
  slot.appendChild(comp.el);
  if (trimMedia.path !== primary) loadTrimMedia(primary);
}

async function probePath(path) {
  if (!path) return;
  ffmpegState.probing = true;
  ffmpegState.probe = null;
  renderFfmpegView();
  try {
    ffmpegState.probe = await api.ffmpegProbe(path);
  } catch (err) {
    showToast(`Could not read file details: ${err.message}`, 'warning');
  } finally {
    ffmpegState.probing = false;
    renderFfmpegView();
  }
}

function addFiles(entries) {
  const existing = new Set(ffmpegState.files.map((f) => f.path));
  let firstAdded = null;
  for (const entry of entries) {
    if (!entry.path || existing.has(entry.path)) continue;
    ffmpegState.files.push(entry);
    existing.add(entry.path);
    if (!firstAdded) firstAdded = entry.path;
  }
  renderFfmpegView();
  if (firstAdded && !ffmpegState.probe && state.tools.ffprobe?.found) {
    probePath(firstAdded);
  }
}

async function handleUploadedFiles(fileList) {
  if (!fileList || fileList.length === 0) return;
  ffmpegState.uploading = true;
  renderFfmpegView();
  const added = [];
  try {
    for (const file of Array.from(fileList)) {
      const res = await api.ffmpegUpload(file);
      if (res?.path) {
        added.push({
          path: res.path,
          name: res.name || file.name,
          size: res.size || file.size,
        });
      }
    }
    if (added.length) {
      showToast(`Added ${added.length} file${added.length === 1 ? '' : 's'}.`, 'success');
      addFiles(added);
    }
  } catch (err) {
    showToast(`Upload failed: ${err.message}`, 'error');
  } finally {
    ffmpegState.uploading = false;
    renderFfmpegView();
  }
}

function bindFfmpegEvents(container) {
  container.querySelectorAll('[data-goto-tools]').forEach((btn) => {
    btn.addEventListener('click', () => switchView('tooling'));
  });

  container.querySelectorAll('[data-install-ffmpeg]').forEach((btn) => {
    btn.addEventListener('click', () => triggerToolInstall('ffmpeg'));
  });

  const dropzone = container.querySelector('#ff-dropzone');
  const fileInput = container.querySelector('#ff-file-input');

  dropzone?.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone?.addEventListener('dragleave', () => {
    dropzone.classList.remove('dragover');
  });
  dropzone?.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    handleUploadedFiles(e.dataTransfer?.files);
  });

  container.querySelector('#ff-upload-browse')?.addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput?.click();
  });

  fileInput?.addEventListener('change', () => {
    handleUploadedFiles(fileInput.files);
    fileInput.value = '';
  });

  container.querySelector('#ff-native-browse')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      const res = await api.pickFiles(true, 'Select media file(s)');
      if (Array.isArray(res?.paths) && res.paths.length > 0) {
        const entries = res.paths.map((p) => ({
          path: p,
          name: p.split(/[\\/]/).pop() || p,
        }));
        addFiles(entries);
      }
    } catch (err) {
      showToast(`File picker error: ${err.message}`, 'error');
    }
  });

  container.querySelector('#ff-clear-files')?.addEventListener('click', () => {
    ffmpegState.files = [];
    ffmpegState.probe = null;
    renderFfmpegView();
  });

  container.querySelectorAll('[data-probe-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const f = ffmpegState.files[Number(btn.dataset.probeIdx)];
      if (f) probePath(f.path);
    });
  });

  container.querySelectorAll('[data-remove-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ffmpegState.files.splice(Number(btn.dataset.removeIdx), 1);
      if (ffmpegState.files.length === 0) ffmpegState.probe = null;
      renderFfmpegView();
    });
  });

  container.querySelectorAll('[data-ff-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ffmpegState.preset = btn.dataset.ffPreset;
      renderFfmpegView();
    });
  });

  container.querySelectorAll('[data-quality-crf]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ffmpegState.options.crf = Number(btn.dataset.qualityCrf) || 25;
      renderFfmpegView();
    });
  });

  container.querySelector('#ff-opt-format')?.addEventListener('change', (e) => {
    ffmpegState.options.format = e.target.value;
  });
  container.querySelector('#ff-opt-start')?.addEventListener('input', (e) => {
    ffmpegState.options.start = e.target.value;
    pushOptionsToTrim();
  });
  container.querySelector('#ff-opt-end')?.addEventListener('input', (e) => {
    ffmpegState.options.end = e.target.value;
    pushOptionsToTrim();
  });
  container.querySelector('#ff-opt-crf')?.addEventListener('input', (e) => {
    ffmpegState.options.crf = Number(e.target.value);
    const valEl = container.querySelector('#ff-opt-crf-val');
    if (valEl) valEl.textContent = String(ffmpegState.options.crf);
  });
  container.querySelector('#ff-opt-res')?.addEventListener('change', (e) => {
    ffmpegState.options.resolution = e.target.value;
  });
  container.querySelector('#ff-opt-audio-fmt')?.addEventListener('change', (e) => {
    ffmpegState.options.audio_format = e.target.value;
  });
  container.querySelector('#ff-opt-gif-fps')?.addEventListener('input', (e) => {
    ffmpegState.options.gif_fps = Number(e.target.value) || 12;
  });
  container.querySelector('#ff-opt-gif-width')?.addEventListener('input', (e) => {
    ffmpegState.options.gif_width = Number(e.target.value) || 480;
  });

  container.querySelector('#ff-output-dir')?.addEventListener('input', (e) => {
    ffmpegState.outputDir = e.target.value;
  });
  container.querySelector('#ff-output-name')?.addEventListener('input', (e) => {
    ffmpegState.outputName = e.target.value;
  });

  container.querySelector('#ff-browse-out')?.addEventListener('click', async () => {
    try {
      const res = await api.pickFolder(ffmpegState.outputDir || state.config.output_dir || '');
      if (res?.path) {
        ffmpegState.outputDir = res.path;
        renderFfmpegView();
      }
    } catch (err) {
      showToast(`Folder picker error: ${err.message}`, 'error');
    }
  });

  container.querySelector('#ff-open-out-btn')?.addEventListener('click', () => {
    openPathInExplorer(ffmpegState.outputDir || state.config.output_dir);
  });

  container.querySelector('#ff-cancel-job')?.addEventListener('click', async () => {
    if (!ffmpegState.activeJobId) return;
    try {
      await api.cancelJob(ffmpegState.activeJobId);
      showToast('Cancel requested.', 'info');
    } catch (err) {
      showToast(`Cancel failed: ${err.message}`, 'error');
    }
  });

  container.querySelector('#ff-open-job-folder')?.addEventListener('click', () => {
    const job = ffmpegState.activeJob;
    openPathInExplorer(job?.output_path || job?.output_dir || ffmpegState.outputDir || state.config.output_dir);
  });

  const submitFfmpeg = async (startImmediately) => {
    if (ffmpegState.files.length === 0) {
      showToast('Add a media file first.', 'warning');
      return;
    }
    if (ffmpegState.preset === 'merge' && ffmpegState.files.length < 2) {
      showToast('Combining files needs at least 2 files.', 'warning');
      return;
    }

    const payload = {
      preset: ffmpegState.preset,
      inputs: ffmpegState.files.map((f) => f.path),
      output_dir: ffmpegState.outputDir.trim() || state.config.output_dir || '',
      output_name: ffmpegState.outputName.trim(),
      start_immediately: startImmediately,
      options: {
        format: ffmpegState.options.format,
        start: ffmpegState.options.start.trim(),
        end: ffmpegState.options.end.trim(),
        crf: Number(ffmpegState.options.crf) || 25,
        resolution: ffmpegState.options.resolution,
        audio_format: ffmpegState.options.audio_format,
        gif_fps: Number(ffmpegState.options.gif_fps) || 12,
        gif_width: Number(ffmpegState.options.gif_width) || 480,
      },
    };

    ffmpegState.submitting = true;
    renderFfmpegView();
    try {
      const res = await api.ffmpegRun(payload);
      if (res?.job) {
        ffmpegState.activeJobId = res.job.id;
        ffmpegState.activeJob = res.job;
        ffmpegState.activeLogs = Array.isArray(res.job.logs) ? [...res.job.logs] : [];
      }
      showToast(
        startImmediately ? 'Processing started!' : 'Added to Queue! Open Downloads & Queue to start all at once.',
        'success'
      );
    } catch (err) {
      showToast(`Could not start: ${err.message}`, 'error');
    } finally {
      ffmpegState.submitting = false;
      renderFfmpegView();
    }
  };

  container.querySelector('#ff-run-btn')?.addEventListener('click', () => submitFfmpeg(true));
  container.querySelector('#ff-queue-btn')?.addEventListener('click', () => submitFfmpeg(false));
}

export function onFfmpegJobUpdate(job) {
  if (!job || job.id !== ffmpegState.activeJobId) return;
  ffmpegState.activeJob = { ...ffmpegState.activeJob, ...job };
  if (state.activeView === 'ffmpeg') {
    renderFfmpegView();
  }
}

export function onFfmpegJobLog(payload) {
  if (!payload || payload.id !== ffmpegState.activeJobId) return;
  ffmpegState.activeLogs.push(payload.line);
  if (ffmpegState.activeLogs.length > 500) ffmpegState.activeLogs.shift();

  if (state.activeView === 'ffmpeg') {
    const viewer = document.getElementById('ff-live-log-viewer');
    if (viewer) {
      if (viewer.querySelector('.log-empty')) viewer.textContent = '';
      viewer.textContent += (viewer.textContent ? '\n' : '') + String(payload.line);
      viewer.scrollTop = viewer.scrollHeight;
    }
  }
}

export function onFfmpegConfigOrToolsChange() {
  if (!ffmpegState.outputDir && state.config.output_dir) {
    ffmpegState.outputDir = state.config.output_dir;
  }
  const wrap = document.getElementById('ffmpeg-banner-wrap');
  if (wrap) {
    wrap.innerHTML = renderMissingBanner();
    wrap.querySelectorAll('[data-goto-tools]').forEach((btn) => {
      btn.addEventListener('click', () => switchView('tooling'));
    });
    wrap.querySelectorAll('[data-install-ffmpeg]').forEach((btn) => {
      btn.addEventListener('click', () => triggerToolInstall('ffmpeg'));
    });
  }
  const outEl = document.getElementById('ff-output-dir');
  if (outEl && !outEl.value && state.config.output_dir) {
    outEl.value = state.config.output_dir;
  }
}

export function initFfmpegView() {
  renderFfmpegView();
}
