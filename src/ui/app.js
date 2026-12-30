const NAMES = { deezer: 'Deezer', spotify: 'Spotify' };
const other = (id) => (id === 'deezer' ? 'spotify' : 'deezer');
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plural = (n, word) => `${n.toLocaleString('en')} ${word}${n === 1 ? '' : 's'}`;

const state = {
  from: 'deezer',
  redirect: '',
  clientId: '',
  favouritesTo: 'liked', // or 'playlist'
  // phase: out | connecting | in
  deezer: { phase: 'out', lists: null, linked: [], picked: new Set(), error: '', filter: '' },
  spotify: { phase: 'out', lists: null, linked: [], picked: new Set(), error: '', filter: '' },
  history: [], // earlier copies: { id, date, to, names, songs }
  confirm: null, // id of the copy about to be undone
  run: null, // undo: { active, undo: true, removed, error }, or a copy: { active, stopping, error, picked: [lists], events: Map(list id -> last event), current }
};

const listsOf = (id) => [...(state[id].lists || []), ...state[id].linked];
const isFavourites = (l) => l.kind === 'liked' || !!l.favourites;
const pickedLists = () => listsOf(state.from).filter((l) => state[state.from].picked.has(l.id));

/* ---------- Drawing ---------- */

function draw() {
  for (const id of ['deezer', 'spotify']) {
    const deck = $(`#${id}`);
    const s = state[id];
    const scroll = $('.rows', deck)?.scrollTop;
    $('.account', deck).innerHTML = s.phase === 'in'
      ? `<span>${esc(s.account)}</span>${state.run?.active ? '' : `<button class="link" data-do="logout" data-id="${id}">Log out</button>`}` : '';
    const body = $('.body', deck);
    const isSource = id === state.from;
    if (isSource && (s.phase === 'in' || s.linked.length)) body.innerHTML = drawSource(id, s);
    else if (s.phase !== 'in') body.innerHTML = drawLogin(id, s, isSource);
    else body.innerHTML = drawPlan();
    if (scroll) { const rows = $('.rows', deck); if (rows) rows.scrollTop = scroll; }
    if (isSource) applyFilter();
  }
  if (state.run?.events) for (const event of state.run.events.values()) drawProgress(event);
  const to = NAMES[other(state.from)];
  $('#hint').textContent = state.run?.active ? `${state.run.undo ? 'Undoing a copy on' : 'Copying to'} ${to}` : 'Slide toward the service you want to copy to.';
  $('#fader').disabled = !!state.run?.active;
  $('#fader').setAttribute('aria-valuetext', `From ${NAMES[state.from]} to ${to}`);
}

function drawSource(id, s) {
  const lists = listsOf(id);
  const active = state.run?.active;
  const rows = lists.map((l) => `
    <li class="row ${isFavourites(l) ? 'liked' : ''} ${s.picked.has(l.id) ? 'picked' : ''}" data-list="${esc(l.id)}">
      <div class="bar"></div>
      <label>
        <input type="checkbox" ${s.picked.has(l.id) ? 'checked' : ''} ${active ? 'disabled' : ''}>
        <span class="name">${esc(l.name)}${l.by ? ` <span class="by">by ${esc(l.by)}</span>` : ''}</span>
        <span class="count">${l.count == null ? '' : plural(l.count, 'song')}</span>
      </label>
    </li>`).join('');
  return `
    ${s.error ? `<p class="problem">${esc(s.error)}</p>` : ''}
    ${drawFamily(s)}
    ${s.phase === 'in' && !s.lists ? `<p class="note">${s.error
      ? '<button class="link" data-do="reload">Try again</button>' : 'Loading your playlists…'}</p>` : `
    <div class="tools">
      <input class="field" id="filter" type="search" placeholder="Search playlists" aria-label="Search playlists" value="${esc(s.filter)}">
      ${active ? '' : `<button class="link" data-do="all">${lists.length && lists.every((l) => s.picked.has(l.id)) ? 'Select none' : 'Select all'}</button>
      ${{
    in: '<button class="link" data-do="reload">Reload</button>',
    out: '<button class="link" data-do="login-deezer">Log in to Deezer</button>',
    connecting: `<span>Connecting…</span><button class="link" data-do="cancel" data-id="${id}">Cancel</button>`,
  }[s.phase]}`}
    </div>
    <ul class="rows ${active ? 'busy' : ''}">${rows}</ul>`}
    ${id === 'deezer' && !active ? drawAddLink() : ''}`;
}

const drawFamily = (s) => (s.phase === 'in' && s.familyAdmin && !state.run
  ? `<p class="family">This is the main login of a Deezer Family plan. It reads and changes the favourites and playlists of <b>${esc(s.account)}</b>, not of the other profiles.</p>` : '');

