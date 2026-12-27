// UI controller. Owns the worker pool and walks the queue; every filesystem
// touch goes through window.ponder. The page is built from the kit (Kit, from
// kit/kit.js): the start screen, the file row, the settings, and the run part
// under the Convert button, which shows working, the queue, done and failed.
// The window stays on the settings during and after a run.
//
// Every word it shows goes through the kit's language (Kit.t and Kit.tn, the
// English sentence as the key), and what it hands the kit's parts is already
// translated: the kit does not translate what it is given. The engine says a
// skip through the same words once it is handed them, below; the worker has
// no language, so a failure it meets comes with its sentence (said.js) and is
// said here (say).

import { skipText, useWords } from '../engine.js';

const $ = (id) => document.getElementById(id);
const Kit = window.Kit;

// The language first, before anything shows a word: main is told it (so its
// pickers, menu and messages follow), and the engine, bundled into this
// script, says its sentences in it too.
Kit.languages({
  tell: window.ponder.language,
  mistake: window.ponder.translationMistake,
  reload: window.ponder.reloadWindow,
  busy: () => state.running,
  keep: () => keepForSwitch(),
});
useWords(Kit);
const { t, tn } = Kit;

const state = {
  files: [],
  // What the photos came in as: a folder's name when one folder was chosen,
  // else null. The file row and the done line name it.
  folderName: null,
  outputDir: null,
  cores: 4,
  running: false,
  cancelled: false,
  repaint: null,  // redraws the run part while a run is going
  results: null,
  // What was dropped or picked to make the queue (not the photos found in it),
  // so a language switch can bring the same things back through the same path.
  inputs: [],
  // How the last finished run went, for the results screen put back after a switch.
  lastRun: null,
};

let sideTab = 'convert';
let sideTabs;   // Kit.tabs over the settings
let start;      // Kit.start: the start screen and the file row
let run;        // Kit.run: working, the queue, done, failed
let format;     // Kit.segmented: JPEG or PNG
let veil;       // Kit.veil: a drop anywhere on the window
let familyHint; // Kit.hint: a sibling tool for what Just JPEG does not do

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

// Sizes stay as they were (B, KB, MB, GB with a point), in every language.
function formatDuration(seconds) {
  if (!isFinite(seconds) || seconds < 0) return '';
  const s = Math.round(seconds);
  if (s < 60) return tn(s, '{n} second', '{n} seconds');
  const m = Math.round(s / 60);
  if (m < 60) return tn(m, '{n} minute', '{n} minutes');
  const h = Math.floor(m / 60);
  return t('{hours}h {minutes}m', { hours: h, minutes: m % 60 });
}

// ipcRenderer.invoke wraps a handler's error as "Error invoking remote
// method 'x': Error: <message>"; only the message is ours to show.
function plainError(err) {
  const text = String((err && err.message) || err || '');
  return text.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '');
}

// What a failure from the worker says, in the window's language: its
// sentence and slots (said.js), a slot that is itself a failure said too. A
// message with no sentence (a decoder library's) is shown as it is.
function say(said) {
  if (!said || typeof said !== 'object') return String(said == null ? '' : said);
  if (typeof said.text !== 'string') return String(said.message || '');
  const vars = {};
  for (const [k, v] of Object.entries(said.vars || {})) vars[k] = v && typeof v === 'object' ? say(v) : v;
  return t(said.text, vars);   // strings: passes on
}

// A folder's results go into a new folder beside it ("Holiday (JPEG)") unless
// "Save next to the originals instead" is ticked, or an output folder is chosen.
const settings = Kit.store('justjpeg', { beside: false });
// Across a language switch, once: what was on screen (see keepForSwitch).
const carried = Kit.store('justjpeg-carry', { carry: {} });

// A Mac's picker takes files and folders in one window; Windows and Linux have
// Choose a folder as a second button, so the main button says photos only there.
const CHOOSE_LABEL = window.ponder.folderButton ? t('Choose photos') : t('Choose photos or folders');

const baseName = (p) => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
const formatName = (f) => (f === 'png' ? 'PNG' : 'JPEG');

// ------------------------------------------------------------ picking files ---

