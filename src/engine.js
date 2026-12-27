// Just JPEG's engine: every decision, once.
//
// The window and the command line both convert photos, and for a long time each
// decided for itself what a setting meant, which files counted, where a result
// went, what was skipped, how a picture was turned and sized, what travelled
// into the file and what a failure said. Two copies drift. This is the one
// copy. The window's main process, the conversion worker and cli.mjs call it
// and keep only what cannot be shared:
//
//   pixels   the worker draws on a canvas, cli.mjs uses src/pixels.js and
//            @jsquash/resize on raw buffers (and neither can do camera RAW in
//            the other's place: RAW is the app's alone)
//   I/O      reading and writing files, IPC, the terminal
//
// Plain ES module for the worker and for node alike: no DOM, and no node
// imports of its own. What needs `path` or the disk is handed in (createBatchPlanner,
// pathRules); what needs a decoder library is handed that library (decodeHeif,
// decodeTiff). Tested by test/engine.test.mjs.

import { sniff, isDng } from './sniff.js';
import { markFor, profilePng } from './mark.js';
import { t, fill, failure } from './said.js';
import {
  extractExif, readOrientation, setOrientation, setPixelSize, tiffPageInfo, finalizeJpeg, heifHasTransform, iccFromHeif, isRgbProfile, exifFromChunks,
} from './exif.js';

export { sniff, extractExif };

/* --- settings ----------------------------------------------------------- */

/** What the slider, the size menu and the flags start at. */
export const DEFAULTS = { format: 'jpeg', quality: 85, size: 0 };
export const QUALITY_RANGE = [40, 100];

/** Words for whatever is wrong with a setting, or null. The flag names are the command line's. */
export function settingsProblem({ format, quality, size }) {
  if (!['jpeg', 'png'].includes(format)) return `--format is jpeg or png, not "${format}"`;
  if (!(quality >= QUALITY_RANGE[0] && quality <= QUALITY_RANGE[1])) return `--quality is ${QUALITY_RANGE[0]} to ${QUALITY_RANGE[1]}`;
  // A negative size used to shrink every image to 1x1, and a word was ignored.
  if (!(Number.isInteger(size) && size >= 0)) return '--size is a whole number of pixels';
  return null;
}

/* --- which files count -------------------------------------------------- */

const HEIF_EXTS = ['.heic', '.heif', '.avci', '.avif', '.hif'];
const RAW_EXTS = [
  '.dng', '.cr2', '.cr3', '.crw', '.nef', '.nrw', '.arw', '.srf', '.sr2',
  '.raf', '.orf', '.rw2', '.raw', '.pef', '.ptx', '.srw', '.kdc', '.dcr',
  '.mrw', '.3fr', '.mef', '.mos', '.erf', '.x3f', '.iiq',
];
const PLAIN_EXTS = ['.jpg', '.jpeg', '.png', '.tif', '.tiff', '.webp'];
// Pictures the window reads with the browser's own decoder; the command line has none.
const APP_ONLY_EXTS = ['.bmp', '.gif'];

/**
 * The extensions a folder scan picks up. The command line scans RAW too, only
 * so it can say it left them for the app; GIF and BMP it cannot read at all.
 */
export function extensionsFor(backend) {
  return [...HEIF_EXTS, ...RAW_EXTS, ...PLAIN_EXTS, ...(backend === 'app' ? APP_ONLY_EXTS : [])];
}

export function isRawExtension(ext) {
  return RAW_EXTS.includes(ext.toLowerCase());
}

/**
 * Whether a file the sniff called 'raw' (TIFF-shaped) is a camera RAW, and
 * not an ordinary TIFF. It decides what happens when LibRaw fails: an ordinary
 * TIFF goes on to the TIFF reader, but a camera RAW fails there and then. A
 * damaged or cut-short RAW still holds its small embedded preview, which the
 * TIFF reader would hand back as if it were the photo (decided 2026-11-21).
 *
 * A camera RAW by its name (a RAW extension) or by its bytes: a container that
 * is not TIFF at all (CR3, RAF), a maker's own TIFF magic (ORF, RW2), Canon's
 * CR2 mark, or a DNGVersion tag in the first directory.
 */