const drawAddLink = () => `
  <form class="addlink" data-form="link">
    <input class="field" name="url" placeholder="Paste a Deezer playlist link" aria-label="Deezer playlist link">
    <button class="primary">Add</button>
  </form>`;

function drawLogin(id, s, isSource) {
  if (s.phase === 'connecting') {
    return `<div class="login"><p>${id === 'spotify' ? 'Finish logging in to Spotify in your browser.' : 'Connecting to Deezer…'}</p>
      <button class="link" data-do="cancel" data-id="${id}">Cancel</button></div>`;
  }
  const error = s.error ? `<p class="problem">${esc(s.error)}</p>` : '';
  if (id === 'deezer') {
    const login = `
      <p>${isSource ? 'Private playlists need a login.' : 'Adding songs to Deezer needs a login.'} You log in on Deezer’s own page, and it’s stored encrypted on this computer.</p>
      <button class="${isSource ? 'link' : 'primary'}" data-do="login-deezer">Log in to Deezer</button>
      <details><summary>Login page not working?</summary>
        <p>Log in at deezer.com in your browser. Press F12, open Application, then Cookies, and copy the value of <b>arl</b>. Treat it like a password.</p>
        <form data-form="arl"><input class="field" name="arl" type="password" autocomplete="off" placeholder="arl cookie" aria-label="arl cookie"><button class="primary">Log in with cookie</button></form>
      </details>`;
    if (!isSource) return `<div class="login">${error}${login}</div>`;
    return `<div class="login">${error}
      <h2>Add your music with a link</h2>
      <ol>
        <li>On your phone, open your favourites or a playlist in Deezer.</li>
        <li>Tap Share, copy the link and send it to this computer.</li>
        <li>Paste it here. No login needed, as long as the playlist isn’t private.</li>
      </ol>
      ${drawAddLink()}
      <hr>${login}</div>`;
  }
  return `<div class="login">${error}
    <p>Spotify wants you to register a small app of your own first. You do this once, and your account needs Spotify Premium.</p>
    <ol>
      <li>Open the <button class="link" data-do="open" data-url="https://developer.spotify.com/dashboard">Spotify dashboard</button> and choose Create app. Any name will do.</li>
      <li>As redirect URI, add <code>${esc(state.redirect)}</code> <button class="link" data-do="copy" data-text="${esc(state.redirect)}">Copy</button></li>
      <li>Tick Web API and save.</li>
      <li>Copy the Client ID and paste it here.</li>
    </ol>
    <form data-form="spotify">
      <input class="field" name="clientId" autocomplete="off" spellcheck="false" placeholder="Client ID" aria-label="Spotify Client ID" value="${esc(state.clientId)}">
      <button class="primary">Log in to Spotify</button>
    </form></div>`;
}

