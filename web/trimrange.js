/**
 * trimrange.js — Vanilla-JS port of the React Bits <TrimRange /> design, extended for Media Studio:
 *   • video filmstrip (thumbnails) + waveform in one track, dimmed outside the selection
 *   • two grips, drag-the-selection, click-to-cue, keyboard control (Shift moves both ends)
 *   • play / pause preview of just the selection (scrubs the video frame while dragging)
 *
 * Usage:
 *   const trim = createTrimRange({ onChange: ([s, e]) => …, onCommit: ([s, e]) => … });
 *   host.appendChild(trim.el);
 *   trim.setLoading();
 *   trim.setMedia({ duration, hasVideo, src });         // may be called repeatedly,
 *   trim.setMedia({ peaks });  trim.setMedia({ thumbs }); // as data arrives
 *   trim.setRange([start, end]);                          // programmatic, does not fire onChange
 */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(v, lo));
const round = (v) => +v.toFixed(6);
const pct = (v) => `${v * 100}%`;

/** m:ss.s (or h:mm:ss.s) for on-screen stamps. */
export function clock(seconds, precision = 1, withHours = false) {
  const n = Number(Math.max(0, seconds).toFixed(precision));
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = (n % 60).toFixed(precision).padStart(precision ? 3 + precision : 2, '0');
  return withHours || h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** HH:MM:SS[.mmm] — the format the backend/ffmpeg accepts. */
export function formatTimestamp(seconds) {
  const total = Math.max(0, seconds);
  const whole = Math.floor(total);
  const ms = Math.round((total - whole) * 1000);
  const carry = ms === 1000 ? 1 : 0;
  const t = whole + carry;
  const hh = String(Math.floor(t / 3600)).padStart(2, '0');
  const mm = String(Math.floor((t % 3600) / 60)).padStart(2, '0');
  const ss = String(t % 60).padStart(2, '0');
  const frac = carry ? '' : String(ms).padStart(3, '0').replace(/0+$/, '');
  return `${hh}:${mm}:${ss}${frac ? `.${frac}` : ''}`;
}

/** Accepts "90", "1:30", "00:01:30.5". Returns seconds, or null when blank/invalid. */
export function parseTimestamp(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  if (/^\d+(\.\d+)?$/.test(t)) return parseFloat(t);
  const parts = t.split(':');
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
  const nums = parts.map(Number);
  return nums.length === 2 ? nums[0] * 60 + nums[1] : nums[0] * 3600 + nums[1] * 60 + nums[2];
}

const ICON_PLAY = '<svg viewBox="0 0 20 20" fill="currentColor" width="18" height="18" aria-hidden="true"><path d="M6.5 3.8a1 1 0 0 1 1.5-.86l8.2 5.2a1 1 0 0 1 0 1.72l-8.2 5.2a1 1 0 0 1-1.5-.86z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 20 20" fill="currentColor" width="18" height="18" aria-hidden="true"><rect x="4.5" y="3" width="4" height="14" rx="1.2"/><rect x="11.5" y="3" width="4" height="14" rx="1.2"/></svg>';
const ICON_ARROW = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
const ICON_SCISSORS = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12"/></svg>';

const TEMPLATE = `
  <div class="trim-preview" hidden><video playsinline preload="metadata"></video></div>
  <div class="trim-labels">
    <button type="button" class="trim-play" aria-label="Play selection" disabled></button>
    <div class="trim-stamps" aria-hidden="true">
      <span data-r="from"></span>${ICON_ARROW.replace('<svg', '<svg style="opacity:.55"')}<span data-r="to"></span>
    </div>
    <span class="trim-duration">${ICON_SCISSORS}<span data-r="length"></span></span>
  </div>
  <div class="trim-bed">
    <div class="trim-ruler" aria-hidden="true"></div>
    <div class="trim-track">
      <div class="trim-film" aria-hidden="true">
        <div class="trim-film-tiles"></div>
        <span class="trim-dim trim-dim-l"></span><span class="trim-dim trim-dim-r"></span>
      </div>
      <div class="trim-waveband" aria-hidden="true">
        <div class="trim-wave trim-wave-muted"></div>
        <div class="trim-wave trim-wave-accent"></div>
      </div>
      <div class="trim-window"><span class="trim-tint"></span></div>
      <button type="button" class="trim-thumb" data-trim="start" role="slider" aria-label="Start time"><span class="trim-grip"><span class="trim-notches"></span></span></button>
      <button type="button" class="trim-thumb" data-trim="end" role="slider" aria-label="End time"><span class="trim-grip"><span class="trim-notches"></span></span></button>
      <span class="trim-playhead" aria-hidden="true"><span class="trim-flag"></span></span>
      <div class="trim-overlay" data-r="overlay"></div>
    </div>
  </div>
  <div class="trim-note" data-r="note"></div>
`;

const BAR_COUNT = 120;
const INTERVALS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 20, 30, 60, 120, 300, 600, 900, 1800];

