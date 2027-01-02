const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveDevOverrides, resolveLaunchFlags } = require('../dist/main/devOverrides.js');

// Failure modes for test-only env overrides. Written before devOverrides.ts.

const withFiles = (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conv2-dev-'));
  const bin = path.join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  fs.writeFileSync(bin, '');
  try {
    return fn(dir, bin);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

test('packaged builds ignore every override', () => {
  withFiles((dir, bin) => {
    const env = { CONV2_USER_DATA_DIR: dir, CONV2_FFMPEG_PATH: bin, CONV2_FFPROBE_PATH: bin };
    assert.deepEqual(resolveDevOverrides(env, true), {});
  });
});

test('unpackaged builds accept absolute, existing paths', () => {
  withFiles((dir, bin) => {
    const env = { CONV2_USER_DATA_DIR: dir, CONV2_FFMPEG_PATH: bin, CONV2_FFPROBE_PATH: bin };
    assert.deepEqual(resolveDevOverrides(env, false), {
      userDataDir: dir,
      ffmpegPath: bin,
      ffprobePath: bin,
    });
  });
});

test('relative paths are rejected (no PATH or cwd lookups)', () => {
  const env = { CONV2_FFMPEG_PATH: 'ffmpeg', CONV2_USER_DATA_DIR: 'data' };
  assert.deepEqual(resolveDevOverrides(env, false), {});
});

test('missing files and wrong kinds are rejected', () => {
  withFiles((dir, bin) => {
    const env = {
      CONV2_FFMPEG_PATH: path.join(dir, 'nope'),
      CONV2_FFPROBE_PATH: dir,
      CONV2_USER_DATA_DIR: bin,
    };
    assert.deepEqual(resolveDevOverrides(env, false), {});
  });
});

test('empty values are ignored', () => {
  assert.deepEqual(resolveDevOverrides({ CONV2_FFMPEG_PATH: '' }, false), {});
});

// Failure modes for debug launch flags: a shipped build opens DevTools on `--dev`, or `--smoke`
// writes into the working directory and exits; dev and CI smoke runs lose them.
test('packaged builds ignore --dev and --smoke', () => {
  const flags = resolveLaunchFlags(['app', '--dev', '--smoke'], { CONV2_SMOKE: '1' }, true);
  assert.deepEqual(flags, { openDevTools: false, runtimeSmoke: false, backgroundWindows: false });
});

test('unpackaged builds honour --dev, --smoke and CONV2_SMOKE', () => {
  assert.deepEqual(resolveLaunchFlags(['app', '--dev', '--smoke'], {}, false), {
    openDevTools: true,
    runtimeSmoke: true,
    backgroundWindows: false,
  });
  assert.deepEqual(resolveLaunchFlags(['app'], { CONV2_SMOKE: '1' }, false), {
    openDevTools: false,
    runtimeSmoke: true,
    backgroundWindows: false,
  });
  assert.deepEqual(resolveLaunchFlags(['app'], {}, false), {
    openDevTools: false,
    runtimeSmoke: false,
    backgroundWindows: false,
  });
});

// Failure modes for the CONV2 2 upgrade overrides. Written before they were added.
//  - a shipped build (packaged or Flatpak) takes a release list or host facts from the environment
//  - a non-loopback URL replaces GitHub, or host overrides apply without a local release list
//  - an unknown installation kind is accepted
const V2_ENV = {
  CONV2_V2_RELEASES_URL: 'http://127.0.0.1:4321/releases',
  CONV2_V2_PLATFORM: 'linux',
  CONV2_V2_ARCH: 'x64',
  CONV2_V2_SYSTEM_VERSION: '15.0',
  CONV2_V2_INSTALL_KIND: 'flatpak',
};

test('shipped builds ignore the upgrade overrides', () => {
  assert.deepEqual(resolveDevOverrides(V2_ENV, true), {});
  assert.deepEqual(resolveDevOverrides({ ...V2_ENV, FLATPAK_ID: 'x' }, false), {});
});

test('upgrade overrides need a loopback release list and a known installation kind', () => {
  assert.deepEqual(resolveDevOverrides(V2_ENV, false).v2Upgrade, {
    releasesUrl: V2_ENV.CONV2_V2_RELEASES_URL,
    platform: 'linux',
    arch: 'x64',
    systemVersion: '15.0',
    installKind: 'flatpak',
  });
  for (const url of [undefined, 'https://example.com/r', 'http://127.0.0.1.example.com/r', 'x']) {
    assert.deepEqual(resolveDevOverrides({ ...V2_ENV, CONV2_V2_RELEASES_URL: url }, false), {});
  }
  const odd = resolveDevOverrides({ ...V2_ENV, CONV2_V2_INSTALL_KIND: 'snap' }, false);
  assert.equal(odd.v2Upgrade.installKind, undefined);
});
