import { app, BrowserWindow, dialog, net, shell, type MessageBoxOptions } from 'electron';
import type { AppSettings } from '../shared/appContract';
import { toSafeExternalUrl } from './navigationPolicy';
import { compareVersions } from './updaterPolicy';

// Guided upgrade to CONV2 2, a separate app that v1's updater cannot install.

export type InstallKind = 'standard' | 'flatpak' | 'mas' | 'msstore' | 'msi' | 'managed';

/** Test-only host facts and release list; see devOverrides.ts. */
export interface V2UpgradeOverrides {
  releasesUrl: string;
  platform?: string;
  arch?: string;
  systemVersion?: string;
  installKind?: InstallKind;
}

export type OfferMode = 'automatic' | 'manual';

export interface V2UpgradeDeps {
  overrides?: V2UpgradeOverrides;
  getWindow: () => BrowserWindow | null;
  getInstallKind: () => InstallKind;
  useBetaChannel: () => boolean;
  isAutoCheckEnabled: () => boolean;
  isSetupPending: () => boolean;
  isConversionActive: () => boolean;
  isV1UpdatePending: () => boolean;
  getDismissed: () => AppSettings['v2UpgradeDismissed'];
  dismiss: (level: 'beta' | 'stable') => void;
}

export interface V2Upgrade {
  /** Resolves true when an offer is on screen; never rejects. */
  offer: (mode: OfferMode) => Promise<boolean>;
  /** Help menu: always answers. */
  askFromMenu: () => Promise<void>;
}

interface Offer {
  version: string;
  beta: boolean;
  fileName: string;
  downloadUrl: string;
  pageUrl: string;
}

type Refusal = 'installation' | 'system' | 'no-release' | 'failed';
type Lookup = { offer: Offer } | { refusal: Refusal };

const RELEASES_URL = 'https://api.github.com/repos/BurntToasters/CONV2/releases?per_page=30';
const REPOSITORY_URL = 'https://github.com/BurntToasters/CONV2';
const TAG_PATTERN = /^v(2\.\d+\.\d+(?:-beta\.\d+)?)$/;
const REQUEST_TIMEOUT_MS = 15_000;
// 30 releases with all their assets come to a few MiB.
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MIN_MACOS_MAJOR = 15;

const DOWNLOAD = 'Download CONV2 2';
const WHATS_NEW = "What's New";
const LATER = 'Later';
const NEVER = "Don't Ask Again";

const readCapped = async (url: string, signal: AbortSignal): Promise<string> => {
  const response = await net.fetch(url, {
    headers: { 'User-Agent': 'CONV2', Accept: 'application/vnd.github+json' },
    credentials: 'omit',
    cache: 'no-store',
    signal,
  });
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      void reader.cancel().catch(() => undefined);
      throw new Error('response too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
};

const fetchReleases = async (url: string): Promise<unknown[]> => {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('timed out'));
    }, REQUEST_TIMEOUT_MS);
  });
  try {
    const body = await Promise.race([readCapped(url, controller.signal), deadline]);
    const parsed: unknown = JSON.parse(body);
    if (!Array.isArray(parsed)) throw new Error('release list is not an array');
    return parsed;
  } finally {
    clearTimeout(timer);
  }
};

interface Release {
  tag: string;
  version: string;
  beta: boolean;
  assets: unknown[];
}

const parseRelease = (entry: unknown): Release | null => {
  if (!entry || typeof entry !== 'object') return null;
  const { tag_name: tag, draft, prerelease, assets } = entry as Record<string, unknown>;
  if (typeof tag !== 'string' || draft === true || !Array.isArray(assets)) return null;
  const version = TAG_PATTERN.exec(tag)?.[1];
  if (!version) return null;
  return { tag, version, beta: prerelease === true || version.includes('-beta.'), assets };
};

const newestRelease = (entries: unknown[], includeBeta: boolean): Release | null =>
  entries
    .map(parseRelease)
    .filter((release): release is Release => release !== null && (includeBeta || !release.beta))
    .sort((left, right) => compareVersions(right.version, left.version))[0] ?? null;

const assetName = (platform: string, arch: string, kind: InstallKind): string | null => {
  if (arch !== 'x64' && arch !== 'arm64') return null;
  if (platform === 'win32') return `CONV2-Win-${arch}-Setup.exe`;
  if (platform === 'darwin') return `CONV2-macOS-${arch}.dmg`;
  if (platform !== 'linux' || arch !== 'x64') return null;
  return kind === 'flatpak' ? 'CONV2-Linux-x64.flatpak' : 'CONV2-Linux-x86_64.AppImage';
};

