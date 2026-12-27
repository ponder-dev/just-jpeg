'use strict';
process.env.KIT_NO_EXTERNAL = '1';   // never the person's real browser: the kit's guard records every external open instead
/*
 * The real app, offscreen: the bundled main and preload (app/), the real page,
 * the real conversion worker, and a REAL folder dropped on the window through
 * Chromium's own drop path (CDP Input.dispatchDragEvent), the path a drag from
 * Finder, Explorer or a Linux file manager takes. Nothing is stood in for but
 * the system's folder chooser, which cannot be driven.
 *
 *   npm run bundle && node scripts/kit/electron.cjs test/window.test.cjs
 */

const { app, BrowserWindow, dialog } = require('electron');
const { fitCheck } = require('../scripts/kit/window-test.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zipTiff } = require('./broken-fixtures.cjs');

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'justjpeg-window-')));
// Its own user data: another running copy cannot take the single-instance lock.
const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'justjpeg-window-userdata-'));
app.setPath('userData', USER_DATA);
// Clean-up never throws: on Windows the app still holds its user data while it
// exits, and an error thrown here became a dialog box that waited for a click,
// so the test never ended (the "hang" in the packaged Windows app).
process.on('exit', () => {
  for (const d of [ROOT, ROOT + '-picked', ROOT + '-switch', USER_DATA]) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* left for the system's temp clean-up */ }
  }
});
process.env.JUSTJPEG_TEST_OFFSCREEN = '1';

const FIXTURES = path.join(__dirname, 'fixtures');
const photo = (...to) => { fs.mkdirSync(path.dirname(path.join(...to)), { recursive: true }); fs.copyFileSync(path.join(FIXTURES, 'sample.png'), path.join(...to)); };

// The folder chooser answers from here; what it was asked for is kept.
const asked = [];
let answer = [];
dialog.showOpenDialog = async (...args) => {
  asked.push(args.at(-1));
  return { canceled: !answer.length, filePaths: answer };
};

require('../app/main.cjs');
if (!require('electron').shell.openExternal.kitGuard) throw new Error('shell.openExternal is not guarded, so a click in this test could open the real browser (KIT_NO_EXTERNAL and the kit guard in scripts/kit/window-test.cjs)');