function drawPlan() {
  const to = NAMES[other(state.from)];
  const run = state.run;
  if (run?.undo) {
    if (run.active) {
      return `<div class="plan"><h2>Removing songs</h2><div class="meter"><div></div></div><p id="where"></p>
        <button class="primary" data-do="stop" ${run.stopping ? 'disabled' : ''}>${run.stopping ? 'Stopping…' : 'Stop'}</button></div>`;
    }
    return `<div class="plan"><h2>${run.done ? `${plural(run.removed, 'song')} removed from ${to}` : 'Undo isn’t finished'}</h2>
      ${run.error ? `<p class="problem">${esc(run.error)}</p>` : ''}
      ${run.done ? '' : '<p>Undo the same copy again to remove the rest.</p>'}
      <button class="primary" data-do="finish">Done</button></div>`;
  }
  const doubtful = state.confirm && state.history.find((h) => h.id === state.confirm);
  if (doubtful && !run?.active) {
    return `<div class="plan"><h2>Undo this copy?</h2>
      <p>This removes the ${plural(doubtful.songs, 'song')} it added to ${to}. Songs you already had stay.</p>
      <p>Playlists it created are deleted, unless you’ve added other songs to them.</p>
      <button class="primary" data-do="undo">Undo copy</button>
      <button class="link" data-do="keep">Keep the songs</button></div>`;
  }
  if (run?.active) {
    return `<div class="plan"><h2 id="now">Starting…</h2><div class="meter"><div></div></div><p id="where"></p>
      <button class="primary" data-do="stop" ${run.stopping ? 'disabled' : ''}>${run.stopping ? 'Stopping…' : 'Stop'}</button></div>`;
  }
  if (run) {
    const ends = [...run.events.values()];
    const sum = (f) => ends.reduce((n, e) => n + (e.state === 'done' ? f(e) : 0), 0);
    const added = sum((e) => e.added), already = sum((e) => e.already), missed = sum((e) => e.missed.length);
    const failed = ends.filter((e) => e.state === 'failed' && e.code !== 'STOPPED').length;
    return `<div class="plan"><h2>${plural(added, 'song')} copied to ${to}</h2>
      ${run.error ? `<p class="problem">${esc(run.error)}</p>` : ''}
      ${already ? `<p>${plural(already, 'song')} ${already === 1 ? 'was' : 'were'} already there.</p>` : ''}
      ${missed ? `<p>${plural(missed, 'song')} couldn’t be found on ${to}. Open the list they belong to and you’ll see which.</p>` : ''}
      ${ends.some((e) => e.state === 'done' && e.ordered === false) ? `<p>${to} shows some songs in a different order than ${NAMES[state.from]}.</p>` : ''}
      ${failed && !run.error ? `<p>${plural(failed, 'list')} couldn’t be copied.</p>` : ''}
      ${run.error ? '<p>Run it again to continue. Songs already copied are skipped.</p>' : ''}
      <button class="primary" data-do="finish">Copy more</button>
      ${run.historyId ? `<button class="link" data-do="ask-undo" data-id="${run.historyId}">Undo this copy</button>` : ''}</div>`;
  }
  const lists = pickedLists();
  const songs = lists.reduce((n, l) => n + (l.count || 0), 0);
  if (!lists.length) return `<div class="plan"><h2>Pick what to copy</h2><p>Tick your favourites or any playlist in ${NAMES[state.from]}.</p>${drawHistory()}</div>`;
  const favourites = lists.filter(isFavourites);
  const playlists = lists.length > favourites.length || (favourites.length && state.favouritesTo === 'playlist');
  const option = (value, text) => `<label><input type="radio" name="favouritesTo" value="${value}" ${state.favouritesTo === value ? 'checked' : ''}> ${text}</label>`;
  return `<div class="plan"><h2>${plural(lists.length, 'list')}, ${plural(songs, 'song')}</h2>
    ${favourites.length ? `<fieldset><legend>Put ${esc(favourites.map((l) => l.name).join(' and '))} in</legend>
      ${option('liked', to === 'Spotify' ? 'Liked Songs' : 'Favourite songs')}${option('playlist', 'A separate playlist')}</fieldset>` : ''}
    ${to === 'Deezer' ? drawFamily(state.deezer) : ''}
    ${playlists ? `<p>Playlists arrive as private playlists with the same name. If you already have one by that name, only the missing songs are added.</p>` : ''}
    <button class="primary" data-do="start">Copy to ${to}</button>${drawHistory()}</div>`;
}

const when = (date) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(date);

function drawHistory() {
  const past = state.history.filter((h) => h.to === other(state.from));
  if (!past.length) return '';
  return `<section class="past"><h3>Earlier copies</h3><ul>${past.map((h) => `<li>
    <span><b>${esc(h.names.join(', '))}</b><br>${when(h.date)}, ${plural(h.songs, 'song')}</span>
    <button class="link" data-do="ask-undo" data-id="${h.id}">Undo</button></li>`).join('')}</ul></section>`;
}

/** Progress touches only the affected row, so scrolling and open details survive. */
function drawProgress(event) {
  const deck = $(`#${state.from}`);
  const row = [...deck.querySelectorAll('.row')].find((r) => r.dataset.list === event.list);
  const list = state.run.picked.find((l) => l.id === event.list);
  const share = event.total ? event.done / event.total : 0;
  // Finding songs is nearly all of the work; writing them is the last bit.
  const p = { reading: 0, matching: share * 0.9, writing: 0.9 + share * 0.1, done: 1, failed: 0 }[event.state];
  if (row) {
    row.style.setProperty('--p', p);
    const label = {
      reading: 'Reading…',
      matching: `${event.done} of ${event.total}`,
      writing: 'Adding…',
      done: event.added || !event.already ? `${event.added} copied` : 'Up to date',
      failed: event.code === 'STOPPED' ? 'Stopped' : 'Not copied',
    }[event.state];
    $('.count', row).textContent = label;
    if (!$('details', row) && event.state === 'done' && event.missed.length) row.insertAdjacentHTML('beforeend', drawMissed(event));
    if (!$('details', row) && event.state === 'failed' && event.code !== 'STOPPED') {
      row.insertAdjacentHTML('beforeend', `<details open><summary>Why</summary><p>${esc(event.message)}</p></details>`);
    }
  }
  if (!state.run.active) return;
  const ends = [...state.run.events.values()].filter((e) => e.state === 'done' || e.state === 'failed').length;
  const plan = $(`#${other(state.from)}`);
  const inList = event.state === 'done' || event.state === 'failed' ? 0 : p;
  $('.meter div', plan)?.style.setProperty('--p', (ends + inList) / state.run.picked.length);
  const now = $('#now');
  if (now) now.textContent = { reading: 'Reading songs', matching: 'Finding songs', writing: 'Adding songs' }[event.state] || now.textContent;
  const where = $('#where');
  if (where && list) {
    const minutes = Math.ceil(((event.total - event.done) * 1.4) / 60);
    where.textContent = event.state === 'writing' && event.slow
      ? `${event.done} of ${event.total}. Songs go in one at a time so they keep their order, about ${plural(minutes, 'minute')} left.`
      : `${list.name}, list ${Math.min(ends + 1, state.run.picked.length)} of ${state.run.picked.length}`;
  }
}

