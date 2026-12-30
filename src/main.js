const { app, BrowserWindow, ipcMain, shell, clipboard, safeStorage, session } = require('electron');
const path = require('node:path');
const { Deezer } = require('./core/deezer');
const { Spotify, logIn, REDIRECT } = require('./core/spotify');
const { transfer, undo } = require('./core/transfer');
const { AppError, AuthError } = require('./core/errors');
const { Store } = require('./store');

const DEMO = process.argv.includes('--demo');
let win, store;
const services = { deezer: null, spotify: null };
let pendingLogin = null; // AbortController of a login in progress
let running = null; // AbortController of a transfer in progress

const send = (channel, data) => { if (win && !win.isDestroyed()) win.webContents.send(channel, data); };

function makeService(id) {
  const onWait = (seconds) => send('waiting', { service: id, seconds });
  if (id === 'deezer') return new Deezer({ arl: store.logins.deezer.arl, onWait });
  return new Spotify({ auth: store.logins.spotify, onAuth: (auth) => store.setLogin('spotify', auth), onWait });
}

const hasLogin = (id) => !!(id === 'deezer' ? store.logins.deezer?.arl : store.logins.spotify?.refresh);

function forget(id) {
  services[id] = null;
  // Keep the Client ID: it isn't a secret, and typing it again is a chore.
  store.setLogin(id, id === 'spotify' ? { clientId: store.logins.spotify?.clientId } : null);
}

