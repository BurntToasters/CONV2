// Releasing CONV2 1 from a VM already set up for CONV2 2 (its .env and leftovers).
// Failure modes covered here:
//  1. Notarization ignores APPLE_PASSWORD and stops after the full macOS build.
//  2. A blank APPLE_APP_SPECIFIC_PASSWORD line hides APPLE_PASSWORD.
//  3. The CONV2 1 name loses when both names are set.
//  4. A password value is printed.
//  5. Keychain prep ignores KEYCHAIN_PASSWORD in .env, or SSH_USER_PWD stops working.
//  6. A missing or blank FFMPEG_DL_SERVER stops the FFmpeg download.
//  7. A configured FFMPEG_DL_SERVER is ignored, or plain HTTP is accepted.
//  8. The branch sync deletes .env backups that CONV2 2 ignores.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PUBLIC_FFMPEG =
  'https://github.com/BurntToasters/ffmpeg_osx-builder/releases/download/v9.0_2/';
const noBash = process.platform === 'win32' && 'needs a POSIX shell';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conv2-v2env-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The caller's environment without any release credentials. */
function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const name of Object.keys(env)) {
    if (name in extra) continue;
    if (/^(APPLE_|CSC_|FFMPEG_DL_SERVER$|KEYCHAIN_|SSH_USER_PWD$|DOTENV_)/.test(name)) {
      delete env[name];
    }
  }
  return env;
}

function notarizeWith(dotenv) {
  return withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, '.env'), dotenv);
    fs.mkdirSync(path.join(dir, 'out', 'CONV2.app'), { recursive: true });
    const sent = path.join(dir, 'sent.json');
    fs.writeFileSync(
      path.join(dir, 'run.js'),
      `const Module = require('node:module');
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === '@electron/notarize') {
    return { notarize: async (o) => require('node:fs').writeFileSync(${JSON.stringify(sent)}, JSON.stringify(o)) };
  }
  return load.call(this, request, ...rest);
};
require(${JSON.stringify(path.join(ROOT, 'build', 'notarize.js'))})
  .default({
    electronPlatformName: 'darwin',
    appOutDir: ${JSON.stringify(path.join(dir, 'out'))},
    packager: { appInfo: { productFilename: 'CONV2' } },
  })
  .catch((error) => { console.error(error.message); process.exit(1); });
`
    );
    const result = spawnSync(process.execPath, ['run.js'], {
      cwd: dir,
      encoding: 'utf8',
      env: cleanEnv({ REQUIRE_NOTARIZATION: '1' }),
    });
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      sent: fs.existsSync(sent) ? JSON.parse(fs.readFileSync(sent, 'utf8')) : null,
    };
  });
}

const APPLE = 'APPLE_ID=dev@example.test\nAPPLE_TEAM_ID=TEAM123456\n';

test('notarization accepts the CONV2 2 password name', () => {
  for (const extra of ['', 'APPLE_APP_SPECIFIC_PASSWORD=\n']) {
    const run = notarizeWith(`${APPLE}${extra}APPLE_PASSWORD=v2-secret\n`);
    assert.equal(run.status, 0, run.output);
    assert.equal(run.sent.appleIdPassword, 'v2-secret');
    assert.doesNotMatch(run.output, /v2-secret/);
  }
});

test('the CONV2 1 password name wins, and no password still stops a release', () => {
  const both = notarizeWith(
    `${APPLE}APPLE_PASSWORD=v2-secret\nAPPLE_APP_SPECIFIC_PASSWORD=v1-secret\n`
  );
  assert.equal(both.sent?.appleIdPassword, 'v1-secret', both.output);
  const none = notarizeWith(APPLE);
  assert.equal(none.status, 1);
  assert.match(none.output, /credentials are missing/);
});

/** Runs the real keychain script with stub tools, so no real keychain is touched. */
function keychainPasswordFrom(dotenv) {
  return withTempDir((dir) => {
    const bin = path.join(dir, 'bin');
    const used = path.join(dir, 'used');
    fs.mkdirSync(bin);
    const stub = (name, body) =>
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    stub('uname', 'echo Darwin');
    stub('security', 'exit 0');
    stub('expect', `printf %s "$KEYCHAIN_PASSWORD" > "${used}"`);
    fs.writeFileSync(path.join(dir, '.env'), dotenv);
    const result = spawnSync('bash', [path.join(ROOT, 'scripts', 'mac-keychain-ssh.sh')], {
      cwd: dir,
      encoding: 'utf8',
      input: '',
      env: cleanEnv({
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        KEYCHAIN_PATH: path.join(dir, 'test.keychain-db'),
      }),
    });
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      used: fs.existsSync(used) ? fs.readFileSync(used, 'utf8') : null,
    };
  });
}

