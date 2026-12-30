const http = require('node:http');
const crypto = require('node:crypto');
const { AppError, AuthError, QuotaError, sleep, throwIfAborted } = require('./errors');
const { pickBest, searchTerms, sameIsrc } = require('./match');

const API = 'https://api.spotify.com/v1';
const ACCOUNTS = 'https://accounts.spotify.com';
const PORT = 8888;
const LIKE_GAP = 1100;
const REDIRECT = `http://127.0.0.1:${PORT}/callback`;
const SCOPES = [
  'playlist-read-private', 'playlist-read-collaborative',
  'playlist-modify-private', 'playlist-modify-public',
  'user-library-read', 'user-library-modify',
].join(' ');

const toTrack = (t) => ({
  id: t.id,
  title: t.name || '',
  artists: (t.artists || []).map((a) => a.name).filter(Boolean),
  album: t.album?.name || '',
  isrc: t.external_ids?.isrc || null,
  duration: Math.round((t.duration_ms || 0) / 1000),
  episode: t.type === 'episode',
});

const uri = (id) => `spotify:track:${id}`;

class Spotify {
  id = 'spotify';
  name = 'Spotify';

  /** `auth` is { clientId, access, refresh, expires }; `onAuth` is told about every change to it. */
  constructor({ auth, fetch: f = fetch, onAuth = () => {}, onWait = () => {}, wait = sleep } = {}) {
    this.auth = auth;
    this.fetch = f;
    this.onAuth = onAuth;
    this.onWait = onWait;
    this.wait = wait;
    this.pausedUntil = 0;
    this.refreshing = null;
  }

  async token() {
    if (this.auth.access && Date.now() < this.auth.expires - 60000) return this.auth.access;
    // Refresh tokens can be single-use, so parallel requests must share one refresh.
    this.refreshing ||= this.refresh().finally(() => { this.refreshing = null; });
    await this.refreshing;
    return this.auth.access;
  }

  async refresh() {
    this.auth = await requestToken(this.fetch, this.auth.clientId, {
      grant_type: 'refresh_token', refresh_token: this.auth.refresh,
    }, this.auth.refresh);
    this.onAuth(this.auth);
  }

