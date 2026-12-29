// Advanced-format settings: the six tier editors share one shape, so their
// element maps, readers, writers, debounce, and save queue live here instead
// of being repeated per format in the renderer controller.
import { api } from './api';
import type * as Ipc from './generated/ipc-types';
import { elements } from './dom.js';
import { enqueueSettingsTask, type SettingsSaveHandle } from './settingsStore.js';
import { showStatus } from './status.js';

type GifTierKey = keyof Ipc.GifTierCollection;
type WebpTierKey = keyof Ipc.WebpTierCollection;
type Av1TierKey = keyof Ipc.Av1TierCollection;
type H264TierKey = keyof Ipc.H264TierCollection;
type H265TierKey = keyof Ipc.H265TierCollection;
type AviTierKey = keyof Ipc.AviTierCollection;
type AdvancedFormatKey = keyof Ipc.AdvancedFormatSettings;

export interface AdvancedSettingsDeps {
  getSettings: () => Ipc.AppSettings;
  setAdvancedSettings: (next: Ipc.AdvancedFormatSettings) => void;
}

export interface AdvancedSettingsController {
  /** Rewrites every control from `advanced` unless the user is typing. */
  syncControls: (advanced: Ipc.AdvancedFormatSettings) => void;
  isDebouncing: () => boolean;
  /** Attaches the numeric/commit listeners and the six reset buttons. */
  bindControls: () => void;
  /** Flushes a pending debounce immediately, then saves (used before close). */
  flushPendingSave: () => void;
  cancelPendingSave: () => void;
  resetFormat: (format: AdvancedFormatKey, label: string) => Promise<void>;
}

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const gifTierInputs: Record<
  GifTierKey,
  {
    fps: HTMLInputElement;
    maxDimension: HTMLInputElement;
    maxColors: HTMLInputElement;
    dither: HTMLSelectElement;
  }
> = {
  bestQuality: {
    fps: elements.gifBestQualityFps,
    maxDimension: elements.gifBestQualityMaxDimension,
    maxColors: elements.gifBestQualityMaxColors,
    dither: elements.gifBestQualityDither,
  },
  quality: {
    fps: elements.gifQualityFps,
    maxDimension: elements.gifQualityMaxDimension,
    maxColors: elements.gifQualityMaxColors,
    dither: elements.gifQualityDither,
  },
  balanced: {
    fps: elements.gifBalancedFps,
    maxDimension: elements.gifBalancedMaxDimension,
    maxColors: elements.gifBalancedMaxColors,
    dither: elements.gifBalancedDither,
  },
  bestCompression: {
    fps: elements.gifBestCompressionFps,
    maxDimension: elements.gifBestCompressionMaxDimension,
    maxColors: elements.gifBestCompressionMaxColors,
    dither: elements.gifBestCompressionDither,
  },
};

const webpTierInputs: Record<
  WebpTierKey,
  {
    fps: HTMLInputElement;
    maxDimension: HTMLInputElement;
    quality: HTMLInputElement;
  }
> = {
  bestQuality: {
    fps: elements.webpBestQualityFps,
    maxDimension: elements.webpBestQualityMaxDimension,
    quality: elements.webpBestQualityQuality,
  },
  quality: {
    fps: elements.webpQualityFps,
    maxDimension: elements.webpQualityMaxDimension,
    quality: elements.webpQualityQuality,
  },
  balanced: {
    fps: elements.webpBalancedFps,
    maxDimension: elements.webpBalancedMaxDimension,
    quality: elements.webpBalancedQuality,
  },
  bestCompression: {
    fps: elements.webpBestCompressionFps,
    maxDimension: elements.webpBestCompressionMaxDimension,
    quality: elements.webpBestCompressionQuality,
  },
};

const av1TierInputs: Record<
  Av1TierKey,
  {
    quality: HTMLInputElement;
    cpuPreset: HTMLInputElement;
    audioBitrateKbps: HTMLInputElement;
  }
