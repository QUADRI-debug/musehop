const { AppError, AuthError, QuotaError, sleep, throwIfAborted } = require('./errors');
const { pickBest, searchTerms, sameIsrc } = require('./match');

/**
 * Deezer no longer registers API apps, and its public API is being closed, so this
 * talks to the same endpoint as the deezer.com web player, using the person's own login.
 */
const GATEWAY = 'https://www.deezer.com/ajax/gw-light.php';
const PAGE = 500;
const LIKE_GAP = 1100;

const toTrack = (t) => ({
  id: String(t.SNG_ID),
  title: [t.SNG_TITLE, t.VERSION].filter(Boolean).join(' '),
  artists: t.ARTISTS?.length ? t.ARTISTS.map((a) => a.ART_NAME) : [t.ART_NAME].filter(Boolean),
  album: t.ALB_TITLE || '',
  isrc: t.ISRC || null,
  duration: Number(t.DURATION) || 0,
  addedAt: Number(t.DATE_ADD) || 0,
});

class Deezer {
  id = 'deezer';
  name = 'Deezer';

  constructor({ arl = null, fetch: f = fetch, onWait = () => {}, wait = sleep } = {}) {
    this.arl = arl;
    this.fetch = f;
    this.onWait = onWait;
    this.wait = wait;
    this.cookies = new Map();
    this.token = '';
    this.user = null;
  }