test('keychain prep reads either password name from .env', { skip: noBash }, () => {
  const cases = {
    'KEYCHAIN_PASSWORD=v2-pw\n': 'v2-pw',
    'KEYCHAIN_PASSWORD="v2 pw"\r\nSSH_USER_PWD=\r\n': 'v2 pw',
    'KEYCHAIN_PASSWORD=\nSSH_USER_PWD=v1-pw\n': 'v1-pw',
    'SSH_USER_PWD=v1-pw\n': 'v1-pw',
  };
  for (const [dotenv, expected] of Object.entries(cases)) {
    const run = keychainPasswordFrom(dotenv);
    assert.equal(run.status, 0, `${JSON.stringify(dotenv)}: ${run.output}`);
    assert.equal(run.used, expected);
    assert.doesNotMatch(run.output, /v[12][- ]pw/);
  }
  assert.notEqual(keychainPasswordFrom('GPG_KEY_ID=\n').status, 0);
});

/** Runs the real download script in a copy; HTTPS requests are recorded, never sent. */
function requestedFfmpegUrl(dotenv) {
  return withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, 'build-scripts'));
    fs.mkdirSync(path.join(dir, 'resources', 'ffmpeg'), { recursive: true });
    for (const file of fs.readdirSync(path.join(ROOT, 'build-scripts'))) {
      if (file.endsWith('.js')) {
        fs.copyFileSync(
          path.join(ROOT, 'build-scripts', file),
          path.join(dir, 'build-scripts', file)
        );
      }
    }
    fs.copyFileSync(
      path.join(ROOT, 'resources', 'ffmpeg', 'checksums.json'),
      path.join(dir, 'resources', 'ffmpeg', 'checksums.json')
    );
    fs.writeFileSync(path.join(dir, '.env'), dotenv);
    fs.writeFileSync(
      path.join(dir, 'offline.js'),
      `require('node:https').get = (url) => { console.log('REQUEST ' + url.href); process.exit(9); };`
    );
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, '7z'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const result = spawnSync(
      process.execPath,
      ['-r', './offline.js', 'build-scripts/get-ffmpeg.js', '--target', 'linux:x64'],
      {
        cwd: dir,
        encoding: 'utf8',
        env: cleanEnv({
          NODE_PATH: path.join(ROOT, 'node_modules'),
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        }),
      }
    );
    const output = result.stdout + result.stderr;
    return { output, url: /^REQUEST (.+)$/m.exec(output)?.[1] ?? null };
  });
}

test('FFmpeg comes from the public 9.0.2 release without a server', { skip: noBash }, () => {
  for (const dotenv of ['', 'FFMPEG_DL_SERVER=\n', 'FFMPEG_DL_SERVER="  "\n']) {
    const run = requestedFfmpegUrl(dotenv);
    assert.equal(run.url, `${PUBLIC_FFMPEG}ffmpeg_linux_x64.7z`, run.output);
  }
});

test('a configured FFmpeg server is used, and only over HTTPS', { skip: noBash }, () => {
  const custom = requestedFfmpegUrl('FFMPEG_DL_SERVER=https://ffmpeg.example.test/v9/\n');
  assert.equal(custom.url, 'https://ffmpeg.example.test/v9/ffmpeg_linux_x64.7z', custom.output);
  const plain = requestedFfmpegUrl('FFMPEG_DL_SERVER=http://ffmpeg.example.test/\n');
  assert.equal(plain.url, null);
  assert.match(plain.output, /must use HTTPS/);
});

test('the branch sync keeps .env backups', () => {
  withTempDir((dir) => {
    const git = (...args) => {
      const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    git('init', '-q');
    fs.copyFileSync(path.join(ROOT, '.gitignore'), path.join(dir, '.gitignore'));
    for (const name of ['.env', '.env.v1', '.env.backup', '.env.example', 'stray.txt']) {
      fs.writeFileSync(path.join(dir, name), 'x');
    }
    git('add', '.gitignore', '.env.example');
    git('clean', '-fd');
    assert.deepEqual(
      fs
        .readdirSync(dir)
        .filter((name) => name !== '.git' && name !== '.gitignore')
        .sort(),
      ['.env', '.env.backup', '.env.example', '.env.v1']
    );
  });
});