async function addPaths(paths) {
  if (!paths || !paths.length || state.running) return;
  const choose = start.buttons.choose;
  const folder = start.buttons.also;
  start.error('');
  familyHint.clear();
  choose.disabled = true;
  if (folder) folder.disabled = true;
  choose.textContent = t('Looking for photos...');
  try {
    const found = await window.ponder.scan(paths);
    // A video handed in is not a photo, and is never converted: Just Fits is
    // the one for making a video small enough to send. Not the .MOV half of a
    // Live Photo handed in beside its own photo, which is passed over as ever.
    const stem = (p) => String(p).replace(/\.[^.\\/]+$/, '').toLowerCase();
    const photos = new Set(found.map((f) => stem(f.path)));
    if (paths.some((p) => Kit.kindOf(p) === 'video' && !photos.has(stem(p)))) {
      familyHint.show('justfits', t('Just JPEG converts photos. To make a video small enough to send, try Just Fits.'));
      // The page may be scrolled down: bring the line into view.
      $('family-hint').scrollIntoView({ block: 'nearest' });
    }
    if (!found.length) {
      start.error(t('No photos in there. Just JPEG looks for HEIC, HEIF, DNG and camera RAW, JPEG, PNG, TIFF and WebP files.'));
      return;
    }
    const replaced = state.files.length;
    state.files = found;
    state.inputs = paths.slice();
    // One folder in: every photo found sits under it, and it is not itself a photo.
    const only = paths.length === 1 ? paths[0] : null;
    state.folderName = only && !found.some((f) => f.path === only) ? baseName(only) : null;
    landed();
    // A drop on the settings takes the place of what was there; say so.
    if (replaced) {
      const note = $('plan-note');
      note.textContent = tn(replaced, 'Replaced the {n} photo from before. {estimate}', 'Replaced the {n} photos from before. {estimate}', { estimate: note.textContent }).trim();
    }
    // Files left out are said in the same place, which has room for them in the smallest window.
    const left = leftOutText(window.ponder.leftOut ? await window.ponder.leftOut(paths) : []);
    if (left) $('plan-note').textContent = left;
  } finally {
    choose.disabled = false;
    if (folder) folder.disabled = false;
    choose.textContent = CHOOSE_LABEL;
  }
}

// The files handed in beside photos that are not photos, by name. A long list,
// and a long name, are cut short so it stays on a line or two.
function leftOutText(names) {
  if (!names.length) return '';
  const short = (n) => (n.length > 24 ? `${n.slice(0, 12)}...${n.slice(-9)}` : n);
  const all = names.map(short).join(', ');
  if (names.length === 1) return t('{names} is not a picture Just JPEG converts', { names: all });
  if (all.length <= 34) return t('{names} are not pictures Just JPEG converts', { names: all });
  return t('{names} and {n} more are not pictures Just JPEG converts', { names: short(names[0]), n: Kit.num(names.length - 1) });
}

async function pickAndAdd() {
  if (state.running) return;
  await addPaths(await window.ponder.pickInput());
}

async function pickFolderAndAdd() {
  if (state.running) return;
  await addPaths(await window.ponder.pickFolder());
}

function landed() {
  const total = state.files.reduce((sum, f) => sum + f.size, 0);
  const n = state.files.length;
  const name = state.folderName || (n === 1 ? state.files[0].name : tn(n, '{n} photo', '{n} photos'));
  start.landed({ name, facts: tn(n, '{n} photo · {size}', '{n} photos · {size}', { size: formatBytes(total) }) });
  run.reset();
  state.results = null;
  updateWhere();
  updateFormatHint();
  updatePlanNote();
}

function updatePlanNote() {
  // Not during a run: then the run part says how long. Before one and after
  // one it is the estimate for pressing Convert again.
  if (state.running) { $('plan-note').textContent = ''; return; }
  // A HEIC takes roughly this long per worker; replaced by a real
  // measurement after the first run.
  const perFile = window.__ponderPerFileMs || 1800;
  const slower = $('max-quality').checked ? 2.4 : 1;
  const seconds = (state.files.length * perFile * slower) / Math.max(1, poolSize()) / 1000;
  $('plan-note').textContent = state.files.length
    ? t('Roughly {time}', { time: formatDuration(seconds) })
    : '';
}

// Save to: where the results go. A chosen output folder wins; otherwise a
// folder's results go in a new folder beside it unless Save next to the
// originals instead is ticked. The tick shows only with a folder in.
// The path is long; the label cuts it short with an ellipsis and keeps it whole as its tooltip.
function setOutputLabel(text) {
  $('output-label').textContent = text;
  $('output-label').title = text;
}

