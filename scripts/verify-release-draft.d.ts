export function requiredDraftInstallerNames(options?: {
  requireLinuxAarch64?: boolean;
}): string[];
export function requiredDraftSidecarNames(installers: string[]): string[];
export function requiredDraftStableManifestNames(options?: {
  requireLinuxAarch64?: boolean;
}): string[];
export function requiredDraftBetaManifestNames(options?: {
  requireLinuxAarch64?: boolean;
}): string[];
export function requiredDraftChecksumNames(options?: {
  requireLinuxAarch64?: boolean;
}): string[];
export function requiredDraftBuildCommitNames(options?: {
  requireLinuxAarch64?: boolean;
}): string[];
export function requiredDraftAssetNames(options?: {
  requireLinuxAarch64?: boolean;
}): string[];
export function assertBuildCommitRecords(options: {
  targetCommitish: string;
  records: Map<string, string> | Iterable<[string, string]>;
  requireLinuxAarch64?: boolean;
}): void;
export function assertGpgValidSignature(options: {
  statusOutput: string;
  expectedFingerprint: string;
}): void;
export function resolveExpectedGpgSigner(options?: {
  keyId?: string;
  spawn?: typeof import("node:child_process").spawnSync;
  gpg?: string;
  platform?: NodeJS.Platform;
}): string;
export function verifyGpgDetachedSignature(options: {
  signaturePath: string;
  signedPath: string;
  expectedFingerprint: string;
  spawn?: typeof import("node:child_process").spawnSync;
  gpg?: string;
  platform?: NodeJS.Platform;
}): void;
export function downloadDraftAsset(
  repoOwner: string,
  repoName: string,
  asset: { id?: number; name?: string },
  destination: string,
  token: string,
  options?: { timeoutMs?: number; fetchImpl?: typeof fetch },
): Promise<void>;
export function assertDraftReleaseShape(options: {
  release: {
    draft?: boolean;
    prerelease?: boolean;
    target_commitish?: string;
  };
  assetNames: string[];
  version: string;
  headCommit?: string;
  tagCommit?: string | null;
  requireLinuxAarch64?: boolean;
}): { tag: string; missing: string[] };
export interface GitHubReleaseRef {
  id?: number;
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  target_commitish?: string;
}
export function selectDraftRelease(
  releases: GitHubReleaseRef[],
  tag: string,
): GitHubReleaseRef | null;
export function assertManifestAssetReferences(
  manifest: {
    platforms?: Record<
      string,
      { url?: string; signature?: string } | undefined
    >;
  },
  manifestName: string,
  assetNames: string[],
  options?: { repoOwner?: string; repoName?: string; tag?: string },
): void;