function drawMissed(event) {
  const to = other(state.from);
  const link = (m) => {
    const q = encodeURIComponent(`${m.artist} ${m.title}`);
    return to === 'spotify' ? `https://open.spotify.com/search/${q}` : `https://www.deezer.com/search/${q}`;
  };
  return `<details><summary>${plural(event.missed.length, 'song')} not found</summary>
    <ul class="missed">${event.missed.map((m) => `<li><span><b>${esc(m.title)}</b> ${esc(m.artist)}</span>
      <button class="link" data-do="open" data-url="${esc(link(m))}">Search on ${NAMES[to]}</button></li>`).join('')}</ul>
    <button class="link" data-do="copy" data-text="${esc(event.missed.map((m) => `${m.artist} - ${m.title}`).join('\n'))}">Copy this list</button></details>`;
}

function applyFilter() {
  const q = state[state.from].filter.trim().toLowerCase();
  for (const row of document.querySelectorAll('.row')) row.hidden = !!q && !$('.name', row).textContent.toLowerCase().includes(q);
}

/* ---------- Actions ---------- */

async function connect(id, call) {
  const s = state[id];
  s.phase = 'connecting'; s.error = '';
  draw();
  const { value, error } = await call();
  if (error) {
    s.phase = 'out';
    s.error = error.code === 'STOPPED' ? '' : error.message;
    return draw();
  }
  s.phase = 'in'; s.account = value.name; s.familyAdmin = value.familyAdmin;
  await loadLists(id);
}

async function loadLists(id) {
  const s = state[id];
  s.lists = null; s.error = '';
  draw();
  const { value, error } = await window.api.lists(id);
  if (error) {
    s.error = error.message;
    if (error.code === 'AUTH') s.phase = 'out';
  } else s.lists = value;
  draw();
}

/** Song counts and the list of earlier copies change with every run. */
async function refreshAfterRun(id) {
  const [lists, history] = await Promise.all([window.api.lists(id), window.api.history()]);
  if (lists.value) state[id].lists = lists.value;
  state.history = history.value || [];
}

const actions = {
  'login-deezer': () => connect('deezer', () => window.api.login('deezer')),
  cancel: () => window.api.cancelLogin(),
  open: (el) => window.api.open(el.dataset.url),
  async copy(el) {
    await window.api.copy(el.dataset.text);
    const before = el.textContent;
    el.textContent = 'Copied';
    setTimeout(() => { el.textContent = before; }, 1500);
  },
  async logout(el) {
    const { id } = el.dataset;
    await window.api.logout(id);
    Object.assign(state[id], { phase: 'out', lists: null, linked: [], picked: new Set(), error: '' });
    state.run = null;
    draw();
  },
  reload() { state.run = null; loadLists(state.from); },
  all() {
    const { picked } = state[state.from];
    const lists = listsOf(state.from);
    const every = lists.every((l) => picked.has(l.id));
    for (const l of lists) if (every) picked.delete(l.id); else picked.add(l.id);
    state.run = null;
    draw();
  },
  async start() {
    const from = state.from;
    const run = state.run = { active: true, picked: pickedLists(), events: new Map(), error: '' };
    draw();
    const { error } = await window.api.start({
      from, lists: run.picked.map((l) => ({ ...l, to: isFavourites(l) ? state.favouritesTo : 'playlist' })),
    });
    if (error && error.code !== 'STOPPED') run.error = error.message;
    const known = new Set(state.history.map((h) => h.id));
    await refreshAfterRun(other(from));
    run.historyId = state.history.find((h) => !known.has(h.id))?.id;
    run.active = false;
    draw();
    $('#live').textContent = $('.plan h2')?.textContent || '';
  },
  'ask-undo'(el) { state.run = null; state.confirm = el.dataset.id; draw(); },
  keep() { state.confirm = null; draw(); },
  async undo() {
    const id = state.confirm;
    state.confirm = null;
    const run = state.run = { active: true, undo: true, removed: 0, error: '' };
    draw();
    const { value, error } = await window.api.undo(id);
    if (value) Object.assign(run, { done: true, removed: value.removed });
    if (error && error.code !== 'STOPPED') run.error = error.message;
    await refreshAfterRun(other(state.from));
    run.active = false;
    draw();
    $('#live').textContent = $('.plan h2')?.textContent || '';
  },
  stop() { state.run.stopping = true; draw(); window.api.stop(); },
  finish() { state.run = null; state[state.from].picked.clear(); draw(); },
};

