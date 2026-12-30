/** Drives the real window in demo mode and saves screenshots: electron test/ui.js --out=<folder> --demo [--logged-out] */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const out = process.argv.find((a) => a.startsWith('--out=')).slice(6);
const loggedOut = process.argv.includes('--logged-out');
// Otherwise Windows stops painting the window when something covers it, and screenshots go stale.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
require('../src/main');

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
app.whenReady().then(async () => {
  try {
    await pause(1500);
    const win = BrowserWindow.getAllWindows()[0];
    win.webContents.on('console-message', (e) => console.log('console:', e.message));
    const js = (code) => win.webContents.executeJavaScript(code);
    const shot = async (name) => { await pause(600); fs.writeFileSync(path.join(out, `${name}.png`), (await win.webContents.capturePage()).toPNG()); };
    const flip = (key) => js(`document.querySelector('#fader').dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', bubbles: true })); 0`);
    if (loggedOut) {
      await shot('login');
      await flip('ArrowLeft');
      await shot('login-flipped');
    } else {
      await shot('empty');
      await js(`for (const i of [0, 1, 6]) document.querySelectorAll('.row input')[i].click(); 0`);
      await shot('picked');
      await js(`document.querySelector('[data-do=start]').click(); 0`);
      await pause(700);
      await shot('running');
      for (let i = 0; i < 60 && !(await js(`!!document.querySelector('[data-do=finish]')`)); i++) await pause(250);
      await js(`document.querySelector('.row details:not([open]) summary').click(); 0`);
      await shot('done');
      await js(`document.querySelector('[data-do=finish]').click(); 0`);
      await js(`document.querySelectorAll('.row input')[2].click(); 0`);
      await shot('history');
      await js(`document.querySelector('[data-do=ask-undo]').click(); 0`);
      await shot('undo');
      await js(`document.querySelector('[data-do=undo]').click(); 0`);
      for (let i = 0; i < 60 && !(await js(`!!document.querySelector('[data-do=finish]')`)); i++) await pause(250);
      await shot('undone');
      console.log('after undo:', await js(`document.querySelector('#spotify h2').textContent + ' | history ' + state.history.length + ' | lists ' + state.spotify.lists.map((l) => l.name + ' ' + l.count).join(', ')`));
      await flip('ArrowLeft');
      await js(`for (const i of [0, 2]) document.querySelectorAll('.row input')[i].click(); 0`);
      await shot('flipped');
      win.setSize(820, 560);
      await shot('small');
      console.log('overflow', await js(`document.documentElement.scrollWidth > innerWidth`));
    }
  } catch (e) { console.error('FAILED', e); }
  app.exit();
});
