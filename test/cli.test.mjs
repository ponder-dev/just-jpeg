// The command line, end to end, as a subprocess.
//
//   node test/cli.test.mjs
//
// Real fixtures, the real binary, the way a terminal would run it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { inflateSync } from 'node:zlib';

import { hasMarkInBytes, markJpeg } from '../src/mark.js';
import { iccFromHeif } from '../src/exif.js';

const { zipTiff } = createRequire(import.meta.url)('./broken-fixtures.cjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(root, 'src', 'cli.mjs');
const FIX = path.join(root, 'test', 'fixtures');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justjpeg-cli-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

// The result lines of a --json run. Since 1.2.0 a done line follows them.
const results = (text) => text.trim().split('\n').map((l) => JSON.parse(l)).filter((o) => o.type === 'result');

const run = (args, opts = {}) =>
  execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', ...opts });

test('--help says what it does and does not do', () => {
  const out = run(['--help']);
  assert.match(out, /justjpeg <files or folders>/);
  assert.match(out, /camera RAW/i);
  assert.doesNotMatch(out, /No camera RAW here/i);
});

test('a HEIC becomes an upright JPEG with its metadata', () => {
  const src = path.join(dir, 'a.heic');
  fs.copyFileSync(path.join(FIX, 'withexif.heic'), src);
  const before = fs.readFileSync(src);

  const r = results(run([src, '--json']))[0];
  assert.equal(r.ok, true);
  // The fixture is portrait via EXIF orientation: upright means taller than wide.
  assert.ok(r.height > r.width, `should be upright, got ${r.width}x${r.height}`);

  const out = fs.readFileSync(r.out);
  assert.equal(out[0], 0xff); assert.equal(out[1], 0xd8);
  assert.ok(out.includes(Buffer.from('Exif')), 'EXIF should survive');
  assert.ok(before.equals(fs.readFileSync(src)), 'original must be untouched');
});

test('--strip removes the metadata', () => {
  const src = path.join(dir, 'b.heic');
  fs.copyFileSync(path.join(FIX, 'withexif.heic'), src);
  const r = results(run([src, '--strip', '--json']))[0];
  assert.ok(!fs.readFileSync(r.out).includes(Buffer.from('Exif')));
});

test('--size shrinks the long edge and no further', () => {
  const src = path.join(dir, 'c.heic');
  fs.copyFileSync(path.join(FIX, 's2.heic'), src);
  const r = results(run([src, '--size', '500', '--json']))[0];
  assert.equal(Math.max(r.width, r.height), 500);
});

test('a folder converts everything inside it', () => {
  const sub = path.join(dir, 'folder', 'nested');
  fs.mkdirSync(sub, { recursive: true });
  fs.copyFileSync(path.join(FIX, 'withexif.heic'), path.join(dir, 'folder', 'one.heic'));
  fs.copyFileSync(path.join(FIX, 'sample.png'), path.join(sub, 'two.png'));
  const lines = results(run([path.join(dir, 'folder'), '--beside', '--json']));
  assert.equal(lines.length, 2, 'both files, subfolder included');
  for (const l of lines) assert.equal(l.ok, true);
});

test('an existing output is renamed, never replaced', () => {
  const src = path.join(dir, 'd.heic');
  fs.copyFileSync(path.join(FIX, 'withexif.heic'), src);
  run([src, '--quiet']);
  const first = fs.readFileSync(path.join(dir, 'd.jpg'));
  run([src, '--quiet']);
  assert.ok(fs.readFileSync(path.join(dir, 'd.jpg')).equals(first), 'first output untouched');
  assert.ok(fs.existsSync(path.join(dir, 'd 2.jpg')), 'second run wrote a new name');
});

test('stdin to stdout pipes one image, whole, not cut off at 64KB', () => {
  // Node reads the child's stdout through a pipe, as `| cat` did: exiting early used to truncate it on macOS.
  const r = spawnSync(process.execPath, [CLI], {
    input: fs.readFileSync(path.join(FIX, 's2.heic')),
    stdio: ['pipe', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(r.status, 0);
  const b = r.stdout;
  assert.equal(b[0], 0xff); assert.equal(b[1], 0xd8);
  assert.ok(b.length > 65536, `got ${b.length} bytes`);
  assert.equal(b[b.length - 2], 0xff); assert.equal(b[b.length - 1], 0xd9);
});

test('--overwrite never replaces another original in the batch', () => {
  const pair = path.join(dir, 'pair');
  fs.mkdirSync(pair);
  fs.copyFileSync(path.join(FIX, 'withexif.heic'), path.join(pair, 'IMG_0001.HEIC'));
  fs.copyFileSync(path.join(FIX, 'withexif.jpg'), path.join(pair, 'IMG_0001.jpg'));
  const before = fs.readFileSync(path.join(pair, 'IMG_0001.jpg'));
  run([pair, '--beside', '--overwrite', '--quiet']);
  assert.deepEqual(fs.readFileSync(path.join(pair, 'IMG_0001.jpg')), before);
  assert.ok(fs.existsSync(path.join(pair, 'IMG_0001 2.jpg')));
});

test('an option missing its value, or a negative size, is refused', () => {
  const src = path.join(FIX, 'sample.png');
  for (const args of [[src, '-o'], [src, '--size', '-1'], [src, '-o', '--json']]) {
    assert.throws(() => run(args, { stdio: 'pipe' }), (e) => e.status === 2, args.join(' '));
  }
});

test('png output writes a png', () => {
  const src = path.join(dir, 'f.heic');
  fs.copyFileSync(path.join(FIX, 'withexif.heic'), src);
  const r = results(run([src, '-f', 'png', '--json']))[0];
  const b = fs.readFileSync(r.out);
  assert.equal(b[1], 0x50, 'PNG magic');
});

test('run again on a folder, its own results are left alone', () => {
  const again = path.join(dir, 'again');
  fs.mkdirSync(again);
  fs.copyFileSync(path.join(FIX, 'withexif.heic'), path.join(again, 'shot.heic'));
  run([again, '--beside', '--quiet']);
  const made = fs.readFileSync(path.join(again, 'shot.jpg'));
  const lines = run([again, '--beside', '--json']).trim().split('\n').map((l) => JSON.parse(l));
  const skip = lines.find((l) => l.type === 'skip');
  assert.equal(skip.reason, 'earlier-output');
  assert.equal(path.basename(skip.input), 'shot.jpg');
  assert.equal(path.basename(skip.from), 'shot.heic');
  assert.ok(!results(lines.map((l) => JSON.stringify(l)).join('\n')).some((r) => path.basename(r.input) === 'shot.jpg'));
  assert.deepEqual(fs.readFileSync(path.join(again, 'shot.jpg')), made);
  assert.ok(!fs.readdirSync(again).some((f) => f.startsWith('shot 2 ')), 'no result made from a result');
  // Into another folder nothing is skipped: shot.heic, shot.jpg and the
  // second run's shot 2.jpg all convert.
  const out = path.join(dir, 'again-out');
  assert.equal(results(run([again, '-o', out, '--json'])).length, 3);
});

test('a skip that would replace the original says so, not "output exists"', () => {
  const src = path.join(dir, 'self.jpg');
  fs.copyFileSync(path.join(FIX, 'plain.jpg'), src);
  const r = execFileSync(process.execPath, [CLI, src, '--overwrite'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const json = run([src, '--overwrite', '--json']).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(json[0].type, 'skip');
  assert.equal(json[0].reason, 'original');
  assert.equal(json[0].message, 'it would replace the original');
  assert.equal(r, '');
});

test('a folder\'s results go into a new "folder (JPEG)" beside it, subfolders mirrored, the folder untouched', () => {
  const holiday = path.join(dir, 'Holiday');
  fs.mkdirSync(path.join(holiday, 'beach'), { recursive: true });
  fs.copyFileSync(path.join(FIX, 'sample.png'), path.join(holiday, 'one.png'));
  fs.copyFileSync(path.join(FIX, 'sample.png'), path.join(holiday, 'beach', 'two.png'));
  fs.writeFileSync(path.join(holiday, 'notes.txt'), 'not a photo');
  fs.copyFileSync(path.join(FIX, 'plain.jpg'), path.join(holiday, 'beach', 'already.jpg'));
  const before = fs.readdirSync(holiday).sort();
  const lines = results(run([holiday, '--json']));
  assert.equal(lines.length, 3);
  const into = path.join(dir, 'Holiday (JPEG)');
  assert.deepEqual(lines.map((l) => l.out).sort(), [path.join(into, 'beach', 'already.jpg'), path.join(into, 'beach', 'two.jpg'), path.join(into, 'one.jpg')]);
  // The results folder is complete: a JPEG is copied in as it is, and says so.
  const copied = lines.filter((l) => l.copied);
  assert.equal(copied.length, 1);
  assert.equal(path.basename(copied[0].out), 'already.jpg');
  assert.ok(fs.readFileSync(path.join(into, 'beach', 'already.jpg')).equals(fs.readFileSync(path.join(FIX, 'plain.jpg'))), 'copied byte for byte');
  assert.deepEqual(fs.readdirSync(holiday).sort(), before, 'the folder itself is untouched');

  // Again: a new "Holiday (JPEG) 2", and the first results folder is not taken in.
  const second = results(run([holiday, '--json']));
  assert.equal(second.length, 3);
  assert.ok(second.every((l) => l.out.startsWith(path.join(dir, 'Holiday (JPEG) 2'))));
  // Handed the parent folder, a results folder is passed over.
  const parent = path.join(dir, 'parent');
  fs.mkdirSync(path.join(parent, 'Trip'), { recursive: true });
  fs.mkdirSync(path.join(parent, 'Trip (JPEG)'));
  fs.copyFileSync(path.join(FIX, 'sample.png'), path.join(parent, 'Trip', 'x.png'));
  fs.copyFileSync(path.join(FIX, 'sample.png'), path.join(parent, 'Trip (JPEG)', 'x.jpg'));
  const viaParent = results(run([parent, '--dry-run', '--json']));
  assert.deepEqual(viaParent.map((l) => path.basename(l.input)), ['x.png']);
});

test('--beside saves each result beside its original, copying nothing; a file named on its own always does', () => {
  const f = path.join(dir, 'Beside');
  fs.mkdirSync(f);
  fs.copyFileSync(path.join(FIX, 'sample.png'), path.join(f, 'p.png'));
  fs.copyFileSync(path.join(FIX, 'plain.jpg'), path.join(f, 'q.jpg'));
  const beside = run([f, '--beside', '--json']).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(beside.find((l) => l.type === 'result').out, path.join(f, 'p.jpg'));
  assert.ok(!beside.some((l) => l.copied), 'nothing is copied beside the originals');
  assert.ok(!fs.existsSync(path.join(dir, 'Beside (JPEG)')), 'and no results folder');
  assert.ok(!fs.existsSync(path.join(dir, 'Beside (JPEG)')), 'no results folder with --beside');
  const own = results(run([path.join(f, 'p.png'), '--json']))[0];
  assert.equal(path.dirname(own.out), f, 'a file named on its own goes beside it');
  assert.ok(!fs.existsSync(path.join(dir, 'Beside (JPEG)')));
});

test('-o still wins for a folder, with its subfolders mirrored inside', () => {
  const f = path.join(dir, 'ToOut');
  fs.mkdirSync(path.join(f, 'deep'), { recursive: true });
  fs.copyFileSync(path.join(FIX, 'sample.png'), path.join(f, 'top.png'));
  fs.copyFileSync(path.join(FIX, 'sample.png'), path.join(f, 'deep', 'low.png'));
  const out = path.join(dir, 'chosen');
  run([f, '-o', out, '--quiet']);
  assert.ok(fs.existsSync(path.join(out, 'top.jpg')));
  assert.ok(fs.existsSync(path.join(out, 'deep', 'low.jpg')));
  assert.ok(!fs.existsSync(path.join(dir, 'ToOut (JPEG)')), 'no results folder when -o is given');
});

test('a file named on its own that is not a kind it takes is not converted', () => {
  const txt = path.join(dir, 'notes.txt');
  fs.writeFileSync(txt, 'hello');
  assert.throws(() => run([txt], { stdio: 'pipe' }), (e) => e.status === 2);
});

test('nothing is left behind when a folder run finds nothing to write', () => {
  const f = path.join(dir, 'Empty');
  fs.mkdirSync(f);
  fs.writeFileSync(path.join(f, 'bad.jpg'), 'not a picture');
  assert.throws(() => run([f, '--quiet'], { stdio: 'pipe' }), (e) => e.status === 1);
  assert.ok(!fs.existsSync(path.join(dir, 'Empty (JPEG)')), 'no empty results folder');
});

test('a results folder is complete in PNG too: a PNG is copied in, a JPEG is converted', () => {
  const f = path.join(dir, 'Mixed');
  fs.mkdirSync(f);
  fs.copyFileSync(path.join(FIX, 'sample.png'), path.join(f, 'a.png'));
  fs.copyFileSync(path.join(FIX, 'plain.jpg'), path.join(f, 'b.jpg'));
  const lines = results(run([f, '-f', 'png', '--json']));
  assert.equal(lines.length, 2);
  assert.equal(lines.find((l) => path.basename(l.input) === 'a.png').copied, true);
  assert.equal(lines.find((l) => path.basename(l.input) === 'b.jpg').copied, undefined);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'Mixed (JPEG)')).sort(), ['a.png', 'b.png']);
});

test('run again after a run again: numbered results (photo 2.jpg, photo 2 2.jpg) are left alone too', () => {
  const f = path.join(dir, 'Numbered');
  fs.mkdirSync(f);
  fs.copyFileSync(path.join(FIX, 'withexif.heic'), path.join(f, 'photo.heic'));
  fs.copyFileSync(path.join(FIX, 'sample.png'), path.join(f, 'photo.png'));
  // What two earlier runs left: photo.jpg, then the kept-both photo 2.jpg and photo 2 2.jpg.
  for (const n of ['photo.jpg', 'photo 2.jpg', 'photo 2 2.jpg']) fs.writeFileSync(path.join(f, n), markJpeg(fs.readFileSync(path.join(FIX, 'plain.jpg'))));
  const lines = run([f, '--beside', '--dry-run', '--json']).trim().split('\n').map((l) => JSON.parse(l));
  const skips = lines.filter((l) => l.type === 'skip').map((l) => path.basename(l.input)).sort();
  assert.deepEqual(skips, ['photo 2 2.jpg', 'photo 2.jpg', 'photo.jpg']);
  assert.ok(lines.filter((l) => l.type === 'skip').every((l) => l.reason === 'earlier-output'));
  // A numbered JPEG with no other-format photo of that name is just a photo.
  fs.copyFileSync(path.join(FIX, 'plain.jpg'), path.join(f, 'holiday 2.jpg'));
  const again = run([f, '--beside', '--dry-run', '--json']).trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(again.some((l) => l.type === 'result' && path.basename(l.input) === 'holiday 2.jpg'));
});

test('--overwrite with photos that share a name: each keeps its own result, none replaces another', () => {
  const f = path.join(dir, 'SameStem');
  fs.mkdirSync(f);
  fs.copyFileSync(path.join(FIX, 'withexif.heic'), path.join(f, 'photo.heic'));
  fs.copyFileSync(path.join(FIX, 'sample.png'), path.join(f, 'photo.png'));
  const outs = results(run([f, '--beside', '--overwrite', '--json'])).map((l) => path.basename(l.out)).sort();
  assert.deepEqual(outs, ['photo 2.jpg', 'photo.jpg']);
  assert.ok(fs.existsSync(path.join(f, 'photo.png')), 'the other original is untouched');
});

test('--overwrite replaces the picture a first run made, but never a real photo with the same name', () => {
  const f = path.join(dir, 'Mark');
  fs.mkdirSync(f);
  fs.copyFileSync(path.join(FIX, 'withexif.heic'), path.join(f, 'ours.heic'));
  fs.copyFileSync(path.join(FIX, 'withexif.heic'), path.join(f, 'real.heic'));
  const first = path.join(f, 'ours.jpg');
  run([path.join(f, 'ours.heic'), '--quiet']);
  const made = fs.readFileSync(first);
  // Different settings, so a replacement has different bytes.
  const r = results(run([path.join(f, 'ours.heic'), '-q', '50', '--overwrite', '--json']))[0];
  assert.equal(r.out, first, 'same path');
  assert.ok(!made.equals(fs.readFileSync(first)), 'new bytes');
  assert.ok(!fs.existsSync(path.join(f, 'ours 2.jpg')));
  // A real photo already called real.jpg.
  const real = path.join(f, 'real.jpg');
  fs.copyFileSync(path.join(FIX, 'plain.jpg'), real);
  const rr = results(run([path.join(f, 'real.heic'), '--overwrite', '--json']))[0];
  assert.equal(rr.out, path.join(f, 'real 2.jpg'));
  assert.ok(fs.readFileSync(real).equals(fs.readFileSync(path.join(FIX, 'plain.jpg'))), 'the real photo is untouched');
});

test('JPEG and PNG output carry the mark; a photo copied in does not; the file still opens', () => {
  const f = path.join(dir, 'MarkFormats');
  fs.mkdirSync(f);
  fs.copyFileSync(path.join(FIX, 'withexif.heic'), path.join(f, 'a.heic'));
  fs.copyFileSync(path.join(FIX, 'plain.jpg'), path.join(f, 'b.jpg'));
  run([f, '--quiet']);
  const into = path.join(dir, 'MarkFormats (JPEG)');
  const jpg = fs.readFileSync(path.join(into, 'a.jpg'));
  assert.ok(hasMarkInBytes(jpg), 'converted JPEG is marked');
  assert.ok(jpg.includes(Buffer.from('Exif')), 'EXIF still carried');
  assert.ok(jpg.includes(Buffer.from([0xff, 0xfe, 0, 11, ...Buffer.from('Just JPEG')])), 'the exact COM segment');
  assert.ok(!hasMarkInBytes(fs.readFileSync(path.join(into, 'b.jpg'))), 'copied-in photo is not marked');
  assert.ok(fs.readFileSync(path.join(into, 'b.jpg')).equals(fs.readFileSync(path.join(FIX, 'plain.jpg'))));
  const png = results(run([path.join(FIX, 'withexif.heic'), '-f', 'png', '-o', path.join(dir, 'MarkPng'), '--json']))[0];
  const pngBytes = fs.readFileSync(png.out);
  assert.ok(hasMarkInBytes(pngBytes), 'converted PNG is marked');
  assert.ok(pngBytes.includes(Buffer.from('Software\0Just JPEG')));
  if (process.platform === 'darwin') {
    for (const file of [path.join(into, 'a.jpg'), png.out]) {
      const s = spawnSync('sips', ['-g', 'pixelWidth', file], { encoding: 'utf8' });
      assert.equal(s.status, 0, `sips opens ${file}`);
    }
  }
});

// --- the phone folder, and the formats the command line leaves to the app ---

test('a phone folder: Live Photo .MOV and .AAE sidecars beside the HEICs are not pictures, so none is a failure or "could not be read"', () => {
  const phone = path.join(dir, 'phone', 'DCIM', '100APPLE');
  fs.mkdirSync(phone, { recursive: true });
  for (const n of ['IMG_0001', 'IMG_0002']) {
    fs.copyFileSync(path.join(FIX, 'withexif.heic'), path.join(phone, `${n}.HEIC`));
    fs.writeFileSync(path.join(phone, `${n}.MOV`), Buffer.alloc(4096, 7));
    fs.writeFileSync(path.join(phone, `${n}.AAE`), '<?xml version="1.0"?><plist version="1.0"><dict/></plist>');
  }
  fs.writeFileSync(path.join(phone, '.DS_Store'), 'x');
  const out = run([path.join(dir, 'phone'), '--json']);
  const lines = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.filter((o) => o.type === 'result' && o.ok).length, 2, 'the two HEICs');
  const done = lines.find((o) => o.type === 'done');
  assert.deepEqual([done.results, done.skipped, done.failed, done.exit], [2, 0, 0, 0]);
  assert.ok(!out.includes('.MOV') && !out.includes('.AAE'), 'the sidecars are not even mentioned');
  const made = fs.readdirSync(path.join(dir, 'phone (JPEG)', 'DCIM', '100APPLE')).sort();
  assert.deepEqual(made, ['IMG_0001.jpg', 'IMG_0002.jpg']);
});

test('AVIF: the command line says it is the app\'s, by name, and writes nothing', () => {
  const src = path.join(dir, 'pic.avif');
  fs.copyFileSync(path.join(FIX, 'pattern.avif'), src);
  const r = spawnSync(process.execPath, [CLI, src, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /looks like AVIF, which the command line does not convert/);
  assert.ok(!fs.existsSync(path.join(dir, 'pic.jpg')));
});

test('GIF and BMP: the command line does not pick them up (the app does)', () => {
  for (const name of ['pattern.gif', 'pattern.bmp']) {
    const src = path.join(dir, name);
    fs.copyFileSync(path.join(FIX, name), src);
    const r = spawnSync(process.execPath, [CLI, src, '--json'], { encoding: 'utf8' });
    assert.equal(r.status, 2, name);
    assert.match(r.stdout + r.stderr, /Nothing here that looks like an image/);
  }
});

test('a named file that is not a photo gets a skip line of its own, beside the photos', () => {
  const photo = path.join(dir, 'named-ok.png');
  fs.copyFileSync(path.join(FIX, 'sample.png'), photo);
  const clip = path.join(dir, 'named-clip.mp4');
  fs.writeFileSync(clip, 'not a photo');
  const r = spawnSync(process.execPath, [CLI, photo, clip, '--json', '-o', path.join(dir, 'named-out')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  const skip = lines.find((l) => l.type === 'skip');
  assert.equal(skip.reason, 'not-a-photo');
  assert.equal(path.basename(skip.input), 'named-clip.mp4');
  const quiet = spawnSync(process.execPath, [CLI, photo, clip, '-o', path.join(dir, 'named-out2')], { encoding: 'utf8' });
  assert.match(quiet.stderr, /skip .*named-clip\.mp4 \(not a picture/);
});

test('a lone named file that is not a photo is a usage error that names it', () => {
  const clip = path.join(dir, 'lone-clip.mp4');
  fs.writeFileSync(clip, 'not a photo');
  const r = spawnSync(process.execPath, [CLI, clip], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stdout + r.stderr, /lone-clip\.mp4 is not a picture/);
});

test('a folder\'s photo already in the output format is not copied in when the copy would keep what was asked to go', () => {
  const src = path.join(dir, 'Asked');
  fs.mkdirSync(src);
  fs.copyFileSync(path.join(FIX, 'withexif.jpg'), path.join(src, 'p.jpg'));   // 1200x800, with details
  const original = fs.readFileSync(path.join(src, 'p.jpg'));
  const one = (...args) => results(run([src, '--json', ...args]))[0];
  const stripped = one('--strip');
  assert.ok(!stripped.copied && !fs.readFileSync(stripped.out).includes(Buffer.from('Exif')), '--strip leaves no details');
  const small = one('--size', '500');
  assert.equal(Math.max(small.width, small.height), 500);
  const fits = one('--size', '5000');
  assert.equal(fits.copied, true, 'already within the size: copied as before');
  assert.ok(fs.readFileSync(fits.out).equals(original));
  assert.equal(one('-q', '60').copied, true, 'quality alone: copied as before');
  // PNG output, the same rule.
  fs.rmSync(path.join(src, 'p.jpg'));
  fs.copyFileSync(path.join(FIX, 'sample.png'), path.join(src, 'q.png'));     // 800x600
  assert.ok(!one('-f', 'png', '--strip').copied);
  assert.equal(one('-f', 'png', '--size', '400').width, 400);
  assert.equal(one('-f', 'png').copied, true);
});

test('--overwrite replaces a result of the same picture, never of another photo with the same name', () => {
  const at = (n) => path.join(dir, 'twins', n);
  for (const [n, fixture] of [['a', 's1.heic'], ['b', 's2.heic']]) {
    fs.mkdirSync(at(n), { recursive: true });
    fs.copyFileSync(path.join(FIX, fixture), at(path.join(n, 'S.heic')));
  }
  const save = (n, ...args) => path.basename(results(run([at(path.join(n, 'S.heic')), '-o', at('out'), '--overwrite', '--json', ...args]))[0].out);
  assert.equal(save('a'), 'S.jpg');
  const first = fs.readFileSync(at('out/S.jpg'));
  assert.equal(save('b'), 'S 2.jpg', 'another photo gets a new name');
  assert.ok(fs.readFileSync(at('out/S.jpg')).equals(first));
  assert.equal(save('a', '-q', '50', '--size', '500'), 'S.jpg', 'the same photo again, other settings');
  assert.equal(save('b'), 'S 2.jpg', 'and the second finds its own again');
  assert.deepEqual(fs.readdirSync(at('out')).sort(), ['S 2.jpg', 'S.jpg']);
});

test('a real photo named like a conversion is converted: only a picture Just JPEG made counts as one', () => {
  const at = path.join(dir, 'named');
  fs.mkdirSync(at);
  fs.copyFileSync(path.join(FIX, 'withexif.heic'), path.join(at, 'trip.heic'));
  fs.copyFileSync(path.join(FIX, 'plain.jpg'), path.join(at, 'trip.jpg'));
  fs.copyFileSync(path.join(FIX, 'plain.jpg'), path.join(at, 'trip 2.jpg'));
  const lines = run([at, '--beside', '--json']).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.filter((l) => l.type === 'skip'), []);
  assert.equal(results(lines.map((l) => JSON.stringify(l)).join('\n')).length, 3);
  // Run again: everything the run wrote is left alone.
  const again = run([at, '--beside', '--json']).trim().split('\n').map((l) => JSON.parse(l));
  const taken = again.filter((l) => l.type === 'result').map((l) => path.basename(l.input));
  assert.ok(taken.every((n) => ['trip.heic', 'trip.jpg', 'trip 2.jpg'].includes(n)), taken.join(', '));
});

test('a HEIC with several pictures comes out as its main one, with that one\'s date and place', () => {
  // Two pictures; the second (640x480, taken 2022 at 50N) is the one the file names as main.
  const src = path.join(dir, 'main.heic');
  fs.copyFileSync(path.join(FIX, 'main-second.heic'), src);
  const r = results(run([src, '--json']))[0];
  assert.deepEqual([r.width, r.height], [640, 480]);
  const out = fs.readFileSync(r.out);
  assert.ok(out.includes('2022:02:02') && !out.includes('2001:01:01'), 'the main picture\'s date');
  // 50 and 10 degrees as the file writes them (a big-endian rational).
  const degrees = (n) => Buffer.from([0, 0, 0, n, 0, 0, 0, 1]);
  assert.ok(out.includes(degrees(50)) && !out.includes(degrees(10)), 'and its place');
});

// A signal sent to a running conversion, on seeing its first line or after a moment.
const stopped = (args, { after, sig = 'SIGINT' } = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let sent = false;
  const send = () => { if (!sent) { sent = true; child.kill(sig); } };
  child.stdout.on('data', (d) => { stdout += d; if (!after) send(); });
  child.stderr.on('data', (d) => { stderr += d; });
  const timer = after ? setTimeout(send, after) : null;
  child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
});

test('a stop ends a batch at the next photo, keeps what is finished and says so', { skip: process.platform === 'win32' }, async () => {
  const src = path.join(dir, 'stop');
  fs.mkdirSync(src);
  for (let i = 1; i <= 6; i++) fs.copyFileSync(path.join(FIX, 's1.heic'), path.join(src, `p${i}.heic`));
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    const out = path.join(dir, `stop-${code}`);
    const r = await stopped([src, '-o', out, '--json'], { sig });
    const done = JSON.parse(r.stdout.trim().split('\n').pop());
    const made = fs.readdirSync(out);
    assert.equal(r.code, code, `${sig}: ${r.signal}`);
    assert.deepEqual([done.type, done.ok, done.exit, done.results, done.failed], ['done', false, code, made.length, 0]);
    assert.ok(made.length >= 1 && made.length < 6 && made.every((f) => f.endsWith('.jpg')), made.join(', '));
    assert.match(r.stderr, new RegExp(`Stopped\\. ${made.length} files? (was|were) saved in `));
  }
});

test('a stop ends a long save that is under way', { skip: process.platform === 'win32' }, async () => {
  const src = path.join(dir, 'long.heic');
  fs.copyFileSync(path.join(FIX, 's1.heic'), src);
  const r = await stopped([src, '--best'], { after: 700 });
  assert.equal(r.code, 130);
  assert.match(r.stderr, /Stopped\. Nothing was written\./);
  assert.ok(!fs.readdirSync(dir).some((f) => f === 'long.jpg' || f.startsWith('long.jpg.')));
});

test('a photo cut short is damaged: never converted, never copied', () => {
  const src = path.join(dir, 'Cut');
  fs.mkdirSync(src);
  const half = (from, to) => {
    const b = fs.readFileSync(path.join(FIX, from));
    fs.writeFileSync(path.join(src, to), b.subarray(0, Math.floor(b.length / 2)));
  };
  half('plain.jpg', 'a.jpg');
  half('sample.png', 'b.png');
  half('sample.heic', 'c.heic');
  for (const args of [[], ['--strip', '--size', '300', '-f', 'png'], ['--dry-run']]) {
    const r = spawnSync(process.execPath, [CLI, src, '-o', path.join(dir, 'cut-out'), '--json', ...args], { encoding: 'utf8' });
    const done = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.deepEqual([r.status, done.results, done.failed], [1, 0, 3], args.join(' '));
    assert.match(r.stdout, /a\.jpg: couldn't be read\. It is damaged, or not a photo/);
  }
  // In a folder's results folder too, where a JPEG is copied in as it is.
  const r = spawnSync(process.execPath, [CLI, src], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  assert.ok(!fs.existsSync(path.join(dir, 'Cut (JPEG)')), 'nothing written');
});

test('a picture cut short is damaged when it is piped in too', () => {
  for (const name of ['plain.jpg', 'sample.png', 'sample.heic', 'sample.tiff']) {
    const whole = fs.readFileSync(path.join(FIX, name));
    const pipe = (input) => spawnSync(process.execPath, [CLI, '--size', '300'], { input, maxBuffer: 1 << 26 });
    assert.equal(pipe(whole).status, 0, name);
    const r = pipe(whole.subarray(0, Math.floor(whole.length / 2)));
    assert.deepEqual([r.status, r.stdout.length], [1, 0], name);
    assert.match(String(r.stderr), /stdin: couldn't be read\. It is damaged, or not a photo/);
  }
});

test('a picture its decoder cannot get through is damaged; a whole one still converts', () => {
  const src = path.join(dir, 'Broken');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'whole.tif'), zipTiff());
  fs.writeFileSync(path.join(src, 'half.tif'), zipTiff(0.5));
  const dng = fs.readFileSync(path.join(FIX, 'raw', 'adobe-dng-converter-canon5dm3.dng'));
  fs.writeFileSync(path.join(src, 'end.dng'), dng.subarray(0, Math.floor(dng.length * 0.99)));
  const r = spawnSync(process.execPath, [CLI, src, '--json', '--size', '300'], { encoding: 'utf8' });
  const lines = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.filter((l) => l.type === 'result').map((l) => path.basename(l.in)), ['whole.tif']);
  assert.deepEqual(lines.filter((l) => l.type === 'error').map((l) => l.message).sort(), [
    'end.dng: this RAW file is damaged or incomplete, so it was not converted',
    "half.tif: couldn't be read. It is damaged, or not a photo",
  ]);
});

test('a wide-colour (Display P3) picture keeps its colour profile, in JPEG and in PNG', () => {
  const profile = iccFromHeif(fs.readFileSync(path.join(FIX, 'p3.heic')));
  // The profile's text is compressed in a PNG, so it is read back the way a viewer reads it.
  const profileOf = (b) => {
    if (b[0] === 0xff) return b.includes(Buffer.from(profile)) ? Buffer.from(profile) : null;
    const at = b.indexOf('iCCP');
    return at < 0 ? null : inflateSync(b.subarray(b.indexOf(0, at + 4) + 2, at + 4 + b.readUInt32BE(at - 4)));
  };
  for (const name of ['p3-wide.jpg', 'p3-wide.png', 'p3-wide.webp', 'p3.heic']) {
    for (const format of ['jpeg', 'png']) {
      const out = path.join(dir, `colour-${name}-${format}`);
      const r = results(run([path.join(FIX, name), '-f', format, '-o', out, '-s', '40', '--strip', '--json']))[0];
      const got = profileOf(fs.readFileSync(r.out));
      assert.ok(got && got.equals(Buffer.from(profile)), `${name} to ${format}`);
    }
  }
});

test('a PNG or WebP tagged to be turned comes out upright', () => {
  for (const name of ['turned.png', 'turned.webp']) {       // 80x40 as stored, "rotate 90"
    for (const format of ['jpeg', 'png']) {
      const out = path.join(dir, `${name}-${format}`);
      const r = results(run([path.join(FIX, name), '-f', format, '-o', out, '--json']))[0];
      assert.deepEqual([r.width, r.height], [40, 80], `${name} to ${format}`);
    }
  }
});

test('a moving WebP gives its first picture, as in the app', async () => {
  const r = results(run([path.join(FIX, 'moving.webp'), '-f', 'png', '-o', path.join(dir, 'moving'), '--json']))[0];
  assert.deepEqual([r.width, r.height], [40, 20]);
  const png = fs.readFileSync(r.out);
  assert.equal(png.toString('latin1', 1, 4), 'PNG');
});

test('a file that is no picture is said the same way when it would be replaced', () => {
  const src = path.join(dir, 'nothing.jpg');
  fs.writeFileSync(src, 'not a picture at all');
  const r = spawnSync(process.execPath, [CLI, src, '--overwrite'], { encoding: 'utf8' });
  assert.match(r.stderr, /nothing\.jpg: couldn't be read\. It is damaged, or not a photo/);
});

test('a result and a copy carry their source\'s dates, not today\'s', () => {
  const src = path.join(dir, 'Old');
  fs.mkdirSync(src);
  const then = new Date('2000-01-01T12:00:00Z');
  for (const name of ['plain.jpg', 'withexif.heic']) {
    fs.copyFileSync(path.join(FIX, name), path.join(src, name));
    fs.utimesSync(path.join(src, name), then, then);
  }
  const made = results(run([src, '--json']));
  assert.deepEqual(made.map((r) => Boolean(r.copied)).sort(), [false, true]);
  for (const r of made) {
    const s = fs.statSync(r.out);
    assert.equal(s.mtime.getTime(), then.getTime(), path.basename(r.out));
    if (process.platform === 'darwin') assert.equal(s.birthtime.getTime(), then.getTime(), 'created, too');
  }
});