> = {
  bestQuality: {
    quality: elements.av1BestQualityQuality,
    cpuPreset: elements.av1BestQualityCpuPreset,
    audioBitrateKbps: elements.av1BestQualityAudioBitrateKbps,
  },
  quality: {
    quality: elements.av1QualityQuality,
    cpuPreset: elements.av1QualityCpuPreset,
    audioBitrateKbps: elements.av1QualityAudioBitrateKbps,
  },
  balanced: {
    quality: elements.av1BalancedQuality,
    cpuPreset: elements.av1BalancedCpuPreset,
    audioBitrateKbps: elements.av1BalancedAudioBitrateKbps,
  },
  bestCompression: {
    quality: elements.av1BestCompressionQuality,
    cpuPreset: elements.av1BestCompressionCpuPreset,
    audioBitrateKbps: elements.av1BestCompressionAudioBitrateKbps,
  },
  compression: {
    quality: elements.av1CompressionQuality,
    cpuPreset: elements.av1CompressionCpuPreset,
    audioBitrateKbps: elements.av1CompressionAudioBitrateKbps,
  },
  compressPreserve: {
    quality: elements.av1CompressPreserveQuality,
    cpuPreset: elements.av1CompressPreserveCpuPreset,
    audioBitrateKbps: elements.av1CompressPreserveAudioBitrateKbps,
  },
};

const h264TierInputs: Record<
  H264TierKey,
  {
    quality: HTMLInputElement;
    preset: HTMLSelectElement;
    audioBitrateKbps: HTMLInputElement;
  }
> = {
  fast: {
    quality: elements.h264FastQuality,
    preset: elements.h264FastPreset,
    audioBitrateKbps: elements.h264FastAudioBitrateKbps,
  },
  quality: {
    quality: elements.h264QualityQuality,
    preset: elements.h264QualityPreset,
    audioBitrateKbps: elements.h264QualityAudioBitrateKbps,
  },
};

const h265TierInputs: Record<
  H265TierKey,
  {
    quality: HTMLInputElement;
    preset: HTMLSelectElement;
    audioBitrateKbps: HTMLInputElement;
    useAdvancedParams: HTMLInputElement;
  }
> = {
  bestQuality: {
    quality: elements.h265BestQualityQuality,
    preset: elements.h265BestQualityPreset,
    audioBitrateKbps: elements.h265BestQualityAudioBitrateKbps,
    useAdvancedParams: elements.h265BestQualityUseAdvancedParams,
  },
  quality: {
    quality: elements.h265QualityQuality,
    preset: elements.h265QualityPreset,
    audioBitrateKbps: elements.h265QualityAudioBitrateKbps,
    useAdvancedParams: elements.h265QualityUseAdvancedParams,
  },
  balanced: {
    quality: elements.h265BalancedQuality,
    preset: elements.h265BalancedPreset,
    audioBitrateKbps: elements.h265BalancedAudioBitrateKbps,
    useAdvancedParams: elements.h265BalancedUseAdvancedParams,
  },
  bestCompression: {
    quality: elements.h265BestCompressionQuality,
    preset: elements.h265BestCompressionPreset,
    audioBitrateKbps: elements.h265BestCompressionAudioBitrateKbps,
    useAdvancedParams: elements.h265BestCompressionUseAdvancedParams,
  },
  compressPreserve: {
    quality: elements.h265CompressPreserveQuality,
    preset: elements.h265CompressPreservePreset,
    audioBitrateKbps: elements.h265CompressPreserveAudioBitrateKbps,
    useAdvancedParams: elements.h265CompressPreserveUseAdvancedParams,
  },
};

const aviTierInputs: Record<
  AviTierKey,
  {
    codec: HTMLSelectElement;
    quality: HTMLInputElement;
    preset: HTMLSelectElement;
    audioBitrateKbps: HTMLSelectElement;
    useAdvancedParams: HTMLInputElement;
  }