const forms = {
  arl: (data) => connect('deezer', () => window.api.login('deezer', { arl: data.get('arl') })),
  spotify(data) {
    state.clientId = data.get('clientId').trim();
    return connect('spotify', () => window.api.login('spotify', { clientId: state.clientId }));
  },
  async link(data, form) {
    $('.problem', form)?.remove();
    const button = $('button', form);
    button.disabled = true;
    const { value, error } = await window.api.listFromLink(data.get('url'));
    button.disabled = false;
    if (error) return form.insertAdjacentHTML('beforeend', `<p class="problem">${esc(error.message)}</p>`);
    const s = state.deezer;
    if (!listsOf('deezer').some((l) => l.id === value.id)) s.linked.push(value);
    s.picked.add(value.id);
    state.run = null;
    draw();
    const rows = $('#deezer .rows');
    if (rows) rows.scrollTop = rows.scrollHeight;
  },
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-do]');
  if (el) actions[el.dataset.do](el);
});
document.addEventListener('submit', (e) => {
  e.preventDefault();
  forms[e.target.dataset.form](new FormData(e.target), e.target);
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'filter') { state[state.from].filter = e.target.value; applyFilter(); }
});
document.addEventListener('change', (e) => {
  if (e.target.name === 'favouritesTo') {
    state.favouritesTo = e.target.value;
    draw();
    $(`[name=favouritesTo][value=${state.favouritesTo}]`)?.focus();
    return;
  }
  const row = e.target.closest('.row');
  if (!row) return;
  const { picked } = state[state.from];
  if (e.target.checked) picked.add(row.dataset.list); else picked.delete(row.dataset.list);
  state.run = null;
  state.confirm = null;
  draw();
  [...document.querySelectorAll('.row')].find((r) => r.dataset.list === row.dataset.list)?.querySelector('input').focus();
});

/* ---------- Fader ---------- */

const fader = $('#fader');
const setX = (x) => document.documentElement.style.setProperty('--x', x);

function settle(toSpotify) {
  document.documentElement.classList.remove('dragging');
  fader.value = toSpotify ? 100 : 0;
  setX(toSpotify ? 1 : 0);
  const from = toSpotify ? 'deezer' : 'spotify';
  if (from === state.from) return;
  state.from = from;
  state.run = null;
  state.confirm = null;
  draw();
}
fader.addEventListener('input', () => {
  document.documentElement.classList.add('dragging');
  setX(fader.value / 100);
});
fader.addEventListener('change', () => settle(fader.value > 50));
fader.addEventListener('keydown', (e) => {
  const side = { ArrowRight: true, ArrowUp: true, End: true, ArrowLeft: false, ArrowDown: false, Home: false }[e.key];
  if (side === undefined) return;
  e.preventDefault();
  settle(side);
});

/* ---------- Start ---------- */

window.api.onProgress((event) => {
  if (!state.run?.events) return;
  state.run.events.set(event.list, event);
  drawProgress(event);
});
window.api.onUndoing(({ done, total }) => {
  if (!state.run?.undo) return;
  const plan = $(`#${other(state.from)}`);
  $('.meter div', plan)?.style.setProperty('--p', total ? done / total : 1);
  const where = $('#where');
  if (where) where.textContent = `${done} of ${total}`;
});
window.api.onWaiting(({ service, seconds }) => {
  const where = $('#where');
  if (where) where.textContent = `${NAMES[service]} asked for a short break. Continuing in ${Math.ceil(seconds)} seconds.`;
});

(async () => {
  const { value } = await window.api.status();
  state.redirect = value.redirect;
  state.clientId = value.clientId;
  state.history = (await window.api.history()).value || [];
  draw();
  for (const id of ['deezer', 'spotify']) if (value.saved[id]) connect(id, () => window.api.resume(id));
})();
