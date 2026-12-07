/*
 * Read-only Gmail API batch scanner.
 *
 * This file is loaded inside the offscreen document. It lists messages with
 * Gmail's search query, downloads attachment bytes (GET only), parses them with
 * the local parser, and reports progress through a callback. It never modifies
 * mail, labels, or threads.
 */
(function () {
  'use strict';

  const API_ROOT = 'https://gmail.googleapis.com/gmail/v1/users/me/';
  const MAX_MESSAGES = 50;
  const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
  const MAX_ATTACHMENTS_PER_MESSAGE = 25;
  const MAX_HITS_PER_FILE = 10;

  const TEXT_EXTENSIONS = ['csv', 'txt', 'log', 'json', 'xml', 'md'];

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function errorMessage(error) {
    return error && error.message ? error.message : String(error || 'Unknown error');
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function typeFromName(filename, mime) {
    const name = String(filename || '').toLowerCase();
    const ext = name.includes('.') ? name.split('.').pop() : '';
    const type = String(mime || '').toLowerCase();
    if (ext === 'pdf' || type.includes('pdf')) return 'pdf';
    if (['docx', 'docm'].includes(ext) || type.includes('wordprocessingml')) return 'docx';
    if (['xlsx', 'xlsm'].includes(ext) || type.includes('spreadsheetml')) return 'xlsx';
    if (TEXT_EXTENSIONS.includes(ext) || type.startsWith('text/')) return 'text';
    if (['doc', 'xls', 'ppt'].includes(ext) || type.includes('ms-excel') || type.includes('msword')) {
      return 'legacy-office';
    }
    if (type.startsWith('image/')) return 'image';
    if (ext === 'zip' || type.includes('zip')) return 'zip';
    return 'unknown';
  }

  function supportedType(type) {
    return ['pdf', 'docx', 'xlsx', 'text'].includes(type);
  }

  function unsupportedReason(type) {
    if (type === 'legacy-office') {
      return 'Old-format Office files (.doc/.xls/.ppt) are not supported.';
    }
    if (type === 'image') return 'Image attachments are not scanned.';
    if (type === 'zip') return 'ZIP archives are not scanned.';
    return 'This attachment type is not supported.';
  }

  function base64UrlToBuffer(data) {
    let text = String(data || '').replace(/-/g, '+').replace(/_/g, '/');
    while (text.length % 4) text += '=';
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
  }

  function headerValue(payload, name) {
    const wanted = String(name || '').toLowerCase();
    const headers = (payload && payload.headers) || [];
    for (const header of headers) {
      if (String(header.name || '').toLowerCase() === wanted) return header.value || '';
    }
    return '';
  }

  function ensureAttachmentQuery(query) {
    const text = String(query || '').trim() || 'has:attachment';
    if (/\bhas:attachment\b/i.test(text)) return text;
    return text + ' has:attachment';
  }

  function collectAttachmentParts(payload) {
    const out = [];
    const seen = new Set();

    function walk(part) {
      if (!part) return;
      const body = part.body || {};
      const filename = String(part.filename || '').trim();
      if (filename && (body.attachmentId || body.data)) {
        const key = body.attachmentId || filename + '|' + (body.size || 0);
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            filename,
            mimeType: part.mimeType || '',
            size: Number(body.size) || 0,
            attachmentId: body.attachmentId || '',
            data: body.data || ''
          });
        }
      }
      for (const child of part.parts || []) walk(child);
    }

    walk(payload);
    return out;
  }

  function apiError(status, detail) {
    const error = new Error(
      'Gmail API error (HTTP ' + status + ')' + (detail ? ': ' + detail : '')
    );
    if (
      status === 401 ||
      (status === 403 && /insufficient|invalid|permission|scope|credential/i.test(detail || ''))
    ) {
      error.needsReconnect = true;
      error.message = 'Gmail access expired or was revoked. Open Settings and connect Gmail again.';
    }
    return error;
  }

  async function apiGet(ctx, path, params, token) {
    const url = new URL(API_ROOT + path);
    for (const [key, value] of Object.entries(params || {})) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }

    let currentToken = token;
    let lastNetworkError = null;

    for (let attempt = 0; attempt < 5; attempt++) {
      let response;
      try {
        response = await ctx.fetch(url.toString(), {
          method: 'GET',
          headers: { Authorization: 'Bearer ' + currentToken },
          cache: 'no-store'
        });
      } catch (error) {
        lastNetworkError = error;
        if (attempt === 4) break;
        await ctx.sleep(Math.min(8000, 600 * Math.pow(2, attempt)));
        continue;
      }

      if (response.status === 401 && attempt < 2) {
        currentToken = await ctx.getToken(true);
        continue;
      }

      if (response.status === 429 || response.status >= 500) {
        if (attempt === 4) throw apiError(response.status, 'Gmail is busy. Try again later.');
        const retryAfter = Number(response.headers.get('retry-after'));
        await ctx.sleep(
          Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : Math.min(8000, 600 * Math.pow(2, attempt))
        );
        continue;
      }

      if (response.status === 403) {
        let detail = '';
        try {
          const body = await response.json();
          detail = (body && body.error && body.error.message) || '';
        } catch (_) {
          /* The status code alone is enough. */
        }
        if (/rate limit|quota|too many|limit exceeded/i.test(detail) && attempt < 4) {
          await ctx.sleep(Math.min(10000, 1000 * Math.pow(2, attempt)));
          continue;
        }
        throw apiError(403, detail);
      }

      if (!response.ok) {
        let detail = '';
        try {
          const body = await response.json();
          detail = (body && body.error && body.error.message) || '';
        } catch (_) {
          /* The status code alone is enough. */
        }
        throw apiError(response.status, detail);
      }

      return response.json();
    }

    if (lastNetworkError) {
      throw new Error(
        'Could not reach the Gmail API. Check your internet connection and try again.'
      );
    }
    throw new Error('Gmail API request failed.');
  }

  async function listMessageIds(ctx, query, limit, token) {
    const ids = [];
    const seen = new Set();
    let pageToken = '';

    while (ids.length < limit) {
      const page = await apiGet(
        ctx,
        'messages',
        {
          q: ensureAttachmentQuery(query),
          maxResults: Math.min(limit - ids.length, 500),
          pageToken
        },
        token
      );

      const messages = (page && page.messages) || [];
      for (const message of messages) {
        if (message && message.id && !seen.has(message.id) && ids.length < limit) {
          seen.add(message.id);
          ids.push({ id: message.id, threadId: message.threadId || '' });
        }
      }

      pageToken = (page && page.nextPageToken) || '';
      if (!pageToken || !messages.length) break;
    }

    return ids;
  }

  async function getMessage(ctx, id, token) {
    return apiGet(
      ctx,
      'messages/' + encodeURIComponent(id),
      { format: 'full' },
      token
    );
  }

  async function getAttachmentBuffer(ctx, messageId, part, token) {
    if (part.data) return base64UrlToBuffer(part.data);
    if (!part.attachmentId) throw new Error('This attachment has no downloadable data.');
    const info = await apiGet(
      ctx,
      'messages/' + encodeURIComponent(messageId) + '/attachments/' + encodeURIComponent(part.attachmentId),
      {},
      token
    );
    if (!info || !info.data) throw new Error('Gmail returned no attachment data.');
    return base64UrlToBuffer(info.data);
  }

  function safeHits(hits) {
    const list = Array.isArray(hits) ? hits : [];
    return {
      total: list.length,
      shown: list.slice(0, MAX_HITS_PER_FILE).map((hit) => ({
        term: hit.term || '',
        value: hit.value || '',
        location: hit.location || '',
        snippet: String(hit.snippet || '').slice(0, 220)
      }))
    };
  }

  /**
   * Run a batch scan.
   *
   * Required options:
   *   query, settings, getToken(force) -> Promise<string>
   * Optional:
   *   limit (1-50), runId, fetch, sleep, parse, onUpdate(state), isCancelled()
   */
  async function runBatch(options) {
    const opts = options || {};
    const limit = Math.max(1, Math.min(MAX_MESSAGES, Number(opts.limit) || MAX_MESSAGES));

    const ctx = {
      fetch: opts.fetch || ((...args) => fetch(...args)),
      sleep: opts.sleep || sleep,
      getToken: opts.getToken,
      parse:
        opts.parse ||
        ((buffer, filename, mime, settings) =>
          window.MailDocParser.scan(buffer, filename, mime, settings))
    };

    const state = {
      runId: opts.runId || String(Date.now()) + Math.random(),
      status: 'running',
      query: String(opts.query || ''),
      limit,
      startedAt: Date.now(),
      finishedAt: null,
      updatedAt: Date.now(),
      current: null,
      notice: '',
      error: null,
      progress: {
        messagesDone: 0,
        messagesTotal: 0,
        attachmentsDone: 0
      },
      totals: {
        emails: 0,
        attachments: 0,
        matches: 0,
        clear: 0,
        errors: 0,
        skipped: 0
      },
      items: []
    };

    async function notify() {
      state.updatedAt = Date.now();
      if (!opts.onUpdate) return;
      try {
        await opts.onUpdate(clone(state));
      } catch (_) {
        /* A missed progress update should never stop the scan. */
      }
    }

    try {
      await notify();

      let token = await ctx.getToken(false);
      const messages = await listMessageIds(ctx, state.query, limit, token);
      state.progress.messagesTotal = messages.length;
      await notify();

      if (!messages.length) {
        state.status = 'done';
        state.notice = 'No emails matched that search. Try a broader query or fewer filters.';
        return state;
      }

      for (let index = 0; index < messages.length; index++) {
        if (opts.isCancelled && opts.isCancelled()) {
          state.status = 'cancelled';
          break;
        }

        const summary = messages[index];
        state.current = {
          index: index + 1,
          total: messages.length,
          messageId: summary.id
        };

        const item = {
          messageId: summary.id,
          threadId: summary.threadId || '',
          subject: '',
          from: '',
          date: '',
          snippet: '',
          note: '',
          error: null,
          attachments: []
        };

        try {
          const message = await getMessage(ctx, summary.id, token);
          const payload = message.payload || {};
          item.subject = headerValue(payload, 'subject') || '(no subject)';
          item.from = headerValue(payload, 'from');
          item.date = headerValue(payload, 'date');
          if (!item.date && message.internalDate) {
            const milliseconds = Number(message.internalDate);
            if (Number.isFinite(milliseconds)) item.date = new Date(milliseconds).toISOString();
          }
          item.threadId = message.threadId || item.threadId;
          item.snippet = message.snippet || '';

          const parts = collectAttachmentParts(payload);
          if (!parts.length) {
            item.note = 'No attachments were found in this message.';
          } else if (parts.length > MAX_ATTACHMENTS_PER_MESSAGE) {
            item.note =
              'Only the first ' +
              MAX_ATTACHMENTS_PER_MESSAGE +
              ' of ' +
              parts.length +
              ' attachments in this email were scanned.';
            parts.length = MAX_ATTACHMENTS_PER_MESSAGE;
          }

          for (const part of parts) {
            if (opts.isCancelled && opts.isCancelled()) break;

            const type = typeFromName(part.filename, part.mimeType);
            const base = {
              filename: part.filename,
              mime: part.mimeType,
              size: part.size,
              type,
              status: 'clear',
              hits: [],
              hitsTotal: 0,
              error: null,
              warning: null,
              sections: 0,
              textLength: 0
            };

            if (!supportedType(type)) {
              state.totals.skipped++;
              item.attachments.push({
                ...base,
                status: 'skipped',
                warning: unsupportedReason(type)
              });
              continue;
            }

            if (part.size > MAX_ATTACHMENT_BYTES) {
              state.totals.skipped++;
              item.attachments.push({
                ...base,
                status: 'skipped',
                warning: 'Larger than 25 MB, so it was skipped.'
              });
              continue;
            }

            try {
              const buffer = await getAttachmentBuffer(ctx, summary.id, part, token);
              if (buffer.byteLength > MAX_ATTACHMENT_BYTES) {
                throw new Error('Attachment is larger than 25 MB, so it was skipped.');
              }
              const parsed = await ctx.parse(buffer, part.filename, part.mimeType, opts.settings);
              const hits = safeHits(parsed.hits);

              base.type = parsed.type || type;
              base.hits = hits.shown;
              base.hitsTotal = hits.total;
              base.sections = parsed.sections || 0;
              base.textLength = parsed.textLength || 0;
              base.status = hits.total ? 'match' : 'clear';
              if (!parsed.textLength) {
                base.warning =
                  'No extractable text found. This may be a scanned/image-only document.';
              }

              state.totals.attachments++;
              if (base.status === 'match') state.totals.matches++;
              else state.totals.clear++;
            } catch (error) {
              base.status = 'error';
              base.error = errorMessage(error);
              state.totals.attachments++;
              state.totals.errors++;
              if (error && error.needsReconnect) {
                item.attachments.push(base);
                throw error;
              }
            }

            item.attachments.push(base);
            state.progress.attachmentsDone++;
          }

          if (!item.attachments.length && parts.length) {
            item.note = 'No supported attachments were found in this message.';
          }
        } catch (error) {
          item.error = errorMessage(error);
          state.totals.errors++;
          state.items.push(item);
          state.totals.emails++;
          state.progress.messagesDone = index + 1;
          state.current = null;
          await notify();
          if (error && error.needsReconnect) throw error;
          continue;
        }

        state.items.push(item);
        state.totals.emails++;
        state.progress.messagesDone = index + 1;
        state.current = null;
        await notify();

        if (opts.isCancelled && opts.isCancelled()) {
          state.status = 'cancelled';
          break;
        }
      }

      if (state.status === 'running') {
        state.status = opts.isCancelled && opts.isCancelled() ? 'cancelled' : 'done';
      }
    } catch (error) {
      state.status = error && error.needsReconnect ? 'needs-reconnect' : 'error';
      state.error = errorMessage(error);
    } finally {
      state.finishedAt = Date.now();
      state.current = null;
      await notify();
    }

    return state;
  }

  window.MailBatch = {
    runBatch,
    collectAttachmentParts,
    ensureAttachmentQuery,
    typeFromName,
    base64UrlToBuffer,
    headerValue,
    MAX_MESSAGES,
    MAX_ATTACHMENT_BYTES
  };
})();
