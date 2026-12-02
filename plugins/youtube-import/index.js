import { execFile } from "node:child_process";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

const maxLinks = 25;
const hour = 60 * 60_000;
const metadataAge = 7 * 24 * hour;
const failureAge = hour;
const metadataTimeout = 25_000;
const downloadTimeout = 25 * 60_000;
const videoId = /^[A-Za-z0-9_-]{11}$/;

export function parseVideo(value) {
  const input = URL.parse(String(value ?? "").trim());
  if (input && ["https:", "http:"].includes(input.protocol) &&
      !input.username && !input.password && !input.port) {
    const { hostname, pathname, searchParams } = input;
    let id;
    if (hostname === "youtu.be") id = /^\/([\w-]+)\/?$/.exec(pathname)?.[1];
    if (["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"].includes(hostname)) {
      id = pathname === "/watch" ? searchParams.get("v") :
        /^\/(?:shorts|embed|live)\/([\w-]+)\/?$/.exec(pathname)?.[1];
    }
    if (id && videoId.test(id)) {
      const host = hostname === "music.youtube.com" ? hostname : "www.youtube.com";
      return { id, url: `https://${host}/watch?v=${id}` };
    }
  }
  throw new Error("Enter a link to one YouTube or YouTube Music video.");
}

// The setting holds any number of links separated by spaces, commas or new
// lines. Invalid entries are reported by Test and skipped by searches, so one
// typo doesn't fail every automatic search.
export function savedLinks(value) {
  const videos = new Map();
  const invalid = [];
  for (const entry of String(value ?? "").split(/[\s,]+/).filter(Boolean)) {
    try {
      const video = parseVideo(entry);
      if (!videos.has(video.id)) videos.set(video.id, video);
    } catch {
      invalid.push(entry);
    }
  }
  return { videos: [...videos.values()].slice(0, maxLinks), invalid, extra: Math.max(0, videos.size - maxLinks) };
}