/** Opens deezer.com's own login page and picks up the session cookie once login succeeds. */
function deezerLoginWindow(signal) {
  return new Promise((resolve, reject) => {
    const ses = session.fromPartition('deezer-login'); // in memory only
    const popup = new BrowserWindow({
      parent: win, width: 520, height: 760, title: 'Log in to Deezer', autoHideMenuBar: true,
      webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    let checking = false, settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      ses.cookies.off('changed', onCookie);
      if (!popup.isDestroyed()) popup.destroy();
      ses.clearStorageData();
      fn(value);
    };
    const onCookie = async (_e, cookie, _cause, removed) => {
      if (removed || cookie.name !== 'arl' || !cookie.value || !/(^|\.)deezer\.com$/.test(cookie.domain) || checking) return;
      checking = true;
      try {
        await new Deezer({ arl: cookie.value }).connect();
        finish(resolve, cookie.value);
      } catch (e) {
        if (!(e instanceof AuthError)) finish(reject, e);
      } finally { checking = false; }
    };
    ses.cookies.on('changed', onCookie);
    popup.on('closed', () => finish(reject, new AppError('Deezer login cancelled.', 'STOPPED')));
    signal.addEventListener('abort', () => finish(reject, new AppError('Deezer login cancelled.', 'STOPPED')));
    popup.loadURL('https://www.deezer.com/login').catch(() => {
      // Redirects abort the first load, which is fine; only an empty window is a failure.
      if (!settled && !popup.isDestroyed() && !popup.webContents.getURL()) {
        finish(reject, new AppError('Couldn’t open deezer.com. Check your connection and try again.'));
      }
    });
  });
}

const handlers = {
  async status() {
    return {
      redirect: REDIRECT,
      clientId: store.logins.spotify?.clientId || '',
      saved: { deezer: hasLogin('deezer'), spotify: hasLogin('spotify') },
    };
  },

  async resume(id) {
    if (!services[id] && !hasLogin(id)) throw new AuthError('Not logged in.');
    services[id] ||= makeService(id);
    try { return await services[id].connect(); } catch (e) {
      if (e instanceof AuthError) forget(id); else services[id] = null;
      throw e;
    }
  },

  async login(id, { clientId, arl } = {}) {
    pendingLogin?.abort();
    const mine = pendingLogin = new AbortController();
    try {
      if (id === 'deezer') {
        const value = arl?.trim() || await deezerLoginWindow(mine.signal);
        if (!/^[\w-]+$/.test(value)) throw new AppError('That doesn’t look like an arl cookie. It’s one long run of letters and numbers.');
        const client = new Deezer({ arl: value });
        try { await client.connect(); } catch (e) {
          throw e instanceof AuthError ? new AppError('Deezer doesn’t accept that cookie. Copy it again while logged in.') : e;
        }
        store.setLogin('deezer', { arl: value });
      } else {
        const value = clientId?.trim();
        if (!/^[0-9a-f]{32}$/i.test(value || '')) throw new AppError('A Client ID is 32 letters and numbers. Copy it from your app’s page in the dashboard.');
        store.setLogin('spotify', { clientId: value });
        const auth = await logIn({ clientId: value, openBrowser: (url) => shell.openExternal(url), signal: mine.signal });
        store.setLogin('spotify', auth);
        win.show();
      }
      services[id] = null;
      return await handlers.resume(id);
    } finally {
      if (pendingLogin === mine) pendingLogin = null;
    }
  },

  async cancelLogin() { pendingLogin?.abort(); },
  async logout(id) { forget(id); },
  async lists(id) { return services[id].getLists(); },
  async listFromLink(url) { return (services.deezer || new Deezer()).listFromLink(url); },

  async start({ from, lists }) {
    if (running) throw new AppError('Something is already running.');
    const to = from === 'deezer' ? 'spotify' : 'deezer';
    // Public Deezer playlists can be read without a login.
    const source = services[from] || (from === 'deezer' ? new Deezer() : null);
    if (!source || !services[to]) throw new AppError('Log in to both services first.');
    running = new AbortController();
    const run = { id: String(Date.now()), date: Date.now(), from, to, account: services[to].account, lists: [] };
    store.history.unshift(run);
    try {
      await transfer({
        journal: run.lists, saveJournal: () => store.saveHistory(),
        source, target: services[to], lists, matches: store.matches, signal: running.signal,
        emit: (event) => {
          send('progress', event);
          if (event.state === 'done') store.saveMatches();
        },
      });
    } finally {
      running = null;
      store.saveMatches();
      store.pruneHistory();
    }
  },

  async history() {
    return store.history.map((run) => ({
      id: run.id, date: run.date, to: run.to,
      names: run.lists.map((l) => l.name),
      songs: run.lists.reduce((n, l) => n + l.added.length, 0),
    }));
  },

  async undo(id) {
    if (running) throw new AppError('Something is already running.');
    const run = store.history.find((r) => r.id === id);
    if (!run) throw new AppError('This copy was already undone.');
    const target = services[run.to];
    if (!target) throw new AppError(`Log in to ${run.to === 'deezer' ? 'Deezer' : 'Spotify'} first.`);
    if (run.account && target.account !== run.account) {
      throw new AppError(`This copy went to a different ${target.name} account. Log in with that one to undo it.`);
    }
    running = new AbortController();
    try {
      return await undo({ target, run, save: () => store.saveHistory(), emit: (e) => send('undoing', e), signal: running.signal });
    } finally {
      running = null;
      store.pruneHistory();
    }
  },
  async stop() { running?.abort(); },

  async open(url) {
    const { protocol, hostname } = new URL(url);
    if (protocol === 'https:' && /(^|\.)(spotify|deezer)\.com$/.test(hostname)) await shell.openExternal(url);
  },
  async copy(text) { clipboard.writeText(String(text)); },
};

for (const name of Object.keys(handlers)) {
  // Errors lose their fields crossing IPC, so send them as plain data.
  ipcMain.handle(name, async (event, ...args) => {
    if (event.sender !== win?.webContents) return { error: { message: 'Not allowed.' } };
    try { return { value: await handlers[name](...args) }; } catch (e) {
      if (!(e instanceof AppError)) console.error(e);
      return { error: { message: e instanceof AppError ? e.message : `Something went wrong: ${e.message}`, code: e.code } };
    }
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1120, height: 760, minWidth: 820, minHeight: 560,
    title: 'Musehop', backgroundColor: '#c9b6ff', autoHideMenuBar: true,
    icon: path.join(__dirname, '../build/icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.removeMenu();
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, 'ui/index.html'));
}

if (DEMO) app.setPath('userData', path.join(app.getPath('temp'), 'musehop-demo'));
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win.isMinimized()) win.restore(); win.focus(); });
  app.whenReady().then(() => {
    store = new Store(app.getPath('userData'), safeStorage);
    if (DEMO) require('./demo').install({ services, handlers, store });
    createWindow();
  });
  app.on('window-all-closed', () => { running?.abort(); pendingLogin?.abort(); app.quit(); });
}
