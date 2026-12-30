const fs = require('node:fs');
const path = require('node:path');

/** Small JSON files in the app's data folder. Logins are encrypted with the Windows account's key. */
class Store {
  constructor(dir, safeStorage) {
    this.dir = dir;
    this.safe = safeStorage;
    this.logins = this.read('logins.bin', (raw) => JSON.parse(safeStorage.decryptString(raw))) || {};
    this.history = this.read('history.json', (raw) => JSON.parse(raw.toString('utf8'))) || [];
    this.matches = new Map(this.read('matches.json', (raw) => JSON.parse(raw.toString('utf8'))) || []);
  }

  read(name, parse) {
    try { return parse(fs.readFileSync(path.join(this.dir, name))); } catch { return null; }
  }

  write(name, data) {
    fs.mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, name);
    fs.writeFileSync(`${file}.tmp`, data);
    fs.renameSync(`${file}.tmp`, file);
  }

  setLogin(service, value) {
    this.logins[service] = value;
    // Without encryption the login just lasts until the app closes.
    if (this.safe.isEncryptionAvailable()) this.write('logins.bin', this.safe.encryptString(JSON.stringify(this.logins)));
  }

  /** Newest first; copies that changed nothing are dropped. */
  saveHistory() {
    this.write('history.json', JSON.stringify(this.history));
  }

  pruneHistory() {
    this.history = this.history.filter((run) => run.lists.some((l) => l.added.length)).slice(0, 30);
    this.saveHistory();
  }

  saveMatches() {
    this.write('matches.json', JSON.stringify([...this.matches]));
  }
}

module.exports = { Store };