> = {
  bestQuality: {
    codec: elements.aviBestQualityCodec,
    quality: elements.aviBestQualityQuality,
    preset: elements.aviBestQualityPreset,
    audioBitrateKbps: elements.aviBestQualityAudioBitrateKbps,
    useAdvancedParams: elements.aviBestQualityUseAdvancedParams,
  },
  bestCompression: {
    codec: elements.aviBestCompressionCodec,
    quality: elements.aviBestCompressionQuality,
    preset: elements.aviBestCompressionPreset,
    audioBitrateKbps: elements.aviBestCompressionAudioBitrateKbps,
    useAdvancedParams: elements.aviBestCompressionUseAdvancedParams,
  },
  balanced: {
    codec: elements.aviBalancedCodec,
    quality: elements.aviBalancedQuality,
    preset: elements.aviBalancedPreset,
    audioBitrateKbps: elements.aviBalancedAudioBitrateKbps,
    useAdvancedParams: elements.aviBalancedUseAdvancedParams,
  },
};

const parseNumericInput = (value: string): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const setGifControlValues = (gif: Ipc.GifAdvancedSettings): void => {
  elements.gifLoopModeSelect.value = gif.loopMode;
  (Object.keys(gifTierInputs) as GifTierKey[]).forEach((tier) => {
    const tierInputs = gifTierInputs[tier];
    const tierSettings = gif.tiers[tier];
    tierInputs.fps.value = String(tierSettings.fps);
    tierInputs.maxDimension.value = String(tierSettings.maxDimension);
    tierInputs.maxColors.value = String(tierSettings.maxColors);
    tierInputs.dither.value = tierSettings.dither;
  });
};

const setWebpControlValues = (webp: Ipc.WebpAdvancedSettings): void => {
  elements.webpLoopModeSelect.value = webp.loopMode;
  (Object.keys(webpTierInputs) as WebpTierKey[]).forEach((tier) => {
    const tierInputs = webpTierInputs[tier];
    const tierSettings = webp.tiers[tier];
    tierInputs.fps.value = String(tierSettings.fps);
    tierInputs.maxDimension.value = String(tierSettings.maxDimension);
    tierInputs.quality.value = String(tierSettings.quality);
  });
};

const setAv1ControlValues = (av1: Ipc.Av1AdvancedSettings): void => {
  (Object.keys(av1TierInputs) as Av1TierKey[]).forEach((tier) => {
    const tierInputs = av1TierInputs[tier];
    const tierSettings = av1.tiers[tier];
    tierInputs.quality.value = String(tierSettings.quality);
    tierInputs.cpuPreset.value = String(tierSettings.cpuPreset);
    tierInputs.audioBitrateKbps.value = String(tierSettings.audioBitrateKbps);
  });
};

const setH264ControlValues = (h264: Ipc.H264AdvancedSettings): void => {
  (Object.keys(h264TierInputs) as H264TierKey[]).forEach((tier) => {
    const tierInputs = h264TierInputs[tier];
    const tierSettings = h264.tiers[tier];
    tierInputs.quality.value = String(tierSettings.quality);
    tierInputs.preset.value = tierSettings.preset;
    tierInputs.audioBitrateKbps.value = String(tierSettings.audioBitrateKbps);
  });
};

const setH265ControlValues = (h265: Ipc.H265AdvancedSettings): void => {
  (Object.keys(h265TierInputs) as H265TierKey[]).forEach((tier) => {
    const tierInputs = h265TierInputs[tier];
    const tierSettings = h265.tiers[tier];
    tierInputs.quality.value = String(tierSettings.quality);
    tierInputs.preset.value = tierSettings.preset;
    tierInputs.audioBitrateKbps.value = String(tierSettings.audioBitrateKbps);
    tierInputs.useAdvancedParams.checked = tierSettings.useAdvancedParams;
  });
};

const setAviControlValues = (avi: Ipc.AviAdvancedSettings): void => {
  (Object.keys(aviTierInputs) as AviTierKey[]).forEach((tier) => {
    const tierInputs = aviTierInputs[tier];
    const tierSettings = avi.tiers[tier];
    tierInputs.codec.value = tierSettings.codec;
    tierInputs.quality.value = String(tierSettings.quality);
    tierInputs.preset.value = tierSettings.preset;
    tierInputs.audioBitrateKbps.value = String(tierSettings.audioBitrateKbps);
    tierInputs.useAdvancedParams.checked = tierSettings.useAdvancedParams;
  });
};