const toOffer = (release: Release, fileName: string): Offer | null => {
  const downloadUrl = `${REPOSITORY_URL}/releases/download/${release.tag}/${fileName}`;
  const listed = release.assets.some((asset) => {
    if (!asset || typeof asset !== 'object') return false;
    const { name, browser_download_url: url } = asset as Record<string, unknown>;
    return name === fileName && url === downloadUrl;
  });
  return listed
    ? {
        version: release.version,
        beta: release.beta,
        fileName,
        downloadUrl,
        pageUrl: `${REPOSITORY_URL}/releases/tag/${release.tag}`,
      }
    : null;
};

const installSteps = (platform: string, kind: InstallKind, fileName: string): string[] => {
  if (platform === 'win32') {
    return [
      `Quit CONV2, then run the downloaded installer (${fileName}).`,
      'Open CONV2 2 once so it imports your settings.',
      `Then uninstall CONV2 1 (CONV2 ${app.getVersion()}) from Windows Settings. For the portable version, delete its file.`,
      'If the CONV2 shortcut disappears after that, run the CONV2 2 installer again.',
    ];
  }
  if (platform === 'darwin') {
    return [
      'Quit CONV2.',
      `Open the downloaded disk image (${fileName}).`,
      'Drag CONV2 to Applications and choose Replace (both versions are named CONV2.app).',
      'Open CONV2. It imports your settings on its first start.',
    ];
  }
  if (kind === 'flatpak') {
    return [
      `In a terminal, go to your download folder and run: flatpak install --user ${fileName}`,
      'Open CONV2 2 once so it imports your settings: flatpak run run.rosie.conv2',
      'Then remove the old app: flatpak uninstall com.burnttoasters.conv2',
    ];
  }
  return [
    `Make the downloaded file executable: chmod +x ${fileName}`,
    'Open it. CONV2 2 imports your settings on its first start.',
    'Delete the old AppImage afterwards. Both files can have the same name, so check which one you delete.',
  ];
};

const refusalMessage = (refusal: Refusal, kind: InstallKind): string => {
  if (refusal === 'system') return `CONV2 2 needs macOS ${MIN_MACOS_MAJOR} or later.`;
  if (refusal === 'no-release') return 'There is no CONV2 2 release for this system yet.';
  if (refusal === 'failed') {
    return 'CONV2 could not check for CONV2 2. Check your connection and try again.';
  }
  if (kind === 'msstore') return 'The Microsoft Store delivers CONV2 2 to this installation.';
  if (kind === 'mas') return 'CONV2 2 is not offered for the App Store version.';
  return 'Updates are managed for this installation. Ask your administrator about CONV2 2.';
};

