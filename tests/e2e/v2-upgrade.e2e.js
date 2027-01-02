// E2E for the guided CONV2 1 to CONV2 2 upgrade. The release list is served from 127.0.0.1; dialogs,
// the browser and v1's update feed are stubbed. Artifact: coverage/e2e/v2-upgrade-report.json.
// Failure modes, written before v2Upgrade.ts; each test pins some of them.
//
//  1. A stable user is offered a beta, a draft, a v1 or v3 tag, or not the newest stable v2.
//  2. A beta user is never offered a v2 beta, or a beta is not labelled as one.
//  3. The request leaks user data (cookies, auth) or omits the generic User-Agent.
//  4. Download opens another file, another host, or nothing; the install steps never appear.
//  5. A system gets another system's file, or wrong steps; translated x64 gets the x64 file.
//  6. No matching file, a foreign download URL or macOS below 15 still produces an offer.
//  7. Store, Mac App Store, MSI and admin-disabled installs are offered or even contact GitHub.
//  8. Flatpak (updater disabled) is never offered, or a manual check still says "Updates Disabled".
//  9. Later stops future prompts, or one launch prompts twice.
// 10. Don't Ask Again for a beta hides the later stable; for a stable it still prompts;
//     it blocks manual checks or survives Reset settings.
// 11. Offline, rate limit, malformed, oversized or hanging answers show something automatically,
//     or leave a manual check without any answer.
// 12. The prompt interrupts a conversion or the first-run tour, ignores "Auto-check updates",
//     or competes with a pending v1 update.
// 13. A manual check with nothing newer still says "latest version" although v2 exists.
const test = require('node:test');
const { before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { launchApp, returningUserSettings } = require('./app.js');
const { ffmpegSkipReason, ffmpeg, mkTemp, writeArtifact } = require('./helpers.js');

const NAMES = [
  'CONV2-Win-x64-Setup.exe',
  'CONV2-Win-arm64-Setup.exe',
  'CONV2-macOS-arm64.dmg',
  'CONV2-macOS-x64.dmg',
  'CONV2-Linux-x86_64.AppImage',
  'CONV2-Linux-x64.flatpak',
];
const REPO = 'https://github.com/BurntToasters/CONV2';
const download = (tag, name) => `${REPO}/releases/download/${tag}/${name}`;
const tagPage = (tag) => `${REPO}/releases/tag/${tag}`;

const release = (tag, { prerelease, draft = false, names = NAMES, url = download } = {}) => ({
  tag_name: tag,
  prerelease: prerelease ?? tag.includes('-beta.'),
  draft,
  assets: names.map((name) => ({ name, browser_download_url: url(tag, name) })),
});

const DOWNLOAD = 'Download CONV2 2';
const WHATS_NEW = "What's New";
const LATER = 'Later';
const NEVER = "Don't Ask Again";
const AUTO_BUTTONS = [DOWNLOAD, WHATS_NEW, LATER, NEVER];
const MANUAL_BUTTONS = [DOWNLOAD, WHATS_NEW, LATER];
const LATEST = 'You are already running the latest version of CONV2.';

const report = { cases: [] };
const feed = { releases: [], status: 200, body: null, hang: false, held: [], requests: [] };
let server;
let feedUrl;

const answerFeed = (response) => {
  response.writeHead(feed.status, { 'content-type': 'application/json' });
  response.end(feed.body ?? JSON.stringify(feed.releases));
};

const setFeed = (releases, extra = {}) =>
  Object.assign(feed, { releases, status: 200, body: null, hang: false, held: [] }, extra);

before(async () => {
  server = http.createServer((request, response) => {
    feed.requests.push({ url: request.url, headers: request.headers });
    if (feed.hang) feed.held.push(response);
    else answerFeed(response);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  feedUrl = `http://127.0.0.1:${server.address().port}/releases`;
});

after(() => {
  writeArtifact('v2-upgrade-report.json', report);
  server.closeAllConnections();
  server.close();
});

/** A loopback URL with nothing listening. */
const closedPortUrl = async () => {
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const { port } = closed.address();
  await new Promise((resolve) => closed.close(resolve));
  return `http://127.0.0.1:${port}/releases`;
};

const settingsFor = (overrides = {}) =>
  returningUserSettings({ autoCheckUpdates: true, ...overrides });

/** Launches with an overridden host and stubs in place before the 3 s startup check. */
async function launch({
  name,
  settings = settingsFor(),
  host = {},
  v1 = 'none',
  translated = false,
  userDataDir,
  url = feedUrl,
}) {
  const { platform = 'darwin', arch = 'arm64', version = '15.0', kind = 'standard' } = host;
  feed.requests = [];
  const ctx = await launchApp({
    label: `v2-${name}`,
    settings: userDataDir ? undefined : settings,
    userDataDir,
    env: {
      CONV2_DISABLE_UPDATES: undefined,
      FLATPAK_ID: undefined,
      CONV2_V2_RELEASES_URL: url,
      CONV2_V2_PLATFORM: platform,
      CONV2_V2_ARCH: arch,
      CONV2_V2_SYSTEM_VERSION: version ?? undefined,
      CONV2_V2_INSTALL_KIND: kind,
    },
    prepare: (app) =>
      app.evaluate(
        ({ app: electronApp, dialog, shell, net }, { v1Mode, isTranslated }) => {
          const state = (globalThis.__v2 = {
            dialogs: [],
            opened: [],
            fetched: [],
            answers: [],
            v1Checks: 0,
          });
          if (isTranslated) {
            Object.defineProperty(electronApp, 'runningUnderARM64Translation', {
              get: () => true,
              configurable: true,
            });
          }
          dialog.showMessageBox = async (...args) => {
            const options = args.find((a) => a && typeof a === 'object' && 'buttons' in a);
            const { title, message, detail, buttons, defaultId, cancelId } = options;
            state.dialogs.push({ title, message, detail, buttons, defaultId, cancelId });
            const next = state.answers.shift();
            const response = next === undefined ? (cancelId ?? 0) : buttons.indexOf(next);
            return { response, checkboxChecked: false };
          };
          shell.openExternal = async (target) => {
            state.opened.push(target);
          };
          const realFetch = net.fetch.bind(net);
          net.fetch = (target, init) => {
            state.fetched.push(String(target));
            return String(target).startsWith('http://127.0.0.1:')
              ? realFetch(target, init)
              : Promise.reject(new Error('E2E blocks the network'));
          };
          const mainFile = `${electronApp.getAppPath()}/dist/main/main.js`;
          // Resolves from the app, and shares its module cache.
          globalThis.__v2Require = process.mainModule.require('module').createRequire(mainFile);
          const { autoUpdater } = globalThis.__v2Require('electron-updater');
          autoUpdater.checkForUpdates = async () => {
            state.v1Checks += 1;
            if (v1Mode === 'available') autoUpdater.emit('update-available', { version: '1.7.9' });
            else autoUpdater.emit('update-not-available', { version: '1.7.0' });
          };
        },
        { v1Mode: v1, isTranslated: translated }
      ),
  });

  const state = () => ctx.app.evaluate(() => globalThis.__v2);
  const until = async (label, check, timeout = 30_000) => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() > deadline) {
        const seen = JSON.stringify(await state());
        throw new Error(`timed out waiting for ${label}: ${seen}\n${ctx.logs.join('')}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  return Object.assign(ctx, {
    state,
    until,
    answer: (...labels) =>
      ctx.app.evaluate((_electron, queued) => globalThis.__v2.answers.push(...queued), labels),
    dialogs: (count) =>
      until(`${count} dialogs`, async () => {
        const { dialogs } = await state();
        return dialogs.length >= count && dialogs;
      }),
    logged: (pattern, count = 1) =>
      until(`log ${pattern} x${count}`, () => {
        const matches = ctx.logs.join('').match(new RegExp(pattern, 'g'));
        return matches !== null && matches.length >= count;
      }),
    silentCheck: () =>
      ctx.app.evaluate(() => globalThis.__v2Require('./updater.js').checkForUpdatesSilent()),
    manualCheck: () => ctx.window.evaluate(() => window.electronAPI.checkForUpdates()),
    helpUpgrade: () =>
      ctx.app.evaluate(({ Menu }) => {
        Menu.getApplicationMenu().getMenuItemById('upgrade-v2').click();
      }),
    dismissed: () =>
      JSON.parse(fs.readFileSync(path.join(ctx.userDataDir, 'settings.json'), 'utf8'))
        .v2UpgradeDismissed,
    async record(caseName, extra = {}) {
      const { dialogs, opened, fetched } = await state();
      report.cases.push({
        name: caseName,
        host: { platform, arch, version, kind, translated },
        releases: feed.releases.map((entry) => entry && entry.tag_name),
        dialogs,
        opened,
        fetched: fetched.map((target) => target.replace(/:\d+\//, ':PORT/')),
        ...extra,
      });
    },
  });
}

const using = async (options, body) => {
  const ctx = await launch(options);
  try {
    return await body(ctx);
  } finally {
    await ctx.close({ keepProfile: options.keepProfile });
  }
};

test('stable user: newest stable only; Download opens it, then shows the steps', async () => {
  setFeed([
    null,
    'junk',
    { tag_name: 7 },
    { tag_name: 'v2.9.0', assets: 'none' },
    release('v3.0.0'),
    release('v2.5.0', { draft: true }),
    release('v2.4.0', { prerelease: true }),
    release('v2.1.0-beta.1'),
    release('v2.0.0'),
    release('v2.0.1'),
    release('v1.8.0'),
  ]);
  await using({ name: 'stable' }, async (ctx) => {
    await ctx.answer(DOWNLOAD);
    const [offer, steps] = await ctx.dialogs(2);
    assert.equal(offer.title, 'CONV2 2 is available');
    assert.match(offer.message, /CONV2 2\.0\.1 /);
    assert.match(offer.detail, /new app.*smaller and lighter/);
    assert.match(offer.detail, /imports your CONV2 1 settings/);
    assert.doesNotMatch(offer.detail, /beta/i);
    assert.deepEqual(offer.buttons, AUTO_BUTTONS);
    assert.deepEqual([offer.defaultId, offer.cancelId], [0, 2]);
    assert.equal(steps.title, 'Install CONV2 2');
    assert.match(steps.detail, /Quit CONV2[\s\S]*disk image[\s\S]*Applications[\s\S]*Replace/);
    assert.match(steps.detail, /CONV2\.app/);
    assert.deepEqual((await ctx.state()).opened, [download('v2.0.1', 'CONV2-macOS-arm64.dmg')]);
    assert.equal(feed.requests.length, 1);
    const { headers } = feed.requests[0];
    assert.equal(headers['user-agent'], 'CONV2');
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.authorization, undefined);
    await ctx.record('stable-download', { headers: Object.keys(headers).sort() });
  });
});

test('Later: one prompt per launch, asked again on the next launch', async () => {
  setFeed([release('v2.0.0')]);
  const first = await launch({ name: 'later' });
  try {
    await first.dialogs(1);
    await first.silentCheck();
    await first.logged('CONV2 2 offer skipped: already-shown');
    assert.equal((await first.state()).dialogs.length, 1);
    assert.deepEqual((await first.state()).opened, []);
    assert.equal(first.dismissed(), 'none');
    await first.record('later-first-launch');
  } finally {
    await first.close({ keepProfile: true });
  }
  await using({ name: 'later-relaunch', userDataDir: first.userDataDir }, async (ctx) => {
    await ctx.dialogs(1);
    await ctx.record('later-relaunch');
  });
});

test("beta user is offered a beta; What's New opens the page and returns", async () => {
  setFeed([release('v2.0.0-beta.2'), release('v2.0.0-beta.1')]);
  await using({ name: 'beta', settings: settingsFor({ updateChannel: 'beta' }) }, async (ctx) => {
    await ctx.answer(WHATS_NEW, LATER);
    const dialogs = await ctx.dialogs(2);
    assert.match(dialogs[0].message, /2\.0\.0-beta\.2/);
    assert.match(dialogs[0].detail, /This is a beta/);
    assert.deepEqual(dialogs[1], dialogs[0]);
    assert.deepEqual((await ctx.state()).opened, [tagPage('v2.0.0-beta.2')]);
    await ctx.record('beta-whats-new');
  });
});

test("Don't Ask Again: beta keeps stable; stable silences all; Help works; reset clears", async () => {
  const profile = mkTemp('profile-v2-dismiss');
  fs.writeFileSync(
    path.join(profile, 'settings.json'),
    JSON.stringify(settingsFor({ updateChannel: 'beta' }))
  );
  const run = (name, body) =>
    using({ name, userDataDir: profile, keepProfile: true }, async (ctx) => {
      await body(ctx);
      await ctx.record(name, { dismissed: ctx.dismissed() });
    });
  try {
    setFeed([release('v2.0.0-beta.2')]);
    await run('dismiss-beta', async (ctx) => {
      await ctx.answer(NEVER);
      await ctx.dialogs(1);
      await ctx.until('saved', () => ctx.dismissed() === 'beta');
    });
    setFeed([release('v2.0.0-beta.3')]);
    await run('beta-stays-quiet', async (ctx) => {
      await ctx.logged('CONV2 2 offer skipped: no-release');
      assert.equal((await ctx.state()).dialogs.length, 0);
    });
    setFeed([release('v2.1.0-beta.1'), release('v2.0.0')]);
    await run('stable-after-beta', async (ctx) => {
      await ctx.answer(NEVER);
      const [offer] = await ctx.dialogs(1);
      assert.match(offer.message, /CONV2 2\.0\.0 /);
      await ctx.until('saved', () => ctx.dismissed() === 'stable');
    });
    setFeed([release('v2.0.1')]);
    await run('all-quiet-help-works', async (ctx) => {
      await ctx.logged('CONV2 2 offer skipped: dismissed');
      assert.equal((await ctx.state()).dialogs.length, 0);
      assert.equal(feed.requests.length, 0);
      await ctx.helpUpgrade();
      const [offer] = await ctx.dialogs(1);
      assert.deepEqual(offer.buttons, MANUAL_BUTTONS);
      await ctx.window.evaluate(() => window.electronAPI.resetSettings());
      assert.equal(ctx.dismissed(), 'none');
    });
  } finally {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

const SYSTEMS = [
  {
    name: 'win-x64',
    host: { platform: 'win32', arch: 'x64', version: '10.0.26100' },
    file: 'CONV2-Win-x64-Setup.exe',
    steps:
      /run the downloaded installer[\s\S]*import[\s\S]*uninstall CONV2 1[\s\S]*Windows Settings/i,
  },
  {
    name: 'win-arm64',
    host: { platform: 'win32', arch: 'arm64', version: '10.0.26100' },
    file: 'CONV2-Win-arm64-Setup.exe',
    steps: /installer/,
  },
  {
    name: 'win-x64-on-arm',
    host: { platform: 'win32', arch: 'x64', version: '10.0.26100' },
    translated: true,
    file: 'CONV2-Win-arm64-Setup.exe',
    steps: /installer/,
  },
  { name: 'mac-x64', host: { arch: 'x64' }, file: 'CONV2-macOS-x64.dmg', steps: /disk image/ },
  {
    name: 'mac-rosetta',
    host: { arch: 'x64' },
    translated: true,
    file: 'CONV2-macOS-arm64.dmg',
    steps: /disk image/,
  },
  {
    name: 'linux-appimage',
    host: { platform: 'linux', arch: 'x64', version: '6.8.0' },
    file: 'CONV2-Linux-x86_64.AppImage',
    steps: /executable[\s\S]*open[\s\S]*delete the old AppImage/i,
  },
];

for (const system of SYSTEMS) {
  test(`file and steps for ${system.name}`, async () => {
    setFeed([release('v2.0.0')]);
    const options = {
      name: system.name,
      host: system.host,
      translated: system.translated,
      settings: settingsFor({ autoCheckUpdates: false }),
    };
    await using(options, async (ctx) => {
      await ctx.answer(DOWNLOAD);
      await ctx.helpUpgrade();
      const [, steps] = await ctx.dialogs(2);
      assert.match(steps.detail, system.steps);
      assert.deepEqual((await ctx.state()).opened, [download('v2.0.0', system.file)]);
      await ctx.record(`system-${system.name}`);
    });
  });
}

test(
  'the real macOS version is used when not overridden',
  { skip: process.platform !== 'darwin' && 'needs a macOS host' },
  async () => {
    setFeed([release('v2.0.0')]);
    await using({ name: 'real-version', host: { version: null } }, async (ctx) => {
      const [offer] = await ctx.dialogs(1);
      assert.equal(offer.title, 'CONV2 2 is available');
      await ctx.record('real-system-version');
    });
  }
);

test('Flatpak: offered automatically and manually instead of "Updates Disabled"', async () => {
  const host = { platform: 'linux', arch: 'x64', version: '6.8.0', kind: 'flatpak' };
  setFeed([release('v2.0.0')]);
  await using({ name: 'flatpak', host }, async (ctx) => {
    await ctx.answer(DOWNLOAD);
    const [offer, steps] = await ctx.dialogs(2);
    assert.deepEqual(offer.buttons, AUTO_BUTTONS);
    assert.match(steps.detail, /flatpak install --user CONV2-Linux-x64\.flatpak/);
    assert.match(
      steps.detail,
      /run\.rosie\.conv2[\s\S]*flatpak uninstall com\.burnttoasters\.conv2/
    );
    assert.doesNotMatch(steps.detail, /delete-data/);
    assert.deepEqual((await ctx.state()).opened, [download('v2.0.0', 'CONV2-Linux-x64.flatpak')]);
    assert.equal((await ctx.state()).v1Checks, 0, 'v1 updater must stay disabled');
    await ctx.manualCheck();
    const manual = (await ctx.dialogs(3))[2];
    assert.deepEqual(manual.buttons, MANUAL_BUTTONS);
    setFeed([]);
    await ctx.manualCheck();
    assert.equal((await ctx.dialogs(4))[3].title, 'Updates Disabled');
    await ctx.record('flatpak');
  });
});

test('manual check: offer instead of "latest version"; a failed lookup falls back', async () => {
  setFeed([release('v2.0.0-beta.2')]);
  const options = {
    name: 'manual',
    settings: settingsFor({ autoCheckUpdates: false, updateChannel: 'beta' }),
  };
  await using(options, async (ctx) => {
    await ctx.manualCheck();
    const [offer] = await ctx.dialogs(1);
    assert.equal(offer.title, 'CONV2 2 is available');
    assert.deepEqual(offer.buttons, MANUAL_BUTTONS);
    assert.equal((await ctx.state()).v1Checks, 2, 'beta check falls back to stable first');
    setFeed([], { status: 500 });
    await ctx.manualCheck();
    assert.equal((await ctx.dialogs(2))[1].message, LATEST);
    setFeed([]);
    await ctx.manualCheck();
    assert.equal((await ctx.dialogs(3))[2].message, LATEST);
    await ctx.record('manual-check');
  });
});

const NOT_OFFERED = [
  { name: 'old-macos', host: { version: '14.7.1' }, why: /needs macOS 15/, log: 'system' },
  {
    name: 'linux-arm64',
    host: { platform: 'linux', arch: 'arm64' },
    why: /no CONV2 2 release for this system yet/,
    log: 'no-release',
  },
  {
    name: 'missing-file',
    releases: [release('v2.0.1', { names: ['CONV2-Win-x64-Setup.exe'] }), release('v2.0.0')],
    why: /no CONV2 2 release for this system yet/,
    log: 'no-release',
  },
  {
    name: 'foreign-url',
    releases: [
      release('v2.0.0', {
        url: (tag, name) => `https://example.com/releases/download/${tag}/${name}`,
      }),
    ],
    why: /no CONV2 2 release for this system yet/,
    log: 'no-release',
  },
  {
    name: 'other-repo-url',
    releases: [
      release('v2.0.0', { url: (tag, name) => download(tag, `../../../../evil/x/${name}`) }),
    ],
    why: /no CONV2 2 release for this system yet/,
    log: 'no-release',
  },
  {
    name: 'ms-store',
    host: { platform: 'win32', arch: 'x64', kind: 'msstore' },
    why: /Microsoft Store/,
    log: 'installation',
    offline: true,
  },
  {
    name: 'mac-app-store',
    host: { kind: 'mas' },
    why: /App Store/,
    log: 'installation',
    offline: true,
  },
  {
    name: 'msi',
    host: { platform: 'win32', arch: 'x64', kind: 'msi' },
    why: /administrator/,
    log: 'installation',
    offline: true,
  },
  {
    name: 'managed',
    host: { kind: 'managed' },
    why: /administrator/,
    log: 'installation',
    offline: true,
  },
];