const setAdvancedFormatControlValues = (advanced: Ipc.AdvancedFormatSettings): void => {
  setGifControlValues(advanced.gif);
  setWebpControlValues(advanced.webp);
  setAv1ControlValues(advanced.av1);
  setH264ControlValues(advanced.h264);
  setH265ControlValues(advanced.h265);
  setAviControlValues(advanced.avi);
};

const readGifControls = (): Ipc.GifAdvancedSettings => {
  return {
    loopMode: elements.gifLoopModeSelect.value as Ipc.GifLoopMode,
    tiers: {
      bestQuality: {
        fps: parseNumericInput(elements.gifBestQualityFps.value),
        maxDimension: parseNumericInput(elements.gifBestQualityMaxDimension.value),
        maxColors: parseNumericInput(elements.gifBestQualityMaxColors.value),
        dither: elements.gifBestQualityDither.value as Ipc.GifDither,
      },
      quality: {
        fps: parseNumericInput(elements.gifQualityFps.value),
        maxDimension: parseNumericInput(elements.gifQualityMaxDimension.value),
        maxColors: parseNumericInput(elements.gifQualityMaxColors.value),
        dither: elements.gifQualityDither.value as Ipc.GifDither,
      },
      balanced: {
        fps: parseNumericInput(elements.gifBalancedFps.value),
        maxDimension: parseNumericInput(elements.gifBalancedMaxDimension.value),
        maxColors: parseNumericInput(elements.gifBalancedMaxColors.value),
        dither: elements.gifBalancedDither.value as Ipc.GifDither,
      },
      bestCompression: {
        fps: parseNumericInput(elements.gifBestCompressionFps.value),
        maxDimension: parseNumericInput(elements.gifBestCompressionMaxDimension.value),
        maxColors: parseNumericInput(elements.gifBestCompressionMaxColors.value),
        dither: elements.gifBestCompressionDither.value as Ipc.GifDither,
      },
    },
  };
};

const readWebpControls = (): Ipc.WebpAdvancedSettings => {
  return {
    loopMode: elements.webpLoopModeSelect.value as Ipc.GifLoopMode,
    tiers: {
      bestQuality: {
        fps: parseNumericInput(elements.webpBestQualityFps.value),
        maxDimension: parseNumericInput(elements.webpBestQualityMaxDimension.value),
        quality: parseNumericInput(elements.webpBestQualityQuality.value),
      },
      quality: {
        fps: parseNumericInput(elements.webpQualityFps.value),
        maxDimension: parseNumericInput(elements.webpQualityMaxDimension.value),
        quality: parseNumericInput(elements.webpQualityQuality.value),
      },
      balanced: {
        fps: parseNumericInput(elements.webpBalancedFps.value),
        maxDimension: parseNumericInput(elements.webpBalancedMaxDimension.value),
        quality: parseNumericInput(elements.webpBalancedQuality.value),
      },
      bestCompression: {
        fps: parseNumericInput(elements.webpBestCompressionFps.value),
        maxDimension: parseNumericInput(elements.webpBestCompressionMaxDimension.value),
        quality: parseNumericInput(elements.webpBestCompressionQuality.value),
      },
    },
  };
};