function updateWhere() {
  updateOutputButtons();
  const from = state.files.find((f) => f.from);
  $('where-field').hidden = !from;
  if (!from) { setOutputLabel(state.outputDir || t('Next to each original')); return; }
  const chosen = Boolean(state.outputDir);
  $('beside').checked = settings.get('beside');
  $('beside').disabled = chosen;
  const beside = $('beside').checked && !chosen;
  setOutputLabel(chosen ? state.outputDir : beside ? t('Next to each original') : t('In a new folder beside the original'));
  // The new folder's name is a real name on disk ("Holiday (JPEG)"), the same in every language.
  $('where-hint').textContent = chosen
    ? t('Your chosen folder is used, with the folder\'s own subfolders inside it.')
    : beside
      ? t('Each one is saved beside its original.')
      : t('Otherwise they go in a new folder beside it, {folder}, and the folder itself is left as it is.', { folder: `${baseName(from.from)} (JPEG)` });
}

// -------------------------------------------------------------- worker pool ---

function poolSize() {
  // Each worker can hold a full uncompressed frame, so this is a memory
  // decision as much as a speed one. Past six the disk and RAM dominate.
  return Math.max(1, Math.min(6, state.cores - 1));
}

function createWorker() {
  const worker = new Worker(new URL('./convert.worker.js', import.meta.url), { type: 'module' });
  worker.pending = new Map();
  worker.nextId = 1;
  worker.onmessage = ({ data }) => {
    const entry = worker.pending.get(data.id);
    if (!entry) return;
    worker.pending.delete(data.id);
    // A failure keeps its sentence, so the queue can say it in the window's language.
    data.ok ? entry.resolve(data) : entry.reject(Object.assign(new Error(data.error), { said: data.said }));
  };
  worker.onerror = (e) => {
    for (const { reject } of worker.pending.values()) reject(new Error(e.message || t('Worker crashed')));
    worker.pending.clear();
  };
  worker.run = (job, transfer) => new Promise((resolve, reject) => {
    const id = worker.nextId++;
    worker.pending.set(id, { resolve, reject });
    worker.postMessage({ id, job }, transfer);
  });
  return worker;
}

// ------------------------------------------------------------------ the run ---

// While a run goes, the choices that decide where it saves are held, so the
// label under Save to never names a folder the run is not using.
function setSettingsLocked(on) {
  $('btn-output').disabled = on;
  $('btn-output-clear').disabled = on;
  $('beside').disabled = on || Boolean(state.outputDir);
}

// Save to: the button that takes a chosen folder back to the default.
function updateOutputButtons() {
  $('btn-output-clear').hidden = !state.outputDir;
}

// The hint under Convert to: what the chosen format does with the photos.
const SEE_THROUGH = /\.(png|webp|tiff?|gif)$/i;
function updateFormatHint() {
  const png = format.get() === 'png';
  $('field-quality').hidden = png;
  // Photo details are a JPEG thing; a PNG carries none, so the box says so.
  $('keep-metadata').disabled = png;
  $('keep-metadata-label').classList.toggle('muted', png);
  $('hint-format').textContent = png
    ? t('Lossless and larger. Photo details are not carried over, so there is no quality to set.')
    : state.files.some((f) => SEE_THROUGH.test(f.name))
      ? t('Best for photos. Keeps date, camera and location. See-through parts of PNG, WebP and TIFF files turn white.')
      : t('Best for photos. Keeps date, camera and location.');
}

function readSettings() {
  return {
    format: format.get(),
    quality: Number($('quality').value),
    maxDim: Number($('size').value) || 0,
    keepMetadata: $('keep-metadata').checked,
    keepDate: $('keep-date').checked,
    maxQuality: $('max-quality').checked,
    onExisting: $('existing').value,
    // Read once, so choosing another folder during a run cannot split it.
    outDir: state.outputDir,
    beside: settings.get('beside'),
  };
}

// The queue shows a window of rows around where the run is, the files before
// it that failed or were skipped (each keeping its reason; a skip is a choice,
// not a fault, so it has its own plain mark and is not counted as a failure), and nothing more,
// so a folder of thousands stays a short list. While it runs only the latest
// few failures stay above the window, so the files under way stay in sight;
// once it ends, every failure is listed (up to a limit).
const QUEUE_BEFORE = 4;
const FAILED_WHILE_RUNNING = 3;
const FAILED_AT_END = 200;