for (const item of NOT_OFFERED) {
  test(`no offer: ${item.name}`, async () => {
    setFeed(item.releases || [release('v2.0.0')]);
    await using({ name: item.name, host: item.host }, async (ctx) => {
      await ctx.logged(`CONV2 2 offer skipped: ${item.log}`);
      assert.equal((await ctx.state()).dialogs.length, 0);
      await ctx.helpUpgrade();
      const [answer] = await ctx.dialogs(1);
      assert.match(answer.message, item.why);
      assert.deepEqual(answer.buttons, ['OK']);
      assert.deepEqual((await ctx.state()).opened, []);
      if (item.offline) assert.deepEqual((await ctx.state()).fetched, []);
      await ctx.record(`no-offer-${item.name}`);
    });
  });
}

const FAILURES = [
  { name: 'offline', offline: true },
  { name: 'rate-limit', extra: { status: 403, body: '{"message":"API rate limit exceeded"}' } },
  { name: 'not-json', extra: { body: '<html>nope</html>' } },
  { name: 'not-a-list', extra: { body: '{"tag_name":"v2.0.0"}' } },
  { name: 'oversized', extra: { body: `[${' '.repeat(11 * 1024 * 1024)}]` } },
  { name: 'hanging', extra: { hang: true } },
];

for (const failure of FAILURES) {
  test(`silent on ${failure.name}; Help says the check failed`, { timeout: 90_000 }, async () => {
    setFeed([release('v2.0.0')], failure.extra);
    const url = failure.offline ? await closedPortUrl() : undefined;
    await using({ name: failure.name, url }, async (ctx) => {
      await ctx.logged('CONV2 2 check failed');
      assert.equal((await ctx.state()).dialogs.length, 0);
      await ctx.helpUpgrade();
      const [answer] = await ctx.dialogs(1);
      assert.match(answer.message, /could not check/);
      await ctx.record(`failure-${failure.name}`);
    });
  });
}

