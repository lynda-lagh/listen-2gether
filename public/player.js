// Wraps the YouTube player and keeps it in step with the room.
//
// The app calls sync() with what the room wants ("this video, playing, at this
// position") and this module makes the local player match, correcting drift.

const PLAYING = 1;
const BUFFERING = 3;
const CUED = 5;
const ENDED = 0;
const PAUSED = 2;

let yt = null; // the YT.Player once it is ready
let wanted = null; // { itemId, videoId, playing, position() } or null
let loadedItemId = null;
let lastSeekAt = 0;
let blockTimer = null;

// Loading or seeking a video takes a moment, during which the room moves on.
// To land in step we aim slightly ahead by the delay measured last time.
let loadLead = 1; // seconds
let seekLead = 0.4;
let settling = null; // 'load' | 'seek' while waiting for playback to resume
let corrections = 0; // drift corrections on the current track
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
let listening = false;
let handlers = {};

let apiPromise = null;
function loadApi() {
  apiPromise ||= new Promise((resolve, reject) => {
    if (window.YT?.Player) return resolve();
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      previous?.();
      resolve();
    };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.onerror = () => reject(new Error('YouTube could not be loaded'));
    document.head.append(script);
  });
  return apiPromise;
}

/**
 * handlers: onEnded(itemId), onError(itemId, code), onListening(bool),
 * onDuration(itemId, seconds), onBlocked(bool), onUnavailable()
 */
export function initPlayer(elementId, initialVolume, eventHandlers) {
  handlers = eventHandlers;
  loadApi()
    .then(() => {
      new window.YT.Player(elementId, {
        width: '100%',
        height: '100%',
        playerVars: {
          controls: 0, // the room controls playback, not each viewer
          disablekb: 1,
          fs: 0,
          rel: 0,
          iv_load_policy: 3,
          playsinline: 1,
          origin: location.origin,
        },
        events: {
          onReady(event) {
            yt = event.target;
            yt.setVolume(initialVolume);
            apply();
          },
          onStateChange: (event) => onStateChange(event.data),
          onError: (event) => handlers.onError?.(loadedItemId, event.data),
        },
      });
    })
    .catch(() => handlers.onUnavailable?.());

  // Regularly compare with the room and correct drift.
  setInterval(() => {
    if (!yt || !wanted?.playing || loadedItemId !== wanted.itemId) return;
    if (yt.getPlayerState() !== PLAYING) return;
    // A seek inside already-loaded video finishes without any event, so
    // check its result here too.
    if (settling && Date.now() - lastSeekAt > 1200) measureLead();
    correctDrift();
  }, 2000);
}

/** Is this device's player actually playing right now? */
export const isListening = () => listening;

export function sync(target) {
  wanted = target;
  apply();
}

function seek(position) {
  lastSeekAt = Date.now();
  if (wanted?.playing) {
    settling = 'seek';
    position += seekLead;
  }
  yt.seekTo(position, true);
}

function correctDrift() {
  // Stay within about a second of the room. On a connection too slow to
  // manage that, stop fighting after a few tries: every seek means buffering.
  const tolerance = corrections < 3 ? 1.2 : 4;
  const drift = Math.abs(yt.getCurrentTime() - wanted.position());
  if (drift > tolerance && Date.now() - lastSeekAt > 4000) {
    corrections++;
    seek(wanted.position());
  }
}

/** Playback just resumed after a load or seek: learn how long that took. */
function measureLead() {
  const kind = settling;
  settling = null;
  if (!kind || !wanted?.playing) return;
  const behind = wanted.position() - yt.getCurrentTime(); // > 0: we are late
  if (Math.abs(behind) > 8) return; // not a loading delay, something else
  // Move only part of the way and keep the lead small: one slow load must not
  // make the next one overshoot.
  if (kind === 'load') loadLead = clamp(loadLead + behind * 0.5, 0, 3);
  else seekLead = clamp(seekLead + behind * 0.5, 0, 1.5);
}

function setListening(value) {
  if (listening === value) return;
  listening = value;
  handlers.onListening?.(value);
}

function setBlocked(value) {
  clearTimeout(blockTimer);
  handlers.onBlocked?.(value);
}