const readAv1Controls = (): Ipc.Av1AdvancedSettings => {
  return {
    tiers: {
      bestQuality: {
        quality: parseNumericInput(av1TierInputs.bestQuality.quality.value),
        cpuPreset: parseNumericInput(av1TierInputs.bestQuality.cpuPreset.value),
        audioBitrateKbps: parseNumericInput(av1TierInputs.bestQuality.audioBitrateKbps.value),
      },
      quality: {
        quality: parseNumericInput(av1TierInputs.quality.quality.value),
        cpuPreset: parseNumericInput(av1TierInputs.quality.cpuPreset.value),
        audioBitrateKbps: parseNumericInput(av1TierInputs.quality.audioBitrateKbps.value),
      },
      balanced: {
        quality: parseNumericInput(av1TierInputs.balanced.quality.value),
        cpuPreset: parseNumericInput(av1TierInputs.balanced.cpuPreset.value),
        audioBitrateKbps: parseNumericInput(av1TierInputs.balanced.audioBitrateKbps.value),
      },
      bestCompression: {
        quality: parseNumericInput(av1TierInputs.bestCompression.quality.value),
        cpuPreset: parseNumericInput(av1TierInputs.bestCompression.cpuPreset.value),
        audioBitrateKbps: parseNumericInput(av1TierInputs.bestCompression.audioBitrateKbps.value),
      },
      compression: {
        quality: parseNumericInput(av1TierInputs.compression.quality.value),
        cpuPreset: parseNumericInput(av1TierInputs.compression.cpuPreset.value),
        audioBitrateKbps: parseNumericInput(av1TierInputs.compression.audioBitrateKbps.value),
      },
      compressPreserve: {
        quality: parseNumericInput(av1TierInputs.compressPreserve.quality.value),
        cpuPreset: parseNumericInput(av1TierInputs.compressPreserve.cpuPreset.value),
        audioBitrateKbps: parseNumericInput(av1TierInputs.compressPreserve.audioBitrateKbps.value),
      },
    },
  };
};

const readH264Controls = (): Ipc.H264AdvancedSettings => {
  return {
    tiers: {
      fast: {
        quality: parseNumericInput(h264TierInputs.fast.quality.value),
        preset: h264TierInputs.fast.preset.value as Ipc.VideoPreset,
        audioBitrateKbps: parseNumericInput(h264TierInputs.fast.audioBitrateKbps.value),
      },
      quality: {
        quality: parseNumericInput(h264TierInputs.quality.quality.value),
        preset: h264TierInputs.quality.preset.value as Ipc.VideoPreset,
        audioBitrateKbps: parseNumericInput(h264TierInputs.quality.audioBitrateKbps.value),
      },
    },
  };
};

const readH265Controls = (): Ipc.H265AdvancedSettings => {
  return {
    tiers: {
      bestQuality: {
        quality: parseNumericInput(h265TierInputs.bestQuality.quality.value),
        preset: h265TierInputs.bestQuality.preset.value as Ipc.VideoPreset,
        audioBitrateKbps: parseNumericInput(h265TierInputs.bestQuality.audioBitrateKbps.value),
        useAdvancedParams: h265TierInputs.bestQuality.useAdvancedParams.checked,
      },
      quality: {
        quality: parseNumericInput(h265TierInputs.quality.quality.value),
        preset: h265TierInputs.quality.preset.value as Ipc.VideoPreset,
        audioBitrateKbps: parseNumericInput(h265TierInputs.quality.audioBitrateKbps.value),
        useAdvancedParams: h265TierInputs.quality.useAdvancedParams.checked,
      },
      balanced: {
        quality: parseNumericInput(h265TierInputs.balanced.quality.value),
        preset: h265TierInputs.balanced.preset.value as Ipc.VideoPreset,
        audioBitrateKbps: parseNumericInput(h265TierInputs.balanced.audioBitrateKbps.value),
        useAdvancedParams: h265TierInputs.balanced.useAdvancedParams.checked,
      },
      bestCompression: {
        quality: parseNumericInput(h265TierInputs.bestCompression.quality.value),
        preset: h265TierInputs.bestCompression.preset.value as Ipc.VideoPreset,
        audioBitrateKbps: parseNumericInput(h265TierInputs.bestCompression.audioBitrateKbps.value),
        useAdvancedParams: h265TierInputs.bestCompression.useAdvancedParams.checked,
      },
      compressPreserve: {
        quality: parseNumericInput(h265TierInputs.compressPreserve.quality.value),
        preset: h265TierInputs.compressPreserve.preset.value as Ipc.VideoPreset,
        audioBitrateKbps: parseNumericInput(h265TierInputs.compressPreserve.audioBitrateKbps.value),
        useAdvancedParams: h265TierInputs.compressPreserve.useAdvancedParams.checked,
      },
    },
  };
};