function queueRows(files, marks, cursor, after, keepFailed) {
  const from = Math.max(0, cursor - QUEUE_BEFORE);
  const to = Math.min(files.length, cursor + after);
  const rows = [];
  for (let i = 0; i < from; i++) {
    if (marks[i].state === 'failed' || marks[i].state === 'skipped') rows.push(i);
  }
  const failedBefore = rows.slice(-keepFailed);
  const windowRows = [];
  for (let i = from; i < to; i++) windowRows.push(i);
  return [...failedBefore, ...windowRows].map((i) => ({ name: files[i].name, ...marks[i] }));
}

async function convertAll() {
  const settings = readSettings();
  const files = state.files;
  const total = files.length;
  const what = t('Converting to {format}', { format: formatName(settings.format) });

  state.running = true;
  state.cancelled = false;
  state.results = null;
  $('btn-convert').disabled = true;
  start.buttons.change.disabled = true;
  if (start.buttons.changeAlso) start.buttons.changeAlso.disabled = true;
  setSettingsLocked(true);
  $('plan-note').textContent = '';

  // One mark per file: waiting, working, done or failed, with a reason.
  const marks = files.map(() => ({ state: 'waiting' }));
  const results = { converted: 0, skipped: 0, failed: 0, unreadable: 0, unsaved: 0, skipReasons: new Set(), copied: 0, bytesOut: 0, firstOutput: null, folders: new Set(), besideCount: 0, outputs: [] };

  let next = 0;
  let finished = 0;
  let left = '';
  const started = performance.now();

  const firstUnfinished = () => {
    const i = marks.findIndex((m) => m.state === 'waiting' || m.state === 'working');
    return i === -1 ? total : i;
  };
  const paint = () => {
    // The file named under the bar is the earliest one still being worked on,
    // the same one the queue marks as working first.
    const working = marks.findIndex((m) => m.state === 'working');
    run.working({
      what: state.cancelled ? t('Finishing the ones under way') : what,
      count: t('{done} of {total}', { done: Kit.num(finished), total: Kit.num(total) }),
      fraction: total ? finished / total : 0,
      file: working === -1 ? '' : files[working].name,
      left: state.cancelled ? '' : left,
    });
    run.queue(queueRows(files, marks, firstUnfinished(), poolSize() + 2, FAILED_WHILE_RUNNING));
  };
  state.repaint = paint;

  paint();
  // Convert sits at the bottom of the settings; bring the run part into view
  // so it is plain that the run started.
  showRun();

  function tick() {
    finished++;
    const elapsed = (performance.now() - started) / 1000;
    const rate = finished / elapsed;
    if (finished > 3 && rate > 0) left = t('About {time} left', { time: formatDuration((total - finished) / rate) });
    paint();
  }

  // A failure carries where it happened: reading and decoding, or saving.
  const failure = (message, stage) => Object.assign(new Error(message), { stage });

  async function runOne(worker, file) {
    const plan = await window.ponder.plan({ sourcePath: file.path });

    if (plan.action === 'skip') {
      if (plan.unreadable) throw failure(t("Couldn't be read. It is damaged, or not a photo."), 'read');
      // A bare count left people guessing which file was skipped and why. The
      // words are the engine's, the command line's too.
      results.skipReasons.add(plan.reason);
      return { skipped: true, note: t('Skipped: {reason}', { reason: skipText(plan, 'app') }) };
    }

    // Already in the output format, going into a results folder: copied in as
    // it is, so the folder is complete.
    if (plan.copy) {
      try {
        await window.ponder.copy({ targetPath: plan.path, sourcePath: file.path, keepDate: settings.keepDate, folder: plan.folder });
      } catch (err) {
        throw failure(plainError(err), 'save');
      }
      results.copied++;
      results.outputs.push(plan.path);
      results.folders.add(plan.folder);
      if (!results.firstOutput) results.firstOutput = plan.path;
      return { skipped: false, copied: true };
    }

    let out;
    try {
      const bytes = await window.ponder.read(file.path);
      out = await worker.run(
        {
          bytes,
          name: file.name,
          format: settings.format,
          quality: settings.quality,
          maxDim: settings.maxDim,
          keepMetadata: settings.keepMetadata,
          maxQuality: settings.maxQuality,
        },
        [bytes],
      );
    } catch (err) {
      // The worker's failures carry their sentence; reading the file is main's, already in the window's words.
      throw failure(err.said ? say(err.said) : plainError(err), 'read');
    }

    let wrote;
    try {
      wrote = await window.ponder.write({
        targetPath: plan.path,
        replaces: plan.replaces,
        bytes: out.bytes,
        sourcePath: file.path,
        keepDate: settings.keepDate,
        folder: plan.folder,
      });
    } catch (err) {
      throw failure(plainError(err), 'save');
    }

    results.converted++;
    results.outputs.push(wrote);
    if (plan.folder) results.folders.add(plan.folder); else results.besideCount++;
    results.bytesOut += out.bytes.byteLength;
    if (!results.firstOutput) results.firstOutput = wrote;
    // Not the name planned: the row says the one it was saved under.
    return { skipped: false, renamed: wrote === plan.path ? '' : wrote.split(/[\\/]/).pop() };
  }

  // Each worker pulls the next file as soon as it frees up, so one slow photo
  // never stalls the others.
  async function pump(worker) {
    while (!state.cancelled) {
      const index = next++;
      if (index >= total) break;
      const file = files[index];
      marks[index] = { state: 'working' };
      paint();
      try {
        const r = await runOne(worker, file);
        if (r.skipped) {
          results.skipped++;
          marks[index] = { state: 'skipped', note: r.note };
        } else {
          marks[index] = r.copied ? { state: 'done', note: t('Already {format}, copied as it is', { format: formatName(settings.format) }) } : { state: 'done', note: r.renamed };
        }
      } catch (err) {
        results.failed++;
        if (err.stage === 'save') results.unsaved++; else results.unreadable++;
        marks[index] = { state: 'failed', note: err.message || t('Could not be converted') };
      }
      tick();
    }
  }

  const workers = [];
  try {
    await window.ponder.startRun(files.map((f) => f.path), {
      format: settings.format, onExisting: settings.onExisting, outDir: settings.outDir, beside: settings.beside,
      maxDim: settings.maxDim, keepMetadata: settings.keepMetadata,
    });
    for (let i = 0; i < poolSize(); i++) workers.push(createWorker());
    await Promise.all(workers.map(pump));
  } finally {
    for (const w of workers) w.terminate();
    state.running = false;
    state.repaint = null;
    $('btn-convert').disabled = false;
    start.buttons.change.disabled = false;
    if (start.buttons.changeAlso) start.buttons.changeAlso.disabled = false;
    setSettingsLocked(false);
  }

  const elapsed = (performance.now() - started) / 1000;
  if (finished > 0 && !settings.maxQuality) {
    window.__ponderPerFileMs = (elapsed * 1000 * poolSize()) / finished;
  }

  // Cancel pressed while the last files were already under way stops nothing:
  // everything was done, so it is a finished run, not a stopped one.
  results.stopped = state.cancelled && finished < total;
  state.results = results;
  run.queue(queueRows(files, marks, firstUnfinished(), 0, FAILED_AT_END));
  state.lastRun = { elapsed, settings };
  showDone(results, elapsed, settings);
  updatePlanNote();
}