export function createTrimRange({ step = 0.1, minLength = 0.5, onChange, onCommit } = {}) {
  const el = document.createElement('div');
  el.className = 'trim-range is-empty';
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', 'Trim media');
  el.dir = 'ltr';
  el.innerHTML = TEMPLATE;

  const $ = (sel) => el.querySelector(sel);
  const video = $('video');
  const previewBox = $('.trim-preview');
  const playBtn = $('.trim-play');
  const track = $('.trim-track');
  const ruler = $('.trim-ruler');
  const filmTiles = $('.trim-film-tiles');
  const dimL = $('.trim-dim-l');
  const dimR = $('.trim-dim-r');
  const waveMuted = $('.trim-wave-muted');
  const waveAccent = $('.trim-wave-accent');
  const win = $('.trim-window');
  const thumbs = [...el.querySelectorAll('.trim-thumb')];
  const playhead = $('.trim-playhead');
  const stampFrom = $('[data-r=from]');
  const stampTo = $('[data-r=to]');
  const lengthEl = $('[data-r=length]');
  const overlay = $('[data-r=overlay]');
  const note = $('[data-r=note]');

  const increment = Math.max(step, 0.001);
  const precision = Math.min(3, String(increment).split('.')[1]?.length ?? 0);

  let total = 0;
  let minimum = minLength;
  let start = 0;
  let finish = 0;
  let status = 'empty'; // empty | loading | ready | error
  let message = '';
  let hasVideo = false;
  let audioMissing = false;
  let active = null; // null | 0 | 1 | 'range'
  let drag = null;
  let playing = false;
  let cursor = null; // seconds, or null when not cued
  let resume = 0;
  let frame = 0;
  let scrubFrame = 0;
  let scrubTarget = null;
  let previewOk = false;
  let previewFailed = false;
  let currentSrc = '';
  let peakKey = '';
  let thumbKey = '';

  const ready = () => status === 'ready' && total > 0;
  const hours = () => total >= 3600;

  // ---------------------------------------------------------------- rendering
  function render() {
    const isReady = ready();
    el.classList.toggle('is-empty', !isReady);
    el.classList.toggle('has-video', hasVideo);
    el.classList.toggle('is-playing', playing);
    el.classList.toggle('is-active', active !== null);
    el.dataset.state = status;

    const s = isReady ? start : 0;
    const f = isReady ? finish : 0;
    const t = Math.max(total, 0.001);

    win.style.left = pct(s / t);
    win.style.width = pct((f - s) / t);
    dimL.style.width = pct(s / t);
    dimR.style.width = pct(1 - f / t);
    waveAccent.style.clipPath = `inset(0 ${pct(1 - f / t)} 0 ${pct(s / t)})`;

    thumbs.forEach((btn, i) => {
      const point = i ? f : s;
      btn.style.left = pct(point / t);
      btn.disabled = !isReady;
      btn.setAttribute('aria-valuemin', i ? round(s + minimum) : 0);
      btn.setAttribute('aria-valuemax', i ? round(t) : round(Math.max(0, f - minimum)));
      btn.setAttribute('aria-valuenow', round(point));
      btn.setAttribute('aria-valuetext', clock(point, precision, hours()));
      btn.classList.toggle('is-held', active === i || active === 'range');
    });

    stampFrom.textContent = clock(cursor ?? s, precision, hours());
    stampTo.textContent = clock(f, precision, hours());
    stampFrom.classList.toggle('is-lit', active === 0 || playing);
    stampTo.classList.toggle('is-lit', active === 1);
    lengthEl.textContent = `${round(f - s).toFixed(precision)}s`;

    playhead.hidden = cursor === null;
    if (cursor !== null) playhead.style.left = pct(clamp(cursor, 0, t) / t);

    const canPlay = isReady && previewOk && !previewFailed && finish > start;
    playBtn.disabled = !canPlay;
    playBtn.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
    playBtn.setAttribute('aria-label', playing ? 'Pause preview' : cursor === null ? 'Play selection' : 'Resume preview');
    playBtn.title = canPlay ? '' : previewFailed ? 'This format cannot be previewed in the browser' : 'Preview loading…';

    track.style.cursor = !isReady ? 'default' : active === 'range' ? 'grabbing' : active !== null ? 'ew-resize' : 'pointer';
    win.style.cursor = isReady && active === null ? 'grab' : 'inherit';

    overlay.hidden = isReady;
    if (!isReady) {
      overlay.className = `trim-overlay is-${status}`;
      overlay.innerHTML =
        status === 'loading'
          ? '<span class="trim-spin"></span><span>Reading media…</span>'
          : status === 'error'
            ? `<span>${escape(message || 'Visual trimmer unavailable — use the time fields below.')}</span>`
            : '<span>Add a media file to trim it visually.</span>';
    }

    previewBox.hidden = !(hasVideo && isReady && !previewFailed);
    note.textContent = previewFailed && isReady ? 'Preview isn’t supported for this format in the browser — trimming still works.' : '';
  }

  function escape(text) {
    return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }

  function buildRuler() {
    ruler.textContent = '';
    if (!ready()) return;
    const interval = INTERVALS.find((v) => v >= total / 6) ?? Math.ceil(total / 3600) * 600;
    const n = Math.floor((total * 5) / interval) + 1;
    const frag = document.createDocumentFragment();
    for (let i = 0; i < n; i++) {
      const at = (i * interval) / 5;
      const tick = document.createElement('span');
      tick.className = i % 5 ? 'trim-tick' : 'trim-tick trim-tick-major';
      tick.style.left = pct(at / total);
      if (i % 5 === 0) {
        const label = document.createElement('span');
        label.className = 'trim-tick-label';
        label.textContent = clock(at, interval < 1 ? 1 : 0, hours());
        tick.appendChild(label);
      }
      frag.appendChild(tick);
    }
    ruler.appendChild(frag);
  }

  function buildWave(peaks) {
    const levels = peaks && peaks.length ? peaks : null;
    const count = levels ? levels.length : BAR_COUNT;
    let html = '';
    for (let i = 0; i < count; i++) {
      const h = levels ? clamp(levels[i], 0.035, 1) : 0.035;
      html += `<span style="height:${(h * 100).toFixed(1)}%"></span>`;
    }
    waveMuted.innerHTML = html;
    waveAccent.innerHTML = html;
    waveMuted.style.gap = waveAccent.style.gap = `min(1.3px, ${38 / count}%)`;
    el.classList.toggle('is-flat', !levels);
  }

  function buildFilm(frames) {
    filmTiles.textContent = '';
    if (!frames || !frames.length) return;
    const frag = document.createDocumentFragment();
    for (const src of frames) {
      const img = document.createElement('img');
      img.src = src;
      img.alt = '';
      img.draggable = false;
      frag.appendChild(img);
    }
    filmTiles.appendChild(frag);
  }

  // ------------------------------------------------------------- range logic
  const grip = () => thumbs[0].offsetWidth || 14;

  function shift([lo, hi], part, delta) {
    const snap = (n) => round(Math.round(n / increment) * increment);
    if (part === 0) return [round(clamp(snap(lo + delta), 0, hi - minimum)), hi];
    if (part === 1) return [lo, round(clamp(snap(hi + delta), lo + minimum, total))];
    const offset = clamp(snap(delta), -lo, total - hi);
    return [round(lo + offset), round(hi + offset)];
  }

  function apply(points, last) {
    if (points[0] === last[0] && points[1] === last[1]) return false;
    halt();
    start = points[0];
    finish = points[1];
    cursor = null;
    resume = start;
    render();
    onChange?.([start, finish]);
    return true;
  }

  function commit(points) {
    onCommit?.(points);
  }

  // ------------------------------------------------------------- playback
  function halt() {
    cancelAnimationFrame(frame);
    if (playing) video.pause();
    playing = false;
  }

  function scrub(time) {
    if (!previewOk || previewFailed) return;
    scrubTarget = time;
    if (scrubFrame) return;
    scrubFrame = requestAnimationFrame(() => {
      scrubFrame = 0;
      if (scrubTarget !== null && Number.isFinite(scrubTarget)) {
        try {
          video.currentTime = clamp(scrubTarget, 0, total);
        } catch {
          /* metadata not ready */
        }
      }
    });
  }

  function cue(time) {
    halt();
    const target = clamp(time, start, finish);
    resume = target;
    cursor = target === start ? null : target;
    scrub(target);
    render();
  }

  function loop() {
    if (!playing) return;
    if (!video.seeking) {
      const t = video.currentTime;
      if (t >= finish - 0.02 || video.ended) {
        halt();
        video.currentTime = start;
        cursor = null;
        resume = start;
        render();
        return;
      }
      cursor = clamp(t, start, finish);
      resume = cursor;
      stampFrom.textContent = clock(cursor, precision, hours());
      playhead.hidden = false;
      playhead.style.left = pct(cursor / total);
    }
    frame = requestAnimationFrame(loop);
  }

  function toggle() {
    if (!ready() || !previewOk || previewFailed || finish <= start) return;
    if (playing) {
      halt();
      cursor = resume;
      render();
      return;
    }
    const at = cursor === null || resume >= finish - 0.05 ? start : resume;
    video.currentTime = at;
    playing = true;
    video.play().catch(() => {
      halt();
      previewFailed = true;
      render();
    });
    render();
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(loop);
  }

  video.addEventListener('loadedmetadata', () => {
    previewOk = true;
    previewFailed = false;
    render();
  });
  video.addEventListener('error', () => {
    if (!currentSrc) return;
    previewOk = false;
    previewFailed = true;
    halt();
    render();
  });
  video.addEventListener('pause', () => {
    // Browser paused us (e.g. the element was re-parented): keep UI state truthful.
    if (!playing || video.ended) return;
    halt();
    cursor = resume;
    render();
  });
  video.addEventListener('ended', () => {
    if (!playing) return;
    halt();
    cursor = null;
    resume = start;
    render();
  });
  playBtn.addEventListener('click', toggle);
  playBtn.addEventListener('keydown', (e) => {
    const offset = cursor ?? start;
    if (e.key === 'Home') cue(start);
    else if (e.key === 'ArrowLeft') cue(offset - increment);
    else if (e.key === 'ArrowRight') cue(Math.min(finish - increment, offset + increment));
    else return;
    e.preventDefault();
  });

  // ------------------------------------------------------------- input
  thumbs.forEach((btn, i) => {
    btn.addEventListener('keydown', (e) => {
      if (!ready()) return;
      const keys = {
        ArrowLeft: -increment,
        ArrowRight: increment,
        ArrowDown: -increment,
        ArrowUp: increment,
        PageDown: -increment * 10,
        PageUp: increment * 10,
        Home: -total - increment,
        End: total + increment,
      };
      if (!Object.prototype.hasOwnProperty.call(keys, e.key)) return;
      e.preventDefault();
      const previous = [start, finish];
      const next = shift(previous, e.shiftKey ? 'range' : i, keys[e.key]);
      apply(next, previous);
      scrub(i ? finish : start);
      commit(next);
    });
  });

  track.addEventListener('pointerdown', (e) => {
    if (!ready() || !e.isPrimary || e.button !== 0 || drag) return;
    const box = track.getBoundingClientRect();
    const where = ((e.clientX - box.left) / box.width) * total;
    const handle = e.target.closest('.trim-thumb');
    const part = handle
      ? handle.dataset.trim === 'start' ? 0 : 1
      : where >= start && where <= finish
        ? 'range'
        : where < (start + finish) / 2 ? 0 : 1;
    track.setPointerCapture(e.pointerId);
    const previous = [start, finish];
    const next = handle || part === 'range' ? previous : shift(previous, part, where - previous[part]);
    drag = { id: e.pointerId, part, x: e.clientX, initial: next, last: next };
    active = part;
    apply(next, previous);
    if (part !== 'range') scrub(part === 0 ? start : finish);
    render();
  });

  track.addEventListener('pointermove', (e) => {
    const d = drag;
    if (!d || d.id !== e.pointerId) return;
    const width = track.getBoundingClientRect().width;
    const next = shift(d.initial, d.part, ((e.clientX - d.x) / width) * total);
    if (apply(next, d.last)) scrub(d.part === 1 ? finish : start);
    d.last = next;
  });

  function release(e) {
    const d = drag;
    if (!d || d.id !== e.pointerId) return;
    drag = null;
    active = null;
    const clicked =
      d.part === 'range' && e.type === 'pointerup' && Math.abs(e.clientX - d.x) < 3 && d.last[0] === d.initial[0];
    if (clicked && previewOk && !previewFailed) {
      const box = track.getBoundingClientRect();
      cue(((e.clientX - box.left) / box.width) * total);
    } else {
      commit(d.last);
      render();
    }
  }
  track.addEventListener('pointerup', release);
  track.addEventListener('lostpointercapture', release);
  track.addEventListener('pointercancel', release);

  // ------------------------------------------------------------- public API
  function setLoading() {
    halt();
    status = 'loading';
    total = 0;
    start = finish = 0;
    cursor = null;
    hasVideo = false;
    previewOk = false;
    previewFailed = false;
    peakKey = thumbKey = '';
    setSrc('');
    ruler.textContent = '';
    filmTiles.textContent = '';
    buildWave(null);
    render();
  }

  function setError(text) {
    halt();
    status = 'error';
    message = text || '';
    render();
  }

  function setSrc(src) {
    if (src === currentSrc) return;
    currentSrc = src;
    previewOk = false;
    previewFailed = false;
    if (src) {
      video.src = src;
    } else {
      video.removeAttribute('src');
      video.load();
    }
  }

  function setMedia(media = {}) {
    if (typeof media.duration === 'number' && media.duration > 0 && media.duration !== total) {
      halt();
      total = Math.max(media.duration, 0.001);
      minimum = clamp(minLength, 0, total);
      start = 0;
      finish = total;
      cursor = null;
      resume = 0;
      status = 'ready';
      buildRuler();
    }
    if (typeof media.hasVideo === 'boolean') hasVideo = media.hasVideo;
    if ('src' in media) setSrc(media.src || '');
    if ('peaks' in media) {
      const key = media.peaks ? media.peaks.length + ':' + media.peaks[0] : 'none';
      if (key !== peakKey) {
        peakKey = key;
        audioMissing = !media.peaks || media.peaks.length === 0;
        buildWave(media.peaks);
      }
    }
    if ('thumbs' in media) {
      const key = media.thumbs ? media.thumbs.length + ':' + (media.thumbs[0] || '').length : 'none';
      if (key !== thumbKey) {
        thumbKey = key;
        buildFilm(media.thumbs);
      }
    }
    el.classList.toggle('no-audio', audioMissing && hasVideo);
    render();
  }

  function setRange([a, b]) {
    if (!ready()) return;
    const s = clamp(a, 0, total - minimum);
    const f = clamp(b, s + minimum, total);
    if (s === start && f === finish) return;
    halt();
    start = round(s);
    finish = round(f);
    cursor = null;
    resume = start;
    render();
  }

  function pause() {
    if (!playing) return;
    halt();
    cursor = resume;
    render();
  }

  function destroy() {
    halt();
    cancelAnimationFrame(scrubFrame);
    setSrc('');
    el.remove();
  }

  buildWave(null);
  render();

  return {
    el,
    setLoading,
    setError,
    setMedia,
    setRange,
    pause,
    destroy,
    getRange: () => [start, finish],
    getDuration: () => total,
    isReady: ready,
    gripWidth: grip,
  };
}