export function isCameraRaw(bytes, name = '') {
  const dot = name.lastIndexOf('.');
  if (dot > -1 && isRawExtension(name.slice(dot))) return true;
  const b = bytes;
  if (!b || b.length < 16) return false;
  const le = b[0] === 0x49 && b[1] === 0x49;
  const be = b[0] === 0x4d && b[1] === 0x4d;
  if (!le && !be) return true;                                         // CR3, RAF: not TIFF at all
  if ((le ? b[2] | (b[3] << 8) : (b[2] << 8) | b[3]) !== 42) return true; // ORF (RO, RS), RW2 (0x55)
  if (b[8] === 0x43 && b[9] === 0x52) return true;                     // CR2
  return isDng(b);
}

/* --- the words ---------------------------------------------------------- */

/*
 * What this file says to a person goes two ways, and the command line sees
 * the English of both, byte for byte as before (CONTRACT.md section 12):
 *
 *   engineWords   sentences main and the page say (a skip, a name that is
 *                 never free): they call useWords with their kit words, so
 *                 the sentence comes out in the window's language. The command
 *                 line never calls it, so it gets the English filled in.
 *   MESSAGES      failures the worker meets, where there is no language: the
 *                 error carries its sentence (said.js) and the page says it.
 */
let engineWords = {
  t: (source, vars) => fill(source, vars),   // strings: passes on
  tn: (n, one, other, vars = {}) => fill(n === 1 ? one : other, Object.assign({ n: String(n) }, vars)),
};

/** Hand over the words to say things in: { t, tn }, as Kit and kit/lang.cjs give them. */
export function useWords(w) {
  if (w && typeof w.t === 'function' && typeof w.tn === 'function') engineWords = { t: w.t, tn: w.tn };
  return engineWords;
}

export const MESSAGES = {
  unknown: t('Not an image file we recognize'),
  noHeif: t('No image found inside this HEIC file'),
  heifEmpty: t('HEIC reports a zero-sized image'),
  damaged: t("Couldn't be read. It is damaged, or not a photo."),
  tiffNone: t('No image found inside this TIFF'),
  tiffEmpty: t('TIFF reports a zero-sized image'),
  rawDamaged: t('This RAW file is damaged or incomplete, so it was not converted'),
};

/** A failure with the file's name in front ("a.heic: not an image file we recognize"). */
export function labelled(label, message) {
  return `${label}: ${message.charAt(0).toLowerCase()}${message.slice(1)}`;
}

/** A picture its decoder cannot get through. */
const damaged = () => Object.assign(failure(MESSAGES.damaged), { damaged: true });

/* --- decoding, with the library each side brings ------------------------ */

/** The main picture of a HEIC (the one the file names as such), as { width, height, data } RGBA. `lib` is libheif-js. */
export async function decodeHeif(lib, bytes) {
  const images = new lib.HeifDecoder().decode(bytes);
  if (!images || !images.length) throw failure(MESSAGES.noHeif);

  // A file may hold several; the list's first is not always the main one.
  const img = images.find((i) => lib.heif_image_handle_is_primary_image && lib.heif_image_handle_is_primary_image(i.handle)) || images[0];
  const width = img.get_width();
  const height = img.get_height();
  if (!width || !height) throw failure(MESSAGES.heifEmpty);

  const out = { width, height, data: new Uint8ClampedArray(width * height * 4) };
  await new Promise((resolve, reject) => {
    img.display(out, (result) => (result ? resolve(result) : reject(damaged())));
  });
  // Some builds hold native memory until told otherwise.
  try { img.free && img.free(); } catch { /* not fatal */ }
  return out;
}

/**
 * The first page of a plain TIFF (scanners, exports; not RAW) as
 * { image: { width, height, data }, orientation, icc }. A TIFF says in its own
 * tags how it is turned and what colours it holds; decoding does neither for
 * us. `UTIF` is the utif library.
 */
export function decodeTiff(UTIF, bytes, inflatedLength) {
  let ifds;
  try {
    ifds = UTIF.decode(bytes);
  } catch {
    throw damaged();
  }
  if (!ifds || !ifds.length) throw failure(MESSAGES.tiffNone);
  const page = ifds[0];
  // Floating-point and 32-bit samples: the library would give noise.
  if ((page.t339 && page.t339[0] === 3) || (page.t258 && page.t258[0] > 16)) throw damaged();
  if (inflatedLength && tiffDataShort(page, bytes, inflatedLength)) throw damaged();
  let rgba;
  const unpack = UTIF.decode._decompress;
  // The library unpacks a tile as if it were as wide as the page, which gives
  // noise, so it is told the tile's own size. A JPEG inside carries its own.
  if (page.t322 && ![6, 7].includes(page.t259 && page.t259[0])) {
    UTIF.decode._decompress = (img, ...rest) => unpack({ ...img, width: page.t322[0], t278: page.t323 }, ...rest);
  }
  try {
    UTIF.decodeImage(bytes, page, ifds);
    rgba = UTIF.toRGBA8(page);
  } catch {
    throw damaged();
  } finally {
    UTIF.decode._decompress = unpack;
  }
  if (!page.width || !page.height) throw failure(MESSAGES.tiffEmpty);
  return {
    image: { data: new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length), width: page.width, height: page.height },
    ...tiffPageInfo(page),
  };
}

