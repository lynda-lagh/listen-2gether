# Let's Listen Together

Listen to YouTube and Spotify playlists in sync with friends, in private channels.

## Start it

```
npm install     (first time only)
npm start
```

Then open http://localhost:3000.

## What it does

- **Guests, no accounts**: pick a nickname and you are in. No email, no password. Your profile and your channels are remembered in your browser, so coming back later needs no typing.
- **Channels**: create one, share its invite link, and anyone who opens the link joins after choosing a nickname. Roles are owner, admin and member.
- **Links**: paste a YouTube or Spotify link, either in the chat box or in the box under the player. A song, an album or a whole playlist all work.
- **Search**: type a song or artist name in the box under the player and pick a result.
- **Synced playback**: everyone hears the same moment of the same song. Late joiners jump to the live position, and the next track starts by itself.
- **Admin-only controls**: only the owner and admins can play, pause, seek, skip or pick a track. Members can still add songs.
- **Listening indicator**: green bars on an avatar mean that person's player is really playing.
- **Chat**, with a mini player above it.
- **Player size**: hover the video for two buttons, bigger/smaller and full screen. The size is remembered on each device.

## How profiles and channels are remembered

There is no database. The server signs small passes and each browser keeps its own:

- a **profile pass** (who you are),
- a **ticket per channel** (you are a member, admin or owner of it),
- a **copy of the queue** of the channels you open.

An **invite link** is a signed pass too. If the server restarts with an empty memory, the first member who comes back hands these over and the channel, its roles and its queue are rebuilt. Chat history does not survive such a restart.

What follows from this:

- A profile lives in one browser. Another device, another browser, or clearing the browser's site data means starting as a new guest (use an invite link to get back into a channel, as a member).
- Two guests may have the same nickname.
- After a wiped restart, a role change made while someone was offline is not known to their browser, so they come back with their earlier role. Someone who was removed and kept their old ticket could come back too.

## Letting friends in

`localhost` only works on your own computer, and the invite link copies whatever address you opened the app with.

- **Same Wi-Fi**: run `ipconfig`, find your IPv4 address (for example `192.168.1.20`), and open `http://192.168.1.20:3000` yourself before copying an invite link.
- **Over the internet**: host it. See below.

## Free hosting on Render

The app needs a host that keeps one Node.js server running with live connections. Render's free plan does that, and the settings are already in `render.yaml`.

1. On render.com choose **New > Blueprint** and pick this repository.
2. Confirm. Render creates the web service on the free plan and generates `SESSION_SECRET` by itself.
3. When the deploy finishes, open the address Render shows and create your channel there.

If you prefer to set it up by hand: **New > Web Service**, build command `npm install`, start command `npm start`, instance type **Free**, and an environment variable `SESSION_SECRET` made with the **Generate** button.

**Never change `SESSION_SECRET` afterwards**: it is the key that signs every pass, and changing it makes every browser a stranger again.

How the free plan behaves, and what the app does about it:

- The server sleeps after 15 minutes with nobody connected, and the first visit afterwards takes about a minute to wake it.
- Its disk is wiped at every sleep, restart and deploy. Profiles, channels, roles and the queue come back from the browsers; chat history does not.
- After a deploy, pages reconnect by themselves and the music carries on.

Vercel and Netlify's free plans are not a fit: Vercel cuts every live connection after 5 minutes and can split visitors across copies of the server that do not see each other, and Netlify only runs a long-lived server on its newer credit-based plans.

## Good to know

- **Spotify**: Spotify music cannot be streamed into a shared room, so the app reads the track names from the link and plays the matching YouTube video. Now and then the match is a different version of the song.
- **Playlist size**: a YouTube playlist link adds its first 100 videos. A Spotify link adds the tracks its public page lists, so a very long playlist may be cut short. A queue holds 500 tracks.
- **Private playlists** cannot be read. Make them public or unlisted first.
- **Saved data**: on your own computer everything is also kept in `data/db.json`, and the signing key in `data/secret.txt`.
- **Empty rooms**: 30 seconds after the last person leaves, the music pauses. An admin presses play to continue.
- **Settings**: `PORT` (default 3000), `DATA_DIR` (default `data`), `SESSION_SECRET`.

## Files

- `server/index.js`: web server
- `server/auth.js`: guest passes, channel tickets and invites
- `server/realtime.js`: channels, chat, queue and synced playback
- `server/resolver.js`: reads YouTube and Spotify links, and searches
- `server/store.js`: saves to `data/db.json`
- `public/`: the web page (`index.html`, `style.css`, `app.js`, `player.js`)
- `render.yaml`: hosting on Render
- `scripts/copy-client.js`: refreshes `public/vendor/socket.io.min.js` (`npm run build`)
- `test/`: automated checks, run with `npm test`
