// Cached references to every element the renderer drives; throws early if markup drifts.

export const getRequiredElement = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing required element: #${id}`);
  }
  return element as T;
};

export const elements = {
  dropZone: getRequiredElement<HTMLDivElement>('dropZone'),
  fileInfo: getRequiredElement<HTMLDivElement>('fileInfo'),
  fileName: getRequiredElement<HTMLSpanElement>('fileName'),
  fileDetails: getRequiredElement<HTMLSpanElement>('fileDetails'),
  selectedFileList: getRequiredElement<HTMLUListElement>('selectedFileList'),
  clearSelectedFilesBtn: getRequiredElement<HTMLButtonElement>('clearSelectedFilesBtn'),
  browseFilesBtn: getRequiredElement<HTMLButtonElement>('browseFilesBtn'),
  betaLabel: getRequiredElement<HTMLSpanElement>('betaLabel'),
  presetPanelSection: getRequiredElement<HTMLElement>('presetPanelSection'),
  presetPanelToggle: getRequiredElement<HTMLButtonElement>('presetPanelToggle'),
  presetPanelBody: getRequiredElement<HTMLDivElement>('presetPanelBody'),
  presetPanelSummary: getRequiredElement<HTMLSpanElement>('presetPanelSummary'),
  presetSearch: getRequiredElement<HTMLInputElement>('presetSearch'),
  presetSearchAllCheck: getRequiredElement<HTMLInputElement>('presetSearchAllCheck'),
  presetSearchScopeLabel: getRequiredElement<HTMLLabelElement>('presetSearchScopeLabel'),
  presetCountLabel: getRequiredElement<HTMLSpanElement>('presetCountLabel'),
  presetParentList: getRequiredElement<HTMLDivElement>('presetParentList'),
  presetSelectionPreview: getRequiredElement<HTMLDivElement>('presetSelectionPreview'),
  presetCardList: getRequiredElement<HTMLDivElement>('presetCardList'),
  gpuPanelSection: getRequiredElement<HTMLElement>('gpuPanelSection'),
  gpuPanelToggle: getRequiredElement<HTMLButtonElement>('gpuPanelToggle'),
  gpuPanelSummary: getRequiredElement<HTMLSpanElement>('gpuPanelSummary'),
  gpuPanelBody: getRequiredElement<HTMLDivElement>('gpuPanelBody'),
  refreshGpuCapsBtn: getRequiredElement<HTMLButtonElement>('refreshGpuCapsBtn'),
  gpuModeAuto: getRequiredElement<HTMLInputElement>('gpuModeAuto'),
  gpuModeManual: getRequiredElement<HTMLInputElement>('gpuModeManual'),
  gpuManualRow: getRequiredElement<HTMLDivElement>('gpuManualRow'),
  gpuManualVendorSelect: getRequiredElement<HTMLSelectElement>('gpuManualVendorSelect'),
  gpuCapabilityMatrix: getRequiredElement<HTMLDivElement>('gpuCapabilityMatrix'),
  convertBtn: getRequiredElement<HTMLButtonElement>('convertBtn'),
  cancelBtn: getRequiredElement<HTMLButtonElement>('cancelBtn'),
  progressContainer: getRequiredElement<HTMLDivElement>('progressContainer'),
  progressFill: getRequiredElement<HTMLDivElement>('progressFill'),
  conversionQueue: getRequiredElement<HTMLDivElement>('conversionQueue'),
  conversionQueueList: getRequiredElement<HTMLUListElement>('conversionQueueList'),
  retryFailedQueueBtn: getRequiredElement<HTMLButtonElement>('retryFailedQueueBtn'),
  progressPercent: getRequiredElement<HTMLSpanElement>('progressPercent'),
  progressBatchSummary: getRequiredElement<HTMLSpanElement>('progressBatchSummary'),
  progressTime: getRequiredElement<HTMLSpanElement>('progressTime'),
  progressEta: getRequiredElement<HTMLSpanElement>('progressEta'),
  progressSpeed: getRequiredElement<HTMLSpanElement>('progressSpeed'),
  statusMessage: getRequiredElement<HTMLDivElement>('statusMessage'),
  showInFolderBtn: getRequiredElement<HTMLButtonElement>('showInFolderBtn'),
  settingsBtn: getRequiredElement<HTMLButtonElement>('settingsBtn'),
  supportBtn: getRequiredElement<HTMLButtonElement>('supportBtn'),
  titlebar: getRequiredElement<HTMLElement>('titlebar'),
  windowControls: getRequiredElement<HTMLDivElement>('windowControls'),
  windowMinimizeBtn: getRequiredElement<HTMLButtonElement>('windowMinimizeBtn'),
  windowMaximizeBtn: getRequiredElement<HTMLButtonElement>('windowMaximizeBtn'),
  windowCloseBtn: getRequiredElement<HTMLButtonElement>('windowCloseBtn'),
  settingsModal: getRequiredElement<HTMLDivElement>('settingsModal'),
  settingsGeneralTab: getRequiredElement<HTMLButtonElement>('settingsGeneralTab'),
  settingsAdvancedFormatsTab: getRequiredElement<HTMLButtonElement>('settingsAdvancedFormatsTab'),
  settingsDebugTab: getRequiredElement<HTMLButtonElement>('settingsDebugTab'),
  settingsGeneralPanel: getRequiredElement<HTMLDivElement>('settingsGeneralPanel'),
  settingsAdvancedFormatsPanel: getRequiredElement<HTMLDivElement>('settingsAdvancedFormatsPanel'),
  settingsDebugPanel: getRequiredElement<HTMLDivElement>('settingsDebugPanel'),
  showAllGpuVendorsCheck: getRequiredElement<HTMLInputElement>('showAllGpuVendorsCheck'),
  formatTabGif: getRequiredElement<HTMLButtonElement>('formatTabGif'),
  formatTabWebp: getRequiredElement<HTMLButtonElement>('formatTabWebp'),
  formatTabAv1: getRequiredElement<HTMLButtonElement>('formatTabAv1'),
  formatTabH264: getRequiredElement<HTMLButtonElement>('formatTabH264'),
  formatTabH265: getRequiredElement<HTMLButtonElement>('formatTabH265'),
  formatTabAvi: getRequiredElement<HTMLButtonElement>('formatTabAvi'),
  formatPanelGif: getRequiredElement<HTMLDivElement>('formatPanelGif'),
  formatPanelWebp: getRequiredElement<HTMLDivElement>('formatPanelWebp'),
  formatPanelAv1: getRequiredElement<HTMLDivElement>('formatPanelAv1'),
  formatPanelH264: getRequiredElement<HTMLDivElement>('formatPanelH264'),
  formatPanelH265: getRequiredElement<HTMLDivElement>('formatPanelH265'),
  formatPanelAvi: getRequiredElement<HTMLDivElement>('formatPanelAvi'),
  resetGifDefaultsBtn: getRequiredElement<HTMLButtonElement>('resetGifDefaultsBtn'),
  resetWebpDefaultsBtn: getRequiredElement<HTMLButtonElement>('resetWebpDefaultsBtn'),
  resetAv1DefaultsBtn: getRequiredElement<HTMLButtonElement>('resetAv1DefaultsBtn'),
  resetH264DefaultsBtn: getRequiredElement<HTMLButtonElement>('resetH264DefaultsBtn'),
  resetH265DefaultsBtn: getRequiredElement<HTMLButtonElement>('resetH265DefaultsBtn'),
  resetAviDefaultsBtn: getRequiredElement<HTMLButtonElement>('resetAviDefaultsBtn'),
  gifLoopModeSelect: getRequiredElement<HTMLSelectElement>('gifLoopModeSelect'),
  gifBestQualityFps: getRequiredElement<HTMLInputElement>('gifBestQualityFps'),
  gifBestQualityMaxDimension: getRequiredElement<HTMLInputElement>('gifBestQualityMaxDimension'),
  gifBestQualityMaxColors: getRequiredElement<HTMLInputElement>('gifBestQualityMaxColors'),
  gifBestQualityDither: getRequiredElement<HTMLSelectElement>('gifBestQualityDither'),
  gifQualityFps: getRequiredElement<HTMLInputElement>('gifQualityFps'),
  gifQualityMaxDimension: getRequiredElement<HTMLInputElement>('gifQualityMaxDimension'),
  gifQualityMaxColors: getRequiredElement<HTMLInputElement>('gifQualityMaxColors'),
  gifQualityDither: getRequiredElement<HTMLSelectElement>('gifQualityDither'),
  gifBalancedFps: getRequiredElement<HTMLInputElement>('gifBalancedFps'),
  gifBalancedMaxDimension: getRequiredElement<HTMLInputElement>('gifBalancedMaxDimension'),
  gifBalancedMaxColors: getRequiredElement<HTMLInputElement>('gifBalancedMaxColors'),
  gifBalancedDither: getRequiredElement<HTMLSelectElement>('gifBalancedDither'),
  gifBestCompressionFps: getRequiredElement<HTMLInputElement>('gifBestCompressionFps'),
  gifBestCompressionMaxDimension: getRequiredElement<HTMLInputElement>(
    'gifBestCompressionMaxDimension'
  ),
  gifBestCompressionMaxColors: getRequiredElement<HTMLInputElement>('gifBestCompressionMaxColors'),
  gifBestCompressionDither: getRequiredElement<HTMLSelectElement>('gifBestCompressionDither'),
  webpLoopModeSelect: getRequiredElement<HTMLSelectElement>('webpLoopModeSelect'),
  webpBestQualityFps: getRequiredElement<HTMLInputElement>('webpBestQualityFps'),
  webpBestQualityMaxDimension: getRequiredElement<HTMLInputElement>('webpBestQualityMaxDimension'),
  webpBestQualityQuality: getRequiredElement<HTMLInputElement>('webpBestQualityQuality'),
  webpQualityFps: getRequiredElement<HTMLInputElement>('webpQualityFps'),
  webpQualityMaxDimension: getRequiredElement<HTMLInputElement>('webpQualityMaxDimension'),
  webpQualityQuality: getRequiredElement<HTMLInputElement>('webpQualityQuality'),
  webpBalancedFps: getRequiredElement<HTMLInputElement>('webpBalancedFps'),
  webpBalancedMaxDimension: getRequiredElement<HTMLInputElement>('webpBalancedMaxDimension'),
  webpBalancedQuality: getRequiredElement<HTMLInputElement>('webpBalancedQuality'),
  webpBestCompressionFps: getRequiredElement<HTMLInputElement>('webpBestCompressionFps'),
  webpBestCompressionMaxDimension: getRequiredElement<HTMLInputElement>(
    'webpBestCompressionMaxDimension'
  ),
  webpBestCompressionQuality: getRequiredElement<HTMLInputElement>('webpBestCompressionQuality'),
  av1BestQualityQuality: getRequiredElement<HTMLInputElement>('av1BestQualityQuality'),
  av1BestQualityCpuPreset: getRequiredElement<HTMLInputElement>('av1BestQualityCpuPreset'),
  av1BestQualityAudioBitrateKbps: getRequiredElement<HTMLInputElement>(
    'av1BestQualityAudioBitrateKbps'
  ),
  av1QualityQuality: getRequiredElement<HTMLInputElement>('av1QualityQuality'),
  av1QualityCpuPreset: getRequiredElement<HTMLInputElement>('av1QualityCpuPreset'),
  av1QualityAudioBitrateKbps: getRequiredElement<HTMLInputElement>('av1QualityAudioBitrateKbps'),
  av1BalancedQuality: getRequiredElement<HTMLInputElement>('av1BalancedQuality'),
  av1BalancedCpuPreset: getRequiredElement<HTMLInputElement>('av1BalancedCpuPreset'),
  av1BalancedAudioBitrateKbps: getRequiredElement<HTMLInputElement>('av1BalancedAudioBitrateKbps'),
  av1BestCompressionQuality: getRequiredElement<HTMLInputElement>('av1BestCompressionQuality'),
  av1BestCompressionCpuPreset: getRequiredElement<HTMLInputElement>('av1BestCompressionCpuPreset'),
  av1BestCompressionAudioBitrateKbps: getRequiredElement<HTMLInputElement>(
    'av1BestCompressionAudioBitrateKbps'
  ),
  av1CompressionQuality: getRequiredElement<HTMLInputElement>('av1CompressionQuality'),
  av1CompressionCpuPreset: getRequiredElement<HTMLInputElement>('av1CompressionCpuPreset'),
  av1CompressionAudioBitrateKbps: getRequiredElement<HTMLInputElement>(
    'av1CompressionAudioBitrateKbps'
  ),
  av1CompressPreserveQuality: getRequiredElement<HTMLInputElement>('av1CompressPreserveQuality'),
  av1CompressPreserveCpuPreset: getRequiredElement<HTMLInputElement>(
    'av1CompressPreserveCpuPreset'
  ),
  av1CompressPreserveAudioBitrateKbps: getRequiredElement<HTMLInputElement>(
    'av1CompressPreserveAudioBitrateKbps'
  ),
  h264FastQuality: getRequiredElement<HTMLInputElement>('h264FastQuality'),
  h264FastPreset: getRequiredElement<HTMLSelectElement>('h264FastPreset'),
  h264FastAudioBitrateKbps: getRequiredElement<HTMLInputElement>('h264FastAudioBitrateKbps'),
  h264QualityQuality: getRequiredElement<HTMLInputElement>('h264QualityQuality'),
  h264QualityPreset: getRequiredElement<HTMLSelectElement>('h264QualityPreset'),
  h264QualityAudioBitrateKbps: getRequiredElement<HTMLInputElement>('h264QualityAudioBitrateKbps'),
  h265BestQualityQuality: getRequiredElement<HTMLInputElement>('h265BestQualityQuality'),
  h265BestQualityPreset: getRequiredElement<HTMLSelectElement>('h265BestQualityPreset'),
  h265BestQualityAudioBitrateKbps: getRequiredElement<HTMLInputElement>(
    'h265BestQualityAudioBitrateKbps'
  ),
  h265BestQualityUseAdvancedParams: getRequiredElement<HTMLInputElement>(
    'h265BestQualityUseAdvancedParams'
  ),
  h265QualityQuality: getRequiredElement<HTMLInputElement>('h265QualityQuality'),
  h265QualityPreset: getRequiredElement<HTMLSelectElement>('h265QualityPreset'),
  h265QualityAudioBitrateKbps: getRequiredElement<HTMLInputElement>('h265QualityAudioBitrateKbps'),
  h265QualityUseAdvancedParams: getRequiredElement<HTMLInputElement>(
    'h265QualityUseAdvancedParams'
  ),
  h265BalancedQuality: getRequiredElement<HTMLInputElement>('h265BalancedQuality'),
  h265BalancedPreset: getRequiredElement<HTMLSelectElement>('h265BalancedPreset'),
  h265BalancedAudioBitrateKbps: getRequiredElement<HTMLInputElement>(
    'h265BalancedAudioBitrateKbps'
  ),
  h265BalancedUseAdvancedParams: getRequiredElement<HTMLInputElement>(
    'h265BalancedUseAdvancedParams'
  ),
  h265BestCompressionQuality: getRequiredElement<HTMLInputElement>('h265BestCompressionQuality'),
  h265BestCompressionPreset: getRequiredElement<HTMLSelectElement>('h265BestCompressionPreset'),
  h265BestCompressionAudioBitrateKbps: getRequiredElement<HTMLInputElement>(
    'h265BestCompressionAudioBitrateKbps'
  ),
  h265BestCompressionUseAdvancedParams: getRequiredElement<HTMLInputElement>(
    'h265BestCompressionUseAdvancedParams'
  ),
  h265CompressPreserveQuality: getRequiredElement<HTMLInputElement>('h265CompressPreserveQuality'),
  h265CompressPreservePreset: getRequiredElement<HTMLSelectElement>('h265CompressPreservePreset'),
  h265CompressPreserveAudioBitrateKbps: getRequiredElement<HTMLInputElement>(
    'h265CompressPreserveAudioBitrateKbps'
  ),
  h265CompressPreserveUseAdvancedParams: getRequiredElement<HTMLInputElement>(
    'h265CompressPreserveUseAdvancedParams'
  ),
  aviBestQualityCodec: getRequiredElement<HTMLSelectElement>('aviBestQualityCodec'),
  aviBestQualityQuality: getRequiredElement<HTMLInputElement>('aviBestQualityQuality'),
  aviBestQualityPreset: getRequiredElement<HTMLSelectElement>('aviBestQualityPreset'),
  aviBestQualityAudioBitrateKbps: getRequiredElement<HTMLSelectElement>(
    'aviBestQualityAudioBitrateKbps'
  ),
  aviBestQualityUseAdvancedParams: getRequiredElement<HTMLInputElement>(
    'aviBestQualityUseAdvancedParams'
  ),
  aviBestCompressionCodec: getRequiredElement<HTMLSelectElement>('aviBestCompressionCodec'),
  aviBestCompressionQuality: getRequiredElement<HTMLInputElement>('aviBestCompressionQuality'),
  aviBestCompressionPreset: getRequiredElement<HTMLSelectElement>('aviBestCompressionPreset'),
  aviBestCompressionAudioBitrateKbps: getRequiredElement<HTMLSelectElement>(
    'aviBestCompressionAudioBitrateKbps'
  ),
  aviBestCompressionUseAdvancedParams: getRequiredElement<HTMLInputElement>(
    'aviBestCompressionUseAdvancedParams'
  ),
  aviBalancedCodec: getRequiredElement<HTMLSelectElement>('aviBalancedCodec'),
  aviBalancedQuality: getRequiredElement<HTMLInputElement>('aviBalancedQuality'),
  aviBalancedPreset: getRequiredElement<HTMLSelectElement>('aviBalancedPreset'),
  aviBalancedAudioBitrateKbps: getRequiredElement<HTMLSelectElement>('aviBalancedAudioBitrateKbps'),
  aviBalancedUseAdvancedParams: getRequiredElement<HTMLInputElement>(
    'aviBalancedUseAdvancedParams'
  ),
  closeSettings: getRequiredElement<HTMLButtonElement>('closeSettings'),
  outputDirBtn: getRequiredElement<HTMLButtonElement>('outputDirBtn'),
  outputDirResetBtn: getRequiredElement<HTMLButtonElement>('outputDirResetBtn'),
  outputPath: getRequiredElement<HTMLSpanElement>('outputPath'),
  themeSelect: getRequiredElement<HTMLSelectElement>('themeSelect'),
  themeSwitcher: getRequiredElement<HTMLDivElement>('themeSwitcher'),
  customThemeRow: getRequiredElement<HTMLDivElement>('customThemeRow'),
  customThemeGallery: getRequiredElement<HTMLDivElement>('customThemeGallery'),
  uiStyleSwitcher: getRequiredElement<HTMLDivElement>('uiStyleSwitcher'),
  resetSettingsBtn: getRequiredElement<HTMLButtonElement>('resetSettingsBtn'),
  checkUpdateBtn: getRequiredElement<HTMLButtonElement>('checkUpdateBtn'),
  updateBadge: getRequiredElement<HTMLSpanElement>('updateBadge'),
  autoCheckUpdatesCheck: getRequiredElement<HTMLInputElement>('autoCheckUpdatesCheck'),
  updateChannelSelect: getRequiredElement<HTMLSelectElement>('updateChannelSelect'),
  versionInfo: getRequiredElement<HTMLSpanElement>('versionInfo'),
  versionLink: getRequiredElement<HTMLAnchorElement>('versionLink'),
  ffmpegWarning: getRequiredElement<HTMLDivElement>('ffmpegWarning'),
  dynamicModal: getRequiredElement<HTMLDivElement>('dynamicModal'),
  viewCreditsBtn: getRequiredElement<HTMLButtonElement>('viewCreditsBtn'),
  creditsModal: getRequiredElement<HTMLDivElement>('creditsModal'),
  closeCredits: getRequiredElement<HTMLButtonElement>('closeCredits'),
  licensesList: getRequiredElement<HTMLDivElement>('licensesList'),
  debugOutputCheck: getRequiredElement<HTMLInputElement>('debugOutputCheck'),
  advancedPresetsCheck: getRequiredElement<HTMLInputElement>('advancedPresetsCheck'),
  removeSpacesCheck: getRequiredElement<HTMLInputElement>('removeSpacesCheck'),
  useSystemFFmpegCheck: getRequiredElement<HTMLInputElement>('useSystemFFmpegCheck'),
  useCpuDecodingWhenGpuCheck: getRequiredElement<HTMLInputElement>('useCpuDecodingWhenGpuCheck'),
  moveOriginalToTrashOnSuccessCheck: getRequiredElement<HTMLInputElement>(
    'moveOriginalToTrashOnSuccessCheck'
  ),
  trashOriginalNotice: getRequiredElement<HTMLParagraphElement>('trashOriginalNotice'),
  notifyOnConversionCompleteCheck: getRequiredElement<HTMLInputElement>(
    'notifyOnConversionCompleteCheck'
  ),
  preventSleepWhileConvertingCheck: getRequiredElement<HTMLInputElement>(
    'preventSleepWhileConvertingCheck'
  ),
  showLogsBtn: getRequiredElement<HTMLButtonElement>('showLogsBtn'),
  logsModal: getRequiredElement<HTMLDivElement>('logsModal'),
  closeLogs: getRequiredElement<HTMLButtonElement>('closeLogs'),
  logsContent: getRequiredElement<HTMLPreElement>('logsContent'),
  clearLogsBtn: getRequiredElement<HTMLButtonElement>('clearLogsBtn'),
  copyLogsBtn: getRequiredElement<HTMLButtonElement>('copyLogsBtn'),
  statusDetailsBtn: getRequiredElement<HTMLButtonElement>('statusDetailsBtn'),
  errorDetailsModal: getRequiredElement<HTMLDivElement>('errorDetailsModal'),
  errorDetailsTitle: getRequiredElement<HTMLHeadingElement>('errorDetailsTitle'),
  errorDetailsSummary: getRequiredElement<HTMLParagraphElement>('errorDetailsSummary'),
  errorDetailsContent: getRequiredElement<HTMLPreElement>('errorDetailsContent'),
  closeErrorDetails: getRequiredElement<HTMLButtonElement>('closeErrorDetails'),
  copyErrorDetailsBtn: getRequiredElement<HTMLButtonElement>('copyErrorDetailsBtn'),
};
