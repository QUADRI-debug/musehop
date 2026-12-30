const test = require('node:test');
const assert = require('node:assert/strict');
const { Deezer } = require('../src/core/deezer');
const { Spotify, logIn } = require('../src/core/spotify');

const reply = (body, { status = 200, headers = {} } = {}) =>
  new Response(body === null ? '' : JSON.stringify(body), { status, headers });

/** Fake Deezer gateway: `routes[method](body)` returns results, or { error }. */
function deezer(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const method = new URL(url).searchParams.get('method');
    const body = JSON.parse(init.body);
    calls.push({ method, body, token: new URL(url).searchParams.get('api_token'), cookie: init.headers.cookie });
    const out = method === 'deezer.getUserData' && !routes[method]
      ? { checkForm: 'T', USER: { USER_ID: 7, BLOG_NAME: 'Someone', LOVEDTRACKS_ID: '99' } } : routes[method](body, calls);
    return reply(out?.error ? out : { error: [], results: out });
  };
  return { client: new Deezer({ arl: 'secret', fetch, wait: async () => {} }), calls };
}

function spotify(route, auth = {}) {
  const calls = [];
  const saved = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname.replace('/v1', ''), query: Object.fromEntries(u.searchParams), body: init.body, token: init.headers.authorization });
    return route(calls.at(-1), calls);
  };
  const client = new Spotify({
    auth: { clientId: 'c', access: 'A', refresh: 'R', expires: Date.now() + 3600e3, ...auth },
    fetch, onAuth: (a) => saved.push(a), wait: async () => { client.pausedUntil = 0; },
  });
  return { client, calls, saved };
}

test('Deezer: lists favourites first and leaves them out of the playlists', async () => {
  const { client } = deezer({
    'playlist.getSongs': () => ({ data: [], total: 12 }),
    'deezer.pageProfile': () => ({ TAB: { playlists: { data: [
      { PLAYLIST_ID: '99', TITLE: 'Loved', PARENT_USER_ID: '7' },
      { PLAYLIST_ID: '1', TITLE: 'Mine', NB_SONG: 3, PARENT_USER_ID: '7' },
      { PLAYLIST_ID: '2', TITLE: 'Theirs', NB_SONG: 4, PARENT_USER_ID: '8', PARENT_USERNAME: 'Zoe' },
    ] } } }),
  });
  const lists = await client.getLists();
  assert.deepEqual(lists.map((l) => [l.kind, l.name, l.count, l.own]), [
    ['liked', 'Favourite songs', 12, true], ['playlist', 'Mine', 3, true], ['playlist', 'Theirs', 4, false],
  ]);
});

test('Deezer: reads every page', async () => {
  const { client } = deezer({
    'playlist.getSongs': ({ start, nb }) => ({
      total: 1203, data: Array.from({ length: Math.min(nb, 1203 - start) }, (_, i) => ({ SNG_ID: start + i, SNG_TITLE: 'x', ART_NAME: 'y' })),
    }),
  });
  const tracks = await client.getTracks({ id: '1', kind: 'playlist' });
  assert.equal(new Set(tracks.map((t) => t.id)).size, 1203);
});

test('Deezer: renews a stale token once, and reports a dead login', async () => {
  let bad = 1;
  const a = deezer({ 'search.music': () => (bad-- > 0 ? { error: { VALID_TOKEN_REQUIRED: 'Invalid CSRF token' } } : { data: [] }) });
  assert.deepEqual(await a.client.search('x'), []);
  const b = deezer({ 'deezer.getUserData': () => ({ checkForm: 'T', USER: { USER_ID: 0 } }) });
  await assert.rejects(b.client.connect(), { code: 'AUTH' });
});

test('Deezer: takes the link out of shared text and recognises favourites', async () => {
  const { client } = deezer({ 'deezer.pagePlaylist': ({ playlist_id }) => ({ DATA: { PLAYLIST_ID: playlist_id, TITLE: 'Favs', NB_SONG: 2, TYPE: '4' } }) });
  const list = await client.listFromLink('Hör dir das an: https://www.deezer.com/de/playlist/42?utm=x');
  assert.deepEqual([list.id, list.favourites], ['42', true]);
  await assert.rejects(client.listFromLink('hallo'), /https/);
  await assert.rejects(client.listFromLink('https://example.com/playlist/42'), /isn’t a Deezer/);
});

test('Deezer: warns about the main login of a family plan only', async () => {
  const as = (MULTI_ACCOUNT) => deezer({ 'deezer.getUserData': () => ({ checkForm: 'T', USER: { USER_ID: 7, BLOG_NAME: 'x', MULTI_ACCOUNT } }) }).client.connect();
  assert.equal((await as({ ENABLED: true, IS_SUB_ACCOUNT: false })).familyAdmin, true);
  assert.equal((await as({ ENABLED: true, IS_SUB_ACCOUNT: true })).familyAdmin, false);
  assert.equal((await as(undefined)).familyAdmin, false);
});