/**
 * Whether a deflate-packed page holds less than it says: the TIFF reader
 * carries on without a word and leaves noise or black. `inflatedLength(part)`
 * is how many bytes a zlib stream gives, and throws on a broken one.
 */
function tiffDataShort(page, bytes, inflatedLength) {
  const one = (tag, other) => (page[tag] ? page[tag][0] : other);
  if (one('t259') !== 8 || one('t262') === 6) return false;
  const width = one('t256');
  const height = one('t257');
  const bits = one('t258', 1) * (one('t284') === 2 ? 1 : one('t277', 1));
  const tiled = Boolean(page.t322);
  const rows = Math.min(one('t278', height), height);
  const strips = Math.ceil(height / rows);
  const where = page.t324 || page.t273;
  const long = page.t325 || page.t279;
  return Array.from(where).some((at, i) => {
    const needs = tiled ? Math.ceil((one('t322') * bits) / 8) * one('t323')
      : Math.ceil((width * bits) / 8) * Math.min(rows, height - (i % strips) * rows);
    try { return inflatedLength(bytes.subarray(at, at + long[i])) < needs; } catch { return true; }
  });
}

/* --- turning, size, what travels ---------------------------------------- */

export function swapsAxes(orientation) {
  return orientation >= 5 && orientation <= 8;
}

/**
 * The orientation still ours to apply to the decoded pixels (1 means they are
 * already upright).
 *   heif    libheif applies the container's own rotation while decoding; only a
 *           file with none still needs its EXIF orientation applied
 *   native  the browser honours EXIF itself, so in the window nothing is left to
 *           do; the command line has no browser and reads it
 *   raw     libraw applies the camera's flip, so nothing is left; but a plain
 *           TIFF (the fallback) comes back as stored and its own turn (tiffTurn)
 *           is ours
 * Rotating twice would tip the photo on its side.
 */
export function orientationFor({ kind, backend, tiff = null, bytes = null, heifTransform = bytes ? heifHasTransform(bytes) : false, tiffTurn = 1 }) {
  // The browser turns a tagged JPEG or PNG itself, never a WebP.
  if (kind === 'native' && bytes && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') return readOrientation(exifFromChunks(bytes));
  let orientation = 1;
  if (kind === 'heif' && !heifTransform) orientation = tiff ? readOrientation(tiff) : 1;
  if (kind === 'native' && backend === 'cli') orientation = tiff ? readOrientation(tiff) : 1;
  if (tiffTurn !== 1) orientation = tiffTurn;
  return orientation;
}

/** The longer side of a JPEG or PNG as its header says, 0 when it says none. */
export function longEdge(b) {
  const u16 = (o) => (b[o] << 8) | b[o + 1];
  if (b[0] === 0x89) return Math.max(u16(16) * 65536 + u16(18), u16(20) * 65536 + u16(22)) || 0;
  for (let at = 2; at + 9 <= b.length && b[at] === 0xff; at += 2 + u16(at + 2)) {
    if (b[at + 1] >= 0xc0 && b[at + 1] <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(b[at + 1])) return Math.max(u16(at + 5), u16(at + 7));
  }
  return 0;
}

/**
 * Whether two decoded pictures ({ width, height, data }) show the same thing,
 * whatever size and quality each was saved at. Nothing in a result says which
 * photo it came from, so replacing goes by what it shows.
 */
export function samePicture(a, b) {
  if (Math.abs(a.width * b.height - b.width * a.height) > Math.max(a.width, a.height) + Math.max(b.width, b.height)) return false;
  // Cells of at least a few pixels: smaller ones differ by the resizing alone.
  const n = Math.max(1, Math.min(32, Math.floor(Math.min(a.width, a.height, b.width, b.height) / 4)));
  const cells = ({ width, height, data }) => {
    const sum = new Array(n * n * 3).fill(0);
    const count = new Array(n * n).fill(0);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const cell = Math.floor((y * n) / height) * n + Math.floor((x * n) / width);
        count[cell]++;
        for (let c = 0; c < 3; c++) sum[cell * 3 + c] += data[(y * width + x) * 4 + c];
      }
    }
    return sum.map((v, i) => v / count[Math.floor(i / 3)]);
  };
  const other = cells(b);
  const apart = cells(a).map((v, i) => Math.abs(v - other[i]));
  return apart.reduce((s, v) => s + v, 0) / apart.length < 4 && apart.every((v) => v < 32);
}

