/** `npm run demo`: the whole interface with invented libraries, no accounts and no network. */
const { AppError, sleep } = require('./core/errors');

const SONGS = [
  ['Paper Lanterns', 'Mira Holt'], ['Night Bus Home', 'The Quiet Hours'], ['Salt & Honey', 'Odile Marchetti'],
  ['Kilometre Zero', 'Tomás Arrieta'], ['Glasshouse (Live)', 'Field Notes'], ['Second Summer', 'June Okafor'],
  ['Undertow', 'Northern Static'], ['Bricklayer', 'Hal Verity'], ['Telephone Weather', 'Mira Holt'], ['Copper Wire', 'Low Orbit'],
];

class DemoService {
  constructor(id, name, lists) { Object.assign(this, { id, name, lists, stored: {} }); }
  async connect() { return { name: 'Demo account', familyAdmin: this.id === 'deezer' && process.argv.includes('--family') }; }
  async getLists() { return this.lists; }
  async getTracks(list, signal) {
    await sleep(250, signal);
    if (list.id === 'locked') throw new AppError(`${this.name} doesn’t let other apps read this playlist.`);
    if (this.stored[list.id]) return this.stored[list.id];
    return Array.from({ length: list.count }, (_, i) => {
      const [title, artist] = SONGS[i % SONGS.length];
      return { id: `${list.id}-${i}`, title, artists: [artist], album: '', duration: 200 };
    });
  }
  async findTrack(track, signal) {
    await sleep(12, signal);
    return /-(4|17)$/.test(track.id) ? null : `${this.id}:${track.id}`;
  }
  async createPlaylist(name) {
    const id = `new-${name}`;
    this.lists.push({ id, kind: 'playlist', name, count: 0, own: true });
    this.stored[id] = [];
    return id;
  }
  async addToPlaylist(id, ids, { onTry, onAdded, signal }) {
    await sleep(300, signal);
    onTry(ids); this.store(id, ids, false); onAdded(ids.length);
    return [];
  }
  async addToLiked(ids, { onTry, onAdded, signal }) {
    for (const id of ids) { await sleep(8, signal); onTry([id]); this.store('liked', [id], true); onAdded(1); }
    return [];
  }
  store(key, ids, front) {
    const rows = ids.map((id) => ({ id, title: id, artists: [], album: '', addedAt: Date.now() / 1000 }));
    const old = this.stored[key] ||= [];
    if (front) old.unshift(...rows); else old.push(...rows);
    this.lists.find((l) => l.id === key).count += ids.length;
  }
  async removeFromLiked(ids, options) { return this.removeFromPlaylist('liked', ids, options); }
  async removeFromPlaylist(key, ids, { onRemoved, signal }) {
    for (let i = 0; i < ids.length; i += 10) {
      await sleep(80, signal);
      const gone = ids.slice(i, i + 10);
      this.stored[key] = this.stored[key].filter((t) => !gone.includes(t.id));
      this.lists.find((l) => l.id === key).count -= gone.length;
      onRemoved(gone);
    }
  }
  async deletePlaylist(key) { this.lists = this.lists.filter((l) => l.id !== key); }
}

const make = (liked, rows) => [
  { id: 'liked', kind: 'liked', name: liked, count: 86, own: true },
  ...rows.map(([name, count, by, id], i) => ({ id: id || `p${i}`, kind: 'playlist', name, count, own: !by, by: by || null })),
];

exports.install = ({ services, handlers, store }) => {
  store.history = [];
  store.matches = new Map();
  const all = {
    deezer: new DemoService('deezer', 'Deezer', make('Favourite songs', [
      ['Road trip south', 48], ['Kitchen, Sunday morning', 31], ['Running 10k', 40], ['Songs Dad played in the car', 64],
      ['Focus, no words', 112], ['Hits of the week', 50, 'Deezer Editors', 'locked'], ['Winter 2025', 27], ['Wedding shortlist', 73],
    ])),
    spotify: new DemoService('spotify', 'Spotify', make('Liked songs', [
      ['Late shift', 58], ['Berlin, first year', 35], ['Dinner with friends', 44], ['Learning guitar', 22],
    ])),
  };
  Object.assign(services, process.argv.includes('--logged-out') ? {} : all);
  handlers.status = async () => ({
    redirect: 'http://127.0.0.1:8888/callback', clientId: '', saved: { deezer: !!services.deezer, spotify: !!services.spotify },
  });
  handlers.login = async (id) => { await sleep(500); services[id] = all[id]; return all[id].connect(); };
  handlers.logout = async (id) => { services[id] = null; };
};