const QUIET = [
  {
    name: 'first-run-tour',
    settings: { autoCheckUpdates: true, setupWizardCompleted: false },
    log: 'setup',
  },
  { name: 'v1-update-available', v1: 'available' },
  { name: 'auto-check-off', settings: settingsFor({ autoCheckUpdates: false }) },
];

for (const item of QUIET) {
  test(`no automatic prompt: ${item.name}`, async () => {
    setFeed([release('v2.0.0')]);
    await using({ name: item.name, settings: item.settings, v1: item.v1 }, async (ctx) => {
      if (item.log) await ctx.logged(`CONV2 2 offer skipped: ${item.log}`);
      // Past the 3 s startup delay, for the cases that never reach the upgrade check.
      else await ctx.window.waitForTimeout(4_500);
      const { dialogs, fetched, v1Checks } = await ctx.state();
      assert.equal(v1Checks > 0, item.name !== 'auto-check-off');
      assert.deepEqual(dialogs, []);
      assert.deepEqual(fetched, []);
      await ctx.record(`quiet-${item.name}`);
    });
  });
}

test('no prompt while converting, even if the conversion starts mid-lookup', async (t) => {
  const skip = ffmpegSkipReason();
  if (skip) return t.skip(skip);
  const dir = mkTemp('v2-convert');
  const clip = path.join(dir, 'long.mp4');
  ffmpeg([
    ...['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=120'],
    ...['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', clip],
  ]);
  setFeed([release('v2.0.0')], { hang: true });
  const options = {
    name: 'converting',
    settings: settingsFor({ autoCheckUpdates: true, outputDirectory: dir }),
  };
  try {
    await using(options, async (ctx) => {
      await ctx.until('the startup lookup', () => feed.held.length === 1);
      await ctx.window.evaluate((input) => {
        void window.electronAPI.startConversionQueue({
          inputPaths: [input],
          presetId: 'av1-quality',
          gpu: 'cpu',
        });
      }, clip);
      await ctx.until('the encoder', () => fs.readdirSync(dir).length > 1);
      feed.hang = false;
      answerFeed(feed.held[0]);
      await ctx.logged('CONV2 2 offer skipped: conversion');
      await ctx.silentCheck();
      await ctx.logged('CONV2 2 offer skipped: conversion', 2);
      assert.equal(feed.requests.length, 1, 'no lookup while converting');
      assert.equal((await ctx.state()).dialogs.length, 0);
      await ctx.window.evaluate(() => window.electronAPI.cancelConversion(true));
      await ctx.until('idle', async () => {
        await ctx.silentCheck();
        return (await ctx.state()).dialogs.length > 0;
      });
      await ctx.record('converting');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
