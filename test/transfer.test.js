const test = require('node:test');
const assert = require('node:assert/strict');
const { transfer, undo, placements } = require('../src/core/transfer');
const { QuotaError } = require('../src/core/errors');

const track = (id) => ({ id, title: id, artists: ['x'], album: '' });

/** In-memory service. `lists` maps list id to { name, kind, tracks }. */
function service(id, lists = {}, unfindable = []) {
  const db = { liked: { name: 'Liked', kind: 'liked', tracks: [] }, ...lists };
  let n = 0;
  return {
    id, name: id, db, searches: 0,
    async getLists() { return Object.entries(db).map(([key, l]) => ({ id: key, own: true, ...l, count: l.tracks.length })); },
    async getTracks(l) { return db[l.id].tracks.map(track); },
    async findTrack(t) { this.searches++; return unfindable.includes(t.id) ? null : t.id.toUpperCase(); },
    async createPlaylist(name) { const key = `new${n++}`; db[key] = { name, kind: 'playlist', tracks: [] }; return key; },
    async addToPlaylist(key, ids, { position = db[key].tracks.length, onTry, onAdded }) {
      onTry(ids); db[key].tracks.splice(position, 0, ...ids); onAdded(ids.length); return [];
    },
    async addToLiked(ids, { onTry, onAdded }) { for (const i of ids) { onTry([i]); db.liked.tracks.unshift(i); onAdded(1); } return []; },
    async removeFromPlaylist(key, ids, { onRemoved }) { db[key].tracks = db[key].tracks.filter((t) => !ids.includes(t)); onRemoved(ids); },
    async removeFromLiked(ids, options) { return this.removeFromPlaylist('liked', ids, options); },
    async deletePlaylist(key) { delete db[key]; },
  };
}
const playlist = (name, tracks) => ({ name, kind: 'playlist', tracks });
async function run(source, target, extra = {}) {
  const events = [];
  const lists = (await source.getLists()).filter((l) => l.count);
  await transfer({ source, target, lists, matches: new Map(), emit: (e) => events.push(e), ...extra });
  return events.filter((e) => e.state === 'done' || e.state === 'failed');
}

test('keeps playlist order and favourites order, and reports what is missing', async () => {
  const source = service('a', { liked: { name: 'L', kind: 'liked', tracks: ['new', 'mid', 'old'] }, p: playlist('Mix', ['c', 'a', 'nope', 'b', 'a']) });
  const target = service('b', {}, ['nope']);
  const [liked, mix] = await run(source, target);
  assert.deepEqual(target.db.liked.tracks, ['NEW', 'MID', 'OLD']);
  assert.deepEqual(target.db.new0.tracks, ['C', 'A', 'B']);
  assert.equal(liked.added, 3);
  assert.deepEqual(mix.missed.map((m) => m.title), ['nope']);
});

test('running it twice adds nothing and does not search again', async () => {
  const source = service('a', { p: playlist('Mix', ['a', 'b']) });
  const target = service('b');
  const matches = new Map();
  await run(source, target, { matches });
  source.db.p.tracks.push('c');
  const [second] = await run(source, target, { matches });
  assert.deepEqual([second.added, second.already, target.searches], [1, 2, 3]);
  assert.deepEqual(target.db.new0.tracks, ['A', 'B', 'C']);
});

test('two playlists with the same name stay separate, also when repeated', async () => {
  const source = service('a', { p: playlist('Mix', ['a']), q: playlist('Mix', ['b']) });
  const target = service('b');
  await run(source, target);
  await run(source, target);
  assert.deepEqual([target.db.new0.tracks, target.db.new1.tracks, target.db.new2], [['A'], ['B'], undefined]);
});

test('running out of quota stops everything but remembers the matches', async () => {
  const source = service('a', { p: playlist('Mix', ['a', 'b', 'c']), q: playlist('Other', ['d']) });
  const target = service('b');
  const find = target.findTrack;
  target.findTrack = async function (t) { if (t.id === 'c') throw new QuotaError('empty'); return find.call(this, t); };
  const matches = new Map();
  await assert.rejects(run(source, target, { matches, parallel: 1 }), { code: 'QUOTA' });
  assert.equal(matches.size, 2);
  assert.equal(target.db.new0, undefined);
});

