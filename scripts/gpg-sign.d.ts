export type UpdaterChannelVariant = {
  targetSuffix: string;
  baseUrl: string;
};

export function assertReleaseTargetsCommit(
  release: { target_commitish?: string } | null | undefined,
  commit: string,
  env?: NodeJS.ProcessEnv,
  log?: { warn: (message: string) => void },
): { target_commitish?: string } | null | undefined;
export function artifactMatchesVersion(
  name: string,
  releaseVersion?: string,
): boolean;
export function checksumTargetKeysForArtifactName(
  name: string,
  channelVariants?: UpdaterChannelVariant[],
): string[];
export function buildCommitAssetName(checksumName: string): string;
export function buildCommitRecord(options: {
  commit: string;
  version: string;
  tag: string;
  platform: string;
}): { commit: string; version: string; tag: string; platform: string };
export function writeBuildCommitRecords(options: {
  checksumFiles: string[];
  commit: string;
  version: string;
  tag: string;
  directory?: string;
}): string[];
export function buildUploadList(options: {
  artifacts: string[];
  checksumFiles: string[];
  buildCommitFiles?: string[];
  signatureFiles: string[];
  stagingDirectory?: string;
}): string[];
export function clearReleaseStaging(directory?: string): void;
export function signFile(
  filePath: string,
  options?:
    | string
    | {
        spawn?: typeof import("node:child_process").spawnSync;
        gpg?: string;
        platform?: NodeJS.Platform;
      },
): string;
export function isChecksumTextName(name: string): boolean;
export function isDirectExecution(): boolean;
export function isExplicitTruthy(value: unknown): boolean;
export function isGitHubConflict(error: unknown): boolean;
export function isTransactionalStagingAssetName(name: string): boolean;
export function listAllGithubPages<T>(
  fetchPage: (page: number, perPage: number) => Promise<T[] | unknown>,
  options?: { perPage?: number },
): Promise<T[]>;
export function requiredLinuxTargetKeys(
  channelVariants: UpdaterChannelVariant[],
  byName: Map<string, string>,
): Set<string>;
export function resolveUpdaterTargets(
  name: string,
): Array<{ os: string; arch: string; installer: string }>;
export function requiredPublishedBetaManifestNames(
  availableNames?: string[],
): string[];
export function expectedPublishedBetaManifestNames(
  actualNames?: string[],
  options?: { availableOnly?: boolean },
): string[];
export function syncBetaManifestsToLatestStable(
  uploadedFiles: string[],
  currentReleaseId: number,
  options?: {
    request?: (
      method: string,
      endpoint: string,
    ) => Promise<Record<string, unknown>>;
    log?: { log: (message: string) => void };
    apply?: (payload: {
      latestStable: Record<string, unknown>;
      betaManifests: string[];
    }) => Promise<void> | void;
  },
): Promise<void>;
export function validatePublishedBetaManifest(options: {
  name: string;
  contents: string;
  releaseAssetNames: Set<string>;
}): Array<{ name: string; url: string; signature: string }>;
export function updaterChannelVariants(
  isPrerelease: boolean,
  releaseBaseUrl?: string,
  tagBaseUrl?: string,
): UpdaterChannelVariant[];