function savedWhere(settings, results) {
  if (settings.outDir) return t('Saved to {folder}', { folder: settings.outDir });
  const folders = [...results.folders];
  const saved = results.converted + results.copied;
  // A second count goes into the sentence whole, with its own plural, as a slot.
  const newFolders = () => tn(folders.length, '{n} new folder', '{n} new folders');
  if (folders.length === 1 && !results.besideCount) return tn(saved, 'Saved {n} file in {folder}', 'Saved {n} files in {folder}', { folder: baseName(folders[0]) });
  if (folders.length > 1 && !results.besideCount) return tn(saved, 'Saved {n} file in {folders} beside the originals', 'Saved {n} files in {folders} beside the originals', { folders: newFolders() });
  if (folders.length) {
    const n = results.besideCount;
    return tn(saved - n, 'Saved {n} file in {place}, {beside}', 'Saved {n} files in {place}, {beside}', {
      place: folders.length === 1 ? baseName(folders[0]) : newFolders(),
      beside: tn(n, '{n} next to its original', '{n} next to their originals'),
    });
  }
  return state.folderName ? t('Saved next to the originals in {folder}', { folder: state.folderName }) : t('Saved next to the originals');
}

// Several counts said in one line: each is a whole phrase of its own, joined
// the way the window's language joins a short list ("a, b, c" in English).
function listOf(parts) {
  try { return new Intl.ListFormat(Kit.lang, { type: 'unit', style: 'short' }).format(parts); } catch (e) { return parts.join(', '); }
}

