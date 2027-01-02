import * as fs from 'fs';
import * as path from 'path';
import type { InstallKind, V2UpgradeOverrides } from './v2Upgrade';

export interface DevOverrides {
  userDataDir?: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  v2Upgrade?: V2UpgradeOverrides;
}

const isAbsoluteKind = (value: string | undefined, kind: 'file' | 'dir'): value is string => {
  if (!value || !path.isAbsolute(value)) return false;
  try {
    const stat = fs.statSync(value);
    return kind === 'file' ? stat.isFile() : stat.isDirectory();
  } catch {
    return false;
  }
};

// Failure modes: Flatpak runs the Electron dist unpackaged, so app.isPackaged is false and
// dev flags would reach users. FLATPAK_ID is set in every Flatpak sandbox, so treat it as shipped.
// Dropping this check exposes overrides and --dev/--smoke in Flatpak; widening it hides them in dev.
export const isShippedBuild = (env: NodeJS.ProcessEnv, isPackaged: boolean): boolean =>
  isPackaged || Boolean(env.FLATPAK_ID);

const INSTALL_KINDS: readonly InstallKind[] = [
  'standard',
  'flatpak',
  'mas',
  'msstore',
  'msi',
  'managed',
];

const isLoopbackUrl = (value: string | undefined): value is string => {
  try {
    const url = new URL(value ?? '');
    return url.protocol === 'http:' && url.hostname === '127.0.0.1';
  } catch {
    return false;
  }
};

// Host facts apply only with a local release list, so tests cannot reach GitHub with fake ones.
const resolveV2Upgrade = (env: NodeJS.ProcessEnv): V2UpgradeOverrides | undefined => {
  const releasesUrl = env.CONV2_V2_RELEASES_URL;
  if (!isLoopbackUrl(releasesUrl)) return undefined;
  return {
    releasesUrl,
    platform: env.CONV2_V2_PLATFORM,
    arch: env.CONV2_V2_ARCH,
    systemVersion: env.CONV2_V2_SYSTEM_VERSION,
    installKind: INSTALL_KINDS.find((kind) => kind === env.CONV2_V2_INSTALL_KIND),
  };
};

/** Test-only env overrides (E2E isolation, system FFmpeg). Never honoured in packaged builds. */
export const resolveDevOverrides = (env: NodeJS.ProcessEnv, isPackaged: boolean): DevOverrides => {
  if (isShippedBuild(env, isPackaged)) return {};
  const result: DevOverrides = {};
  if (isAbsoluteKind(env.CONV2_USER_DATA_DIR, 'dir')) result.userDataDir = env.CONV2_USER_DATA_DIR;
  if (isAbsoluteKind(env.CONV2_FFMPEG_PATH, 'file')) result.ffmpegPath = env.CONV2_FFMPEG_PATH;
  if (isAbsoluteKind(env.CONV2_FFPROBE_PATH, 'file')) result.ffprobePath = env.CONV2_FFPROBE_PATH;
  const v2Upgrade = resolveV2Upgrade(env);
  if (v2Upgrade) result.v2Upgrade = v2Upgrade;
  return result;
};

export interface LaunchFlags {
  openDevTools: boolean;
  runtimeSmoke: boolean;
  backgroundWindows: boolean;
}

// Failure modes for backgroundWindows: a shipped build honours it and starts hidden from the user
// (no Dock icon, never activated). E2E runs without it pop CONV2 to the front on every launch.
/** `--dev` and `--smoke` are dev/CI aids; a shipped build must not open DevTools or self-exit. */
export const resolveLaunchFlags = (
  argv: string[],
  env: NodeJS.ProcessEnv,
  isPackaged: boolean
): LaunchFlags => {
  if (isShippedBuild(env, isPackaged)) {
    return { openDevTools: false, runtimeSmoke: false, backgroundWindows: false };
  }
  return {
    openDevTools: argv.includes('--dev'),
    runtimeSmoke: argv.includes('--smoke') || env.CONV2_SMOKE === '1',
    backgroundWindows: env.CONV2_E2E_BACKGROUND === '1',
  };
};