const readAviControls = (): Ipc.AviAdvancedSettings => {
  return {
    tiers: {
      bestQuality: {
        codec: aviTierInputs.bestQuality.codec.value as Ipc.AviCodec,
        quality: parseNumericInput(aviTierInputs.bestQuality.quality.value),
        preset: aviTierInputs.bestQuality.preset.value as Ipc.VideoPreset,
        audioBitrateKbps: parseNumericInput(aviTierInputs.bestQuality.audioBitrateKbps.value),
        useAdvancedParams: aviTierInputs.bestQuality.useAdvancedParams.checked,
      },
      bestCompression: {
        codec: aviTierInputs.bestCompression.codec.value as Ipc.AviCodec,
        quality: parseNumericInput(aviTierInputs.bestCompression.quality.value),
        preset: aviTierInputs.bestCompression.preset.value as Ipc.VideoPreset,
        audioBitrateKbps: parseNumericInput(aviTierInputs.bestCompression.audioBitrateKbps.value),
        useAdvancedParams: aviTierInputs.bestCompression.useAdvancedParams.checked,
      },
      balanced: {
        codec: aviTierInputs.balanced.codec.value as Ipc.AviCodec,
        quality: parseNumericInput(aviTierInputs.balanced.quality.value),
        preset: aviTierInputs.balanced.preset.value as Ipc.VideoPreset,
        audioBitrateKbps: parseNumericInput(aviTierInputs.balanced.audioBitrateKbps.value),
        useAdvancedParams: aviTierInputs.balanced.useAdvancedParams.checked,
      },
    },
  };
};

const readAdvancedFormatControls = (): Ipc.AdvancedFormatSettings => {
  return {
    gif: readGifControls(),
    webp: readWebpControls(),
    av1: readAv1Controls(),
    h264: readH264Controls(),
    h265: readH265Controls(),
    avi: readAviControls(),
  };
};

const areAdvancedSettingsEqual = (
  left: Ipc.AdvancedFormatSettings,
  right: Ipc.AdvancedFormatSettings
): boolean => {
  return JSON.stringify(left) === JSON.stringify(right);
};

// Half-typed numbers (empty or invalid) must never reach the backend.
const hasIncompleteAdvancedInput = (): boolean => {
  return Array.from(document.querySelectorAll<HTMLInputElement>('input.advanced-control')).some(
    (control) =>
      control.type === 'number' &&
      (control.value.trim() === '' || !Number.isFinite(Number(control.value)))
  );
};