async function ytdlp(video, args, timeout) {
  try {
    return await exec("yt-dlp", [
      "--ignore-config", "--no-playlist", "--js-runtimes", `node:${process.execPath}`,
      ...args, "--", video.url,
    ], { timeout, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("Install yt-dlp on the Aurral server.");
    if (error.killed) throw new Error("YouTube took too long to respond.");
    const diagnostic = String(error.stderr || "").trim().split("\n").slice(-4).join("\n").slice(-1000);
    if (diagnostic) console.warn(diagnostic);
    if (/no such option.*--js-runtimes|unrecognized arguments.*--js-runtimes/i.test(diagnostic)) {
      throw new Error("Update yt-dlp to a version that supports --js-runtimes.");
    }
    if (/sign in|not a bot/i.test(diagnostic)) throw new Error("YouTube requires sign-in for this video.");
    if (/video (?:is )?unavailable|private video|has been removed|no longer available/i.test(diagnostic)) throw new Error("This video is unavailable.");
    throw new Error("yt-dlp could not read or download this video. Check yt-dlp and FFmpeg on the Aurral server.");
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

async function fetchVideo(video) {
  const { stdout } = await ytdlp(video, [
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

// Automatic searches call the plugin for every wanted track, so video details
// are kept in the data folder. Failures are kept for an hour so a dead link
// doesn't slow every search.
export async function lookupVideos(dataFolder, videos, { refresh = false } = {}) {
  const cache = await readCache(dataFolder);
  const now = Date.now();
  let changed = Object.keys(cache).some((id) => !videos.some((video) => video.id === id));
  const entries = await Promise.all(videos.map(async (video) => {
    const cached = cache[video.id];
    const age = now - Number(cached?.checkedAt || 0);
    if (!refresh && (cached?.info || cached?.error) && age < (cached.error ? failureAge : metadataAge)) {
      return [video.id, cached];
    }
    changed = true;
    if (!inflight.has(video.id)) {
      inflight.set(video.id, fetchVideo(video)
        .then((info) => ({ checkedAt: Date.now(), info }))
        .catch((error) => ({ checkedAt: Date.now(), error: error.message }))
        .finally(() => inflight.delete(video.id)));
    }
    return [video.id, await inflight.get(video.id)];
  }));
  const updated = Object.fromEntries(entries);
  if (changed) {
    await writeCache(dataFolder, updated).catch((error) => {
      console.warn(`Could not save YouTube video details: ${error.message}`);
    });
  }
  return videos.map(({ id }) => {
    const { info, error } = updated[id];
    return info ? { id, video: describeVideo({ ...info, id }) } : { id, error };
  });
}

function relevance(result, track) {
  const want = comparable(track?.title);
  const have = comparable(result.title);
  if (!want || !have) return 0;
  if (want === have) return 2;
  return have.includes(want) || want.includes(have) ? 1 : 0;
}

async function search({ settings, dataFolder, track, upgrade }) {
  // YouTube audio is lossy AAC, so it is never offered as a quality upgrade.
  if (upgrade) return [];
  const { videos } = savedLinks(settings.links);
  if (!videos.length) return [];
  const found = await lookupVideos(dataFolder, videos);
  return found.flatMap(({ video }) => video ? [video] : [])
    .sort((left, right) => relevance(right, track) - relevance(left, track))
    .map(({ id, title, artist, album, durationMs, format, bitrate, music }) => ({
      id, title, artist, album, durationMs, format, bitrate, data: { id, music },
    }));
}

function fileTitle(value) {
  return String(value ?? "").trim().replace(/[^\p{L}\p{N} ._()&'-]+/gu, "_")
    .replace(/^[. ]+|[. ]+$/g, "").slice(0, 120) || "YouTube audio";
}

async function download({ result, directory }) {
  const id = result?.data?.id;
  if (typeof id !== "string" || !videoId.test(id)) throw new Error("This result has no YouTube video.");
  const host = result.data.music ? "music.youtube.com" : "www.youtube.com";
  const video = { id, url: `https://${host}/watch?v=${id}` };
  const name = fileTitle(`${result.artist} - ${result.title}`);
  await ytdlp(video, [
    "--no-progress", "--match-filters", "live_status = not_live",
    "--match-filters", "live_status = was_live",
    "-f", "bestaudio[ext=m4a]/bestaudio", "-x", "--audio-format", "m4a",
    "-o", join(directory, `${name}.%(ext)s`),
  ], downloadTimeout);
  const file = `${name}.m4a`;
  if (!(await stat(join(directory, file)).catch(() => null))?.size) {
    throw new Error("No audio was downloaded. Choose an available, recorded YouTube video.");
  }
  return { path: file };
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

  const { videos, invalid, extra } = savedLinks(settings.links);
  if (invalid.length) {
    throw new Error(`Not a single-video YouTube link: ${invalid.slice(0, 3).join(" ").slice(0, 300)}`);
  }
  if (extra) throw new Error(`Save up to ${maxLinks} links at a time. Remove ${extra}.`);
  const tools = `yt-dlp ${version.stdout.trim()} and ${ffmpeg.stdout.split("\n")[0]}.`;
  if (!videos.length) {
    return { message: `${tools} Save a YouTube link, then open Manual Search on a missing track and choose YouTube Import.` };
  }
  const found = await lookupVideos(dataFolder, videos, { refresh: true });
  const failed = found.filter(({ error }) => error);
  const ready = found.filter(({ video }) => video)
    .map(({ video }) => `${video.artist} – ${video.title}`);
  if (failed.length) {
    throw new Error(`${failed.length} of ${found.length} links can't be used. ${failed[0].id}: ${failed[0].error}`.slice(0, 450));
  }
  return { message: `${ready.length} ready for Manual Search: ${ready.join("; ")}`.slice(0, 500) };
}

export default {
  test,
  downloadSource: { search, download },
};
