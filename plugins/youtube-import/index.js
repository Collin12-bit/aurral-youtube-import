import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
let downloading = false;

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
    if (id && /^[A-Za-z0-9_-]{11}$/.test(id)) {
      const host = hostname === "music.youtube.com" ? hostname : "www.youtube.com";
      return { id, url: `https://${host}/watch?v=${id}` };
    }
  }
  throw new Error("Enter a link to one YouTube or YouTube Music video.");
}

async function downloadCommand(video, args, timeout) {
  try {
    return await exec("yt-dlp", [
      "--ignore-config", "--no-playlist", "--js-runtimes", `node:${process.execPath}`,
      ...args, "--", video.url,
    ], { timeout, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024 });
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("Install yt-dlp on the Aurral server.");
    if (error.killed) throw new Error("YouTube took too long to respond.");
    const diagnostic = String(error.stderr || "").trim().split("\n").slice(-4).join("\n").slice(-1000);
    if (diagnostic) console.warn(diagnostic);
    if (/no such option.*--js-runtimes|unrecognized arguments.*--js-runtimes/i.test(diagnostic)) {
      throw new Error("Update yt-dlp to a version that supports --js-runtimes.");
    }
    if (/sign in|not a bot/i.test(diagnostic)) throw new Error("YouTube requires sign-in for this video.");
    throw new Error("yt-dlp could not read or download this video. Check yt-dlp and FFmpeg on the Aurral server.");
  }
}

