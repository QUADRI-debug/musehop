const { AppError, sleep, throwIfAborted } = require('./errors');

/**
 * Copies lists from one service to the other. Nothing is ever removed, and songs that are
 * already there are skipped, so running the same transfer again only fills the gaps.
 *
 * A list with `to: 'liked'` or `to: 'playlist'` goes there; otherwise favourites go to favourites.
 * Every song is written to `journal` before it is sent, so undo() can take back exactly this copy.
 * `matches` is a Map of remembered results; `emit` receives progress events:
 *   { list, state: 'reading' | 'matching' | 'writing' | 'done' | 'failed', done, total, ... }
 */
async function transfer({ source, target, lists, matches, emit, signal, journal = [], saveJournal = () => {}, parallel = 3 }) {
  const targetLists = await target.getLists();
  const taken = new Set();

  for (const list of lists) {
    throwIfAborted(signal);
    const tell = (state, more) => emit({ list: list.id, state, ...more });
    try {
      tell('reading');
      const tracks = await source.getTracks(list, signal);

      // 1. Find every song on the other side.
      const found = new Array(tracks.length).fill(null);
      let next = 0, done = 0;
      tell('matching', { done, total: tracks.length });
      const work = async () => {
        while (next < tracks.length) {
          throwIfAborted(signal);
          const i = next++;
          const track = tracks[i];
          const key = `${source.id}:${track.id}>${target.id}`;
          if (!track.episode && track.title) {
            found[i] = (track.id && matches.get(key)) || await target.findTrack(track, signal);
            if (found[i] && track.id) matches.set(key, found[i]);
          }
          tell('matching', { done: ++done, total: tracks.length });
        }
      };
      const results = await Promise.allSettled(Array.from({ length: parallel }, work));
      const broke = results.find((r) => r.status === 'rejected');
      if (broke) throw broke.reason;

      const missed = tracks.filter((_, i) => !found[i]);
      const wanted = [...new Set(found.filter(Boolean))];

      // 2. Work out where they go and what is already there.
      const liked = (list.to || list.kind) === 'liked';
      const existing = liked
        ? targetLists.find((l) => l.kind === 'liked')
        : targetLists.find((l) => l.kind === 'playlist' && l.own && l.name.trim() === list.name.trim() && !taken.has(l.id));
      const before = existing && wanted.length ? (await target.getTracks(existing, signal)).map((t) => t.id) : [];
      const present = new Set(before);
      const toAdd = wanted.filter((id) => !present.has(id));

      // 3. Write.
      let added = 0, ordered = true;
      let refused = [];
      if (toAdd.length) {
        tell('writing', { done: 0, total: toAdd.length, slow: liked });
        const id = existing?.id || await target.createPlaylist(list.name, signal);
        taken.add(id);
        const entry = { name: list.name, kind: liked ? 'liked' : 'playlist', target: id, created: !existing, added: [] };
        journal.push(entry);
        saveJournal();
        const options = {
          signal,
          onTry: (ids) => { entry.added.push(...ids); saveJournal(); },
          onAdded: (n) => { added += n; tell('writing', { done: added, total: toAdd.length, slow: liked }); },
        };
        if (liked) {
          // Both services show the latest addition first, so add the oldest first.
          refused = await target.addToLiked([...toAdd].reverse(), options);
        } else {
          for (const { ids, position } of placements(wanted, before)) {
            refused.push(...await target.addToPlaylist(id, ids, { ...options, position }));
          }
        }
        if (refused.length) {
          entry.added = entry.added.filter((t) => !refused.includes(t));
          saveJournal();
        }

        // 4. Read it back: is the order really the same?
        const expected = (liked ? toAdd : wanted).filter((t) => !refused.includes(t));
        const readBack = async () => inOrder((await target.getTracks({ id, kind: entry.kind }, signal)).map((t) => t.id), expected);
        // Someone may have rearranged an existing playlist; that is not ours to judge.
        if (liked || inOrder(before, wanted.filter((t) => present.has(t)))) {
          // The songs are in; failing to check them must not make the copy look failed.
          try { ordered = await readBack() || (await settle(signal), await readBack()); } catch { ordered = null; }
        }
      } else if (existing) {
        taken.add(existing.id);
      }

      const refusedIds = new Set(refused);
      if (refusedIds.size) missed.push(...tracks.filter((_, i) => refusedIds.has(found[i])));
      tell('done', {
        added,
        ordered,
        already: wanted.length - toAdd.length,
        missed: missed.map((t) => ({ title: t.title, artist: t.artists.join(', '), album: t.album })),
      });
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      tell('failed', { message: e.message, code: e.code });
      // These would fail for every remaining list too.
      if (['STOPPED', 'QUOTA', 'AUTH'].includes(e.code)) throw e;
    }
  }
}

