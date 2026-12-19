/**
 * api.js — REST API wrapper & SSE EventSource client with auto-reconnect.
 */

export class ApiError extends Error {
  constructor(message, status = 0, code = null, details = null) {
    super(message || 'Request failed');
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function request(path, options = {}) {
  const { method = 'GET', body, headers = {}, isFormData = false } = options;
  const fetchOptions = {
    method,
    headers: { ...headers },
  };

  if (body !== undefined) {
    if (isFormData) {
      fetchOptions.body = body;
    } else {
      fetchOptions.headers['Content-Type'] = 'application/json';
      fetchOptions.body = JSON.stringify(body);
    }
  }

  let response;
  try {
    response = await fetch(path, fetchOptions);
  } catch (err) {
    throw new ApiError('Unable to reach local server. Is app.py running?', 0, 'NETWORK_ERROR', err);
  }

  const contentType = response.headers.get('content-type') || '';
  let data = null;
  if (contentType.includes('application/json')) {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  } else {
    const text = await response.text().catch(() => '');
    data = text ? { message: text } : null;
  }

  if (!response.ok) {
    const msg = (data && (data.error || data.message)) || `HTTP ${response.status} ${response.statusText}`;
    throw new ApiError(msg, response.status, data?.code || null, data);
  }

  return data;
}

export const api = {
  // Health & Config
  health: () => request('/api/health'),
  getConfig: () => request('/api/config'),
  updateConfig: (patch) => request('/api/config', { method: 'PUT', body: patch }),

  // Tooling
  getToolsStatus: () => request('/api/tools/status'),
  refreshTools: () => request('/api/tools/refresh', { method: 'POST' }),
  installTool: (tool) => request('/api/tools/install', { method: 'POST', body: { tool } }),

  // Updates (official GitHub releases)
  checkUpdates: (force = false) =>
    request(force ? '/api/updates/check?force=1' : '/api/updates/check'),
  applyUpdates: (tools = undefined) =>
    request('/api/updates/apply', {
      method: 'POST',
      body: Array.isArray(tools) ? { tools } : {},
    }),
  acknowledgeUpdates: () =>
    request('/api/updates/acknowledge', { method: 'POST', body: {} }),

  // Native Dialogs & Explorer
  pickFolder: (initial_dir = '') =>
    request('/api/dialogs/folder', { method: 'POST', body: { initial_dir } }),
  pickFiles: (multiple = true, title = 'Select media file(s)') =>
    request('/api/dialogs/files', { method: 'POST', body: { multiple, title } }),
  openFolder: (path) =>
    request('/api/system/open-folder', { method: 'POST', body: { path } }),

  // yt-dlp
  ytdlpProbe: (url, allow_playlist = false) =>
    request('/api/ytdlp/probe', { method: 'POST', body: { url, allow_playlist } }),
  ytdlpDownload: (payload) =>
    request('/api/ytdlp/download', { method: 'POST', body: payload }),

  // FFmpeg
  ffmpegUpload: async (file) => {
    const formData = new FormData();
    formData.append('file', file, file.name);
    return request('/api/ffmpeg/upload', {
      method: 'POST',
      body: formData,
      isFormData: true,
    });
  },
  ffmpegProbe: (path) =>
    request('/api/ffmpeg/probe', { method: 'POST', body: { path } }),
  ffmpegWaveform: (path, bars = 160) =>
    request('/api/ffmpeg/waveform', { method: 'POST', body: { path, bars } }),
  ffmpegThumbnails: (path, count = 12, width = 160) =>
    request('/api/ffmpeg/thumbnails', { method: 'POST', body: { path, count, width } }),
  ffmpegStreamUrl: (path) => `/api/ffmpeg/stream?path=${encodeURIComponent(path)}`,
  ffmpegRun: (payload) =>
    request('/api/ffmpeg/run', { method: 'POST', body: payload }),

  // Jobs & History
  getJobs: () => request('/api/jobs'),
  getJob: (id) => request(`/api/jobs/${encodeURIComponent(id)}`),
  cancelJob: (id) => request(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  deleteJob: (id) => request(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clearFinishedJobs: () => request('/api/jobs/clear-finished', { method: 'POST' }),
  startQueue: () => request('/api/jobs/start-queue', { method: 'POST' }),

  getHistory: () => request('/api/history'),
  deleteHistoryItem: (id) => request(`/api/history/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clearHistory: () => request('/api/history', { method: 'DELETE' }),
};

/**
 * EventSource client with automatic exponential backoff reconnect.
 */
export function createEventStream(handlers = {}) {
  const {
    onJobUpdate,
    onJobLog,
    onJobRemoved,
    onHistoryUpdate,
    onToolsUpdate,
    onUpdatesEvent,
    onConnectionChange,
  } = handlers;

  let es = null;
  let closed = false;
  let retryDelay = 1000;
  let retryTimer = null;

  function parseJson(raw) {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function scheduleReconnect() {
    if (closed || retryTimer) return;
    onConnectionChange?.(false);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retryDelay = Math.min(retryDelay * 1.5, 10000);
      connect();
    }, retryDelay);
  }

  function connect() {
    if (closed) return;
    if (es) {
      es.close();
      es = null;
    }

    es = new EventSource('/api/events');

    es.onopen = () => {
      retryDelay = 1000;
      onConnectionChange?.(true);
    };

    es.onerror = () => {
      if (es) {
        es.close();
        es = null;
      }
      scheduleReconnect();
    };

    es.addEventListener('job_update', (e) => {
      const data = parseJson(e.data);
      if (data) onJobUpdate?.(data);
    });

    es.addEventListener('job_log', (e) => {
      const data = parseJson(e.data);
      if (data) onJobLog?.(data);
    });

    es.addEventListener('job_removed', (e) => {
      const data = parseJson(e.data);
      if (data) onJobRemoved?.(data);
    });

    es.addEventListener('history_update', (e) => {
      const data = parseJson(e.data);
      if (data) onHistoryUpdate?.(data);
    });

    es.addEventListener('tools_update', (e) => {
      const data = parseJson(e.data);
      if (data) onToolsUpdate?.(data);
    });

    es.addEventListener('updates_event', (e) => {
      const data = parseJson(e.data);
      if (data) onUpdatesEvent?.(data);
    });
  }

  connect();

  return {
    close() {
      closed = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (es) {
        es.close();
        es = null;
      }
    },
  };
}