/** If the room is playing but this player is not, the browser probably blocked autoplay. */
function checkBlockedSoon() {
  clearTimeout(blockTimer);
  blockTimer = setTimeout(() => {
    if (!yt || !wanted?.playing) return;
    const state = yt.getPlayerState();
    handlers.onBlocked?.(state !== PLAYING && state !== BUFFERING);
  }, 4000);
}

function apply() {
  if (!yt) return;
  if (!wanted) {
    if (loadedItemId !== null) {
      yt.stopVideo();
      loadedItemId = null;
    }
    setBlocked(false);
    setListening(false);
    return;
  }

  const position = wanted.position();
  if (wanted.itemId !== loadedItemId) {
    loadedItemId = wanted.itemId;
    lastSeekAt = Date.now();
    corrections = 0;
    if (wanted.playing) {
      // Joining mid-song: aim ahead to cover the loading time. At the very
      // start of a track everyone loads together, so do not skip the intro.
      const joiningLate = position > 3;
      settling = joiningLate ? 'load' : null;
      yt.loadVideoById({ videoId: wanted.videoId, startSeconds: joiningLate ? position + loadLead : position });
      checkBlockedSoon();
    } else {
      settling = null;
      yt.cueVideoById({ videoId: wanted.videoId, startSeconds: position });
      setBlocked(false);
    }
    return;
  }

  const state = yt.getPlayerState();
  if (wanted.playing) {
    if (state !== PLAYING && state !== BUFFERING) yt.playVideo();
    if (Math.abs(yt.getCurrentTime() - position) > 1.2) seek(position);
    checkBlockedSoon();
  } else {
    setBlocked(false);
    if (state === PLAYING || state === BUFFERING) yt.pauseVideo();
    if (Math.abs((yt.getCurrentTime() || 0) - position) > 1) {
      // Seeking a video that is only cued would start it, so cue it again instead.
      if (state === PAUSED) seek(position);
      else yt.cueVideoById({ videoId: wanted.videoId, startSeconds: position });
    }
  }
}

function onStateChange(state) {
  setListening(state === PLAYING);

  if (state === PLAYING) {
    setBlocked(false);
    const duration = yt.getDuration();
    if (duration > 0) handlers.onDuration?.(loadedItemId, duration);
    if (!wanted || !wanted.playing) yt.pauseVideo();
    else if (loadedItemId === wanted.itemId) {
      measureLead();
      correctDrift();
    }
  } else if (state === ENDED) {
    handlers.onEnded?.(loadedItemId);
  } else if (state === PAUSED && wanted?.playing) {
    // Paused locally (headphones unplugged, a media key...) while the room plays.
    checkBlockedSoon();
  }
}

/** Called from a tap on "Tap to listen": start playing at the room's position. */
export function resume() {
  if (!yt || !wanted) return;
  yt.playVideo();
  lastSeekAt = 0;
  checkBlockedSoon();
}

export function setVolume(volume) {
  if (!yt) return;
  yt.setVolume(volume);
  if (volume > 0) yt.unMute();
  else yt.mute();
}

/**
 * Ask YouTube's own player for the video ids of a playlist. Used when the
 * server could not read the playlist page. Resolves to [] if it cannot either.
 */
export async function readPlaylist(listId) {
  try {
    await loadApi();
  } catch {
    return [];
  }
  return new Promise((resolve) => {
    const holder = document.createElement('div');
    holder.style.cssText = 'position:fixed;left:-9999px;top:0;width:200px;height:200px;';
    const target = document.createElement('div');
    holder.append(target);
    document.body.append(holder);

    let reader = null;
    let poll = null;
    const finish = (ids) => {
      clearInterval(poll);
      clearTimeout(giveUp);
      try {
        reader?.destroy();
      } catch {
        /* already gone */
      }
      holder.remove();
      resolve(ids);
    };
    const giveUp = setTimeout(() => finish([]), 12000);

    reader = new window.YT.Player(target, {
      width: 200,
      height: 200,
      playerVars: { listType: 'playlist', list: listId },
      events: {
        onReady(event) {
          poll = setInterval(() => {
            const ids = event.target.getPlaylist?.();
            if (Array.isArray(ids) && ids.length) finish(ids);
          }, 300);
        },
        onError: () => finish([]),
      },
    });
  });
}
