import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

const maxLinks = 25;
const maxAlbumTracks = 250;
const maxResults = 50;
const hour = 60 * 60_000;
const metadataAge = 7 * 24 * hour;
const failureAge = hour;
const metadataTimeout = 25_000;
const albumTimeout = 50_000;
const downloadTimeout = 25 * 60_000;
const videoId = /^[A-Za-z0-9_-]{11}$/;
const youtubeHosts = ["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"];

function youtubeUrl(value) {
  const input = URL.parse(String(value ?? "").trim());
  return input && ["https:", "http:"].includes(input.protocol) &&
    !input.username && !input.password && !input.port ? input : null;
}

export function parseVideo(value) {
  const input = youtubeUrl(value);
  if (input) {
    const { hostname, pathname, searchParams } = input;
    let id;
    if (hostname === "youtu.be") id = /^\/([\w-]+)\/?$/.exec(pathname)?.[1];
    if (youtubeHosts.includes(hostname)) {
      id = pathname === "/watch" ? searchParams.get("v") :
        /^\/(?:shorts|embed|live)\/([\w-]+)\/?$/.exec(pathname)?.[1];
    }
    if (id && videoId.test(id)) {
      const host = hostname === "music.youtube.com" ? hostname : "www.youtube.com";
      return { kind: "video", id, url: `https://${host}/watch?v=${id}` };
    }
  }
  throw new Error("Enter a link to one YouTube or YouTube Music video.");
}

// A YouTube Music album page or a playlist with one video per track. Mixes
// (RD…) are generated per listener, so they aren't albums.
export function parseAlbumLink(value) {
  const input = youtubeUrl(value);
  if (input && youtubeHosts.includes(input.hostname)) {
    const browse = /^\/browse\/(MPREb_[A-Za-z0-9_-]+)\/?$/.exec(input.pathname)?.[1];
    if (input.hostname === "music.youtube.com" && browse) {
      return { kind: "album", id: browse, url: `https://music.youtube.com/browse/${browse}` };
    }
    const list = input.searchParams.get("list");
    if (input.pathname === "/playlist" && list && /^[A-Za-z0-9_-]{10,100}$/.test(list) && !list.startsWith("RD")) {
      const host = input.hostname === "music.youtube.com" ? input.hostname : "www.youtube.com";
      return { kind: "album", id: list, url: `https://${host}/playlist?list=${list}` };
    }
  }
  throw new Error("Enter a YouTube Music album or a YouTube playlist link.");
}

// The setting holds any number of links separated by spaces, commas or new
// lines. Invalid entries are reported by Test and skipped by searches, so one
// typo doesn't fail every automatic search.
export function savedLinks(value) {
  const links = new Map();
  const invalid = [];
  for (const entry of String(value ?? "").split(/[\s,]+/).filter(Boolean)) {
    let link;
    try {
      link = parseVideo(entry);
    } catch {
      try {
        link = parseAlbumLink(entry);
      } catch {
        invalid.push(entry);
        continue;
      }
    }
    if (!links.has(link.id)) links.set(link.id, link);
  }
  const kept = [...links.values()].slice(0, maxLinks);
  return {
    videos: kept.filter(({ kind }) => kind === "video"),
    albums: kept.filter(({ kind }) => kind === "album"),
    invalid,
    extra: Math.max(0, links.size - maxLinks),
  };
}

const savedIds = (settings) => {
  const { videos, albums } = savedLinks(settings?.links);
  return [...videos, ...albums].map(({ id }) => id);
};

