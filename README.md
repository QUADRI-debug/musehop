<img src="build/icon.png" width="88" alt="">

# Musehop

Copy your favourite songs and playlists between Deezer and Spotify, in both directions.

![Sliding the fader to switch the copy direction](docs/musehop.gif)

**[Download for Windows](../../releases/latest)**, open it, done. The app isn't code-signed, so Windows may warn you the first time.

| Finds what's missing | Undo any copy |
|---|---|
| ![Result of a copy with the songs that weren't found](docs/copied.png) | ![Asking before undoing a copy](docs/undo.png) |

- Matches exact recordings, and lists what it can't find instead of guessing
- Keeps the order of your songs
- Runs on your computer only, logins are stored encrypted

## Logins

- **Spotify:** needs Premium and your own Client ID. The app shows you how to get one.
- **Deezer:** paste a playlist link, no login needed. Copying *to* Deezer needs one.

Deezer has no open API, so Musehop uses the one behind deezer.com. It can break, and Deezer's terms may not allow it.
Not affiliated with Deezer or Spotify.

## Development

```
npm install
npm run demo    # try it without accounts
npm test
npm run build
```

[MIT](LICENSE)