export const createAdvancedSettingsController = (
  deps: AdvancedSettingsDeps
): AdvancedSettingsController => {
  let advancedSaveDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  /** Queues an advanced-format task; `canSyncControls` says if rewriting the inputs is safe. */
  const enqueueAdvancedSettingsTask = (
    run: (canSyncControls: () => boolean) => Promise<void>
  ): Promise<void> => {
    let handle: SettingsSaveHandle | null = null;
    handle = enqueueSettingsTask(['advancedFormatSettings'], () =>
      // Not while the user is typing, or after a newer save was queued.
      run(() => handle?.isStale() !== true && advancedSaveDebounceTimer === null)
    );
    return handle.done;
  };

  const persistAdvancedFormatSettings = async (
    nextAdvancedSettings: Ipc.AdvancedFormatSettings,
    normalize: boolean,
    canSyncControls: () => boolean
  ): Promise<void> => {
    const previousSettings = deps.getSettings().advancedFormatSettings;

    try {
      await api.saveSettings({
        advancedFormatSettings: nextAdvancedSettings,
      });
      const refreshed = await api.getSettings();
      deps.setAdvancedSettings(refreshed.advancedFormatSettings);
      // The backend clamps values; show that only once editing has finished.
      if (
        normalize &&
        canSyncControls() &&
        !areAdvancedSettingsEqual(refreshed.advancedFormatSettings, nextAdvancedSettings)
      ) {
        setAdvancedFormatControlValues(refreshed.advancedFormatSettings);
      }
    } catch (err) {
      deps.setAdvancedSettings(previousSettings);
      if (canSyncControls()) {
        setAdvancedFormatControlValues(previousSettings);
      }
      showStatus('error', `Failed to save advanced format settings: ${getErrorMessage(err)}`);
      throw err;
    }
  };

  const queueAdvancedSettingsSaveFromControls = (normalize: boolean): void => {
    if (hasIncompleteAdvancedInput()) {
      if (normalize) {
        // Runs after earlier saves, so memory holds the latest saved values.
        void enqueueAdvancedSettingsTask(async (canSyncControls) => {
          if (canSyncControls()) {
            setAdvancedFormatControlValues(deps.getSettings().advancedFormatSettings);
          }
        }).catch(() => undefined);
      }
      return;
    }
    const nextAdvancedSettings = readAdvancedFormatControls();
    void enqueueAdvancedSettingsTask((canSyncControls) =>
      persistAdvancedFormatSettings(nextAdvancedSettings, normalize, canSyncControls)
    ).catch(() => undefined);
  };

  const cancelPendingSave = (): void => {
    if (advancedSaveDebounceTimer) {
      clearTimeout(advancedSaveDebounceTimer);
      advancedSaveDebounceTimer = null;
    }
  };

  const scheduleSave = (): void => {
    cancelPendingSave();
    advancedSaveDebounceTimer = setTimeout(() => {
      advancedSaveDebounceTimer = null;
      queueAdvancedSettingsSaveFromControls(false);
    }, 220);
  };

  const flushPendingSave = (): void => {
    if (!advancedSaveDebounceTimer) {
      return;
    }
    cancelPendingSave();
    queueAdvancedSettingsSaveFromControls(true);
  };

  const resetFormat = async (format: AdvancedFormatKey, label: string): Promise<void> => {
    cancelPendingSave();

    await enqueueAdvancedSettingsTask(async (canSyncControls) => {
      const previousSettings = deps.getSettings().advancedFormatSettings;

      try {
        const defaults = (await api.getDefaultSettings()).advancedFormatSettings;
        await api.saveSettings({
          advancedFormatSettings: {
            [format]: defaults[format],
          } as unknown as Ipc.AdvancedFormatSettings,
        });
        deps.setAdvancedSettings((await api.getSettings()).advancedFormatSettings);
        if (canSyncControls()) {
          setAdvancedFormatControlValues(deps.getSettings().advancedFormatSettings);
        }
      } catch (err) {
        deps.setAdvancedSettings(previousSettings);
        if (canSyncControls()) {
          setAdvancedFormatControlValues(previousSettings);
        }
        showStatus('error', `Failed to reset ${label} settings: ${getErrorMessage(err)}`);
        throw err;
      }
    });
  };

  const bindControls = (): void => {
    document
      .querySelectorAll<HTMLInputElement | HTMLSelectElement>('.advanced-control')
      .forEach((control) => {
        if (control instanceof HTMLInputElement && control.type === 'number') {
          control.addEventListener('input', () => {
            scheduleSave();
          });
        }

        // Change fires on blur or commit, so the saved value may be normalized here.
        control.addEventListener('change', () => {
          cancelPendingSave();
          queueAdvancedSettingsSaveFromControls(true);
        });
      });

    const resets: [HTMLButtonElement, AdvancedFormatKey, string][] = [
      [elements.resetGifDefaultsBtn, 'gif', 'GIF'],
      [elements.resetWebpDefaultsBtn, 'webp', 'WebP'],
      [elements.resetAv1DefaultsBtn, 'av1', 'AV1'],
      [elements.resetH264DefaultsBtn, 'h264', 'H.264'],
      [elements.resetH265DefaultsBtn, 'h265', 'H.265'],
      [elements.resetAviDefaultsBtn, 'avi', 'AVI'],
    ];
    for (const [button, format, label] of resets) {
      button.addEventListener('click', () => {
        void resetFormat(format, label).catch(() => undefined);
      });
    }
  };

  return {
    syncControls: setAdvancedFormatControlValues,
    isDebouncing: () => advancedSaveDebounceTimer !== null,
    bindControls,
    flushPendingSave,
    cancelPendingSave,
    resetFormat,
  };
};