/** The factor a picture is shrunk by once turned so its long edge is at most `maxDim` (0 keeps it); never above 1. */
export function fitScale(srcW, srcH, orientation = 1, maxDim = 0) {
  const w = swapsAxes(orientation) ? srcH : srcW;
  const h = swapsAxes(orientation) ? srcW : srcH;
  return maxDim && Math.max(w, h) > maxDim ? maxDim / Math.max(w, h) : 1;
}

/** The size a picture comes out at, turned and shrunk: both the canvas and the raw buffers need exactly this. */
export function fitSize(srcW, srcH, orientation = 1, maxDim = 0) {
  const scale = fitScale(srcW, srcH, orientation, maxDim);
  const w = swapsAxes(orientation) ? srcH : srcW;
  const h = swapsAxes(orientation) ? srcW : srcH;
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

/** JPEG has no see-through: what a transparent pixel is painted over. */
export const BACKGROUND = '#ffffff';

/**
 * mozjpeg's settings. The canvas encoder always writes 4:2:0, which throws away
 * half the colour resolution; "highest quality" (--best) writes 4:4:4 instead.
 */
export function jpegOptions({ quality, best }) {
  return {
    quality,
    ...(best ? { auto_subsample: false, chroma_subsample: 1 } : {}),
    progressive: true,
    optimize_coding: true,
  };
}

/** Which colour profile has to be carried by hand: only HEIF and plain TIFF need it. Others are converted on decode, and libraw outputs sRGB. */
export function profileFor({ kind, bytes, tiffIcc = null }) {
  return kind === 'heif' ? iccFromHeif(bytes) : tiffIcc;
}

/**
 * The finished file: for JPEG, photo details (the EXIF with the turn set to
 * "already upright" and the new pixel size) when kept; the colour profile in
 * either format; then Just JPEG's mark on every picture. PNG carries no EXIF.
 */
export function finishOutput({ format, bytes, tiff, icc, keepMetadata, width, height }) {
  let out = bytes;
  if (format !== 'png') {
    out = finalizeJpeg(out, {
      exif: keepMetadata && tiff ? setPixelSize(setOrientation(tiff, 1), width, height) : null,
      icc,
    });
  } else if (isRgbProfile(icc)) {
    out = profilePng(out, icc);
  }
  return markFor(format, out);
}

/* --- where each result goes --------------------------------------------- */

/**
 * The rules for names and paths, over the `path` module of the platform they
 * run on (so tests can use win32). Pure functions with the filesystem passed
 * in, so the rules that protect people's originals can be tested directly.
 */
export function pathRules(path, defaultPlatform = 'linux') {
  /** The form two paths are compared in. macOS and Windows are normally case insensitive. */
  function pathKey(p, platform = defaultPlatform) {
    return platform === 'linux' ? path.resolve(p) : path.resolve(p).toLowerCase();
  }
  function isSameFile(a, b, platform = defaultPlatform) {
    return pathKey(a, platform) === pathKey(b, platform);
  }

  function outputPathFor(sourcePath, outDir, format) {
    const ext = format === 'png' ? '.png' : '.jpg';
    const base = path.basename(sourcePath, path.extname(sourcePath));
    const dir = outDir || path.dirname(sourcePath);
    return path.join(dir, base + ext);
  }

  /**
   * True when a photo is already in the format being written. Beside its
   * original such a photo is left alone; in a folder's results folder it is
   * copied in as it is, so the results folder is complete. With the file's
   * first bytes: a file merely named .jpg that is no JPEG is not "already
   * fine", it goes the normal way and is reported unreadable.
   */
  function isInOutputFormat(sourcePath, format, head) {
    if (head && !(format === 'png' ? head[0] === 0x89 && head[1] === 0x50 : head[0] === 0xff && head[1] === 0xd8)) return false;
    const ext = path.extname(sourcePath).toLowerCase();
    return format === 'png' ? ext === '.png' : ext === '.jpg' || ext === '.jpeg';
  }

  /** ` 2`, ` 3` and so on, until the name is free. */
  function uniquePath(target, exists) {
    const dir = path.dirname(target);
    const ext = path.extname(target);
    const base = path.basename(target, ext);
    for (let n = 2; n < 10000; n++) {
      const candidate = path.join(dir, `${base} ${n}${ext}`);
      if (!exists(candidate)) return candidate;
    }
    // Refuse rather than fall back to the original name, which would overwrite
    // a file the user asked us to keep.
    throw new Error(engineWords.t('Too many files with this name already exist'));
  }

  /**
   * Work out the destination for one file. `exists` answers whether a path is
   * already taken. Returns the chosen path and whether to `write` or `skip`; a
   * skip also says why (`reason`).
   *
   * `taken(path)` names paths this run must never replace, even when asked to
   * overwrite: the other originals in the batch and outputs already claimed.
   * `ours(path)` says whether a file there carries Just JPEG's own mark.
   * Replacing only ever replaces such a file.
   */
  function planOutput({ sourcePath, outDir, format, onExisting }, exists, platform = defaultPlatform, taken = () => false, ours = () => false) {
    const target = outputPathFor(sourcePath, outDir, format);

    // Converting a JPEG to a JPEG in place resolves the output onto the original.
    // Never write over the file we are reading, whatever the setting says.
    if (isSameFile(target, sourcePath, platform)) {
      return onExisting === 'rename'
        ? { path: uniquePath(target, (p) => taken(p) || exists(p)), action: 'write' }
        : { path: target, action: 'skip', reason: 'original' };
    }

    const busy = (p) => taken(p) || exists(p);
    if (!busy(target)) return { path: target, action: 'write' };
    if (onExisting === 'skip') return { path: target, action: 'skip', reason: 'exists' };
    if (onExisting === 'rename' || taken(target)) return { path: uniquePath(target, busy), action: 'write' };
    if (onExisting === 'overwrite' && !ours(target)) return { path: uniquePath(target, busy), action: 'write' };
    return { path: target, action: 'write', replaces: true };   // overwrite our own earlier file, as asked
  }

  return { pathKey, isSameFile, outputPathFor, isInOutputFormat, uniquePath, planOutput };
}

/**
 * The plan for one batch, the same for the window and the command line.
 *
 *   files     [{ path, from }]: every original in the run; `from` is the folder
 *             it was found in (null for a file named on its own)
 *   settings  { format, onExisting, outDir, beside, size, keepMetadata }
 *   kit       the kit's { resultsFolder, resultDir }
 *   exists / ours   the disk, passed in
 *
 * plan(file, readHead) answers, for one file, { action: 'write' | 'skip', path,
 * folder, copy, reason, from, unreadable }. `readHead()` gives the file's first
 * bytes (or a promise of them), asked for only when the answer needs them;
 * `readHead(true)` the whole file.
 *
 * Decided here, once:
 *  - a chosen folder wins and mirrors a folder's subfolders; otherwise a
 *    folder's results go in a new "Holiday (JPEG)" beside it, chosen once per
 *    folder per run; or beside the original (--beside, or a file on its own)
 *  - a photo that looks like this tool's own earlier result (photo.jpg beside
 *    photo.heic, or photo 2.jpg, photo 2 2.jpg) is left alone, but only where
 *    results land beside the originals. Only a picture carrying our mark: a real photo
 *    with such a name is converted
 *  - the originals of the run and every name already claimed are never replaced
 *  - in a results folder a photo already in the output format is copied in,
 *    unless its details are to be dropped or it is over the size asked for
 *  - a skipped file that is no image at all is flagged unreadable
 */
export function createBatchPlanner({ path, platform, files, settings, kit, exists, ours = () => false }) {
  const rules = pathRules(path, platform);
  const { pathKey } = rules;
  const { format, onExisting, outDir, beside, size = 0, keepMetadata = true } = settings;

  const fromOf = new Map(files.map((f) => [pathKey(f.path), f.from || null]));
  // Paths this run must not replace: every original in it, and every output
  // already claimed, so replacing only ever replaces older output.
  const taken = new Set(files.map((f) => pathKey(f.path)));
  const resultsFor = new Map();
  const resultsFolders = new Set();

  function earlierOutputs() {
    const map = new Map();
    if (outDir) return map;
    const outExts = format === 'png' ? ['.png'] : ['.jpg', '.jpeg'];
    const stem = (f) => pathKey(path.join(path.dirname(f), path.basename(f, path.extname(f))));
    const sources = new Map();
    for (const { path: f } of files) {
      if (!outExts.includes(path.extname(f).toLowerCase()) && !sources.has(stem(f))) sources.set(stem(f), f);
    }
    for (const { path: f } of files) {
      if (!outExts.includes(path.extname(f).toLowerCase())) continue;
      // The exact name first, then with trailing " 2", " 3" taken off, one at a
      // time, so a copy of a copy is found too.
      let key = stem(f);
      while (!sources.has(key) && /^.* \d+$/.test(key)) key = key.replace(/ \d+$/, '');
      // The name alone is not enough: a result also carries our mark.
      if (sources.has(key) && ours(f)) map.set(pathKey(f), sources.get(key));
    }
    return map;
  }
  const earlier = earlierOutputs();

  function placeOf(file) {
    const from = fromOf.get(pathKey(file)) || null;
    const f = { path: path.resolve(file), from };
    if (outDir) return { dir: from ? kit.resultDir(f, path.resolve(outDir)) : outDir, folder: null };
    if (!from || beside) return { dir: path.dirname(f.path), folder: null };
    if (!resultsFor.has(from)) {
      const into = kit.resultsFolder(from, 'JPEG', exists);
      resultsFor.set(from, into);
      resultsFolders.add(into);
    }
    const into = resultsFor.get(from);
    return { dir: kit.resultDir(f, into), folder: into };
  }

  async function plan(file, readHead = () => null) {
    const where = placeOf(file);
    const from = where.folder ? null : earlier.get(pathKey(file));
    if (from) return { action: 'skip', reason: 'earlier-output', path: null, from, folder: null, copy: false, unreadable: false };

    const result = rules.planOutput(
      { sourcePath: file, outDir: where.dir, format, onExisting },
      exists,
      platform,
      (p) => taken.has(pathKey(p)),
      ours,
    );
    if (result.action === 'write') taken.add(pathKey(result.path));
    result.folder = where.folder;
    result.copy = false;
    result.unreadable = false;
    // In a results folder a photo already in the output format is copied in as
    // it is; beside the original it is left alone, as ever.
    // A copy keeps everything, so not when details or size are to go.
    if (result.action === 'write' && where.folder && keepMetadata && rules.isInOutputFormat(file, format, await readHead())) {
      const edge = size ? longEdge(await readHead(true)) : 0;
      result.copy = !size || (edge > 0 && edge <= size);
    }
    // A skipped file is never decoded, so a damaged one (or a .jpg that isn't
    // an image at all) would read as a plain skip. Its first bytes say so.
    if (result.action === 'skip') result.unreadable = sniff((await readHead()) || new Uint8Array(0)) === 'unknown';
    return result;
  }

  // The name for a result that turned out not to show what the file planned for
  // replacing shows: the first "name 2" that is free, or holds this very picture.
  async function another(target, same) {
    const ext = path.extname(target);
    const stem = path.join(path.dirname(target), path.basename(target, ext));
    for (let n = 2; n < 10000; n++) {
      const to = `${stem} ${n}${ext}`;
      if (taken.has(pathKey(to)) || (exists(to) && !(ours(to) && await same(to)))) continue;
      taken.add(pathKey(to));
      return to;
    }
    throw new Error(engineWords.t('Too many files with this name already exist'));
  }

  return { plan, another, resultsFolders, rules };
}

/* --- saying a skip ------------------------------------------------------- */

const base = (path, sep = /[\\/]/) => String(path).split(sep).pop();

/** Why a file was skipped, in the window's voice or the command line's. */
export function skipText(plan, voice) {
  if (plan.reason === 'earlier-output') return engineWords.t('looks like the conversion of {name}, so it was left alone', { name: base(plan.from) });
  const name = base(plan.path);
  // The command line's own short voice is never in the window, so it is not one of its sentences.
  if (plan.reason === 'original') return voice === 'app' ? engineWords.t('saving {name} here would replace the original', { name }) : 'it would replace the original';
  return engineWords.t('{name} is already there', { name });
}

/** The name a skip goes by in --json (the planner calls a taken name "exists"). */
export function skipCode(plan) {
  return plan.reason === 'exists' ? 'output-exists' : plan.reason;
}

/* --- writing ------------------------------------------------------------- */

/**
 * Results are written under this name beside the target and renamed into
 * place, so a run stopped mid-write never leaves half an image, least of all
 * over a good one that replacing was replacing.
 */
export function tempPath(target, unique) {
  return `${target}.justjpeg-${unique}.tmp`;
}