test('Deezer: one refused song does not sink the batch', async () => {
  const { client } = deezer({
    'playlist.addSongs': ({ songs }) => (songs.some(([id]) => id === 'bad') ? { error: { DATA_ERROR: 'nope' } } : true),
  });
  let added = 0;
  assert.deepEqual(await client.addToPlaylist('1', ['a', 'bad', 'c'], { onAdded: (n) => { added += n; } }), ['bad']);
  assert.equal(added, 2);
});

test('Spotify: uses the current endpoints and batch sizes', async () => {
  const { client, calls } = spotify(() => reply({ id: 'new' }));
  const ids = Array.from({ length: 101 }, (_, i) => `t${i}`);
  assert.equal(await client.createPlaylist('Mix'), 'new');
  await client.addToPlaylist('p', ids, { position: 5 });
  await client.removeFromPlaylist('p', ids);
  await client.removeFromLiked(ids);
  await client.deletePlaylist('p');
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [
    'POST /me/playlists', 'POST /playlists/p/items', 'POST /playlists/p/items', 'DELETE /playlists/p/items', 'DELETE /playlists/p/items',
    'DELETE /me/library', 'DELETE /me/library', 'DELETE /me/library', 'DELETE /me/library',
  ]);
  assert.deepEqual([JSON.parse(calls[1].body).position, JSON.parse(calls[2].body).position], [5, 105]);
  assert.equal(JSON.parse(calls[3].body).items.length, 100);
  assert.equal(calls[5].query.uris.split(',').length, 40);
  assert.equal(calls[8].query.uris, 'spotify:playlist:p');
  assert.equal(JSON.parse(calls[0].body).public, false);
  assert.equal(JSON.parse(calls[1].body).uris.length, 100);
});

test('liked songs are saved one at a time, more than a second apart', async () => {
  const s = spotify(() => reply(null));
  const d = deezer({ 'favorite_song.add': () => true });
  for (const { client, calls } of [s, d]) {
    const waits = [];
    client.wait = async (ms) => { waits.push(ms); };
    await client.addToLiked(['1', '2', '3']);
    assert.equal(calls.filter((c) => c.method === 'PUT' || c.method === 'favorite_song.add').length, 3);
    assert.ok(waits.length === 2 && waits.every((ms) => ms > 1000));
  }
});

test('Spotify: reads playlist entries in the new and old shape', async () => {
  const song = (id) => ({ id, name: id, type: 'track', artists: [{ name: 'a' }], duration_ms: 1000, external_ids: { isrc: `I${id}` } });
  const { client } = spotify(() => reply({ next: null, items: [{ item: song('1') }, { track: song('2') }, { item: null }] }));
  assert.deepEqual((await client.getTracks({ id: 'p', kind: 'playlist' })).map((t) => t.isrc), ['I1', 'I2']);
});

test('Spotify: waits when rate limited, gives up when the quota is gone', async () => {
  const a = spotify((_c, calls) => (calls.length === 1 ? reply({ error: { message: 'slow' } }, { status: 429, headers: { 'retry-after': '3' } }) : reply({ tracks: { items: [] } })));
  assert.deepEqual(await a.client.search('x'), []);
  assert.equal(a.calls.length, 2);
  const b = spotify(() => reply({ error: { message: 'no', reason: 'QUOTA_EXCEEDED' } }, { status: 429, headers: { 'retry-after': '7200' } }));
  await assert.rejects(b.client.search('x'), { code: 'QUOTA' });
  assert.equal(b.calls.length, 1);
});

test('Spotify: parallel requests share one refresh and the new refresh token is kept', async () => {
  let refreshes = 0;
  const { client, saved } = spotify((c) => {
    if (c.path !== '/api/token') return reply({ tracks: { items: [] } });
    refreshes++;
    return reply({ access_token: 'B', refresh_token: 'R2', expires_in: 3600 });
  }, { expires: 0 });
  await Promise.all([client.search('a'), client.search('b'), client.search('c')]);
  assert.equal(refreshes, 1);
  assert.equal(saved[0].refresh, 'R2');
});

test('Spotify: browser login checks state and exchanges the code', async () => {
  let sent;
  const auth = await logIn({
    clientId: 'cid',
    fetch: async (_url, init) => { sent = new URLSearchParams(init.body); return reply({ access_token: 'A', refresh_token: 'R', expires_in: 3600 }); },
    openBrowser: async (href) => {
      const q = new URL(href).searchParams;
      const back = q.get('redirect_uri');
      assert.equal((await fetch(`${back}?code=evil&state=wrong`)).status, 404);
      assert.equal((await fetch(`${back}?code=good&state=${q.get('state')}`)).status, 200);
    },
  });
  assert.equal(sent.get('code'), 'good');
  assert.ok(sent.get('code_verifier').length >= 43);
  assert.equal(auth.refresh, 'R');
});