async function ytdlp(link, args, timeout) {
  try {
    return await exec("yt-dlp", [
      "--ignore-config", link.kind === "album" ? "--yes-playlist" : "--no-playlist",
      "--js-runtimes", `node:${process.execPath}`, ...args, "--", link.url,
    ], { timeout, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("Install yt-dlp on the Aurral server.");
    if (error.killed) throw new Error("YouTube took too long to respond.");
    const diagnostic = String(error.stderr || "").trim().split("\n").slice(-4).join("\n").slice(-1000);
    if (diagnostic) console.warn(diagnostic);
    if (/no such option.*--js-runtimes|unrecognized arguments.*--js-runtimes/i.test(diagnostic)) {
      throw new Error("Update yt-dlp to a version that supports --js-runtimes.");
    }
    const what = link.kind === "album" ? "playlist" : "video";
    if (/sign in|not a bot/i.test(diagnostic)) throw new Error(`YouTube requires sign-in for this ${what}.`);
    if (/(?:video|playlist) (?:is )?unavailable|does not exist|private (?:video|playlist)|has been removed|no longer available/i.test(diagnostic)) {
      throw new Error(`This ${what} is unavailable.`);
    }
    throw new Error(`yt-dlp could not read or download this ${what}. Check yt-dlp and FFmpeg on the Aurral server.`);
  }
}

// Bracketed notes about the upload, like "(Official Video)", "[4K Remaster]"
// or "(Lyrics)", aren't part of the song's title. Notes that name another
// recording, like "(Live Video)" or "(Acoustic)", stay so Aurral can tell
// versions apart.
const uploadNote = /\b(?:official|video|audio|visuali[sz]er|lyrics?|4k|hd|hq|m\/?v)(?![\p{L}\p{N}])/iu;
const recordingNote = /\b(?:live|remix|acoustic|demo|instrumental|karaoke|version|edit|mix|session|cover|reprise)\b/i;

function cleanVideoTitle(value) {
  return String(value ?? "")
    .replace(/\s*[([]([^()[\]]*)[)\]]/g, (group, inside) =>
      uploadNote.test(inside) && !recordingNote.test(inside) ? "" : group)
    .replace(/\s+(?:m\/v|mv|official (?:music )?video)\s*$/i, "")
    .replace(/(\S)\s*(?:m\/v)$/i, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

const comparable = (value) => String(value ?? "").normalize("NFKC").toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function channelArtist(channel) {
  return String(channel ?? "").replace(/\s*-\s*topic$/i, "").replace(/\s*vevo$/i, "")
    .replace(/\s+official$/i, "").trim();
}

// Report what YouTube says the video is, so Aurral's matcher judges it like
// any other result. YouTube Music fills track, artist and album. A plain video
// is usually "Artist - Title (Official Video)" on the artist's channel.
export function describeVideo(info) {
  const channel = channelArtist(info.channel || info.uploader);
  const artists = Array.isArray(info.artists) && info.artists.length ? info.artists.join(", ") : "";
  let artist = String(artists || info.artist || info.creator || "").trim();
  let title = String(info.track || "").trim();
  if (!title) {
    title = cleanVideoTitle(info.title);
    const split = /^(.+?)\s+[-–—]\s+(.+)$/.exec(title);
    const known = artist || channel;
    if (split) {
      const [, left, right] = split;
      if (!known || comparable(left).includes(comparable(known)) ||
          comparable(known).includes(comparable(left))) {
        artist ||= left.trim();
        title = right.trim();
      }
    }
  }
  return {
    id: String(info.id),
    title: title || String(info.title || "YouTube video").trim(),
    artist: artist || channel || "Unknown artist",
    album: String(info.album || "").trim() || null,
    durationMs: Number(info.duration) > 0 ? Math.round(Number(info.duration) * 1000) : null,
    format: "m4a",
    bitrate: Number(info.abr) > 0 ? Math.round(Number(info.abr)) : null,
    music: info.webpage_url_domain === "music.youtube.com" || Boolean(info.track),
  };
}

const unavailableTitle = /^\[?(?:(?:private|deleted|unavailable) video|unreleased)\]?$/i;

// An album lists its tracks in order. A YouTube Music album is titled
// "Album - Title" and has no channel, so the artist is the channel most of
// its tracks come from. A playlist someone made is credited the same way,
// not to its owner.
export function describeAlbum(info) {
  const entries = Array.isArray(info.entries) ? info.entries : [];
  const channels = new Map();
  for (const entry of entries) {
    const name = channelArtist(entry.channel || entry.uploader);
    if (name) channels.set(name, (channels.get(name) ?? 0) + 1);
  }
  const [common] = [...channels].sort((left, right) => right[1] - left[1]);
  const artist = common?.[0] || channelArtist(info.channel || info.uploader) || "Various Artists";
  const music = info.webpage_url_domain === "music.youtube.com" || /^OLAK5uy_/.test(String(info.id ?? ""));
  return {
    id: String(info.id),
    title: String(info.title || "YouTube playlist").replace(/^(?:album|ep|single)\s+-\s+/i, "").trim(),
    artist,
    count: Number.isInteger(info.playlist_count) ? info.playlist_count : entries.length,
    tracks: entries.map((entry, index) => {
      const title = String(entry.title || "").trim();
      const available = videoId.test(entry.id ?? "") && title && !unavailableTitle.test(title) &&
        !["private", "needs_auth", "subscriber_only", "premium_only"].includes(entry.availability);
      const described = available ? describeVideo({ ...entry, webpage_url_domain: music ? "music.youtube.com" : null }) : null;
      return {
        position: index + 1,
        title: described?.title ?? title,
        rawTitle: title,
        artist: described?.artist ?? artist,
        durationMs: Number(entry.duration) > 0 ? Math.round(Number(entry.duration) * 1000) : null,
        id: available ? entry.id : null,
        music,
      };
    }),
  };
}

async function fetchLink(link) {
  if (link.kind === "album") {
    const { stdout } = await ytdlp(link, [
      "--flat-playlist", "--skip-download", "--dump-single-json", "--playlist-end", String(maxAlbumTracks + 1),
    ], albumTimeout);
    const info = JSON.parse(stdout);
    const entries = Array.isArray(info.entries) ? info.entries : [];
    if (!entries.length) throw new Error("This playlist has no videos.");
    if (entries.length > maxAlbumTracks || info.playlist_count > maxAlbumTracks) {
      throw new Error(`Playlists can have up to ${maxAlbumTracks} videos.`);
    }
    return {
      id: info.id ?? null, title: info.title ?? null, channel: info.channel ?? null, uploader: info.uploader ?? null,
      playlist_count: info.playlist_count ?? null, webpage_url_domain: info.webpage_url_domain ?? null,
      entries: entries.map((entry) => Object.fromEntries(["id", "title", "duration", "channel", "uploader", "availability"]
        .map((key) => [key, entry?.[key] ?? null]))),
    };
  }
  const { stdout } = await ytdlp(link, [
    "--skip-download", "--dump-single-json", "-f", "bestaudio[ext=m4a]/bestaudio",
  ], metadataTimeout);
  const info = JSON.parse(stdout);
  if (["is_live", "is_upcoming", "post_live"].includes(info.live_status)) {
    throw new Error("Live and upcoming streams can't be downloaded until YouTube finishes processing them.");
  }
  // Keep YouTube's own fields, so a change to describeVideo applies to cached
  // links too.
  return Object.fromEntries(["title", "track", "artist", "artists", "creator", "album", "channel",
    "uploader", "duration", "abr", "webpage_url_domain"].map((key) => [key, info[key] ?? null]));
}

const cacheFile = (dataFolder) => join(dataFolder, "videos.json");

async function readCache(dataFolder) {
  try {
    const cache = JSON.parse(await readFile(cacheFile(dataFolder), "utf8"));
    return cache && typeof cache === "object" && !Array.isArray(cache) ? cache : {};
  } catch {
    return {};
  }
}

async function writeCache(dataFolder, cache) {
  await mkdir(dataFolder, { recursive: true });
  const temporary = `${cacheFile(dataFolder)}.${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(cache));
    await rename(temporary, cacheFile(dataFolder));
  } finally {
    await rm(temporary, { force: true });
  }
}

const inflight = new Map();

// Automatic searches call the plugin for every wanted track, so link details
// are kept in the data folder. Failures are kept for an hour so a dead link
// doesn't slow every search. A call looks up only the links it needs, so new
// details are merged into the cache, and only links that are no longer saved
// (`saved`, the ids of every saved link) are dropped.
export async function lookupLinks(dataFolder, links, { refresh = false, saved = null } = {}) {
  const cache = await readCache(dataFolder);
  const now = Date.now();
  const fetched = {};
  const entries = await Promise.all(links.map(async (link) => {
    const cached = cache[link.id];
    const age = now - Number(cached?.checkedAt || 0);
    if (!refresh && (cached?.info || cached?.error) && age < (cached.error ? failureAge : metadataAge)) {
      return [link.id, cached];
    }
    if (!inflight.has(link.id)) {
      inflight.set(link.id, fetchLink(link)
        .then((info) => ({ checkedAt: Date.now(), info }))
        .catch((error) => ({ checkedAt: Date.now(), error: error.message }))
        .finally(() => inflight.delete(link.id)));
    }
    fetched[link.id] = await inflight.get(link.id);
    return [link.id, fetched[link.id]];
  }));
  const updated = Object.fromEntries(entries);
  const keep = saved && new Set(saved);
  const stale = keep ? Object.keys(cache).filter((id) => !keep.has(id)) : [];
  if (Object.keys(fetched).length || stale.length) {
    // Read again: a fetch can take a while, and another call may have saved
    // details meanwhile.
    const merged = { ...(await readCache(dataFolder)), ...fetched };
    for (const id of Object.keys(merged)) {
      if (keep && !keep.has(id)) delete merged[id];
    }
    await writeCache(dataFolder, merged).catch((error) => {
      console.warn(`Could not save YouTube link details: ${error.message}`);
    });
  }
  return links.map((link) => {
    const { info, error } = updated[link.id];
    if (!info) return { ...link, error };
    return link.kind === "album"
      ? { ...link, album: describeAlbum({ ...info, id: info.id ?? link.id }) }
      : { ...link, video: describeVideo({ ...info, id: link.id }) };
  });
}

// --- Title matching -------------------------------------------------------
// Compares a YouTube title with the title Aurral has for a track. It
// tolerates composer prefixes, arrangement notes and spelling, and compares
// classical catalog numbers and movement names together, so "BWV 1007:
// I. Prélude" never matches "BWV 1009: I. Prélude".

function matchTitle(title) {
  return String(title ?? "").normalize("NFKC").toLowerCase()
    .replace(/\s*[([](?:official (?:music )?video|official audio|lyric video)[)\]]\s*$/i, "")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim();
}

const trackKey = ({ disc = 1, number }) => `${disc}:${number}`;

function titleShape(title) {
  const normalize = (value) => matchTitle(value).normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/\b(bwv|hwv|rv|k|kv|d|hob|woo|s|op|no|l|m|fp|r|th)(?=\d)/g, "$1 ");
  const normalized = normalize(title);
  const withoutArrangement = String(title ?? "").replace(
    /\s*[([](?:arr\.?|arranged|arrangement|version for)\b[^()[\]]*[)\]]/gi, "",
  );
  const bare = normalize(withoutArrangement);
  const prefix = /^([\p{L}\p{M}.'’&, -]{2,45}):\s+(.+)$/u.exec(withoutArrangement);
  const composer = prefix && normalize(prefix[1]);
  const body = prefix ? normalize(prefix[2]) : bare;
  const catalog = /\b(?:bwv|hwv|rv|k|kv|d|hob|woo|s|l|m|fp|r|th) \d+[a-z]?\b/.exec(body) ??
    /\bop \d+[a-z]?\b/.exec(body);
  const movement = catalog && body.slice(catalog.index + catalog[0].length).trim()
    .replace(/^(?:(?:major|minor) )?(?:[ivxlcdm]+|\d+)\s+(?=[a-z])|^(?:major|minor)\s+/, "");
  const work = catalog && new Set(body.slice(0, catalog.index).trim().split(" "));
  const words = new Set(body.split(" "));
  const versions = normalized.match(/\b(?:live|remix|remaster(?:ed)?|acoustic|demo|instrumental|karaoke|reprise|mono|stereo)\b/g);
  return {
    normalized, bare, body, composer, catalog: catalog?.[0], movement, work, words,
    numbers: [...words].filter((word) => /^\d/.test(word)).sort().join(" "),
    versions: [...new Set(versions)].sort().join(" "),
  };
}

// 4: same title, 3: same apart from a composer prefix or arrangement note,
// 2: same catalog number and movement, 1: mostly the same words, 0: different.
export function titleScore(left, right) {
  if (left.normalized === right.normalized) return 4;
  if (left.versions !== right.versions ||
      (left.composer && right.composer && left.composer !== right.composer)) return 0;
  if (left.bare && left.bare === right.bare) return 3;
  const sameBody = left.body === right.bare || left.bare === right.body || left.body === right.body;
  if (sameBody && !/^(?:[ivxlcdm]+|\d+)\s/.test(left.body) &&
      !/^(?:[ivxlcdm]+|\d+)\s/.test(right.body)) return 3;
  if (left.catalog && right.catalog) {
    if (left.catalog !== right.catalog) return 0;
    if (left.movement && right.movement) {
      const sameWork = !left.catalog.startsWith("op ") ||
        [...left.work].filter((word) => right.work.has(word)).length >= 2;
      return sameWork && left.movement === right.movement ? 2 : 0;
    }
  }
  if (left.numbers && right.numbers && left.numbers !== right.numbers) return 0;
  const shared = [...left.words].filter((word) => right.words.has(word)).length;
  return shared >= 3 &&
    shared / Math.min(left.words.size, right.words.size) >= 0.8 &&
    shared / Math.max(left.words.size, right.words.size) >= 0.55 ? 1 : 0;
}

function uniqueBest(scores) {
  let best = 0;
  let index = -1;
  for (const [candidate, score] of scores.entries()) {
    if (score > best) {
      best = score;
      index = candidate;
    } else if (score === best) {
      index = -1;
    }
  }
  return index;
}

// 1: lengths agree, 0: unknown or close, -1: too different to be the same recording.
function durationScore(source, target) {
  if (!(source > 0 && target > 0)) return 0;
  const difference = Math.abs(source - target);
  if (difference > Math.max(15_000, target * 0.15)) return -1;
  return difference <= Math.max(3_000, target * 0.035) ? 1 : 0;
}

function findGapMatches(candidates) {
  // Find the longest ordered alignment; keep only pairs present in every
  // optimal alignment. A skip on either side can leave a gap.
  function longest(excluded) {
    const best = [];
    for (const [index, [target, source]] of candidates.entries()) {
      if (index === excluded) { best.push(0); continue; }
      let length = 1;
      for (let previous = 0; previous < index; previous++) {
        const [earlierTarget, earlierSource] = candidates[previous];
        if (earlierTarget < target && earlierSource < source) length = Math.max(length, best[previous] + 1);
      }
      best.push(length);
    }
    return Math.max(0, ...best);
  }
  const length = longest(-1);
  return candidates.filter((_, index) => longest(index) < length);
}

function conflictsWithOrder(entry, track) {
  const opus = (title) => /\bop\.?\s*(\d+[a-z]?)/i.exec(title)?.[1]?.toLowerCase();
  const sourceOpus = opus(entry.title);
  const targetOpus = opus(track.title);
  const source = titleShape(entry.title);
  const target = titleShape(track.title);
  return Boolean(
    (sourceOpus && targetOpus && sourceOpus !== targetOpus) ||
    (source.catalog && target.catalog && source.catalog !== target.catalog &&
      !source.catalog.startsWith("op ") && !target.catalog.startsWith("op ")) ||
    source.versions !== target.versions,
  );
}

// Pairs an album's tracks (`reference`: disc, number, title and durationMs)
// with playlist entries (title, durationMs and an id when available). A track
// is filled only when one entry's title is clearly its best match, so
// ambiguous, missing or retitled tracks stay unfilled and Aurral searches for
// them separately. Position and length alone never fill a track: the album
// download names and tags each file with the release's title, which would
// hide a different song in the right place.
export function matchAlbumPlaylist(entries, reference) {
  const ordered = [...reference].sort((a, b) => a.disc - b.disc || a.number - b.number);
  const titles = ordered.map(({ title }) => titleShape(title));
  const titleScores = entries.map(({ title, id }) => {
    if (!id) return titles.map(() => 0);
    const shape = titleShape(title);
    return titles.map((candidate) => titleScore(shape, candidate));
  });
  const scores = titleScores.map((row, source) => row.map((score, target) => {
    const duration = durationScore(entries[source].durationMs, ordered[target].durationMs);
    return score > 0 && duration >= 0 ? score * 2 + duration : 0;
  }));
  const matches = new Map();
  const used = new Set();
  const preferred = scores.map(uniqueBest);
  const byTarget = ordered.map((_, target) => scores.map((row) => row[target]));
  for (const [target, column] of byTarget.entries()) {
    const source = uniqueBest(column);
    if (source >= 0 && preferred[source] === target) {
      matches.set(target, source);
      used.add(source);
    }
  }

  // Repeated titles: strong neighbors on both sides can place them.
  const contextual = new Set();
  const anchors = [...matches].sort(([a], [b]) => a - b);
  for (let index = 1; index < anchors.length; index++) {
    const [before, start] = anchors[index - 1];
    const [after, end] = anchors[index];
    if (scores[start][before] < 4 || scores[end][after] < 4 ||
        end <= start || after - before > 12 || end - start > 12 ||
        anchors.some(([target, source]) => (target < before && source > start) ||
          (target > after && source < end))) continue;
    const candidates = [];
    for (let target = before + 1; target < after; target++) {
      for (let source = start + 1; source < end; source++) {
        const score = scores[source][target];
        if (!used.has(source) && score >= 4 &&
            score === Math.max(...scores[source]) && score === Math.max(...byTarget[target])) {
          candidates.push([target, source]);
        }
      }
    }
    for (const [target, source] of findGapMatches(candidates)) {
      contextual.add(target);
      matches.set(target, source);
      used.add(source);
    }
  }

  return {
    tracks: ordered.flatMap((track, target) => {
      if (!matches.has(target)) return [];
      const source = matches.get(target);
      return [{
        ...track, entry: entries[source],
        reason: contextual.has(target) ? "neighboring tracks"
          : durationScore(entries[source].durationMs, track.durationMs) === 1 ? "title and duration" : "title",
      }];
    }),
    skipped: ordered.length - matches.size,
  };
}

// --- Track source ---------------------------------------------------------

function trackRelevance(result, track) {
  if (!track?.title) return 0;
  const score = titleScore(titleShape(result.title), titleShape(track.title));
  const duration = durationScore(result.durationMs, track.durationMs);
  return score > 0 && duration >= 0 ? score * 2 + duration : 0;
}

// The video on a saved album at the track's own position, when the album is
// the track's album and nothing contradicts it.
function positionMatch(album, track) {
  if (!track?.trackNumber || Number(track.discNumber ?? 1) !== 1 || !track.album ||
      titleScore(titleShape(album.title), titleShape(track.album)) < 3) return null;
  const entry = album.tracks[track.trackNumber - 1];
  return entry?.id && durationScore(entry.durationMs, track.durationMs) === 1 &&
    !conflictsWithOrder(entry, track) ? entry : null;
}

async function search({ settings, dataFolder, track, upgrade }) {
  // YouTube audio is lossy AAC, so it is never offered as a quality upgrade.
  if (upgrade) return [];
  const { videos, albums } = savedLinks(settings.links);
  if (!videos.length && !albums.length) return [];
  const found = await lookupLinks(dataFolder, [...videos, ...albums], { saved: savedIds(settings) });
  const results = new Map();
  const add = (result, score) => {
    if (!results.has(result.id) || results.get(result.id).score < score) results.set(result.id, { result, score });
  };
  // A saved video is offered for every track; Aurral's matcher decides.
  for (const { video } of found) {
    if (video) add(video, trackRelevance(video, track) + 1);
  }
  // An album's videos are offered only for tracks they could be.
  for (const { album } of found) {
    if (!album) continue;
    const position = positionMatch(album, track);
    for (const entry of album.tracks) {
      if (!entry.id) continue;
      const score = trackRelevance(entry, track) + (entry === position ? 6 : 0);
      if (score > 0) {
        add({ id: entry.id, title: entry.title, artist: entry.artist, album: album.title,
          durationMs: entry.durationMs, format: "m4a", bitrate: null, music: entry.music }, score);
      }
    }
  }
  const offered = [...results.values()]
    .sort((left, right) => right.score - left.score)
    .slice(0, maxResults)
    .map(({ result: { id, title, artist, album, durationMs, format, bitrate, music } }) => ({
      id, title, artist, album, durationMs, format, bitrate, data: { id, music },
    }));
  // Only searches with a likely match are logged, so automatic searches for
  // every wanted track don't flood the log.
  const [best] = [...results.values()].sort((left, right) => right.score - left.score);
  if (best && best.score > 1) {
    console.info(`Track search for ${track?.artist ?? "?"} – ${track?.title ?? "?"}: offered ${offered.length}, ` +
      `best ${best.result.artist} – ${best.result.title} (${best.result.id}).`);
  }
  return offered;
}

function fileTitle(value) {
  return String(value ?? "").trim().replace(/[^\p{L}\p{N} ._()&'-]+/gu, "_")
    .replace(/^[. ]+|[. ]+$/g, "").slice(0, 120) || "YouTube audio";
}

async function downloadVideo(id, music, directory, name, timeout = downloadTimeout) {
  if (typeof id !== "string" || !videoId.test(id)) throw new Error("This result has no YouTube video.");
  const host = music ? "music.youtube.com" : "www.youtube.com";
  await ytdlp({ kind: "video", url: `https://${host}/watch?v=${id}` }, [
    "--no-progress", "--match-filters", "live_status = not_live",
    "--match-filters", "live_status = was_live",
    "-f", "bestaudio[ext=m4a]/bestaudio", "-x", "--audio-format", "m4a",
    "-o", join(directory, `${name}.%(ext)s`),
  ], timeout);
  const file = `${name}.m4a`;
  if (!(await stat(join(directory, file)).catch(() => null))?.size) {
    throw new Error("No audio was downloaded. Choose an available, recorded YouTube video.");
  }
  return file;
}

async function download({ result, directory }) {
  console.info(`Downloading ${result?.artist} – ${result?.title} (${result?.data?.id}).`);
  const file = await downloadVideo(result?.data?.id, result?.data?.music, directory,
    fileTitle(`${result.artist} - ${result.title}`));
  console.info(`Downloaded ${file}; Aurral checks and files it next.`);
  return { path: file };
}

// --- Album source ---------------------------------------------------------
// Aurral asks album sources for a release when several of its tracks are
// missing. A saved album is offered only when every track on the release has
// a matching video, because Aurral accepts an album only as the whole
// release. The listing names each file "Artist/Album/[CDn/]NN - Title.m4a";
// Aurral keeps the files for the tracks it is missing, and only those are
// downloaded and tagged, in the background while Aurral polls `status`.

const albumAge = 2 * 24 * hour;
const albumTrackTimeout = 5 * 60_000;
const maxTrackFailures = 3;

function releaseReference(album) {
  return (Array.isArray(album?.tracks) ? album.tracks : []).flatMap((track) =>
    Number.isInteger(track?.trackNumber) && track.trackNumber > 0 && String(track.title ?? "").trim()
      ? [{ title: String(track.title), number: track.trackNumber,
        disc: Number.isInteger(track.discNumber) && track.discNumber > 0 ? track.discNumber : 1,
        durationMs: track.durationMs ?? null }]
      : []);
}

// YouTube credits the requested artist when its name contains the artist's as
// whole words ("Queen & David Bowie" for "Queen", but not "Queensryche"), or
// is the same without spaces, as VEVO channels write it ("PinkFloydVEVO").
// Never the other way round: "The Queen Tribute Band" isn't credited by "Queen".
function credits(youtube, requested) {
  const credit = comparable(youtube);
  const artist = comparable(requested);
  return Boolean(credit && artist && (` ${credit} `.includes(` ${artist} `) ||
    credit.replaceAll(" ", "") === artist.replaceAll(" ", "")));
}

const otherPerformance = /\b(?:tribute|cover(?:s|ed)?|karaoke|made famous|in the style of|originally performed|sing ?along|backing tracks?|lullaby|8[ -]?bit|reimagined)\b/i;

// Matching titles and lengths don't show who plays them: a tribute band's
// playlist can match a release track for track. YouTube has to credit the
// requested artist, on the album or on most of its matched videos, and
// nothing may mark it as another performance unless the request does too.
function sameRelease(saved, album, tracks) {
  const requested = `${album.artist} ${album.title}`;
  const marked = [saved.title, saved.artist,
    ...tracks.flatMap(({ entry }) => [entry.rawTitle ?? entry.title, entry.artist])]
    .some((text) => otherPerformance.test(text ?? "") && !otherPerformance.test(requested));
  if (marked) return false;
  if (credits(saved.artist, album.artist)) return true;
  const credited = tracks.filter(({ entry }) => credits(entry.artist, album.artist)).length;
  return credited >= tracks.length * 0.8;
}

// Aurral accepts an album's file for a track only when its length is within
// two seconds of the track's. YouTube reports whole seconds, so the plugin
// allows a little less, and offers an album only when every track fits;
// otherwise Aurral would download it and then refuse every file. YouTube
// Music's copies often run about two seconds short.
const albumDurationGap = 1_500;

const outsideAlbumWindow = ({ entry, durationMs }) =>
  entry.durationMs > 0 && durationMs > 0 && Math.abs(entry.durationMs - durationMs) > albumDurationGap;

// The whole release, track for track, from the requested artist, or nothing.
function planAlbum(saved, album) {
  const reference = releaseReference(album);
  if (!reference.length || reference.length !== album.tracks.length) return null;
  const { tracks, skipped } = matchAlbumPlaylist(saved.tracks, reference);
  if (skipped || tracks.length !== reference.length) return null;
  if (!sameRelease(saved, album, tracks)) return null;
  const off = tracks.filter(outsideAlbumWindow);
  if (off.length) {
    console.info(`${saved.artist} – ${saved.title} matches every track of ${album.title}, but ${off.length} ` +
      `${off.length === 1 ? "is" : "are"} more than ${albumDurationGap / 1000}s from the release's length, so the ` +
      "album isn't offered. Its videos are still offered track by track.");
    return null;
  }
  const artist = String(album.artist || saved.artist);
  const title = String(album.title || saved.title);
  const discs = new Set(tracks.map(({ disc }) => disc)).size > 1;
  const folder = `${fileTitle(artist)}/${fileTitle(title)}`;
  return tracks.map((track) => ({
    path: `${folder}/${discs ? `CD${track.disc}/` : ""}${String(track.number).padStart(2, "0")} - ${fileTitle(track.title)}.m4a`,
    video: track.entry.id, music: track.entry.music, durationMs: track.entry.durationMs ?? track.durationMs,
    title: track.title, artist, album: title, number: track.number, disc: track.disc,
    total: tracks.filter(({ disc }) => disc === track.disc).length, discs: discs ? Math.max(...tracks.map(({ disc }) => disc)) : 1,
  }));
}

async function searchAlbum({ settings, dataFolder, album, upgrade }) {
  if (upgrade) return [];
  const { albums } = savedLinks(settings.links);
  if (!albums.length || !releaseReference(album).length) return [];
  const found = await lookupLinks(dataFolder, albums, { saved: savedIds(settings) });
  return found.flatMap((link) => {
    const plan = link.album && planAlbum(link.album, album);
    return plan ? [{
      id: link.id, title: String(album.title || link.album.title), artist: String(album.artist || link.album.artist),
      trackCount: plan.length, format: "m4a", data: { kind: link.kind, id: link.id, url: link.url },
    }] : [];
  });
}

const albumFolder = (dataFolder, id) => join(dataFolder, "albums", id);
const albumState = (dataFolder, id) => join(albumFolder(dataFolder, id), "state.json");
const pendingId = /^[0-9a-f-]{36}$/;

async function readAlbum(dataFolder, id) {
  if (!pendingId.test(String(id))) throw new Error("Unknown album download.");
  try {
    return JSON.parse(await readFile(albumState(dataFolder, id), "utf8"));
  } catch {
    throw new Error("This album download is no longer available.");
  }
}

async function saveAlbum(dataFolder, state) {
  const file = albumState(dataFolder, state.id);
  const temporary = `${file}.${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(state));
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function pruneAlbums(dataFolder) {
  const entries = await readdir(join(dataFolder, "albums"), { withFileTypes: true }).catch(() => []);
  const cutoff = Date.now() - albumAge;
  for (const entry of entries) {
    if (!entry.isDirectory() || !pendingId.test(entry.name) || workers.has(entry.name)) continue;
    const folder = albumFolder(dataFolder, entry.name);
    if ((await stat(folder).catch(() => null))?.mtimeMs < cutoff) {
      await rm(folder, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function downloadAlbum({ settings, dataFolder, result, album }) {
  const data = result?.data ?? {};
  let link;
  try {
    link = parseAlbumLink(data.url);
  } catch {
    throw new Error("This result has no YouTube album.");
  }
  const [found] = await lookupLinks(dataFolder, [link]);
  if (!found.album) throw new Error(found.error || "YouTube didn't return this album.");
  const plan = planAlbum(found.album, album);
  if (!plan) throw new Error("The saved album no longer matches every track of this release.");
  await pruneAlbums(dataFolder);
  const id = randomUUID();
  await mkdir(join(albumFolder(dataFolder, id), "files"), { recursive: true });
  await saveAlbum(dataFolder, {
    id, link, created: Date.now(), kept: null,
    files: plan.map((file) => ({ ...file, state: "planned", failures: 0 })),
  });
  console.info(`Album download ${id}: ${plan.length} tracks of ${plan[0].album} listed.`);
  return { pending: id };
}

async function listFiles({ dataFolder, id }) {
  const state = await readAlbum(dataFolder, id);
  // The size is an estimate from the length at about 130 kbit/s.
  return state.files.map(({ path, durationMs }) => ({
    path, size: Math.round(((durationMs || 240_000) / 1000) * 16_250),
  }));
}

const workers = new Map();

function startWorker(dataFolder, id) {
  if (!workers.has(id)) {
    workers.set(id, runAlbum(dataFolder, id)
      .catch((error) => console.warn(`Album download ${id}: ${error.message}`))
      .finally(() => workers.delete(id)));
  }
  return workers.get(id);
}

async function keepFiles({ dataFolder, id, paths }) {
  const state = await readAlbum(dataFolder, id);
  const keep = new Set(Array.isArray(paths) ? paths : []);
  state.kept = state.files.filter(({ path }) => keep.has(path)).map(({ path }) => path);
  await saveAlbum(dataFolder, state);
  console.info(`Album download ${id}: downloading ${state.kept.length} of ${state.files.length} tracks.`);
  startWorker(dataFolder, id);
}

async function tagTrack(source, target, file) {
  const tags = {
    title: file.title, artist: file.artist, album_artist: file.artist, album: file.album,
    track: `${file.number}/${file.total}`, disc: `${file.disc}/${file.discs}`,
  };
  await exec("ffmpeg", [
    "-nostdin", "-y", "-v", "error", "-i", source, "-map", "0:a:0", "-map_metadata", "-1", "-c:a", "copy",
    ...Object.entries(tags).flatMap(([key, value]) => ["-metadata", `${key}=${value}`]), target,
  ], { timeout: 60_000 });
}

// Downloads the kept files one at a time. The state file records each
// track, so a restarted plugin picks up where it stopped when Aurral next
// asks for the status.
async function runAlbum(dataFolder, id) {
  for (;;) {
    const state = await readAlbum(dataFolder, id);
    const kept = new Set(state.kept ?? state.files.map(({ path }) => path));
    const file = state.files.find((entry) => kept.has(entry.path) && entry.state === "planned");
    if (!file) return;
    const staging = join(albumFolder(dataFolder, id), `track-${randomUUID()}`);
    let outcome;
    try {
      await mkdir(staging, { recursive: true });
      const audio = await downloadVideo(file.video, file.music, staging, "audio", albumTrackTimeout);
      const target = join(albumFolder(dataFolder, id), "files", file.path);
      await mkdir(join(target, ".."), { recursive: true });
      await tagTrack(join(staging, audio), target, file);
      outcome = { state: "done" };
    } catch (error) {
      const failures = file.failures + 1;
      console.warn(`Album download ${id}, ${file.path}: ${error.message}`);
      outcome = { failures, state: failures >= maxTrackFailures ? "failed" : "planned", error: error.message };
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
    // Discarded while downloading: stop.
    const current = await readAlbum(dataFolder, id).catch(() => null);
    if (!current) return;
    Object.assign(current.files.find((entry) => entry.path === file.path), outcome);
    await saveAlbum(dataFolder, current);
    if (outcome.state === "done") {
      const wanted = new Set(current.kept ?? current.files.map(({ path }) => path));
      const finished = current.files.filter(({ path, state: progress }) => wanted.has(path) && progress === "done");
      console.info(`Album download ${id}: ${finished.length} of ${wanted.size} tracks ready (${file.path}).`);
    }
  }
}

async function albumStatus({ dataFolder, id, directory }) {
  const state = await readAlbum(dataFolder, id);
  const kept = new Set(state.kept ?? state.files.map(({ path }) => path));
  const files = state.files.filter(({ path }) => kept.has(path));
  if (files.some(({ state: progress }) => progress === "planned")) {
    startWorker(dataFolder, id);
    return { done: false };
  }
  // Tracks that failed every retry are left out. Aurral imports what arrived
  // and searches for the rest on their own, so they aren't lost.
  const done = files.filter(({ state: progress }) => progress === "done");
  if (!done.length) {
    throw new Error(`No track could be downloaded. ${files.find(({ error }) => error)?.error ?? ""}`.trim());
  }
  for (const file of done) {
    const target = join(directory, file.path);
    await mkdir(join(target, ".."), { recursive: true });
    await copyFile(join(albumFolder(dataFolder, id), "files", file.path), target);
  }
  console.info(`Album download ${id}: handed ${done.length} of ${files.length} tracks to Aurral.`);
  return { done: true };
}

async function discard({ dataFolder, id }) {
  if (!pendingId.test(String(id))) return;
  await rm(albumFolder(dataFolder, id), { recursive: true, force: true });
}

async function test({ settings, dataFolder }) {
  const options = { timeout: 10_000, maxBuffer: 512 * 1024 };
  const [version, ffmpeg, help] = await Promise.all([
    exec("yt-dlp", ["--ignore-config", "--version"], options).catch(() => {
      throw new Error("Install or update yt-dlp on the Aurral server.");
    }),
    exec("ffmpeg", ["-version"], options).catch(() => {
      throw new Error("Install FFmpeg on the Aurral server.");
    }),
    exec("yt-dlp", ["--ignore-config", "--help"], options).catch(() => ({ stdout: "" })),
  ]);
  if (!help.stdout.includes("--js-runtimes")) {
    throw new Error("Update yt-dlp to a version that supports --js-runtimes.");
  }

  const { videos, albums, invalid, extra } = savedLinks(settings.links);
  if (invalid.length) {
    throw new Error(`Not a YouTube video, album or playlist link: ${invalid.slice(0, 3).join(" ").slice(0, 300)}`);
  }
  if (extra) throw new Error(`Save up to ${maxLinks} links at a time. Remove ${extra}.`);
  const tools = `yt-dlp ${version.stdout.trim()} and ${ffmpeg.stdout.split("\n")[0]}.`;
  if (!videos.length && !albums.length) {
    return { message: `${tools} Save a YouTube link, then open Manual Search on a missing track and choose YouTube Link Import.` };
  }
  const found = await lookupLinks(dataFolder, [...videos, ...albums], { refresh: true, saved: savedIds(settings) });
  const failed = found.filter(({ error }) => error);
  if (failed.length) {
    throw new Error(`${failed.length} of ${found.length} links can't be used. ${failed[0].id}: ${failed[0].error}`.slice(0, 450));
  }
  const ready = found.map(({ video, album }) => video
    ? `${video.artist} – ${video.title}`
    : `${album.artist} – ${album.title} (${album.tracks.filter(({ id }) => id).length} of ${album.count} videos)`);
  return { message: `${ready.length} ready for Manual Search: ${ready.join("; ")}`.slice(0, 500) };
}

export default {
  test,
  downloadSource: {
    search, download, searchAlbum, downloadAlbum, listFiles, keepFiles, status: albumStatus, discard,
  },
};
