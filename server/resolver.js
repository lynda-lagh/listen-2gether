// Turns pasted links into playable tracks.
//
// YouTube links play directly. Spotify cannot be streamed into a shared room,
// so for Spotify links we read the track names and find each one on YouTube.
// No API keys are needed: this reads the same public pages a browser does.

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const YT_HEADERS = {
  'User-Agent': USER_AGENT,
  'Accept-Language': 'en-US,en;q=0.9',
  // Skips the cookie-consent interstitial YouTube shows in some countries.
  Cookie: 'SOCS=CAI',
};

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const YT_LIST = /^[A-Za-z0-9_-]{10,80}$/;
const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;

export const isVideoId = (id) => typeof id === 'string' && YT_ID.test(id);
export const isListId = (id) => typeof id === 'string' && YT_LIST.test(id);

async function fetchText(url, headers, timeoutMs = 10000) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.text();
}

/**
 * Recognise a pasted link.
 * Returns one of:
 *   { kind: 'yt-video', videoId }
 *   { kind: 'yt-playlist', listId, videoId? }
 *   { kind: 'spotify', type: 'track' | 'album' | 'playlist', id }
 * or null when the text is not a supported link.
 */
export function parseLink(input) {
  const text = String(input ?? '').trim();
  if (!text || text.length > 500) return null;

  const uri = text.match(/^spotify:(track|album|playlist):([A-Za-z0-9]{22})$/);
  if (uri) return { kind: 'spotify', type: uri[1], id: uri[2] };

  let url;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^(www\.|m\.|music\.)/, '');
  const parts = url.pathname.split('/').filter(Boolean);

  if (host === 'open.spotify.com') {
    // Paths look like /track/ID or /intl-fr/playlist/ID
    const at = parts.findIndex((part) => ['track', 'album', 'playlist'].includes(part));
    const id = at >= 0 ? parts[at + 1] : null;
    return id && SPOTIFY_ID.test(id) ? { kind: 'spotify', type: parts[at], id } : null;
  }

  let videoId = null;
  if (host === 'youtu.be') {
    videoId = parts[0];
  } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (parts[0] === 'watch') videoId = url.searchParams.get('v');
    else if (['shorts', 'embed', 'live', 'v'].includes(parts[0])) videoId = parts[1];
  } else {
    return null;
  }
  if (!isVideoId(videoId)) videoId = null;

  const listId = url.searchParams.get('list');
  // "RD..." lists are auto-generated mixes that only exist while watching;
  // "RDCLAK..." are real curated playlists.
  const isMix = !!listId && listId.startsWith('RD') && !listId.startsWith('RDCLAK');
  if (isListId(listId) && !isMix) return { kind: 'yt-playlist', listId, videoId };
  if (videoId) return { kind: 'yt-video', videoId };
  return null;
}

/** Title and channel name of one video. Throws with .code for known problems. */
export async function ytVideoInfo(videoId) {
  const target = encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`);
  try {
    const body = await fetchText(`https://www.youtube.com/oembed?url=${target}&format=json`, {
      'User-Agent': USER_AGENT,
    });
    const data = JSON.parse(body);
    return { title: String(data.title || 'YouTube video'), artist: String(data.author_name || '') };
  } catch (err) {
    if (err.status === 401 || err.status === 403) err.code = 'NOT_EMBEDDABLE';
    else if (err.status === 400 || err.status === 404) err.code = 'NOT_FOUND';
    throw err;
  }
}

function extractInitialData(html) {
  const marker = html.indexOf('ytInitialData = ');
  if (marker < 0) return null;
  const start = html.indexOf('{', marker);
  const end = html.indexOf(';</script>', start);
  if (start < 0 || end < 0) return null;
  try {
    return JSON.parse(html.slice(start, end));
  } catch {
    return null;
  }
}

const textOf = (node) =>
  node?.simpleText ?? node?.content ?? (Array.isArray(node?.runs) ? node.runs.map((run) => run.text).join('') : '');

/** "3:55" or "1:02:03" -> seconds */
function parseClock(text) {
  if (!/^\d+(:\d\d){1,2}$/.test(text || '')) return 0;
  return text.split(':').reduce((total, part) => total * 60 + Number(part), 0);
}

function findClock(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return 0;
  if (typeof node.text === 'string' && parseClock(node.text)) return parseClock(node.text);
  for (const key in node) {
    const found = findClock(node[key], depth + 1);
    if (found) return found;
  }
  return 0;
}

/**
 * Collect every video in a YouTube page's data. YouTube has used several
 * layouts over time, so this looks for all the shapes we know of.
 */