function fileTitle(value) {
  return value.trim().replace(/[^\p{L}\p{N} ._()&'-]+/gu, "_")
    .replace(/^[. ]+|[. ]+$/g, "").slice(0, 60) || "YouTube audio";
}

async function readReceipt(file) {
  return readFile(file, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
}

async function aurralRequest(api, route, body, { timeout = body ? 250_000 : 10_000, allowNotFound = false } = {}) {
  const signal = AbortSignal.timeout(timeout);
  let response;
  let result;
  try {
    response = await fetch(api.url + route, {
      method: body ? "POST" : "GET",
      headers: { "X-Api-Key": api.key, ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
      redirect: "error",
      signal,
    });
    const raw = await response.text();
    try {
      result = JSON.parse(raw);
    } catch {
      result = null;
    }
  } catch (error) {
    console.warn(`Aurral request failed: ${error.message}`);
    const next = body ? " Check the track before retrying." : "";
    throw new Error(signal.aborted || error.name === "TimeoutError" || error.name === "AbortError"
      ? `Aurral did not respond in time.${next}`
      : `Could not reach Aurral.${next}`);
  }
  if (allowNotFound && response.status === 404 && result?.error === "Track not found") return null;
  if (!response.ok) {
    if (response.status >= 500 && result?.message) console.warn(result.message);
    throw new Error(result?.error || result?.message || `Aurral answered HTTP ${response.status}.`);
  }
  if (result === null) throw new Error("Aurral returned an unreadable response.");
  return result;
}

async function findAudio(directory, video) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const entry = entries.find((item) => item.isFile() &&
    item.name.startsWith(`[${video.id}] `) && item.name.endsWith(".m4a"));
  return entry && join(directory, entry.name);
}

async function stageAudio(video, dataFolder, directory) {
  await mkdir(directory, { recursive: true });
  const existing = await findAudio(directory, video);
  if (existing) {
    const now = new Date();
    await utimes(existing, now, now);
    await utimes(directory, now, now);
    return existing;
  }

  const manualCopy = directory !== join(dataFolder, "downloads") &&
    await findAudio(join(dataFolder, "downloads"), video);
  const staging = await mkdtemp(join(dataFolder, "youtube-"));
  try {
    const audio = join(staging, "track.m4a");
    if (manualCopy) {
      const file = join(directory, basename(manualCopy));
      await copyFile(manualCopy, audio);
      await rename(audio, file);
      return file;
    }
    const { stdout } = await downloadCommand(video, [
      "--no-progress", "--match-filters", "live_status = not_live",
      "--match-filters", "live_status = was_live",
      "--print", "after_move:%(title)s", "-f", "bestaudio[ext=m4a]/bestaudio",
      "-x", "--audio-format", "m4a", "-o", join(staging, "track.%(ext)s"),
    ], 5 * 60_000);
    if (!(await stat(audio).catch(() => null))?.size) {
      throw new Error("No audio was downloaded. Choose an available, recorded YouTube video.");
    }
    const file = join(directory, `[${video.id}] ${fileTitle(stdout)}.m4a`);
    await rename(audio, file);
    return file;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(console.error);
  }
}

const sameName = (left, right) =>
  Boolean(left && right && left.trim().toLowerCase() === right.trim().toLowerCase());

function isJobAlbum(job, album) {
  if (job.albumMbid && [album.mbid, album.releaseGroupMbid].includes(job.albumMbid)) return true;
  return sameName(job.albumName, album.title) && sameName(job.artistName, album.artist);
}

const hour = 60 * 60_000;
const maxFailures = 3;
const manualFile = /^\[[A-Za-z0-9_-]{11}\] .+\.m4a$/u;
function requestKey(settings) {
  const jobId = String(settings.jobId ?? "").trim();
  const url = String(settings.url ?? "").trim();
  try {
    return JSON.stringify([jobId, parseVideo(url).id]);
  } catch {
    return JSON.stringify([jobId, url]);
  }
}

async function readCompletions(dataFolder, status) {
  if (status?.completed) return status.completed;
  const [download, importJob] = await Promise.all([
    readReceipt(join(dataFolder, "last-download")),
    readReceipt(join(dataFolder, "last-import")),
  ]);
  return { download, importJob };
}

async function removeLegacyReceipts(dataFolder) {
  await Promise.all(["last-download", "last-import"].map((name) =>
    rm(join(dataFolder, name), { force: true }).catch((error) => {
      console.warn(`Could not remove legacy YouTube Import receipt ${name}: ${error.message}`);
    })));
}

async function saveStatus(file, value) {
  const temporary = `${file}.${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(value));
    await rename(temporary, file);
    await removeLegacyReceipts(dirname(file));
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readStatus(file) {
  try {
    const raw = await readReceipt(file);
    if (!raw) return null;
    const status = JSON.parse(raw);
    if (typeof status?.key !== "string" || typeof status.message !== "string" ||
        !Number.isInteger(status.failures) || status.failures < 0 ||
        (status.failures > 0 && !Number.isFinite(status.retryAt)) ||
        (status.completed !== undefined &&
          (typeof status.completed?.download !== "string" || typeof status.completed?.importJob !== "string"))) {
      throw new Error("Invalid status record");
    }
    const [jobId, url] = JSON.parse(status.key);
    return { ...status, key: requestKey({ jobId, url }) };
  } catch (error) {
    console.warn(`Ignoring unreadable YouTube Import status: ${error.message}`);
    return null;
  }
}

async function prune(directory, age, matches) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code !== "ENOENT") console.warn(`Could not scan YouTube staging: ${error.message}`);
    return [];
  });
  const cutoff = Date.now() - age;
  for (const entry of entries) {
    if (!matches(entry)) continue;
    const file = join(directory, entry.name);
    try {
      if ((await stat(file)).mtimeMs < cutoff) {
        await rm(file, { recursive: entry.isDirectory(), force: true });
      }
    } catch (error) {
      if (error.code !== "ENOENT") console.warn(`Could not clean YouTube staging: ${error.message}`);
    }
  }
}

async function findJob(api, jobId) {
  if (!api) throw new Error("Enable Aurral API access to import into a missing track.");
  const failed = await aurralRequest(api, "/playlists/jobs?status=failed");
  const job = failed.find((entry) => entry.id === jobId);
  if (job && !job.upgradeForJobId && job.monitored !== false) return job;

  const files = await aurralRequest(api, `/playlists/jobs/${encodeURIComponent(jobId)}/files`, undefined, {
    allowNotFound: true,
  });
  if (files === null) {
    throw new Error("That job ID doesn't exist. Copy it again from the track's ⓘ details in Wanted → Missing.");
  }
  if (Array.isArray(files.paths) && files.paths.length) return { id: jobId, status: "done" };
  if (job?.upgradeForJobId) {
    throw new Error("That job is a quality upgrade. Use the ID of a missing track instead.");
  }
  if (job?.monitored === false) {
    throw new Error("That track is unmonitored. Enable monitoring in Aurral before trying again.");
  }
  throw new Error("That track isn't in Wanted → Missing right now. Check its status in Aurral and try again later.");
}

async function runDownload({ settings, dataFolder, api, album }, scheduled, completed) {
  const video = parseVideo(settings.url);
  const jobId = String(settings.jobId ?? "").trim();
  const key = jobId ? JSON.stringify([jobId, video.id]) : video.id;
  const directory = jobId
    ? join(dataFolder, "imports", createHash("sha256").update(key).digest("hex"))
    : join(dataFolder, "downloads");
  const completeImport = async () => {
    await rm(directory, { recursive: true, force: true }).catch((error) => {
      console.warn(`Could not remove completed import staging: ${error.message}`);
    });
  };
  if ((scheduled || jobId) && completed[jobId ? "importJob" : "download"] === key) {
    if (jobId) await completeImport();
    return "This saved request has already been completed.";
  }

  if (!jobId) {
    const file = await stageAudio(video, dataFolder, directory);
    return `Audio ready for File on disk: ${file}`;
  }

  const job = await findJob(api, jobId);
  if (job.status === "done") {
    await completeImport();
    return `Aurral already filled job ${jobId}.`;
  }
  if (album && !isJobAlbum(job, album)) {
    throw new Error("The saved job belongs to a different album. Open that album or update the job ID.");
  }
  const title = [job.trackName, job.artistName].filter(Boolean).join(" · ") || job.id;
  const file = await stageAudio(video, dataFolder, directory);
  const result = await aurralRequest(api, `/playlists/jobs/${encodeURIComponent(job.id)}/import-file`, { path: file }, { timeout: scheduled ? 180_000 : 250_000 });
  if (result?.success !== true || result.jobId !== job.id) {
    throw new Error("Aurral did not confirm the import. Check the track before retrying.");
  }
  await completeImport();
  return `Imported ${title}.`;
}

async function download(input, scheduled = false) {
  if (downloading) {
    if (scheduled) return;
    throw new Error("A YouTube download or import is already running.");
  }
  downloading = true;
  try {
    if (scheduled) {
      await Promise.all([
        prune(join(input.dataFolder, "downloads"), 7 * 24 * hour,
          (entry) => entry.isFile() && manualFile.test(entry.name)),
        prune(join(input.dataFolder, "imports"), 24 * hour,
          (entry) => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name)),
        prune(input.dataFolder, 24 * hour,
          (entry) => entry.isDirectory() && /^youtube-[A-Za-z0-9]{6}$/.test(entry.name)),
      ]);
      if (!input.settings.downloadOnSchedule || !String(input.settings.url ?? "").trim()) return;
    }
    const statusFile = join(input.dataFolder, "last-status.json");
    const key = requestKey(input.settings);
    const previous = await readStatus(statusFile);
    const failures = previous?.key === key ? previous.failures : 0;
    if (scheduled && (failures >= maxFailures || (failures && previous.retryAt > Date.now()))) return;
    if (scheduled && previous?.key === key && !failures && previous.completed) {
      await removeLegacyReceipts(input.dataFolder);
      return;
    }

    const completed = await readCompletions(input.dataFolder, previous);
    let message;
    try {
      message = await runDownload(input, scheduled, completed);
    } catch (error) {
      await saveStatus(statusFile, {
        key, message: error.message, failures: Math.min(maxFailures, failures + 1),
        retryAt: Date.now() + hour * 2 ** failures, completed,
      }).catch((writeError) => console.warn(`Could not save YouTube Import status: ${writeError.message}`));
      throw error;
    }
    const [jobId, videoId] = JSON.parse(key);
    completed[jobId ? "importJob" : "download"] = jobId ? key : videoId;
    await saveStatus(statusFile, { key, message, failures: 0, completed });
    console.info(message);
    return { message: message.slice(0, 500) };
  } finally {
    downloading = false;
  }
}

async function test({ settings, dataFolder, api }) {
  const options = { timeout: 10_000, maxBuffer: 512 * 1024 };
  const [ytdlp, ffmpeg, help] = await Promise.all([
    exec("yt-dlp", ["--ignore-config", "--version"], options).catch(() => {
      throw new Error("Install or update yt-dlp on the Aurral server.");
    }),
    exec("ffmpeg", ["-version"], options).catch(() => {
      throw new Error("Install FFmpeg on the Aurral server.");
    }),
    exec("yt-dlp", ["--ignore-config", "--help"], options),
  ]);
  if (!help.stdout.includes("--js-runtimes")) throw new Error("Update yt-dlp to a version that supports --js-runtimes.");

  const url = String(settings.url ?? "").trim();
  const jobId = String(settings.jobId ?? "").trim();
  if (url || jobId) parseVideo(url);
  let message = `yt-dlp ${ytdlp.stdout.trim()} and ${ffmpeg.stdout.split("\n")[0]}. `;
  const status = await readStatus(join(dataFolder, "last-status.json"));
  if (status?.key === requestKey(settings)) {
    if (!status.failures) message += status.message;
    else {
      const next = status.failures >= maxFailures ? "Automatic retries stopped." :
        `Next retry no earlier than ${new Date(status.retryAt).toISOString()}.`;
      throw new Error(`${status.message.slice(0, 350)} ${next} Use a menu action to retry now.`);
    }
  } else if (jobId) {
    const job = await findJob(api, jobId);
    message += job.status === "done" ? "Aurral already filled this track." : `Target: ${job.trackName || job.id}.`;
  } else {
    message += url ? "The saved video URL is valid." : "Enter a YouTube URL to download audio.";
  }
  return { message: message.slice(0, 500) };
}

export default {
  test,
  async scheduled(input) {
    try {
      await download(input, true);
    } catch (error) {
      console.warn(error.message);
    }
  },
  actions: {
    downloadAudio: download,
    downloadFromAlbum: download,
  },
};