// The folder for screenshots, if one is given after this file's name; switches
// such as --no-sandbox may come before it, so its place in argv is not fixed.
const shots = (() => {
  const at = process.argv.findIndex((a) => /window\.test\.cjs$/.test(a));
  const next = at >= 0 ? process.argv[at + 1] : undefined;
  return next && !next.startsWith('-') ? next : undefined;
})();
let failures = 0;
function check(ok, what, got) {
  if (!ok) failures++;
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${what}${ok || got === undefined ? '' : `  (got ${JSON.stringify(got)})`}`);
}
const names = (dir) => fs.readdirSync(dir).sort();
const tree = (dir, base = dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name))])).sort();

app.whenReady().then(async () => {
  let win = null;
  for (let i = 0; i < 100 && !win; i++) { win = BrowserWindow.getAllWindows()[0]; if (!win) await new Promise((r) => setTimeout(r, 50)); }
  if (!win) throw new Error('the app opened no window');
  const problems = [];
  win.webContents.on('console-message', (_e, level, message) => { if (level >= 3) problems.push(message); });
  await new Promise((r) => { if (win.webContents.isLoading()) win.webContents.once('did-finish-load', r); else r(); });
  await new Promise((r) => setTimeout(r, 800));

  const js = (code) => win.webContents.executeJavaScript(code);
  const until = async (cond, s, what) => {
    const end = Date.now() + s * 1000;
    while (!(await js(cond))) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const text = (sel) => js(`(document.querySelector(${JSON.stringify(sel)}) || {}).textContent`);
  const shown = (sel) => js(`(() => { const n = document.querySelector(${JSON.stringify(sel)}); return !!(n && n.offsetParent); })()`);
  const runState = () => js("document.getElementById('run').dataset.state");

  // A real drop of paths onto the window.
  const cdp = win.webContents.debugger;
  cdp.attach('1.3');
  // Waits for the file row to change (a drop can land on a window that already
  // holds something: on Windows and Linux the Choose a folder step leaves one in).
  async function drop(...paths) {
    const was = await js("(() => { const n = document.querySelector('#start.landed .k-file'); return n ? n.textContent : ''; })()");
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await cdp.sendCommand('Input.dispatchDragEvent', { type, x: 360, y: 300, data: { items: [], files: paths, dragOperationsMask: 1 } });
    }
    await until(`(() => { const n = document.querySelector('#start.landed .k-file'); return (n && n.textContent !== ${JSON.stringify(was)}) || document.querySelector('#start .k-error').textContent !== ''; })()`, 20, 'the drop to land');
  }
  async function convert() {
    await js("document.getElementById('btn-convert').click()");
    await until("document.getElementById('run').dataset.state === 'done' || document.getElementById('run').dataset.state === 'failed'", 120, 'the run to end');
  }
  const startAgain = () => js("document.querySelector('#run .k-run-done-actions .linky').click()");

  console.log('\n  Just JPEG, the real app');

  // The start screen, by platform: a Mac's one picker takes files and folders;
  // Windows and Linux get Choose a folder beside a main button that says photos.
  const mac = process.platform === 'darwin';
  check(await text('#btn-choose') === (mac ? 'Choose photos or folders' : 'Choose photos'), 'the main button says what it picks on this platform', await text('#btn-choose'));
  check(mac ? !(await js("!!document.getElementById('btn-choose-folder')")) : await shown('#btn-choose-folder'), mac ? 'a Mac has no Choose a folder button' : 'Windows and Linux have Choose a folder');
  if (!mac) check(await text('#btn-choose-folder') === 'Choose a folder', 'and it is called Choose a folder');
  check(await text('#start .k-zone-say') === 'Drop your photos or a folder here', 'the drop line says a folder can be dropped');

  // The window's language: the bridge tells main the language and
  // opens the tool's issue page for a wrong translation; main answers the
  // language it is told; the licences lead the footer's left place, which the
  // language button shares, then the promise, then the credit.
  const lang = await js(`(() => {
    const kids = [...document.querySelectorAll('footer > *')].map((n) => n.id || n.className);
    const left = document.querySelector('footer > .k-footer-start');
    return {
      bridge: typeof window.ponder.language === 'function' && typeof window.ponder.translationMistake === 'function' && typeof window.ponder.reloadWindow === 'function',
      sibling: typeof window.ponder.openSibling === 'function',
      licencesFirst: kids.join(',') === 'k-footer-start,k-footer-promise,site' && !!left && !!left.firstElementChild && left.firstElementChild.id === 'licences',
      offered: window.Kit.offered().map(([code]) => code),
      languageButton: !!document.getElementById('language'),
      lang: window.Kit.lang,
    };
  })()`);
  check(lang.bridge, 'the bridge has language, translationMistake and reloadWindow', lang);
  check(lang.sibling, 'the bridge has openSibling (the kit\'s family hints)', lang);
  check(lang.licencesFirst, 'the footer is the licences (with the language), then the promise, then the credit', lang);
  check(lang.languageButton === (lang.offered.length > 1), 'the language button shows only when more than one language is offered', lang);
  check(await js(`window.ponder.language(${JSON.stringify(lang.lang)})`) === lang.lang, 'main takes the window\'s language', lang.lang);

  // Picking a language in the footer changes the window. The page cannot
  // reload itself where navigation is refused, so main reloads it (the
  // bridge's reloadWindow); the words must come out in the language picked.
  if (lang.offered.includes('es')) {
    const es = (() => { const w = {}; new Function('window', 'module', fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'strings.js'), 'utf8'))(w); return w.KitStrings; })().es;   // the built strings: every sentence the window says, the kit's shared ones too
    const spanish = mac ? es['Choose photos or folders'] : es['Choose photos'];
    // Real work on screen first: a folder of photos, settings changed, a
    // finished run. The switch must put all of it back, in the new language.
    const trip = path.join(ROOT + '-switch', 'Trip');
    photo(trip, 'one.png');
    photo(trip, 'two.png');
    await drop(trip);
    await js(`(() => { document.getElementById('quality').value = '70'; document.getElementById('size').value = '2000';
      document.getElementById('existing').value = 'rename'; document.getElementById('keep-date').checked = false; })()`);
    await convert();
    const before = await js(`({ title: document.querySelector('#run .k-run-done-title').textContent, where: document.querySelector('#run .k-run-done-where').textContent,
      count: (document.querySelector('#run .k-run-done-title').textContent.match(/\\d+/) || [''])[0] })`);
    check(/Trip \(JPEG\)/.test(before.where) && before.count === '2', 'a finished run is on screen before the switch', before);
    await js("document.getElementById('language').click()");
    await js("document.querySelector('.k-menu [data-value=\"es\"]').click()");
    const end = Date.now() + 10000;
    let said = '';
    while (Date.now() < end) {
      try { said = await text('#btn-choose'); } catch { /* between loads */ }
      if (said === spanish) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    check(said === spanish, 'picking Español in the footer changes the window\'s words', said);
    check(await js('document.documentElement.lang') === 'es', 'and the page says it is Spanish');
    // The language switch keeps the person's work.
    await until("document.getElementById('run').dataset.state === 'done'", 10, 'the finished run to come back');
    const after = await js(`({ landed: document.getElementById('start').classList.contains('landed'), name: (document.querySelector('#start .k-file-name') || {}).textContent,
      title: document.querySelector('#run .k-run-done-title').textContent, where: document.querySelector('#run .k-run-done-where').textContent,
      button: document.querySelector('#run .k-run-done-actions .btn').textContent,
      quality: document.getElementById('quality').value, size: document.getElementById('size').value, existing: document.getElementById('existing').value,
      keepDate: document.getElementById('keep-date').checked, keepMetadata: document.getElementById('keep-metadata').checked })`);
    check(after.landed && after.name === 'Trip', 'after the switch the same folder is still in the queue', after);
    check(after.quality === '70' && after.size === '2000' && after.existing === 'rename' && after.keepDate === false && after.keepMetadata === true, 'and the settings are as they were', after);
    check(after.title !== before.title && (after.title.match(/\d+/) || [''])[0] === before.count, 'and the finished run shows the same count, in Spanish', after.title);
    check(/Trip \(JPEG\)/.test(after.where) && after.button === es['Show me the folder'], 'and where the files went, with Show me working, in Spanish', after);
    await js('window.localStorage.clear()');
    await js('window.ponder.reloadWindow()');
    for (let i = 0; i < 100 && (await text('#btn-choose').catch(() => '')) === spanish; i++) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 500));
    check(await js('document.documentElement.lang') === 'en', 'cleared, the next load is English again', await js('document.documentElement.lang'));
  }

  // The title strip: under the traffic lights on a Mac; on Windows and Linux
  // the app's own dark title bar, the system buttons' height, with the
  // window's name in it (the kit's frame, decided 2026-11-20). A pre-release
  // build says so beside its coming version, in the title too.
  const version = require('../package.json').version;
  const strip = await js(`(() => { const t = document.querySelector('.titlebar'); const n = t && t.querySelector('.k-titlebar-name');
    return t ? { h: t.offsetHeight, name: n ? n.textContent : null, title: document.title, shown: (document.querySelector('.k-version') || {}).textContent } : null; })()`);
  if (mac) check(strip && strip.h === 28 && strip.name === null, 'on a Mac the strip sits under the traffic lights', strip);
  else check(strip && strip.h === 32 && strip.name === strip.title && /^Just JPEG/.test(strip.title), 'the app draws its own title bar with its name', strip);
  const label = /-/.test(version) ? `${version.split('-')[0]} (pre-release)` : version;
  check(strip && strip.shown === label && strip.title === `Just JPEG ${label}`, 'the version beside the name and in the title says pre-release on a pre-release build', strip);

  // What each picker asks the system for.
  answer = [];
  await js('window.ponder.pickInput()');
  await js('window.ponder.pickFolder()');
  check(JSON.stringify(asked[0].properties) === JSON.stringify(mac ? ['openFile', 'openDirectory', 'multiSelections'] : ['openFile', 'multiSelections']), 'the photo picker takes files (and folders on a Mac)', asked[0].properties);
  check(JSON.stringify(asked[1].properties) === JSON.stringify(['openDirectory', 'multiSelections']), 'the folder picker takes folders only', asked[1].properties);
  if (!mac) {
    // Beside the root, not in it: the parent-folder drop later counts what the root holds.
    const holder = path.join(ROOT + '-picked', 'picked');
    photo(holder, 'p.png');
    answer = [holder];
    await js("document.getElementById('btn-choose-folder').click()");
    await until("document.getElementById('start').classList.contains('landed')", 20, 'Choose a folder to bring a folder in');
    check(await text('#start .k-file-name') === 'picked', 'Choose a folder brings the folder in', await text('#start .k-file-name'));
    await js("document.querySelector('#start .k-file .linky, #btn-change') && document.getElementById('btn-change').click()");
    answer = [];
  }

  // A real folder dropped: nested photos, a note, and a Mac's ._ file.
  const holiday = path.join(ROOT, 'Holiday');
  photo(holiday, 'beach.png');
  photo(holiday, 'trip', 'hike.png');
  // Already a JPEG: copied into the results folder as it is, so it is complete.
  fs.copyFileSync(path.join(FIXTURES, 'plain.jpg'), path.join(holiday, 'sunset.jpg'));
  fs.writeFileSync(path.join(holiday, 'notes.txt'), 'not a photo');
  fs.writeFileSync(path.join(holiday, '._beach.png'), 'apple double');
  const before = tree(holiday);
  // A results folder of an earlier run, inside the one dropped, is passed over.
  photo(holiday, 'Old (JPEG)', 'old.png');

  await drop(holiday);
  check(await text('#start .k-file-name') === 'Holiday', 'a dropped folder comes in by its name', await text('#start .k-file-name'));
  const facts = await text('#start .k-file-facts');
  check(/^3 photos · /.test(facts), 'only its photos count: not the note, the ._ file or an earlier results folder', facts);
  await js("!document.getElementById('side-tabs').hidden && document.querySelector('#side-tabs [data-value=\"save\"]').click()");
  check(await shown('#where-field'), 'Save next to the originals instead is offered with a folder in');
  await js("!document.getElementById('side-tabs').hidden && document.querySelector('#side-tabs [data-value=\"convert\"]').click()");
  check(await js("document.getElementById('beside').checked") === false, 'and it is off by default');
  check(await text('#output-label') === 'In a new folder beside the original', 'Save to says a new folder', await text('#output-label'));
  check(/Holiday \(JPEG\)/.test(await text('#where-hint')), 'the hint says where they go otherwise', await text('#where-hint'));

  // The smallest height the window allows (560): the settings sit in tabs,
  // nothing runs past the fold, and Convert stays in view.
  {
    const was = win.getContentSize();
    win.setContentSize(720, 560);
    await new Promise((r) => setTimeout(r, 400));
    const small = await js(`(() => { const app = document.getElementById('app');
      const b = document.getElementById('btn-convert').getBoundingClientRect();
      return { bottom: Math.round(b.bottom), top: Math.round(b.top), view: Math.round(Math.min(innerHeight, app.getBoundingClientRect().bottom)), scrolls: app.scrollHeight > app.clientHeight }; })()`);
    win.setContentSize(...was);
    await new Promise((r) => setTimeout(r, 300));
    check(!small.scrolls, 'at the smallest height nothing runs past the fold: the settings are in tabs', small);
    check(small.bottom <= small.view && small.top >= 0, 'in a short window Convert stays in view', small);
  }

  await convert();
  check(await runState() === 'done', 'the run ends done', await runState());
  const into = path.join(ROOT, 'Holiday (JPEG)');
  check(await text('#run .k-run-done-where') === 'Saved 3 files in Holiday (JPEG)', 'the done card says where they went', await text('#run .k-run-done-where'));
  check(JSON.stringify(tree(into)) === JSON.stringify(['beach.jpg', 'sunset.jpg', path.join('trip', 'hike.jpg')]), 'results are in the new folder, subfolders mirrored, names kept with .jpg', tree(into));
  check(fs.readFileSync(path.join(into, 'sunset.jpg')).equals(fs.readFileSync(path.join(FIXTURES, 'plain.jpg'))), 'a photo already a JPEG is copied in as it is');
  check(await text('#run .k-run-done-title') === 'Done. 2 photos converted, 1 already JPEG, copied as it is', 'the done card says how many were converted and how many were already fine', await text('#run .k-run-done-title'));
  check(JSON.stringify(tree(holiday)) === JSON.stringify([...before, path.join('Old (JPEG)', 'old.png')].sort()), 'the folder itself is untouched');
  check(await text('#run .k-run-done-actions .btn') === 'Show me the folder', 'the button says Show me the folder', await text('#run .k-run-done-actions .btn'));

  // Again: a taken name gets " 2", and the first results folder is left alone.
  await startAgain();
  await drop(holiday);
  await convert();
  check(await text('#run .k-run-done-where') === 'Saved 3 files in Holiday (JPEG) 2', 'a second run goes in Holiday (JPEG) 2', await text('#run .k-run-done-where'));
  check(fs.existsSync(path.join(ROOT, 'Holiday (JPEG) 2', 'trip', 'hike.jpg')) && tree(into).length === 3, 'and the first results are untouched');

  // Dropped with its results folder beside it, from the parent: passed over.
  await startAgain();
  await drop(ROOT);
  check(/^3 photos · /.test(await text('#start .k-file-facts')), 'the results folders beside are never taken in again from the parent (only Holiday\'s own 3)', await text('#start .k-file-facts'));
  await startAgain();

  // Save next to the originals instead: kept, and results sit beside each original.
  await drop(holiday);
  await js("document.getElementById('beside').click()");
  check(/beside its original/.test(await text('#where-hint')), 'ticking it changes the hint', await text('#where-hint'));
  await convert();
  check((await text('#run .k-run-done-where')).startsWith('Saved next to the originals in Holiday'), 'the done card says they went next to the originals', await text('#run .k-run-done-where'));
  check(!fs.existsSync(path.join(holiday, 'sunset 2.jpg')) && (await text('#run .k-run-done-title')).includes('1 skipped'), 'beside the originals nothing is copied: the JPEG is left alone, as ever', await text('#run .k-run-done-title'));
  check(fs.existsSync(path.join(holiday, 'beach.jpg')) && fs.existsSync(path.join(holiday, 'trip', 'hike.jpg')), 'each result is beside its original');
  check(!fs.existsSync(path.join(ROOT, 'Holiday (JPEG) 3')), 'and no new results folder was made');
  check(await text('#run .k-run-done-actions .btn') === 'Show me the file', 'the button says Show me the file');
  check(await js("JSON.stringify(localStorage).includes('justjpeg')"), 'the choice is kept');
  await startAgain();
  // Clear what the beside run left, so the next step starts from the originals.
  fs.rmSync(path.join(holiday, 'beach.jpg'));
  fs.rmSync(path.join(holiday, 'trip', 'hike.jpg'));
  await drop(holiday);
  check(await js("document.getElementById('beside').checked"), 'and still ticked on the next folder');
  await js("document.getElementById('beside').click()");
  await startAgain();

  // A chosen output folder wins, with the folder's subfolders mirrored inside.
  const chosen = path.join(ROOT, 'Chosen');
  fs.mkdirSync(chosen);
  answer = [chosen];
  await drop(holiday);
  await js("document.getElementById('btn-output').click()");
  await until(`document.getElementById('output-label').textContent === ${JSON.stringify(chosen)}`, 10, 'the chosen folder');
  check(await js("document.getElementById('beside').disabled"), 'with a folder chosen, the tick is off the table');
  await convert();
  check(await text('#run .k-run-done-where') === `Saved to ${chosen}`, 'the done card names the chosen folder', await text('#run .k-run-done-where'));
  check(JSON.stringify(tree(chosen)) === JSON.stringify(['beach.jpg', 'sunset.jpg', path.join('trip', 'hike.jpg')]), 'a chosen folder wins, subfolders mirrored inside', tree(chosen));
  check(!fs.existsSync(path.join(ROOT, 'Holiday (JPEG) 3')), 'and no results folder is made');
  await startAgain();
  answer = [];

  // A file dropped on its own: beside it, no folder, and no tick offered.
  const single = path.join(ROOT, 'Single');
  photo(single, 'one.png');
  await drop(path.join(single, 'one.png'));
  check(!(await shown('#where-field')), 'a file on its own offers no folder choice');
  await convert();
  check(fs.existsSync(path.join(single, 'one.jpg')) && !fs.existsSync(path.join(ROOT, 'Single (JPEG)')), 'its result is beside it');
  await startAgain();

  // "Replace it" replaces only what Just JPEG made: its own one.jpg goes, a real
  // photo with the name stays and the result is " 2".
  check(/only files Just JPEG made/.test(await js("document.querySelector('#existing option[value=overwrite]').textContent")), 'the Replace it option says it replaces only files Just JPEG made');
  photo(single, 'two.png');
  fs.copyFileSync(path.join(FIXTURES, 'plain.jpg'), path.join(single, 'two.jpg'));
  const ownBefore = fs.readFileSync(path.join(single, 'one.jpg'));
  await js("(() => { const s = document.getElementById('existing'); s.value = 'overwrite'; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
  await drop(path.join(single, 'one.png'));
  await js("(() => { const s = document.getElementById('existing'); s.value = 'overwrite'; })()");
  await convert();
  check(!fs.existsSync(path.join(single, 'one 2.jpg')) && fs.existsSync(path.join(single, 'one.jpg')), 'Replace it replaces a file Just JPEG made: no one 2.jpg', names(single));
  await startAgain();
  await drop(path.join(single, 'two.png'));
  await js("document.getElementById('existing').value = 'overwrite'");
  await convert();
  check(fs.readFileSync(path.join(single, 'two.jpg')).equals(fs.readFileSync(path.join(FIXTURES, 'plain.jpg'))) && fs.existsSync(path.join(single, 'two 2.jpg')), 'Replace it keeps a real photo with the same name and writes two 2.jpg', names(single));
  void ownBefore;
  await startAgain();

  // Replace it, and another photo with a result's name: the result is kept.
  const twin = path.join(ROOT, 'Twin');
  fs.mkdirSync(twin);
  fs.copyFileSync(path.join(FIXTURES, 's1.heic'), path.join(twin, 'one.heic'));
  const oneBefore = fs.readFileSync(path.join(single, 'one.jpg'));
  answer = [single];
  await drop(path.join(twin, 'one.heic'));
  await js("document.getElementById('btn-output').click()");
  await until(`document.getElementById('output-label').textContent === ${JSON.stringify(single)}`, 10, 'the folder with one.jpg in it');
  await js("document.getElementById('existing').value = 'overwrite'");
  await convert();
  check(fs.readFileSync(path.join(single, 'one.jpg')).equals(oneBefore) && fs.existsSync(path.join(single, 'one 2.jpg')), 'Replace it keeps the result of another photo and writes one 2.jpg', names(single));
  check((await text('#run')).includes('one 2.jpg'), 'and the row says the name', await text('#run'));
  await startAgain();
  answer = [];
  await js("window.localStorage.clear()");
  await js('window.ponder.reloadWindow()');
  await new Promise((r) => setTimeout(r, 1500));

  // A photo cut short is damaged; with details off, nothing is copied in as it
  // is; and each result has its original's date.
  const asked2 = path.join(ROOT, 'Asked');
  fs.mkdirSync(asked2);
  fs.copyFileSync(path.join(FIXTURES, 'withexif.jpg'), path.join(asked2, 'tagged.jpg'));
  const whole = fs.readFileSync(path.join(FIXTURES, 'plain.jpg'));
  fs.writeFileSync(path.join(asked2, 'cut.jpg'), whole.subarray(0, Math.floor(whole.length / 2)));
  const then = new Date('2000-01-01T12:00:00Z');
  fs.utimesSync(path.join(asked2, 'tagged.jpg'), then, then);
  await drop(asked2);
  await js("document.getElementById('keep-metadata').checked = false");
  await convert();
  const got = path.join(ROOT, 'Asked (JPEG)');
  check(fs.existsSync(got) && names(got).join() === 'tagged.jpg', 'the cut photo is neither converted nor copied', fs.existsSync(got) && names(got));
  check(/damaged/.test(await text('#run')), 'and is reported as damaged', await text('#run'));
  check(fs.existsSync(path.join(got, 'tagged.jpg')) && !fs.readFileSync(path.join(got, 'tagged.jpg')).includes(Buffer.from('Exif')), 'details off: the JPEG is not copied in with them');
  check(fs.statSync(path.join(got, 'tagged.jpg')).mtime.getTime() === then.getTime(), 'the result has its original\'s date');
  await js("document.getElementById('keep-metadata').checked = true");
  await startAgain();

  // What only the decoder can tell is damaged is refused too.
  const broken = path.join(ROOT, 'Broken');
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, 'whole.tif'), zipTiff());
  fs.writeFileSync(path.join(broken, 'half.tif'), zipTiff(0.5));
  const dng = fs.readFileSync(path.join(FIXTURES, 'raw', 'adobe-dng-converter-canon5dm3.dng'));
  fs.writeFileSync(path.join(broken, 'end.dng'), dng.subarray(0, Math.floor(dng.length * 0.99)));
  await drop(broken);
  await convert();
  const mended = path.join(ROOT, 'Broken (JPEG)');
  check(fs.existsSync(mended) && names(mended).join() === 'whole.jpg', 'a broken TIFF and a DNG short of its end are not converted', fs.existsSync(mended) && names(mended));
  const rows = await text('#run');
  check(rows.includes("Couldn't be read. It is damaged, or not a photo.") && rows.includes('This RAW file is damaged or incomplete'), 'and each is said to be damaged', rows);
  await startAgain();

  // A WebP tagged to be turned comes out upright, as on the command line.
  const turned = path.join(ROOT, 'Turned');
  fs.mkdirSync(turned);
  fs.copyFileSync(path.join(FIXTURES, 'turned.webp'), path.join(turned, 'turned.webp'));
  await drop(turned);
  await convert();
  const up = require('electron').nativeImage.createFromPath(path.join(ROOT, 'Turned (JPEG)', 'turned.jpg')).getSize();
  check(up.width === 40 && up.height === 80, 'a WebP tagged to be turned comes out upright', up);
  await startAgain();

  // Files dropped beside photos that are not photos are named, a long list
  // shortened, and it all still fits the smallest window.
  const mixed = path.join(ROOT, 'Mixed');
  photo(mixed, 'beach.png');
  const others = ['notes.txt', 'ticket.pdf', 'a very long name of a spreadsheet from last summer holiday, the final one.xlsx', 'song.mp3', 'clip.gif'].map((n) => path.join(mixed, n));
  others.forEach((f) => fs.writeFileSync(f, 'x'));
  const sizeWas = win.getContentSize();
  win.setContentSize(560, 560);
  await new Promise((r) => setTimeout(r, 500));
  const measure = () => js("(() => { const m = document.getElementById('app'); const note = document.getElementById('plan-note').getBoundingClientRect(); const b = document.getElementById('btn-convert').getBoundingClientRect(); const f = document.querySelector('footer').getBoundingClientRect(); return { over: m.scrollHeight - m.clientHeight, note: note.height, clear: note.bottom <= b.top, button: b.bottom <= f.top + 1 }; })()");
  photo(mixed, 'first.png');
  await drop(path.join(mixed, 'first.png'));
  await new Promise((r) => setTimeout(r, 1000));
  const estimate = await measure();
  if (shots) fs.writeFileSync(path.join(shots, 'estimate-560x560.png'), (await win.webContents.capturePage()).toPNG());
  await drop(path.join(mixed, 'beach.png'), others[0]);
  await new Promise((r) => setTimeout(r, 300));
  check(await text('#plan-note') === 'notes.txt is not a picture Just JPEG converts', 'a file left out beside a photo is named', await text('#plan-note'));
  await drop(path.join(mixed, 'beach.png'), ...others);
  await new Promise((r) => setTimeout(r, 500));
  const said = await text('#plan-note');
  check(/^notes\.txt and 3 more are not pictures Just JPEG converts$/.test(said) && said.length < 140, 'a long list is shortened', said);
  await new Promise((r) => setTimeout(r, 1000));
  if (shots) fs.writeFileSync(path.join(shots, 'left-out-560x560.png'), (await win.webContents.capturePage()).toPNG());
  // The line takes the estimate's place, and nothing lies over either.
  const reach = await measure();
  const unhidden = (r) => r.note > 0 && r.over <= 0 && r.clear && r.button;
  check(unhidden(reach) && unhidden(estimate), 'at the smallest window the line shows whole above the button, as the estimate does', { reach, estimate });
  // Its pixels are the same with the button and its band taken away: nothing is painted over it.
  const at = await js("(() => { const r = document.getElementById('plan-note').getBoundingClientRect(); return { x: Math.floor(r.x), y: Math.floor(r.y), width: Math.floor(r.width), height: Math.floor(r.height) }; })()");
  const seen = (await win.webContents.capturePage(at)).toBitmap();
  await js("document.querySelector('.k-action').style.visibility = 'hidden'");
  await new Promise((r) => setTimeout(r, 500));
  const bare560 = (await win.webContents.capturePage(at)).toBitmap();
  await js("document.querySelector('.k-action').style.visibility = ''");
  const dimmed = seen.reduce((n, v, i) => n + (Math.abs(v - bare560[i]) > 24 ? 1 : 0), 0);
  check(seen.length === bare560.length && dimmed === 0, 'and nothing is painted over it', { dimmed, of: seen.length });
  await drop(path.join(mixed, 'beach.png'));
  await new Promise((r) => setTimeout(r, 300));
  check(!/not pictures?/.test(await text('#plan-note')), 'photos alone clear the line', await text('#plan-note'));
  win.setContentSize(...sizeWas);
  await new Promise((r) => setTimeout(r, 300));

  // A file named on its own that is not a photo is not taken.
  await drop(path.join(holiday, 'notes.txt'));
  check(/^No photos in there/.test(await text('#start .k-error')), 'a lone file of a kind it does not take is refused', await text('#start .k-error'));
  // A folder with no photos in it.
  const bare = path.join(ROOT, 'Bare');
  fs.mkdirSync(bare);
  fs.writeFileSync(path.join(bare, 'a.txt'), 'x');
  await drop(bare);
  check(/^No photos in there/.test(await text('#start .k-error')), 'a folder with no photos says so', await text('#start .k-error'));
  check(!(await shown('#family-hint')), 'a file that is neither photo nor video points to no sibling');

  // Family hint: a video is refused as before, with one line that
  // points to Just Fits; Try Just Fits asks main for that sibling by id, and
  // main opens its ponderdev.com page and nothing else (the system's browser
  // is stood in for, so nothing opens); a photo dropped next clears the line.
  const { shell } = require('electron');
  const opened = [];
  const realOpen = shell.openExternal;
  shell.openExternal = async (url) => { opened.push(url); };
  const clip = path.join(ROOT, 'clip.mp4');
  fs.writeFileSync(clip, 'not really a video');
  // The page scrolled down, so the line would land off screen: it is scrolled into view.
  await js("(() => { const s = document.createElement('div'); s.id = 'test-spacer'; s.style.height = '3000px'; document.getElementById('app').append(s); document.getElementById('app').scrollTop = 3000; })()");
  const away = await js("document.getElementById('app').scrollTop > 0");
  check(away === true, 'the page is scrolled down before the line shows');
  await drop(clip);
  await until("(() => { const h = document.getElementById('family-hint'); return !!(h && h.offsetParent); })()", 20, 'the family hint');
  const hint = await js(`(() => { const h = document.getElementById('family-hint'); const b = h.querySelector('.k-hint-go');
    return { text: (h.querySelector('span') || {}).textContent, button: b && b.textContent, sibling: b && b.dataset.sibling }; })()`);
  const inView = await js("(() => { const r = document.getElementById('family-hint').getBoundingClientRect(); const a = document.getElementById('app').getBoundingClientRect(); return r.top >= a.top - 2 && r.bottom <= a.bottom + 2; })()");
  check(inView === true, 'the line is scrolled into view when it appears');
  await js("document.getElementById('test-spacer').remove()");
  check(/^No photos in there/.test(await text('#start .k-error')), 'a video is refused as before', await text('#start .k-error'));
  check(hint.text === 'Just JPEG converts photos. To make a video small enough to send, try Just Fits.' && hint.button === 'Try Just Fits' && hint.sibling === 'justfits', 'and the line under it points to Just Fits', hint);
  await js("document.querySelector('#family-hint .k-hint-go').click()");
  await new Promise((r) => setTimeout(r, 200));
  check(opened.join(',') === 'https://ponderdev.com/justfits', 'Try Just Fits asks main to open Just Fits\' page', opened);
  check(await js("window.ponder.openSibling('https://example.com')") === false, 'main opens nothing for an address instead of a family id');
  shell.openExternal = realOpen;
  await drop(path.join(single, 'one.png'));
  await until("document.getElementById('start').classList.contains('landed')", 20, 'the photo to land');
  check(!(await shown('#family-hint')), 'a photo after it clears the line');
  // A Live Photo handed in whole: the .MOV beside its own photo is passed over
  // as ever, with no line about videos.
  const live = path.join(ROOT, 'Live');
  photo(live, 'IMG_0001.png');
  fs.writeFileSync(path.join(live, 'IMG_0001.MOV'), 'the moving half');
  await drop(path.join(live, 'IMG_0001.png'), path.join(live, 'IMG_0001.MOV'));
  await new Promise((r) => setTimeout(r, 300));
  check(!(await shown('#family-hint')), 'a Live Photo\'s .MOV beside its photo points to no sibling');

  // The settings never scroll out of sight: with a photo in, the settings show as
  // one plain panel at the opening size (tabs only when they do not fit) and the
  // main button is in view; at the smallest height they are tabs. Both again once a
  // run has finished (its card sits under the main button, in view).
  const SIZE = [720, 820];
  // A platform with larger type (Linux) needs more room, so the Mac keeps it
  // spare; Linux and Windows only have to fit.
  const SPARE_OPEN = process.platform === 'darwin' ? 90 : 0;
  const SPARE_SMALL = process.platform === 'darwin' ? 30 : 0;
  const MIN_HEIGHT = 560;
  const sizes = [SIZE, [SIZE[0], MIN_HEIGHT]];
  const roomy = [[SIZE[0], SIZE[1] - SPARE_OPEN], [SIZE[0], MIN_HEIGHT - SPARE_SMALL]];
  const settle = () => new Promise((r) => setTimeout(r, 400));
  const leastWas = win.getMinimumSize();
  win.setMinimumSize(0, 0);
  await drop(path.join(single, 'one.png'));
  await js("document.getElementById('where-field').hidden = false");
  win.setContentSize(SIZE[0], SIZE[1] - SPARE_OPEN);
  await settle();
  const plain = await js(`(() => { const row = document.getElementById('side-tabs'); const shown = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    return { rowHidden: row.hidden || row.getBoundingClientRect().height === 0, panels: ['panel-convert', 'panel-size', 'panel-save', 'panel-keep'].map(shown) }; })()`);
  // On a Mac the system font is larger, and at the opening size the settings
  // have always come up as tabs there (1.5.2 did too): tabs with one panel
  // showing are a layout that fits, and the fit check below holds either way.
  // Elsewhere the opening size must stay one plain panel.
  const macTabs = process.platform === 'darwin' && !plain.rowHidden && plain.panels.filter(Boolean).length === 1;
  if (macTabs) console.log('  note  on a Mac the settings open as tabs at the opening size');
  check(macTabs || (plain.rowHidden && plain.panels.every(Boolean)), 'at the opening size the settings are one plain panel (on a Mac, tabs that fit): no tab row, every panel showing', plain);
  const fit = await fitCheck(win, roomy);
  check(fit.length === 0, 'with a photo in, the settings and the main button fit at the opening size (with room for larger type) and at the smallest height', fit);
  win.setContentSize(SIZE[0], MIN_HEIGHT);
  await settle();
  const tabNames = await js("[...document.querySelectorAll('#side-tabs [role=tab]')].filter((b) => b.getBoundingClientRect().width > 0).map((b) => b.dataset.value)");
  check(tabNames.join() === 'convert,size,save,keep', 'at the smallest height the settings are four tabs: convert, size, save and keep', tabNames);
  win.setContentSize(SIZE[0], SIZE[1]);
  await settle();
  const shoot = async (label) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    for (const [w, h] of sizes) {
      win.setContentSize(w, h);
      await settle();
      fs.writeFileSync(path.join(shots, `${label}-${w}x${h}.png`), (await win.webContents.capturePage()).toPNG());
    }
    win.setContentSize(SIZE[0], SIZE[1]);
    await settle();
  };
  // A run at each size, as a person would meet it: the tool scrolls the card
  // into view when the run ends, so under the main button and wholly above the footer.
  let fresh = 0;
  const runAt = async (what, drops) => {
    for (const [w, h] of sizes) {
      win.setContentSize(w, h);
      await settle();
      await drops();
      await convert();
      await new Promise((r) => setTimeout(r, 1200));
      const gone = await js("!document.querySelector('#side-tabs [data-value=\"k-run\"]') && !document.querySelector('.k-run-away')");
      check(gone, `${what}: there is no run tab at ${w}x${h}`);
      const where = await js(`(() => { const c = document.querySelector('#run .k-run-done'); const b = document.getElementById('btn-convert').getBoundingClientRect();
        const r = c && c.getBoundingClientRect(); const f = document.getElementById('footer').getBoundingClientRect();
        return { cardTop: r && Math.round(r.top), cardBottom: r && Math.round(r.bottom), footerTop: Math.round(f.top), below: !!r && r.top >= b.bottom - 1 }; })()`);
      check(where.cardTop !== null && where.below && where.cardBottom <= where.footerTop + 1, `${what}: the done card sits under the main button, wholly in view, at ${w}x${h}`, where);
      if (shots) { fs.mkdirSync(shots, { recursive: true }); fs.writeFileSync(path.join(shots, `${what.split(' ')[0]}-${w}x${h}.png`), (await win.webContents.capturePage()).toPNG()); }
      const fitRun = await fitCheck(win, [[w, h - (h === SIZE[1] ? SPARE_OPEN : SPARE_SMALL)]]);
      check(fitRun.length === 0, `${what}: the settings and the main button fit at ${w}x${h}`, fitRun);
      await startAgain();
    }
    win.setContentSize(SIZE[0], SIZE[1]);
    await settle();
  };
  await shoot('photo');
  await runAt('done', async () => { const f = path.join(ROOT, 'Fresh', `p${++fresh}.png`); photo(f); await drop(f); });
  // After a folder run the queue list stays above the done card: a real run of
  // a folder of a dozen photos. The list may scroll in its own box (it says so);
  // the card, its buttons and every setting may not.
  const many = path.join(ROOT, 'Many');
  for (let i = 1; i <= 12; i++) photo(many, `IMG_${4400 + i}.png`);
  await runAt('folder run', async () => { await drop(many); });
  await drop(many);
  await convert();
  await new Promise((r) => setTimeout(r, 800));
  const rowCount = await js("document.querySelectorAll('#run .k-run-queue li').length");
  check(rowCount >= 4, 'a folder run leaves its queue of several rows above the done card', rowCount);
  const cut = await js("(() => { const q = document.querySelector('#run .k-run-queue'); return { scrolls: q ? q.hasAttribute('data-k-scrolls') : null, high: q ? q.getBoundingClientRect().height : 0 }; })()");
  check(cut.scrolls === true, 'the queue box says it scrolls', cut);
  win.setMinimumSize(...leastWas);
  await startAgain();


  // Your turn in a flow (CONTRACT.md section 13). The belt opens the window with --belt-turn <handoff.json>:
  // a handoff that is not understood leaves the start screen alone; a good one loads the photos as if
  // dropped and shows the bar; the results go into the flow's folder and nothing beside the originals;
  // Done writes the done file with the outputs, Skip writes skipped.
  {
    const belt = require('../app/main.cjs').turn();
    const bridgeTurn = await js("(() => { const t = window.ponder.turn; return t ? Object.keys(t).sort().join(',') + ':' + Object.values(t).every((f) => typeof f === 'function') : null; })()");
    check(bridgeTurn === 'answer,current,onTurn:true', 'the bridge has a turn of three functions: answer, current and onTurn', bridgeTurn);
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const flowRoot = path.join(ROOT + '-switch', 'flow');
    const run = path.join(flowRoot, 'run');
    const input = path.join(flowRoot, 'in');
    photo(input, 'a.png');
    photo(input, 'b.png');
    const files = [path.join(input, 'a.png'), path.join(input, 'b.png')];
    const handoff = (n, extra = {}) => {
      const work = path.join(run, `turn-${n}`);
      fs.mkdirSync(work, { recursive: true });
      const h = { schema: 'ponderdev.turn/1', flow: 'Photos for the web', step: n, of: 4, tool: 'justjpeg', files, address: null, args: [],
        workDir: work, done: path.join(run, `turn-${n}.done.json`), rest: [{ tool: 'justfits', mode: 'auto' }, { tool: 'justzip', mode: 'turn' }], ...extra };
      const file = path.join(run, `turn-${n}.json`);
      fs.writeFileSync(file, JSON.stringify(h));
      return { h, file };
    };
    const reopen = async () => { await win.loadFile(path.join(__dirname, '..', 'app', 'renderer', 'index.html')); await wait(800); };
    const bar = () => js(`(() => { const b = document.querySelector('.k-turn'); if (!b || b.hidden) return null;
      return { where: b.querySelector('.k-turn-where').textContent, next: b.querySelector('.k-turn-next').textContent,
        done: b.querySelector('.k-turn-done').disabled, skip: b.querySelector('.k-turn-skip').disabled, actions: !b.querySelector('.k-turn-actions').hidden,
        high: Math.round(b.getBoundingClientRect().height) }; })()`);
    try {
      // 1. Not understood: the app starts as it always did.
      const bad = handoff(1, { schema: 'ponderdev.turn/9' });
      check(!belt.take(['app', '--belt-turn', bad.file]), 'a handoff with another schema is not taken');
      check(!belt.take(['app', '--belt-turn', path.join(run, 'nothing.json')]), 'a handoff that is not there is not taken');
      check(!belt.take(['app', '--belt-turn']), 'a flag with no file is not taken');
      await reopen();
      check((await bar()) === null, 'a handoff that was not understood shows no bar');
      check(await js("!document.getElementById('start').classList.contains('landed')"), 'a handoff that was not understood leaves the start screen');
      check(belt.outputFor('x.jpg') === null, 'a handoff that was not understood offers no folder');

      // 2. A good one: loaded as if dropped, the bar says where this is, results go to the flow's folder.
      const one = handoff(2);
      check(belt.take(['app', '--belt-turn', one.file]), 'a good handoff is taken');
      await reopen();
      await until("document.getElementById('start').classList.contains('landed')", 20, 'the handed photos to land');
      check(await text('#start .k-file-name') === '2 photos', 'the handed photos land as if dropped', await text('#start .k-file-name'));
      let b = await bar();
      check(!!b && b.where === 'Step 2 of 4 in Photos for the web' && b.next === 'Next: Just Fits, then 1 more step', 'the bar says where this is and what comes next', b);
      check(!!b && b.done && b.actions, 'Done is asleep before there is a result', b);
      check(!!b && b.high <= 40, 'the bar is one slim strip', b);
      check(await text('#output-label') === one.h.workDir, 'the Save line shows the flow\'s folder', await text('#output-label'));
      // The bar costs the window nothing, at the opening size and at the smallest height, and the bar itself fits at the narrowest.
      win.setMinimumSize(0, 0);
      win.setContentSize(SIZE[0], SIZE[1] - SPARE_OPEN);
      await settle();
      const flowFit = await fitCheck(win, roomy);
      check(flowFit.length === 0, 'in a flow the settings and the main button fit at the opening size and at the smallest height', flowFit);
      const narrow = (await fitCheck(win, [[leastWas[0], leastWas[1]]])).filter((p) => /flow bar/.test(p));
      check(narrow.length === 0, 'in a flow the bar fits at the smallest window', narrow);
      win.setContentSize(SIZE[0], SIZE[1]);
      win.setMinimumSize(...leastWas);
      await settle();
      await convert();
      const made = names(one.h.workDir);
      check(made.join() === 'a.jpg,b.jpg', 'the results land in the flow\'s folder', made);
      check(names(input).join() === 'a.png,b.png', 'nothing is written beside the originals', names(input));
      b = await bar();
      check(!!b && !b.done, 'Done wakes up after the run', b);
      check(!fs.existsSync(one.h.done), 'the done file is not written before Done is pressed');
      await js("document.querySelector('.k-turn-done').click()");
      await until("/carries on/.test(document.querySelector('.k-turn-next').textContent)", 10, 'the bar to say the flow carries on');
      const o = fs.existsSync(one.h.done) ? JSON.parse(fs.readFileSync(one.h.done, 'utf8')) : null;
      check(!!o && o.schema === 'ponderdev.turn-done/1' && o.status === 'done' && o.outputs.length === 2 && o.outputs.every((p) => p.startsWith(fs.realpathSync(one.h.workDir))), 'Done writes the done file with both results', o);
      check(!fs.readdirSync(run).some((f) => f.endsWith('.tmp')), 'no .tmp file is left by the done file');
      check(!belt.active, 'the turn is closed after Done');

      // 3. Skip: nothing carried, nothing left in the folder.
      const two = handoff(3);
      check(belt.take(['app', '--belt-turn', two.file]), 'a second handoff is taken');
      await reopen();
      await until("document.getElementById('start').classList.contains('landed')", 20, 'the second handoff to land');
      b = await bar();
      check(!!b && b.where === 'Step 3 of 4 in Photos for the web', 'the second bar says its step', b);
      await js("document.querySelector('.k-turn-skip').click()");
      await until("/carries on/.test(document.querySelector('.k-turn-next').textContent)", 10, 'Skip to say the flow carries on');
      const sk = fs.existsSync(two.h.done) ? JSON.parse(fs.readFileSync(two.h.done, 'utf8')) : null;
      check(!!sk && sk.status === 'skipped' && sk.outputs.length === 0, 'Skip writes skipped with no outputs', sk);
      check(names(two.h.workDir).length === 0, 'a skipped step leaves nothing in the flow\'s folder', names(two.h.workDir));
    } catch (err) {
      check(false, 'your turn in a flow: ' + err.message);
    }
  }

  check(problems.length === 0, 'no errors in the page', problems);
  cdp.detach();
  console.log(`\n  ${failures ? `${failures} FAILED` : 'all passed'}\n`);
  app.exit(failures ? 1 : 0);
}).catch((err) => {
  console.error(`\n  window test: ${err.stack || err.message}\n`);
  app.exit(1);
});

setTimeout(() => { console.error('\n  Window test timed out after 4 minutes.\n'); app.exit(2); }, 4 * 60 * 1000);