function collectVideos(data) {
  const videos = [];
  const seen = new Set();
  const add = (video) => {
    if (!isVideoId(video.videoId) || seen.has(video.videoId)) return;
    seen.add(video.videoId);
    videos.push(video);
  };
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);

    const classic = node.videoRenderer || node.playlistVideoRenderer;
    if (classic?.videoId) {
      add({
        videoId: classic.videoId,
        title: textOf(classic.title),
        artist: textOf(classic.shortBylineText || classic.ownerText || classic.longBylineText),
        duration: Number(classic.lengthSeconds) || parseClock(textOf(classic.lengthText)),
      });
      return;
    }
    const lockup = node.lockupViewModel;
    if (lockup?.contentId && lockup.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') {
      const meta = lockup.metadata?.lockupMetadataViewModel;
      // The channel name is the first piece of text in the lines under the title.
      const parts = (meta?.metadata?.contentMetadataViewModel?.metadataRows || []).flatMap(
        (row) => row?.metadataParts || [],
      );
      add({
        videoId: lockup.contentId,
        title: textOf(meta?.title),
        artist: textOf(parts.find((part) => part?.text?.content)?.text),
        duration: findClock(lockup.contentImage),
      });
      return;
    }
    for (const key in node) walk(node[key]);
  };
  walk(data);
  return videos;
}

/** The videos of a public YouTube playlist (the first page: up to 100). */
export async function ytPlaylist(listId) {
  const html = await fetchText(`https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`, YT_HEADERS);
  const data = extractInitialData(html);
  if (!data) return { title: '', items: [] };
  const rawTitle = data.metadata?.playlistMetadataRenderer?.title;
  const title = typeof rawTitle === 'string' ? rawTitle : textOf(rawTitle);
  return { title: title || '', items: collectVideos(data) };
}

const VIDEOS_ONLY = 'EgIQAQ=='; // YouTube's search filter for "videos"

/** Search through the endpoint YouTube's own site uses: small and quick. */
async function searchViaApi(query, timeoutMs) {
  const res = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    headers: { ...YT_HEADERS, 'Content-Type': 'application/json', Origin: 'https://www.youtube.com' },
    body: JSON.stringify({
      context: { client: { clientName: 'WEB', clientVersion: '2.20250101.00.00', hl: 'en' } },
      query,
      params: VIDEOS_ONLY,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return collectVideos(await res.json());
}

/** Search by reading the normal results page: heavier, used as a fallback. */
async function searchViaPage(query, timeoutMs) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=${encodeURIComponent(VIDEOS_ONLY)}`;
  const data = extractInitialData(await fetchText(url, YT_HEADERS, timeoutMs));
  return data ? collectVideos(data) : [];
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Videos matching a search. Tries more than one way before giving up. */
export async function ytSearch(query, timeoutMs = 8000) {
  let lastError = null;
  for (const attempt of [searchViaApi, searchViaPage, searchViaApi]) {
    try {
      const videos = await attempt(query, timeoutMs);
      if (videos.length) return videos;
      lastError = null;
    } catch (err) {
      lastError = err;
    }
    await pause(500);
  }
  if (lastError) throw lastError;
  return [];
}

/** Find the YouTube video that best matches a song. Returns null if nothing fits. */
export async function findOnYouTube({ title, artist, duration }) {
  const results = (await ytSearch(`${title} ${artist || ''}`.trim())).slice(0, 6);
  if (!results.length) return null;
  // Prefer a result about as long as the song, to avoid live versions,
  // hour-long loops and so on.
  const closest =
    duration > 0 ? results.find((video) => video.duration && Math.abs(video.duration - duration) <= 8) : null;
  return closest || results[0];
}

/** Track names of a Spotify track, album or playlist (as many as Spotify's public page lists). */
export async function spotifyEntity(type, id) {
  const html = await fetchText(`https://open.spotify.com/embed/${type}/${id}`, { 'User-Agent': USER_AGENT });
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s);
  if (!match) throw new Error('Spotify page had no data');
  const entity = JSON.parse(match[1])?.props?.pageProps?.state?.data?.entity;
  if (!entity) throw new Error('Spotify page had no entity');

  const seconds = (ms) => Math.round((Number(ms) || 0) / 1000);
  if (type === 'track') {
    const artist = (entity.artists || []).map((a) => a.name).join(', ');
    return {
      title: String(entity.title || entity.name || ''),
      tracks: [{ title: String(entity.title || entity.name || ''), artist, duration: seconds(entity.duration) }],
    };
  }
  const tracks = (entity.trackList || [])
    .filter((track) => track && track.title && (track.entityType || 'track') === 'track')
    .map((track) => ({
      title: String(track.title),
      artist: String(track.subtitle || '').replace(/\u00a0/g, ' '), // Spotify uses non-breaking spaces
      duration: seconds(track.duration),
    }));
  return { title: String(entity.title || entity.name || ''), tracks };
}