/** Are the `expected` songs in this relative order within `actual`? */
function inOrder(actual, expected) {
  const wanted = new Set(expected);
  const seen = [...new Set(actual)].filter((id) => wanted.has(id));
  return seen.length === expected.length && seen.every((id, i) => id === expected[i]);
}

/** Where to insert the missing songs so the playlist ends up in the order of `wanted`. */
function placements(wanted, before) {
  const current = [...before];
  const present = new Set(before);
  if (!wanted.some((id) => present.has(id))) return [{ ids: wanted }]; // nothing in common: add at the end
  const groups = [];
  let previous = null, group = null;
  for (const id of wanted) {
    if (present.has(id)) group = null;
    else {
      if (!group) groups.push(group = { after: previous, ids: [] });
      group.ids.push(id);
    }
    previous = id;
  }
  return groups.map(({ after, ids }) => {
    const position = after === null ? 0 : current.indexOf(after) + 1;
    const atEnd = position === current.length;
    current.splice(position, 0, ...ids);
    return atEnd ? { ids } : { ids, position };
  });
}

/** A fresh write can take a moment to show up. */
const settle = (signal) => sleep(3000, signal);

/**
 * Takes back one copy. Only songs from its journal are removed, and only if they weren't already
 * liked before it. Playlists it created are deleted unless they contain anything else by now.
 */
async function undo({ target, run, save, emit = () => {}, signal }) {
  const started = run.date / 1000 - 300; // allow for clocks being off
  const total = run.lists.reduce((n, l) => n + l.added.length, 0);
  let done = 0, removed = 0;
  emit({ done, total });
  while (run.lists.length) {
    const list = run.lists[0];
    throwIfAborted(signal);
    const size = list.added.length;
    const mine = new Set(list.added);
    let tracks = [];
    try { tracks = await target.getTracks({ id: list.target, kind: list.kind }, signal); } catch (e) {
      if (e.status !== 404) throw e; // the playlist is already gone
    }
    const ids = [...new Set(tracks.map((t) => t.id))].filter((id) => mine.has(id));
    const options = {
      signal,
      onRemoved: (gone) => {
        removed += gone.length;
        const set = new Set(gone);
        list.added = list.added.filter((id) => !set.has(id));
        save();
        emit({ done: done + size - list.added.length, total });
      },
    };
    if (list.kind === 'liked') {
      const older = new Set(tracks.filter((t) => t.addedAt && t.addedAt < started).map((t) => t.id));
      await target.removeFromLiked(ids.filter((id) => !older.has(id)), options);
    } else if (list.created && tracks.length && tracks.every((t) => mine.has(t.id))) {
      await target.deletePlaylist(list.target, signal);
      removed += ids.length;
    } else if (ids.length) {
      await target.removeFromPlaylist(list.target, ids, options);
    }
    done += size;
    run.lists.shift();
    save();
    emit({ done, total });
  }
  return { removed };
}

module.exports = { transfer, undo, placements };