function showDone(results, elapsed, settings) {
  // Nothing saved at all, and every file failed at saving (none unreadable,
  // none skipped): that is the folder, not the photos, so it is one failure for
  // the whole run. The queue above it still lists each file and its reason.
  // Mixed with damaged photos or skips, the done line counts each kind instead.
  if (!results.stopped && !results.converted && !results.copied && results.unsaved > 0 && !results.unreadable && !results.skipped) {
    const into = settings.outDir ? baseName(settings.outDir) : state.folderName;
    run.failed(into
      ? t('Just JPEG cannot save to {folder}. Choose another folder to save to.', { folder: into })
      : t('Just JPEG cannot save next to these photos. Choose another folder to save to.'));
    showRun(); return;
  }

  // In a flow, what was written into the flow's folder wakes Done up and is what it reports.
  for (const p of results.outputs || []) belt.made(p);
  // "Done" over nothing converted read as success.
  const saved = results.converted + results.copied;
  const bits = [];
  if (results.converted || results.stopped || !results.copied) bits.push(tn(results.converted, '{n} photo converted', '{n} photos converted'));
  if (results.copied) bits.push(tn(results.copied, '{n} already {format}, copied as it is', '{n} already {format}, copied as they are', { format: formatName(settings.format) }));
  if (results.unreadable) bits.push(tn(results.unreadable, '{n} could not be read', '{n} could not be read'));
  if (results.unsaved) bits.push(tn(results.unsaved, '{n} could not be saved', '{n} could not be saved'));
  if (results.skipped) bits.push(tn(results.skipped, '{n} skipped', '{n} skipped'));
  const counts = listOf(bits);
  const title = results.stopped ? t('Stopped. {counts}', { counts })
    : saved ? t('Done. {counts}', { counts })
      : t('Nothing converted. {counts}', { counts });

  let where = saved ? savedWhere(settings, results) : '';
  if (results.skipReasons.has('exists') || results.skipReasons.has('original')) {
    // The setting and its choice are named in the words the settings show.
    const hint = t('To convert the skipped ones too, choose "{choice}" under "{setting}", or another folder to save to.', { choice: t('Keep both'), setting: t('If a file already exists') });
    where = where ? t('{saved}. {hint}', { saved: where, hint }) : hint;
  }

  const oneFolder = results.folders.size === 1 && !results.besideCount && !settings.outDir;
  run.done({
    title,
    detail: results.converted
      ? t('{size} of {format} in {time}', { size: formatBytes(results.bytesOut), format: formatName(settings.format), time: formatDuration(elapsed) })
      : '',
    where,
    // Nothing written, nothing to show; stopped or nothing converted did not
    // get all the way.
    reveal: !!results.firstOutput,
    // When they all went into one new folder, the button shows the folder.
    revealLabel: oneFolder ? t('Show me the folder') : t('Show me the file'),
    tone: results.stopped || !saved ? 'over' : '',
  });
  showRun();
}

// What the kit's run part shows: idle, working, done or failed.
const runState = () => $('run').dataset.state;

function startConvert() {
  if (state.running || !state.files.length) return;
  convertAll().catch((err) => {
    // Anything that stops the whole run (the workers would not start, the
    // run could not be set up) lands here, with Try again. The queue painted
    // for the run goes: its half-run rows would sit under the failure.
    run.queue([]);
    run.failed(t('The photos could not be converted: {reason}', { reason: plainError(err) }));
    updatePlanNote();
  });
}

// ----------------------------------------------------------------- wiring ---

const SAY_DROP = t('Drop photos or a folder to convert');
const HOW_IT_WORKS = 'https://ponderdev.com/tools/just-jpeg/how-it-works';

function resetToStart() {
  if (state.running) return;
  familyHint.clear();
  state.files = [];
  state.folderName = null;
  state.outputDir = flowDir;
  state.results = null;
  state.inputs = [];
  state.lastRun = null;
  setOutputLabel(flowDir || t('Next to each original'));
  updateOutputButtons();
  $('where-field').hidden = true;
  // A new batch starts from the usual settings, not the last one's, so nothing
  // is carried over that the person cannot see. (Save next to the originals
  // instead is the one choice kept, as it always was: it is stored.)
  format.set('jpeg');
  $('quality').value = '85';
  $('quality-value').textContent = '85';
  $('size').value = '0';
  $('existing').value = 'skip';
  $('keep-metadata').checked = true;
  $('keep-date').checked = true;
  $('max-quality').checked = false;
  if (sideTabs) sideTabs.set('convert');
  updateFormatHint();
  run.reset();
  start.reset();
  $('plan-note').textContent = '';
}

