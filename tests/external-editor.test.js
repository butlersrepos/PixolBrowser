const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { macAppPath, asepriteLocations, installedAseprite, resolveExternalEditor, openExternalFile } = require('../external-editor');

async function fakeMacApp(t, bundleDir, executable, content, mode) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pixol-editor-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bundle = path.join(root, bundleDir, 'Aseprite.app');
  const binaries = path.join(bundle, 'Contents/MacOS');
  await fs.mkdir(binaries, { recursive: true });
  await fs.writeFile(path.join(binaries, executable), content, { mode });
  return bundle;
}

test('macOS running executable resolves to its own app bundle', () => {
  const steam = '/Users/example/Library/Application Support/Steam/steamapps/common/Aseprite/Aseprite.app';
  assert.equal(macAppPath(`${steam}/Contents/MacOS/aseprite`), steam);
  assert.equal(macAppPath(`${steam}/Contents/MacOS/aseprite --some-option`), steam);
  assert.equal(macAppPath('/usr/bin/aseprite'), null);
});

test('common install locations cover macOS, Windows, and Linux', () => {
  assert.ok(asepriteLocations('darwin').some(location => location.includes('Steam/steamapps/common/Aseprite/Aseprite.app')));
  assert.ok(asepriteLocations('win32').some(location => location.endsWith(path.join('Aseprite', 'aseprite.exe'))));
  assert.ok(asepriteLocations('linux').includes('/usr/bin/aseprite'));
});

test('chosen program takes priority over automatic Aseprite detection', async () => {
  assert.deepEqual(await resolveExternalEditor('/Applications/Other Editor.app'), {
    name: 'Other Editor', path: '/Applications/Other Editor.app', source: 'chosen',
  });
});

test('macOS installed lookup skips the Steam shortcut and chooses the real bundle', async (t) => {
  const shortcut = await fakeMacApp(t, 'Applications', 'run.sh', 'open steam://run/431730', 0o755);
  const realApp = await fakeMacApp(t, 'Steam', 'aseprite', '', 0o755);
  assert.equal(await installedAseprite('darwin', [shortcut, realApp]), realApp);
});

test('auto detection uses running Aseprite before looking for an installed copy', async (t) => {
  const runningApp = await fakeMacApp(t, 'Steam', 'aseprite', '', 0o755);
  assert.deepEqual(await resolveExternalEditor(null, {
    findRunning: async () => runningApp,
    findInstalled: () => assert.fail('installed lookup should not run'),
  }), { name: 'Aseprite', path: runningApp, source: 'running' });
});

test('opening with a chosen Steam shortcut reports how to choose the real app', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const shortcut = await fakeMacApp(t, 'Applications', 'run.sh', 'open steam://run/431730', 0o755);
  const editor = await resolveExternalEditor(shortcut);
  await assert.rejects(openExternalFile(__filename, editor), /That's a Steam shortcut\. Choose the real Aseprite\.app/);
});

test('missing image reports an error before opening another program', async () => {
  await assert.rejects(openExternalFile('/no/such/image.png', { path: null }, {
    openPath() { throw Error('must not be called'); },
  }), /Image file was not found/);
});
