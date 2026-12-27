// The language path: what the engine and the worker say to a person
// can be said in the window's language, and the command line, which never
// hands any words over, keeps its English byte for byte.
//
//   node test/words.test.mjs
//
// Main and the page hand the engine their kit words (engine.useWords); a
// stand-in here wraps every sentence in brackets, so a sentence that missed
// the hook shows up bare. The worker has no language, so its failures carry
// their sentence (src/said.js) for the page to say. The command line is
// spawned, because what matters there is the bytes it prints.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as engine from '../src/engine.js';
import { decodeRaw, RawTimeout } from '../src/raw.js';
import { failure, saidOf, english, fill } from '../src/said.js';
import { markJpeg } from '../src/mark.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(root, 'src', 'cli.mjs');
const FIX = path.join(root, 'test', 'fixtures');
const LIST = JSON.parse(fs.readFileSync(path.join(root, 'strings', 'en.json'), 'utf8'));

const bracketed = {
  t: (source, vars) => `[${fill(source, vars)}]`,
  tn: (n, one, other, vars = {}) => `[${fill(n === 1 ? one : other, { n, ...vars })}]`,
};

const orig = { action: 'skip', reason: 'original', path: path.join('/p', 'a.jpg') };
const taken = { action: 'skip', reason: 'exists', path: path.join('/p', 'a.jpg') };
const early = { action: 'skip', reason: 'earlier-output', path: null, from: path.join('/p', 'a.heic') };

test('until words are handed over, the engine says its English', () => {
  assert.equal(engine.skipText(orig, 'app'), 'saving a.jpg here would replace the original');
  assert.equal(engine.skipText(taken, 'app'), 'a.jpg is already there');
});

test('the engine says what reaches the window through the words handed over', () => {
  engine.useWords(bracketed);
  try {
    assert.equal(engine.skipText(orig, 'app'), '[saving a.jpg here would replace the original]');
    assert.equal(engine.skipText(taken, 'app'), '[a.jpg is already there]');
    assert.equal(engine.skipText(early, 'app'), '[looks like the conversion of a.heic, so it was left alone]');
    // The command line's own short voice is never in the window.
    assert.equal(engine.skipText(orig, 'cli'), 'it would replace the original');
    const { uniquePath } = engine.pathRules(path.posix, 'linux');
    assert.throws(() => uniquePath('/p/a.jpg', () => true), { message: '[Too many files with this name already exist]' });
  } finally {
    // Back to the English, as the command line has it.
    engine.useWords({ t: (s, v) => fill(s, v), tn: (n, one, other, v = {}) => fill(n === 1 ? one : other, { n: String(n), ...v }) });
  }
});

test('a failure the worker meets carries its sentence, and its message is the English as before', async () => {
  const lib = { HeifDecoder: class { decode() { return []; } } };
  await assert.rejects(engine.decodeHeif(lib, new Uint8Array(4)), (err) => {
    assert.equal(err.message, 'No image found inside this HEIC file');
    assert.deepEqual(saidOf(err), { text: engine.MESSAGES.noHeif, vars: {} });
    return true;
  });

  // A hung RAW decode: the message keeps its seconds, the sentence its slot.
  const hang = async () => class { open() { return new Promise(() => {}); } dispose() {} };
  await assert.rejects(decodeRaw(new Uint8Array(4), { loadLibRaw: hang, timeoutMs: 20 }), (err) => {
    assert.ok(err instanceof RawTimeout);
    assert.equal(err.message, 'The RAW decoder did not answer in 0 seconds, so it was stopped. The file may be damaged');
    assert.deepEqual(err.said.vars, { seconds: 0 });
    return true;
  });

  // One failure inside another: the English reads as the worker's old message did.
  const both = failure('{raw} (also tried TIFF: {tiff})', { raw: saidOf(failure(engine.MESSAGES.rawDamaged)), tiff: saidOf(new Error('bad IFD')) });
  assert.equal(both.message, 'This RAW file is damaged or incomplete, so it was not converted (also tried TIFF: bad IFD)');
  assert.equal(english(saidOf(both)), both.message);
  // A library's own message has no sentence: it is shown as it is.
  assert.deepEqual(saidOf(new Error('libheif: bad box')), { message: 'libheif: bad box' });
});

test('every sentence a failure can carry is in the window\'s list', () => {
  const carried = [
    ...Object.values(engine.MESSAGES),
    'The RAW decoder did not answer in {seconds} seconds, so it was stopped. The file may be damaged',
    'RAW decoder returned no image',
    '{raw} (also tried TIFF: {tiff})',
    'Too many files with this name already exist',
    'saving {name} here would replace the original',
    '{name} is already there',
    'looks like the conversion of {name}, so it was left alone',
  ];
  for (const sentence of carried) assert.ok(sentence in LIST, `strings/en.json has "${sentence}"`);
});

test('the command line still prints plain English', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justjpeg-words-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.jpg'), markJpeg(fs.readFileSync(path.join(FIX, 'plain.jpg'))));   // an earlier result
    fs.copyFileSync(path.join(FIX, 'sample.png'), path.join(dir, 'a.png'));
    fs.writeFileSync(path.join(dir, 'bad.heic'), 'not an image');
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8' });

    const bad = run('bad.heic');
    assert.equal(bad.status, 1);
    assert.equal(bad.stderr, 'fail  bad.heic: not an image file we recognize\n');

    // a.png beside a.jpg: a.jpg looks like a.png's earlier result, and a.png's own name is taken.
    const skip = run('--beside', '--json', 'a.jpg', 'a.png');
    const lines = skip.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.find((l) => l.type === 'skip').message, 'looks like the conversion of a.png, so it was left alone');
    assert.doesNotMatch(skip.stdout + skip.stderr, /\[/);

    const usage = run('-q', '500', 'a.png');
    assert.equal(usage.stderr, '--quality is 40 to 100\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