// Opened by a flow for one step: handed-in files take the dropped-file path, a bar says where this
// is, and Done and Skip answer (the kit's turn part). In a flow the results go into the flow's own
// folder (main makes sure of it), which the Save line then shows. Outside a flow it does nothing.
let belt = { made() {} };
let flowDir = null;

function wire() {
  start = Kit.start($('start'), {
    name: 'Just JPEG',
    version: window.ponder.version,
    line: t('Turns photos from any camera into JPEG.'),
    icon: 'photos',
    say: t('Drop your photos or a folder here'),
    choose: CHOOSE_LABEL,
    also: window.ponder.folderButton ? { label: t('Choose a folder'), onClick: pickFolderAndAdd, change: t('Change folder') } : null,
    changeLabel: t('Change photos'),
    takes: t('HEIC, HEIF, DNG and camera RAW, plus JPEG, PNG, TIFF and WebP'),
    onChoose: pickAndAdd,
    // Use it with your assistant: the tool's own SKILL.md, and what a skill is.
    skill: {
      copy: () => window.ponder.skill(),
      about: () => window.ponder.openExternal(HOW_IT_WORKS),
    },
    // A drop on the zone is caught by the veil below, which takes drops on
    // the whole window, so it is not handled twice.
  });
  start.buttons.choose.id = 'btn-choose';
  start.buttons.change.id = 'btn-change';
  if (start.buttons.also) start.buttons.also.id = 'btn-choose-folder';
  if (start.buttons.changeAlso) start.buttons.changeAlso.id = 'btn-change-folder';
  familyHint = Kit.hint($('family-hint'), { open: (id) => window.ponder.openSibling(id) });

  // Without this the window just navigates to the dropped file.
  // Not while a run goes: there is no veil and no drop then (the cursor shows
  // it is refused), and the drop listener below says why.
  veil = Kit.veil({
    say: SAY_DROP,
    icon: 'photos',
    when: () => !state.running,
    onDrop: (files) => addPaths(files.map((f) => window.ponder.pathForFile(f)).filter(Boolean)),
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (state.running && e.dataTransfer && [...e.dataTransfer.types].includes('Files')) {
      $('plan-note').textContent = t('Wait for this run to finish first.');
    }
  });

  Kit.footer($('footer'), {
    onSite: () => window.ponder.openExternal('https://ponderdev.com'),
    onLicences: () => window.ponder.licenses(),
  });

  run = Kit.run($('run'), {
    onCancel: () => {
      if (!state.running) return;
      state.cancelled = true;
      if (state.repaint) state.repaint();
    },
    onReveal: () => {
      const r = state.results;
      if (!r) return;
      // One new results folder: show it. Otherwise the first file saved.
      if (r.folders.size === 1 && !r.besideCount && r.firstOutput) window.ponder.reveal([...r.folders][0]);
      else if (r.firstOutput) window.ponder.reveal(r.firstOutput);
    },
    onAgain: resetToStart,
    onRetry: startConvert,
  });
  // The queue is a list of content: it may scroll in its own box, and says so.
  const queueBox = $('run').querySelector('.k-run-queue');
  if (queueBox) { queueBox.id = 'run-queue'; queueBox.dataset.kScrolls = ''; }


  format = Kit.segmented($('seg-format'), [['jpeg', 'JPEG'], ['png', 'PNG']], {
    value: 'jpeg',
    onChange: updateFormatHint,
  });

  $('quality').addEventListener('input', (e) => {
    $('quality-value').textContent = e.target.value;
  });

  $('max-quality').addEventListener('change', updatePlanNote);

  // The settings in tabs, so each tab and the main button show whole in the
  // window at its opening size and at its smallest height.
  sideTabs = Kit.tabs($('side-tabs'), [['convert', t('Convert to')], ['size', t('Size')], ['save', t('Save')], ['keep', t('Keep')]], {
    value: sideTab,
    onChange: (v) => { sideTab = v; },
    panels: { convert: $('panel-convert'), size: $('panel-size'), save: $('panel-save'), keep: $('panel-keep') },
  });

  $('btn-output').addEventListener('click', async () => {
    const dir = await window.ponder.pickOutput();
    if (dir) {
      state.outputDir = dir;
      updateWhere();
    }
  });

  // Back to the default: next to each original, or a folder's new folder beside it.
  $('btn-output-clear').addEventListener('click', () => {
    state.outputDir = null;
    updateWhere();
  });

  $('beside').addEventListener('change', () => {
    settings.set('beside', $('beside').checked);
    updateWhere();
  });

  $('btn-convert').addEventListener('click', startConvert);
  belt = Kit.turn({
    bridge: window.ponder.turn,
    onFiles: (paths, admitted, info) => {
      if (info && info.workDir) { flowDir = info.workDir; state.outputDir = flowDir; }
      addPaths(paths);
    },
  });
}