  /** `retryLost: false` for calls that must not run twice when the answer got lost. */
  async call(method, path, { query, body, signal, retryLost = true } = {}) {
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);
    let renewed = false;
    for (let attempt = 0; ; attempt++) {
      while (this.pausedUntil > Date.now()) await this.wait(this.pausedUntil - Date.now(), signal);
      throwIfAborted(signal);
      const access = await this.token();
      const timeout = AbortSignal.timeout(30000);
      let res;
      try {
        res = await this.fetch(url.href, {
          method,
          headers: { authorization: `Bearer ${access}`, ...(body && { 'content-type': 'application/json' }) },
          body: body && JSON.stringify(body),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch {
        throwIfAborted(signal);
        if (attempt >= 3 || !retryLost) throw new AppError('Spotify isn’t answering. Check your connection and try again.');
        await this.wait(1000 * 2 ** attempt, signal);
        continue;
      }
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* some errors are plain text */ }
      if (res.ok) return json;

      const message = json?.error?.message || (typeof json?.error === 'string' ? json.error : text).slice(0, 200);
      if (res.status === 401) {
        if (renewed) throw new AuthError('Your Spotify login has expired. Log in again.');
        renewed = true;
        if (this.auth.access === access) this.auth.expires = 0;
        continue;
      }
      if (res.status === 429) {
        const seconds = Number(res.headers.get('retry-after')) || 2 ** attempt;
        if (text.includes('QUOTA_EXCEEDED') || seconds > 120 || attempt >= 5) {
          throw new QuotaError(`Spotify’s request limit is used up. Try again in ${humanTime(seconds)}; songs already matched are remembered.`);
        }
        this.pausedUntil = Math.max(this.pausedUntil, Date.now() + seconds * 1000);
        this.onWait(seconds);
        continue;
      }
      if (res.status >= 500 && attempt < 3 && retryLost) {
        await this.wait(1000 * 2 ** attempt, signal);
        continue;
      }
      if (res.status === 403 && /premium/i.test(message)) {
        throw new AppError('Spotify only allows this with Premium on the account that created the app.');
      }
      if (res.status === 403 && /regist|allowlist|dashboard/i.test(message)) {
        throw new AppError('This Spotify account isn’t on your app’s user list. Add it under User Management in the Spotify dashboard.');
      }
      throw Object.assign(new AppError(`Spotify reported a problem: ${message || `HTTP ${res.status}`}`), { status: res.status });
    }
  }

  async pages(path, limit, signal) {
    const out = [];
    for (let offset = 0; ; offset += limit) {
      const page = await this.call('GET', path, { query: { limit, offset }, signal });
      out.push(...page.items);
      if (!page.next || !page.items.length) return out;
    }
  }

  async connect() {
    this.me = await this.call('GET', '/me');
    this.account = this.me.id;
    return { name: this.me.display_name || this.me.id };
  }

  async getLists() {
    if (!this.me) await this.connect();
    const [liked, playlists] = await Promise.all([
      this.call('GET', '/me/tracks', { query: { limit: 1 } }),
      this.pages('/me/playlists', 50),
    ]);
    return [
      { id: 'liked', kind: 'liked', name: 'Liked songs', count: liked.total, own: true },
      ...playlists.filter(Boolean).map((p) => {
        const own = p.owner?.id === this.me.id;
        return {
          id: p.id, kind: 'playlist', name: p.name, own,
          count: (p.items ?? p.tracks)?.total ?? null,
          by: own ? null : p.owner?.display_name || null,
        };
      }),
    ];
  }

  async getTracks(list, signal) {
    if (list.kind === 'liked') {
      return (await this.pages('/me/tracks', 50, signal)).filter((r) => r?.track)
        .map((r) => ({ ...toTrack(r.track), addedAt: Date.parse(r.added_at) / 1000 || 0 }));
    }
    try {
      const rows = await this.pages(`/playlists/${encodeURIComponent(list.id)}/items`, 100, signal);
      return rows.map((r) => r.item ?? r.track).filter((t) => t && typeof t === 'object').map(toTrack);
    } catch (e) {
      if (e.status === 403 || e.status === 404) {
        throw Object.assign(new AppError('Spotify doesn’t let other apps read this playlist. Copy its songs into a playlist of your own first.'), { status: e.status });
      }
      throw e;
    }
  }

  async search(q, signal) {
    const res = await this.call('GET', '/search', { query: { q, type: 'track', limit: 10 }, signal });
    return (res.tracks?.items || []).filter(Boolean).map(toTrack);
  }

  async findTrack(track, signal) {
    if (track.isrc) {
      const hits = await this.search(`isrc:${track.isrc}`, signal);
      const exact = hits.find((c) => sameIsrc(track, c)) || pickBest(track, hits);
      if (exact) return exact.id;
    }
    const { title, artist } = searchTerms(track);
    return pickBest(track, await this.search(`track:"${title}" artist:"${artist}"`, signal))?.id
      || pickBest(track, await this.search(`${artist} ${title}`, signal))?.id
      || null;
  }

  async createPlaylist(name, signal) {
    const made = await this.call('POST', '/me/playlists', { body: { name, public: false }, signal, retryLost: false });
    return made.id;
  }

  /**
   * Adds songs in order, at `position` or at the end. `onTry` hears about songs before they are sent,
   * `onAdded` once they are in. Returns the IDs Spotify refused (none: it fails the request instead).
   */
  async addToPlaylist(id, trackIds, { position, onTry = () => {}, onAdded = () => {}, signal } = {}) {
    for (let i = 0; i < trackIds.length; i += 100) {
      const batch = trackIds.slice(i, i + 100);
      onTry(batch);
      const body = { uris: batch.map(uri), ...(position !== undefined && { position: position + i }) };
      await this.call('POST', `/playlists/${encodeURIComponent(id)}/items`, { body, signal, retryLost: false });
      onAdded(batch.length);
    }
    return [];
  }

  /**
   * One by one with a pause: Liked Songs is sorted by the second a song was saved, so songs
   * saved together in one request end up in no particular order.
   */
  async addToLiked(trackIds, { onTry = () => {}, onAdded = () => {}, signal } = {}) {
    for (const [i, id] of trackIds.entries()) {
      if (i) await this.wait(LIKE_GAP, signal);
      onTry([id]);
      await this.call('PUT', '/me/library', { query: { uris: uri(id) }, signal });
      onAdded(1);
    }
    return [];
  }

  async removeFromPlaylist(id, trackIds, { onRemoved = () => {}, signal } = {}) {
    for (let i = 0; i < trackIds.length; i += 100) {
      const batch = trackIds.slice(i, i + 100);
      await this.call('DELETE', `/playlists/${encodeURIComponent(id)}/items`, { body: { items: batch.map((t) => ({ uri: uri(t) })) }, signal });
      onRemoved(batch);
    }
  }

  async removeFromLiked(trackIds, { onRemoved = () => {}, signal } = {}) {
    for (let i = 0; i < trackIds.length; i += 40) {
      const batch = trackIds.slice(i, i + 40);
      await this.call('DELETE', '/me/library', { query: { uris: batch.map(uri).join(',') }, signal });
      onRemoved(batch);
    }
  }

  /** Taking your own playlist out of your library is how Spotify deletes it. */
  async deletePlaylist(id, signal) {
    await this.call('DELETE', '/me/library', { query: { uris: `spotify:playlist:${id}` }, signal });
  }
}

function humanTime(seconds) {
  if (seconds < 90) return `${Math.ceil(seconds)} seconds`;
  if (seconds < 5400) return `${Math.ceil(seconds / 60)} minutes`;
  return `${Math.ceil(seconds / 3600)} hours`;
}

async function requestToken(f, clientId, params, oldRefresh) {
  let res, json;
  try {
    res = await f(`${ACCOUNTS}/api/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, ...params }).toString(),
      signal: AbortSignal.timeout(30000),
    });
    json = await res.json();
  } catch {
    throw new AppError('Spotify isn’t answering. Check your connection and try again.');
  }
  if (!res.ok) {
    if (json.error === 'invalid_grant') throw new AuthError('Your Spotify login has expired. Log in again.');
    if (json.error === 'invalid_client') throw new AppError('Spotify doesn’t know that Client ID. Check it in the dashboard.');
    throw new AppError(`Spotify login failed: ${json.error_description || json.error || res.status}`);
  }
  return {
    clientId,
    access: json.access_token,
    refresh: json.refresh_token || oldRefresh,
    expires: Date.now() + json.expires_in * 1000,
  };
}

const page = (title, text) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="margin:0;display:grid;place-content:center;height:100vh;background:#a6ebc4;color:#1c1330;font:18px system-ui;text-align:center">
<h1 style="margin:0 0 8px">${title}</h1><p style="margin:0">${text}</p>`;

/** Logs in through the normal browser (authorization code with PKCE, so there is no secret to store). */
async function logIn({ clientId, openBrowser, signal, fetch: f = fetch }) {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const state = crypto.randomBytes(16).toString('base64url');
  const server = http.createServer();
  const listen = (port) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  // With PKCE, Spotify accepts any loopback port as long as the path matches.
  await listen(PORT).catch(() => listen(0));
  const redirect = `http://127.0.0.1:${server.address().port}/callback`;

  try {
    const code = await new Promise((resolve, reject) => {
      const stop = () => reject(new AppError('Spotify login cancelled.', 'STOPPED'));
      if (signal?.aborted) return stop();
      signal?.addEventListener('abort', stop, { once: true });
      server.on('request', (req, res) => {
        const url = new URL(req.url, redirect);
        if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) {
          res.writeHead(404).end();
          return;
        }
        const ok = url.searchParams.get('code');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
        res.end(ok ? page('You’re logged in', 'Close this tab and go back to Musehop.')
          : page('Login cancelled', 'Go back to Musehop to try again.'));
        if (ok) resolve(ok); else reject(new AppError('Spotify login was cancelled in the browser.'));
      });
      const url = new URL(`${ACCOUNTS}/authorize`);
      url.search = new URLSearchParams({
        client_id: clientId, response_type: 'code', redirect_uri: redirect, state, scope: SCOPES,
        code_challenge_method: 'S256',
        code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      }).toString();
      Promise.resolve(openBrowser(url.href)).catch(reject);
    });
    return await requestToken(f, clientId, {
      grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier,
    });
  } finally {
    server.close();
  }
}

module.exports = { Spotify, logIn, REDIRECT };