test('favourites can go to a playlist, and a shared favourites playlist to the liked songs', async () => {
  const source = service('a', { liked: { name: 'Favs', kind: 'liked', tracks: ['new', 'old'] }, p: playlist('Shared favs', ['x', 'y']) });
  const target = service('b');
  await transfer({
    source, target, matches: new Map(), emit() {},
    lists: [{ id: 'liked', kind: 'liked', name: 'Favs', to: 'playlist' }, { id: 'p', kind: 'playlist', name: 'Shared favs', to: 'liked' }],
  });
  assert.deepEqual(target.db.new0, { name: 'Favs', kind: 'playlist', tracks: ['NEW', 'OLD'] });
  assert.deepEqual(target.db.liked.tracks, ['X', 'Y']);
});

test('songs missing from an existing playlist go where they belong', async () => {
  const source = service('a', { p: playlist('Mix', ['n1', 'n2', 'a', 'n3', 'b', 'n4']) });
  const target = service('b', { q: playlist('Mix', ['A', 'B']) });
  const [done] = await run(source, target);
  assert.deepEqual(target.db.q.tracks, ['N1', 'N2', 'A', 'N3', 'B', 'N4']);
  assert.equal(done.ordered, true);
  assert.deepEqual(placements(['x', 'y'], ['other']), [{ ids: ['x', 'y'] }]);
});

const copy = (lists) => ({ date: Date.now(), lists });

test('undo removes only what the copy added', async () => {
  const source = service('a', { liked: { name: 'L', kind: 'liked', tracks: ['a', 'b'] }, p: playlist('New', ['x']), q: playlist('Old', ['y', 'z']) });
  const target = service('b', { liked: { name: 'L', kind: 'liked', tracks: ['B', 'OWN'] }, o: playlist('Old', ['Z']) });
  const before = structuredClone(target.db);
  const journal = [];
  await run(source, target, { journal });
  assert.deepEqual(target.db.liked.tracks, ['A', 'B', 'OWN']);
  const { removed } = await undo({ target, run: copy(journal), save() {} });
  assert.equal(removed, 3);
  assert.deepEqual(target.db, before);
});

test('undo keeps a created playlist that has other songs by now', async () => {
  const target = service('b');
  const journal = [];
  await run(service('a', { p: playlist('Mix', ['a', 'b']) }), target, { journal });
  target.db.new0.tracks.push('MINE');
  await undo({ target, run: copy(journal), save() {} });
  assert.deepEqual(target.db.new0.tracks, ['MINE']);
});

test('undo leaves songs alone that were liked before the copy', async () => {
  const target = service('b', { liked: { name: 'L', kind: 'liked', tracks: ['NEW', 'OLD'] } });
  const now = Date.now() / 1000;
  target.getTracks = async () => [{ id: 'NEW', addedAt: now }, { id: 'OLD', addedAt: now - 86400 }];
  await undo({ target, save() {}, run: copy([{ name: 'L', kind: 'liked', target: 'liked', created: false, added: ['NEW', 'OLD'] }]) });
  assert.deepEqual(target.db.liked.tracks, ['OLD']);
});

test('a copy that breaks halfway can still be undone', async () => {
  const target = service('b');
  target.addToLiked = async (ids, { onTry }) => { onTry([ids[0]]); target.db.liked.tracks.unshift(ids[0]); throw new QuotaError('empty'); };
  const journal = [];
  await assert.rejects(run(service('a', { liked: { name: 'L', kind: 'liked', tracks: ['a', 'b'] } }), target, { journal }));
  await undo({ target, run: copy(journal), save() {} });
  assert.deepEqual(target.db.liked.tracks, []);
});

test('stopping ends the run', async () => {
  const stop = new AbortController();
  const source = service('a', { p: playlist('Mix', ['a', 'b', 'c']) });
  const target = service('b');
  target.findTrack = async () => { stop.abort(); return 'X'; };
  await assert.rejects(run(source, target, { signal: stop.signal }), { code: 'STOPPED' });
  assert.equal(target.db.new0, undefined);
});