// ------------------------------------------------- across a language switch ---

/*
 * Picking another language reloads the window, which would drop what is on
 * screen. Told just before, this keeps what was chosen (the photos as what
 * was dropped or picked, the settings) and the results of a finished run,
 * once, for the page that loads next to put back in the new language. Photos
 * are not trusted from here: they go back through addPaths, the way a drop
 * does, so main scans them again. The queue's own notes are said in the old
 * language, so they are not kept; the counts and where the files went are.
 */
function keepForSwitch() {
  if (state.running || !state.files.length || !state.inputs.length) return;
  const r = state.results;
  const last = state.lastRun;
  carried.set('carry', {
    inputs: state.inputs,
    outputDir: state.outputDir,
    format: format.get(),
    quality: $('quality').value,
    size: $('size').value,
    existing: $('existing').value,
    keepMetadata: $('keep-metadata').checked,
    keepDate: $('keep-date').checked,
    maxQuality: $('max-quality').checked,
    tab: sideTab,
    result: r && last ? {
      elapsed: last.elapsed,
      settings: last.settings,
      results: { ...r, skipReasons: [...r.skipReasons], folders: [...r.folders] },
    } : null,
  });
}

async function restore() {
  const carry = carried.get('carry');
  carried.set('carry', {});
  if (!carry || !Array.isArray(carry.inputs) || !carry.inputs.length) return;
  try {
    await addPaths(carry.inputs.map(String));
    if (!state.files.length) { start.error(''); return; }
    if (typeof carry.outputDir === 'string' && carry.outputDir) state.outputDir = carry.outputDir;
    if (carry.format === 'png' || carry.format === 'jpeg') format.set(carry.format);
    const quality = Number(carry.quality);
    if (quality >= 1 && quality <= 100) { $('quality').value = String(quality); $('quality-value').textContent = String(quality); }
    if ([...$('size').options].some((o) => o.value === String(carry.size))) $('size').value = String(carry.size);
    if ([...$('existing').options].some((o) => o.value === carry.existing)) $('existing').value = carry.existing;
    $('keep-metadata').checked = carry.keepMetadata !== false;
    $('keep-date').checked = carry.keepDate !== false;
    $('max-quality').checked = carry.maxQuality === true;
    if (['convert', 'size', 'save', 'keep'].includes(carry.tab)) sideTabs.set(carry.tab);
    updateWhere();
    updateFormatHint();
    updatePlanNote();
    const done = carry.result;
    if (done && done.results && !state.running) {
      const r = done.results;
      state.results = { ...r, skipReasons: new Set(r.skipReasons), folders: new Set(r.folders) };
      state.lastRun = { elapsed: Number(done.elapsed) || 0, settings: done.settings };
      showDone(state.results, state.lastRun.elapsed, done.settings);
      updatePlanNote();
    }
  } catch (err) { /* nothing to put back; the start screen is there */ }
}

(async function boot() {
  wire();
  const info = await window.ponder.info();
  state.cores = info.cores;
  document.title = `Just JPEG ${Kit.versionLabel(info.version)}`;
  await restore();
})();

// The run's card sits under Convert, which is at the foot of the settings:
// bring it into view when a run starts and when it ends. Once now and once
// when the card has finished settling, so it is whole above the footer.
function showRun() {
  const go = (behavior) => $('run').scrollIntoView({ block: 'nearest', behavior });
  go('smooth');
  setTimeout(() => go('auto'), 450);
}