  async raw(method, body, signal) {
    const cookies = new Map(this.cookies);
    if (this.arl) cookies.set('arl', this.arl);
    const timeout = AbortSignal.timeout(30000);
    const res = await this.fetch(
      `${GATEWAY}?method=${method}&input=3&api_version=1.0&api_token=${encodeURIComponent(this.token)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      },
    );
    for (const line of res.headers.getSetCookie?.() || []) {
      const pair = line.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0 && pair.slice(0, eq) !== 'arl') this.cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
    if (!res.ok) throw new AppError(`Deezer refused the request (HTTP ${res.status}).`);
    return res.json();
  }

  /** `retryLost: false` for calls that must not run twice when the answer got lost. */
  async call(method, body = {}, { signal, retryLost = true } = {}) {
    if (!this.token && method !== 'deezer.getUserData') await this.refresh(signal);
    let freshToken = false;
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal);
      let json;
      try {
        json = await this.raw(method, body, signal);
      } catch (e) {
        throwIfAborted(signal);
        if (e instanceof AppError) throw e;
        if (attempt >= 3 || !retryLost) {
          throw new AppError('Deezer isn’t answering. Check your connection and try again.');
        }
        await this.wait(1000 * 2 ** attempt, signal);
        continue;
      }
      const error = json.error && !Array.isArray(json.error) ? json.error : null;
      if (!error || !Object.keys(error).length) return json.results;
      if (error.VALID_TOKEN_REQUIRED || /token/i.test(error.GATEWAY_ERROR || '')) {
        if (freshToken) throw new AuthError('Your Deezer login has expired. Log in again.');
        freshToken = true;
        await this.refresh(signal);
        continue;
      }
      if (error.NEED_USER_AUTH_REQUIRED) throw new AuthError('Your Deezer login has expired. Log in again.');
      if (error.QUOTA_ERROR) {
        if (attempt >= 5) throw new QuotaError('Deezer is limiting requests right now. Try again in a few minutes.');
        this.onWait(5);
        await this.wait(5000, signal);
        continue;
      }
      const [code, message] = Object.entries(error)[0];
      throw Object.assign(new AppError(`Deezer reported a problem: ${message || code}`), { deezer: code });
    }
  }

  async refresh(signal) {
    const data = await this.call('deezer.getUserData', {}, { signal });
    this.token = data.checkForm;
    this.user = data.USER;
    if (this.arl && !Number(data.USER?.USER_ID)) throw new AuthError('Your Deezer login has expired. Log in again.');
  }

  async connect() {
    await this.refresh();
    this.account = String(this.user.USER_ID);
    const { MULTI_ACCOUNT: multi } = this.user;
    // The admin login of a family plan opens the admin's own library, not that of the other profiles.
    return { name: this.user.BLOG_NAME || 'your account', familyAdmin: !!multi?.ENABLED && !multi?.IS_SUB_ACCOUNT };
  }

  async getLists() {
    if (!this.user) await this.refresh();
    const loved = String(this.user.LOVEDTRACKS_ID || '');
    const me = String(this.user.USER_ID);
    const [page, likes] = await Promise.all([
      this.call('deezer.pageProfile', { USER_ID: me, tab: 'playlists', nb: 2000 }),
      loved ? this.call('playlist.getSongs', { playlist_id: loved, start: 0, nb: 1 }) : { total: 0 },
    ]);
    const playlists = page?.TAB?.playlists?.data;
    if (!playlists) throw new AppError('Deezer didn’t return your playlists. Reload, or log in again.');
    return [
      { id: loved, kind: 'liked', name: 'Favourite songs', count: Number(likes.total) || 0, own: true },
      ...playlists.filter((p) => String(p.PLAYLIST_ID) !== loved).map((p) => ({
        id: String(p.PLAYLIST_ID),
        kind: 'playlist',
        name: p.TITLE,
        count: Number(p.NB_SONG) || 0,
        own: String(p.PARENT_USER_ID) === me,
        by: String(p.PARENT_USER_ID) === me ? null : p.PARENT_USERNAME || null,
      })),
    ];
  }

  async getTracks(list, signal) {
    const out = [];
    for (;;) {
      const page = await this.call('playlist.getSongs', { playlist_id: list.id, start: out.length, nb: PAGE }, { signal });
      out.push(...page.data.map(toTrack));
      if (!page.data.length || out.length >= Number(page.total)) break;
    }
    // Newest first, like Spotify returns its own.
    if (list.kind === 'liked' || list.favourites) out.sort((a, b) => b.addedAt - a.addedAt);
    return out;
  }

  async search(query, signal) {
    const res = await this.call('search.music', { query, filter: 'ALL', output: 'TRACK', start: 0, nb: 15 }, { signal });
    return (res?.data || []).map(toTrack);
  }

  async findTrack(track, signal) {
    const { title, artist } = searchTerms(track);
    const first = await this.search(`${artist} ${title}`, signal);
    const exact = first.find((c) => sameIsrc(track, c));
    if (exact) return exact.id;
    const best = pickBest(track, first);
    if (best) return best.id;
    const second = await this.search(title, signal);
    return (second.find((c) => sameIsrc(track, c)) || pickBest(track, second))?.id || null;
  }

  async createPlaylist(name, signal) {
    const id = await this.call(
      'playlist.create', { title: name, status: 1, description: '', songs: [] }, { signal, retryLost: false },
    );
    if (!id || typeof id === 'object') throw new AppError(`Deezer didn’t create the playlist “${name}”.`);
    return String(id);
  }

  /**
   * Adds songs in order, at `position` or at the end. `onTry` hears about songs before they are sent,
   * `onAdded` once they are in. Returns the IDs Deezer refused.
   */
  async addToPlaylist(id, trackIds, { position, onTry = () => {}, onAdded = () => {}, signal } = {}) {
    const refused = [];
    let at = position ?? -1;
    const add = async (ids) => {
      await this.call('playlist.addSongs', { PLAYLIST_ID: id, songs: ids.map((t) => [t, 0]), offset: at }, { signal });
      if (at >= 0) at += ids.length;
      onAdded(ids.length);
    };
    for (let i = 0; i < trackIds.length; i += 100) {
      const batch = trackIds.slice(i, i + 100);
      onTry(batch);
      try { await add(batch); } catch (e) {
        if (!e.deezer) throw e;
        // One bad song fails the whole batch, so find out which.
        for (const t of batch) {
          try { await add([t]); } catch (err) {
            if (!err.deezer) throw err;
            if (err.deezer === 'ERROR_DATA_EXISTS') onAdded(1); else refused.push(t);
          }
        }
      }
    }
    return refused;
  }

  /** One by one with a pause: favourites are sorted by the second they were added. */
  async addToLiked(trackIds, { onTry = () => {}, onAdded = () => {}, signal } = {}) {
    const refused = [];
    for (const [i, t] of trackIds.entries()) {
      if (i) await this.wait(LIKE_GAP, signal);
      onTry([t]);
      try { await this.call('favorite_song.add', { SNG_ID: t }, { signal }); onAdded(1); } catch (e) {
        if (!e.deezer) throw e;
        if (e.deezer === 'ERROR_DATA_EXISTS') onAdded(1); else refused.push(t);
      }
    }
    return refused;
  }

  async removeFromPlaylist(id, trackIds, { onRemoved = () => {}, signal } = {}) {
    for (let i = 0; i < trackIds.length; i += 100) {
      const batch = trackIds.slice(i, i + 100);
      await this.call('playlist.deleteSongs', { PLAYLIST_ID: id, songs: batch.map((t) => [t, 0]) }, { signal });
      onRemoved(batch);
    }
  }

  async removeFromLiked(trackIds, { onRemoved = () => {}, signal } = {}) {
    for (const t of trackIds) {
      await this.call('favorite_song.remove', { SNG_ID: t }, { signal });
      onRemoved([t]);
    }
  }

  async deletePlaylist(id, signal) {
    await this.call('playlist.delete', { PLAYLIST_ID: id }, { signal });
  }

  /** Any public playlist, from its link. Works without a login. */
  async listFromLink(link) {
    // Phones often share a sentence with the link somewhere in it.
    const found = String(link).match(/https?:\/\/\S+/)?.[0];
    if (!found || !URL.canParse(found)) throw new AppError('Paste a full playlist link, starting with https://');
    let url = new URL(found);
    if (/^(link\.deezer\.com|deezer\.page\.link)$/.test(url.hostname)) {
      try {
        const res = await this.fetch(url.href, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
        url = new URL(res.url);
      } catch { throw new AppError('Deezer isn’t answering. Check your connection and try again.'); }
    }
    const id = /(^|\.)deezer\.com$/.test(url.hostname) && url.pathname.match(/\/playlist\/(\d+)/)?.[1];
    if (!id) throw new AppError('That isn’t a Deezer playlist link. Open the playlist in Deezer and use Share to copy it.');
    const page = await this.call('deezer.pagePlaylist', { playlist_id: id, lang: 'en', nb: 1, start: 0, tab: 0, header: true });
    if (!page?.DATA?.PLAYLIST_ID) throw new AppError('Deezer can’t open that playlist. It may be private or deleted.');
    return {
      id, kind: 'playlist', name: page.DATA.TITLE, count: Number(page.DATA.NB_SONG) || 0,
      own: false, by: page.DATA.PARENT_USERNAME || null,
      favourites: String(page.DATA.TYPE) === '4', // someone's favourite songs, shared as a playlist
    };
  }
}

module.exports = { Deezer };