export const createV2Upgrade = (deps: V2UpgradeDeps): V2Upgrade => {
  const { overrides } = deps;
  let promptedThisLaunch = false;
  let automaticRunning = false;
  let presenting = false;

  const platform = (): string => overrides?.platform ?? process.platform;

  const show = async (options: MessageBoxOptions): Promise<number> => {
    const window = deps.getWindow();
    const result = window
      ? await dialog.showMessageBox(window, options)
      : await dialog.showMessageBox(options);
    return result.response;
  };

  const open = async (url: string): Promise<boolean> => {
    const safeUrl = toSafeExternalUrl(url);
    if (!safeUrl) return false;
    try {
      await shell.openExternal(safeUrl);
      return true;
    } catch (err) {
      console.error('Could not open the browser:', err);
      return false;
    }
  };

  const lookUp = async (includeBeta: boolean): Promise<Lookup> => {
    const kind = deps.getInstallKind();
    if (kind !== 'standard' && kind !== 'flatpak') return { refusal: 'installation' };
    const systemVersion = overrides?.systemVersion ?? process.getSystemVersion();
    if (platform() === 'darwin' && !(parseInt(systemVersion, 10) >= MIN_MACOS_MAJOR)) {
      return { refusal: 'system' };
    }
    const arch = app.runningUnderARM64Translation ? 'arm64' : (overrides?.arch ?? process.arch);
    const fileName = assetName(platform(), arch, kind);
    if (!fileName) return { refusal: 'no-release' };
    try {
      const releases = await fetchReleases(overrides?.releasesUrl ?? RELEASES_URL);
      const release = newestRelease(releases, includeBeta);
      const offer = release && toOffer(release, fileName);
      return offer ? { offer } : { refusal: 'no-release' };
    } catch (err) {
      console.log('CONV2 2 check failed:', err instanceof Error ? err.message : String(err));
      return { refusal: 'failed' };
    }
  };

  const showSteps = async (offer: Offer, opened: boolean): Promise<void> => {
    const steps = installSteps(platform(), deps.getInstallKind(), offer.fileName)
      .map((step, index) => `${index + 1}. ${step}`)
      .join('\n');
    await show({
      type: 'info',
      title: 'Install CONV2 2',
      message: 'Install CONV2 2',
      detail: opened
        ? steps
        : `Your browser could not be opened. Download this file:\n${offer.downloadUrl}\n\n${steps}`,
      buttons: ['OK'],
      noLink: true,
    });
  };

  const present = async (offer: Offer, mode: OfferMode): Promise<void> => {
    presenting = true;
    promptedThisLaunch = true;
    const buttons = [DOWNLOAD, WHATS_NEW, LATER, ...(mode === 'automatic' ? [NEVER] : [])];
    const about =
      'CONV2 2 is a new app, rebuilt to be smaller and lighter. It imports your CONV2 1 settings on its first start.';
    try {
      let choice: string;
      do {
        const response = await show({
          type: 'info',
          title: 'CONV2 2 is available',
          message: `CONV2 ${offer.version} is available.`,
          detail: offer.beta ? `${about}\n\nThis is a beta version of CONV2 2.` : about,
          buttons,
          defaultId: 0,
          cancelId: buttons.indexOf(LATER),
          noLink: true,
        });
        choice = buttons[response];
        if (choice === WHATS_NEW) await open(offer.pageUrl);
      } while (choice === WHATS_NEW);
      if (choice === NEVER) deps.dismiss(offer.beta ? 'beta' : 'stable');
      if (choice === DOWNLOAD) await showSteps(offer, await open(offer.downloadUrl));
    } finally {
      presenting = false;
    }
  };

  const automaticBlocker = (): string | null => {
    if (promptedThisLaunch) return 'already-shown';
    if (!deps.isAutoCheckEnabled()) return 'auto-check-off';
    if (deps.getDismissed() === 'stable') return 'dismissed';
    if (deps.isSetupPending()) return 'setup';
    if (deps.isConversionActive()) return 'conversion';
    if (deps.isV1UpdatePending()) return 'v1-update';
    return deps.getWindow() ? null : 'no-window';
  };

  const offerAutomatically = async (): Promise<boolean> => {
    let blocker = automaticBlocker();
    let lookup: Lookup | null = null;
    if (!blocker) {
      const includeBeta = deps.useBetaChannel() && deps.getDismissed() !== 'beta';
      lookup = await lookUp(includeBeta);
      // The lookup can take seconds; conditions may have changed meanwhile.
      blocker = automaticBlocker();
    }
    if (blocker || !lookup || 'refusal' in lookup) {
      const reason = blocker ?? (lookup && 'refusal' in lookup ? lookup.refusal : 'failed');
      console.log(`CONV2 2 offer skipped: ${reason}`);
      return false;
    }
    void present(lookup.offer, 'automatic').catch((err) =>
      console.error('CONV2 2 offer failed:', err)
    );
    return true;
  };

  const offerManually = async (): Promise<Lookup | null> => {
    if (presenting) return null;
    const lookup = await lookUp(deps.useBetaChannel());
    if ('refusal' in lookup) return lookup;
    if (!presenting) {
      void present(lookup.offer, 'manual').catch((err) =>
        console.error('CONV2 2 offer failed:', err)
      );
    }
    return null;
  };

  return {
    offer: async (mode) => {
      try {
        if (mode === 'manual') return (await offerManually()) === null;
        if (automaticRunning) return false;
        automaticRunning = true;
        try {
          return await offerAutomatically();
        } finally {
          automaticRunning = false;
        }
      } catch (err) {
        console.error('CONV2 2 offer failed:', err);
        return false;
      }
    },
    askFromMenu: async () => {
      try {
        const refused = await offerManually();
        if (!refused || !('refusal' in refused)) return;
        await show({
          type: 'info',
          title: 'Upgrade to CONV2 2',
          message: refusalMessage(refused.refusal, deps.getInstallKind()),
          buttons: ['OK'],
        });
      } catch (err) {
        console.error('CONV2 2 offer failed:', err);
      }
    },
  };
};
