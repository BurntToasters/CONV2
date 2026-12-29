//! Preset definitions and FFmpeg argument construction: v1's presets.ts and
//! presetProjection.ts, plus the renderer-facing preset list.

use crate::gpu::{resolve_encoder, uses_vaapi};
use crate::ipc::{self, IpcResult};
use crate::settings::default_advanced_format_settings;
use crate::types::{
    AdvancedFormatSettings, Av1TierSettings, AviTierCollection, AviTierSettings, GifTierSettings,
    GpuCodec, GpuVendor, H264TierSettings, H265TierSettings, RendererPreset, VideoPreset,
    WebpTierSettings,
};

/// Stream layout of the input, probed before arguments are built.
#[derive(Clone, Debug, Default)]
pub struct SourceStreamInfo {
    pub subtitle_codecs: Option<Vec<String>>,
    pub audio_channels: Option<Vec<u32>>,
    pub audio_titles: Option<Vec<Option<String>>>,
}

#[derive(Clone, Copy)]
pub struct PresetContext<'a> {
    pub advanced_format_settings: Option<&'a AdvancedFormatSettings>,
    pub source_streams: Option<&'a SourceStreamInfo>,
    pub platform: &'a str,
}

impl Default for PresetContext<'_> {
    fn default() -> Self {
        Self {
            advanced_format_settings: None,
            source_streams: None,
            platform: crate::types_ffmpeg::node_platform(),
        }
    }
}

pub struct Preset {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub category: &'static str,
    pub extension: &'static str,
    pub gpu_codec: Option<GpuCodec>,
    pub tier: Option<PresetTier>,
}

/// Quality tier a tiered preset resolves to. Each codec has its own tier type,
/// so a preset can only name a tier its codec supports, and every per-codec
/// lookup matches exhaustively at compile time.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PresetTier {
    Av1(Av1Tier),
    H264(H264Tier),
    H265(H265Tier),
    Avi(AviTier),
    Gif(GifTier),
    Webp(WebpTier),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Av1Tier {
    Balanced,
    Quality,
    BestQuality,
    BestCompression,
    Compression,
    CompressPreserve,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum H264Tier {
    Fast,
    Quality,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum H265Tier {
    Balanced,
    Quality,
    BestQuality,
    BestCompression,
    CompressPreserve,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AviTier {
    Balanced,
    BestQuality,
    BestCompression,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GifTier {
    Balanced,
    Quality,
    BestQuality,
    BestCompression,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WebpTier {
    Balanced,
    Quality,
    BestQuality,
    BestCompression,
}

impl PresetTier {
    /// Tiers that stream-copy every audio track instead of encoding it.
    pub fn copies_audio(self) -> bool {
        matches!(
            self,
            Self::Av1(Av1Tier::CompressPreserve) | Self::H265(H265Tier::CompressPreserve)
        )
    }
}

impl AviTier {
    /// The renderer's AVI tier name.
    fn key(self) -> &'static str {
        match self {
            AviTier::Balanced => "balanced",
            AviTier::BestQuality => "bestQuality",
            AviTier::BestCompression => "bestCompression",
        }
    }
}

const PRESET_CATEGORY_ORDER: &[&str] = &[
    "av1", "h264", "h265", "avi", "gif", "webp", "remux", "audio",
];
const ADVANCED_PRESET_CATEGORIES: &[&str] = &["avi"];

fn category_label(category: &str) -> &'static str {
    match category {
        "av1" => "AV1",
        "h264" => "H.264",
        "h265" => "H.265/HEVC",
        "avi" => "AVI",
        "gif" => "GIF",
        "webp" => "WebP (Animated)",
        "remux" => "Remux",
        "audio" => "Audio",
        _ => "Custom",
    }
}

fn category_order(category: &str) -> i32 {
    PRESET_CATEGORY_ORDER
        .iter()
        .position(|entry| *entry == category)
        .map_or(-1, |index| index as i32)
}

fn is_advanced(category: &str) -> bool {
    ADVANCED_PRESET_CATEGORIES.contains(&category)
}

const AV1_BALANCED: &str = "av1-balanced";
const AV1_QUALITY: &str = "av1-quality";
const AV1_BEST_QUALITY: &str = "av1-best-quality";
const AV1_BEST_COMPRESSION: &str = "av1-best-compression";
const AV1_COMPRESSION: &str = "av1-compression";
const AV1_COMPRESS_PRESERVE: &str = "av1-compress-preserve";
const H264_FAST: &str = "h264-fast";
const H264_QUALITY: &str = "h264-quality";
const H265_BALANCED: &str = "h265-balanced";
const H265_QUALITY: &str = "h265-quality";
const H265_BEST_QUALITY: &str = "h265-best-quality";
const H265_BEST_COMPRESSION: &str = "h265-best-compression";
const H265_COMPRESS_PRESERVE: &str = "h265-compress-preserve";
const AVI_BEST_QUALITY: &str = "avi-best-quality";
const AVI_BEST_COMPRESSION: &str = "avi-best-compression";
const AVI_BALANCED: &str = "avi-balanced";
const GIF_BEST_QUALITY: &str = "gif-best-quality";
const GIF_QUALITY: &str = "gif-quality";
const GIF_BALANCED: &str = "gif-balanced";
const GIF_BEST_COMPRESSION: &str = "gif-best-compression";
const WEBP_BEST_QUALITY: &str = "webp-best-quality";
const WEBP_QUALITY: &str = "webp-quality";
const WEBP_BALANCED: &str = "webp-balanced";
const WEBP_BEST_COMPRESSION: &str = "webp-best-compression";

macro_rules! preset {
    ($id:expr, $name:literal, $description:literal, $category:literal, $extension:literal $(, gpu: $gpu:ident)? $(, tier: $family:ident($tier:expr))?) => {
        Preset {
            id: $id,
            name: $name,
            description: $description,
            category: $category,
            extension: $extension,
            gpu_codec: preset!(@gpu $($gpu)?),
            tier: preset!(@tier $($family($tier))?),
        }
    };
    (@gpu) => { None };
    (@gpu $gpu:ident) => { Some(GpuCodec::$gpu) };
    (@tier) => { None };
    (@tier $family:ident($tier:expr)) => { Some(PresetTier::$family($tier)) };
}

pub static PRESETS: &[Preset] = &[
    preset!(AV1_BALANCED, "AV1 - Balanced", "Good balance between quality and file size", "av1", "mp4", gpu: Av1, tier: Av1(Av1Tier::Balanced)),
    preset!(AV1_QUALITY, "AV1 - Quality", "High quality AV1 encoding", "av1", "mp4", gpu: Av1, tier: Av1(Av1Tier::Quality)),
    preset!(AV1_BEST_QUALITY, "AV1 - Best Quality", "Maximum quality, 10-bit, with strong compression", "av1", "mp4", gpu: Av1, tier: Av1(Av1Tier::BestQuality)),
    preset!(AV1_BEST_COMPRESSION, "AV1 - Best Compression", "Prioritizes file size with a slower encode", "av1", "mp4", gpu: Av1, tier: Av1(Av1Tier::BestCompression)),
    preset!(AV1_COMPRESSION, "AV1 - Small File", "Smaller file size, faster encoding", "av1", "mp4", gpu: Av1, tier: Av1(Av1Tier::Compression)),
    preset!(AV1_COMPRESS_PRESERVE, "AV1 - Compress & Preserve Quality", "Shrinks large recordings with little visible loss. Copies every audio track unchanged. Premiere Pro may not import AV1.", "av1", "mp4", gpu: Av1, tier: Av1(Av1Tier::CompressPreserve)),
    preset!(H264_FAST, "H.264 - Fast", "Quick encoding, universal compatibility", "h264", "mp4", gpu: H264, tier: H264(H264Tier::Fast)),
    preset!(H264_QUALITY, "H.264 - Quality", "Better quality H.264 encoding", "h264", "mp4", gpu: H264, tier: H264(H264Tier::Quality)),
    preset!(H265_BALANCED, "H.265/HEVC - Balanced", "Good compression with wide device support", "h265", "mp4", gpu: H265, tier: H265(H265Tier::Balanced)),
    preset!(H265_QUALITY, "H.265/HEVC - Quality", "High quality HEVC encoding", "h265", "mp4", gpu: H265, tier: H265(H265Tier::Quality)),
    preset!(H265_BEST_QUALITY, "H.265/HEVC - Best Quality", "Maximum quality with best compression", "h265", "mp4", gpu: H265, tier: H265(H265Tier::BestQuality)),
    preset!(H265_BEST_COMPRESSION, "H.265/HEVC - Best Compression", "Prioritizes file size over fine detail", "h265", "mp4", gpu: H265, tier: H265(H265Tier::BestCompression)),
    preset!(H265_COMPRESS_PRESERVE, "H.265/HEVC - Compress & Preserve Quality", "Shrinks large recordings with little visible loss. Copies every audio track unchanged.", "h265", "mp4", gpu: H265, tier: H265(H265Tier::CompressPreserve)),
    preset!(AVI_BEST_QUALITY, "AVI - Best Quality", "AVI container with H.264 best quality encoding", "avi", "avi", gpu: H264, tier: Avi(AviTier::BestQuality)),
    preset!(AVI_BEST_COMPRESSION, "AVI - Best Compression", "AVI container with H.264 best compression", "avi", "avi", gpu: H264, tier: Avi(AviTier::BestCompression)),
    preset!(AVI_BALANCED, "AVI - Balanced", "AVI container with H.264 balanced encoding", "avi", "avi", gpu: H264, tier: Avi(AviTier::Balanced)),
    preset!(
        GIF_BEST_QUALITY,
        "GIF - Best Quality",
        "Maximum GIF quality with highest color detail",
        "gif",
        "gif",
        tier: Gif(GifTier::BestQuality)
    ),
    preset!(
        GIF_QUALITY,
        "GIF - Quality",
        "High quality GIF with smaller file size",
        "gif",
        "gif",
        tier: Gif(GifTier::Quality)
    ),
    preset!(
        GIF_BALANCED,
        "GIF - Balanced",
        "Balanced GIF output for quality and compression",
        "gif",
        "gif",
        tier: Gif(GifTier::Balanced)
    ),
    preset!(
        GIF_BEST_COMPRESSION,
        "GIF - Best Compression",
        "Trades frame rate and color detail for smaller GIFs",
        "gif",
        "gif",
        tier: Gif(GifTier::BestCompression)
    ),
    preset!(
        WEBP_BEST_QUALITY,
        "WebP - Best Quality",
        "Maximum animated WebP quality with highest detail",
        "webp",
        "webp",
        tier: Webp(WebpTier::BestQuality)
    ),
    preset!(
        WEBP_QUALITY,
        "WebP - Quality",
        "High quality animated WebP with smaller file size",
        "webp",
        "webp",
        tier: Webp(WebpTier::Quality)
    ),
    preset!(
        WEBP_BALANCED,
        "WebP - Balanced",
        "Balanced animated WebP for quality and compression",
        "webp",
        "webp",
        tier: Webp(WebpTier::Balanced)
    ),
    preset!(
        WEBP_BEST_COMPRESSION,
        "WebP - Best Compression",
        "Uses slower WebP compression and reduced frame rate",
        "webp",
        "webp",
        tier: Webp(WebpTier::BestCompression)
    ),
    preset!(
        "remux-mp4",
        "Remux to MP4",
        "Copy streams to MP4 container (no re-encoding)",
        "remux",
        "mp4"
    ),
    preset!(
        "remux-mkv",
        "Remux to MKV",
        "Copy streams to MKV container (no re-encoding)",
        "remux",
        "mkv"
    ),
    preset!(
        "remux-webm",
        "Remux to WebM",
        "Copy streams to WebM container (no re-encoding)",
        "remux",
        "webm"
    ),
    preset!(
        "audio-mp3",
        "Extract Audio (MP3)",
        "Extract audio track as MP3",
        "audio",
        "mp3"
    ),
    preset!(
        "audio-aac",
        "Extract Audio (AAC)",
        "Extract audio track as AAC",
        "audio",
        "aac"
    ),
    preset!(
        "audio-flac",
        "Extract Audio (FLAC)",
        "Extract audio track as lossless FLAC",
        "audio",
        "flac"
    ),
];

pub fn get_preset(id: &str) -> Option<&'static Preset> {
    PRESETS.iter().find(|preset| preset.id == id)
}

pub fn map_presets_for_renderer() -> Vec<RendererPreset> {
    PRESETS
        .iter()
        .map(|preset| RendererPreset {
            id: preset.id.to_string(),
            name: preset.name.to_string(),
            description: preset.description.to_string(),
            category: preset.category.to_string(),
            category_label: category_label(preset.category).to_string(),
            category_order: category_order(preset.category),
            is_advanced: is_advanced(preset.category),
            extension: preset.extension.to_string(),
            avi_tier: match preset.tier {
                Some(PresetTier::Avi(tier)) => Some(tier.key().to_string()),
                _ => None,
            },
        })
        .collect()
}

#[tauri::command(async)]
pub fn get_presets() -> IpcResult<Vec<RendererPreset>> {
    ipc::ok(map_presets_for_renderer())
}

// ── quality / encoder helpers ──────────────────────────────────────────────

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum EncodeVendor {
    Cpu,
    Vaapi,
    Vendor(GpuVendor),
}

/// Some vendor/codec pairs have no hardware encoder and fall back to CPU;
/// the argument style must follow the encoder that actually runs.
pub(crate) fn resolve_encode_vendor(
    codec: GpuCodec,
    gpu: GpuVendor,
    platform: &str,
) -> EncodeVendor {
    if uses_vaapi(gpu, platform) {
        return EncodeVendor::Vaapi;
    }
    let encoder = resolve_encoder(codec, gpu, platform);
    let cpu_encoder = resolve_encoder(codec, GpuVendor::Cpu, platform);
    if encoder == cpu_encoder {
        EncodeVendor::Cpu
    } else {
        EncodeVendor::Vendor(gpu)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum EncodeEffort {
    Max,
    High,
    Balanced,
    Fast,
}

fn effort_from_preset(preset: VideoPreset) -> EncodeEffort {
    match preset {
        VideoPreset::Placebo | VideoPreset::Veryslow | VideoPreset::Slower => EncodeEffort::Max,
        VideoPreset::Slow => EncodeEffort::High,
        VideoPreset::Medium => EncodeEffort::Balanced,
        VideoPreset::Fast
        | VideoPreset::Faster
        | VideoPreset::Veryfast
        | VideoPreset::Superfast
        | VideoPreset::Ultrafast => EncodeEffort::Fast,
    }
}

fn effort_from_cpu_preset(preset: u32) -> EncodeEffort {
    if preset <= 3 {
        EncodeEffort::Max
    } else if preset <= 5 {
        EncodeEffort::High
    } else if preset <= 7 {
        EncodeEffort::Balanced
    } else {
        EncodeEffort::Fast
    }
}

const GPU_QP_MAX: u32 = 51;

/// Maps codec QP onto the 1..100 quality scale used by VideoToolbox and MF.
fn qp_to_percent_quality(qp: u32, qp_max: u32) -> u32 {
    (1.0 - f64::from(qp) / f64::from(qp_max))
        .mul_add(100.0, 0.0)
        .round()
        .clamp(1.0, 100.0) as u32
}

pub(crate) fn quality_args(
    gpu: GpuVendor,
    quality: u32,
    codec: GpuCodec,
    effort: EncodeEffort,
    platform: &str,
) -> Vec<String> {
    let qp_max = if codec == GpuCodec::Av1 {
        63
    } else {
        GPU_QP_MAX
    };
    let qp = quality.min(qp_max);
    let hw_quality = qp.to_string();
    let mut args: Vec<String> = Vec::new();
    match resolve_encode_vendor(codec, gpu, platform) {
        EncodeVendor::Vaapi => {
            let clamped = qp.max(1);
            let global_quality = if codec == GpuCodec::Av1 {
                (clamped * 255 + 31) / 63
            } else {
                clamped
            };
            args.extend(
                [
                    "-rc_mode",
                    "CQP",
                    "-global_quality",
                    &global_quality.to_string(),
                ]
                .map(str::to_string),
            );
        }
        EncodeVendor::Vendor(GpuVendor::Nvidia) => {
            let (preset, multipass) = match effort {
                EncodeEffort::Max => ("p7", "fullres"),
                EncodeEffort::High => ("p6", "qres"),
                EncodeEffort::Balanced => ("p5", "disabled"),
                EncodeEffort::Fast => ("p4", "disabled"),
            };
            args.extend(
                [
                    "-cq",
                    &hw_quality,
                    "-b:v",
                    "0",
                    "-preset",
                    preset,
                    "-multipass",
                    multipass,
                ]
                .map(str::to_string),
            );
            if codec != GpuCodec::Av1 {
                args.extend(
                    ["-tune", "hq", "-spatial-aq", "1", "-temporal-aq", "1"].map(str::to_string),
                );
            }
        }
        EncodeVendor::Vendor(GpuVendor::Amd) => {
            let hw_quality = if codec == GpuCodec::Av1 {
                ((qp * 255 + 31) / 63).to_string()
            } else {
                hw_quality
            };
            let amf = match effort {
                EncodeEffort::Max | EncodeEffort::High => "quality",
                EncodeEffort::Balanced => "balanced",
                EncodeEffort::Fast => "speed",
            };
            args.extend(
                [
                    "-rc",
                    "cqp",
                    "-qp_i",
                    &hw_quality,
                    "-qp_p",
                    &hw_quality,
                    "-quality",
                    amf,
                ]
                .map(str::to_string),
            );
        }
        EncodeVendor::Vendor(GpuVendor::Intel) => {
            let (preset, lookahead) = match effort {
                EncodeEffort::Max => ("veryslow", 60),
                EncodeEffort::High => ("slower", 40),
                EncodeEffort::Balanced => ("medium", 25),
                EncodeEffort::Fast => ("faster", 0),
            };
            args.extend(["-global_quality", &hw_quality, "-preset", preset].map(str::to_string));
            if codec == GpuCodec::H264 && lookahead > 0 {
                args.extend(
                    [
                        "-look_ahead",
                        "1",
                        "-look_ahead_depth",
                        &lookahead.to_string(),
                        "-extbrc",
                        "1",
                    ]
                    .map(str::to_string),
                );
            }
        }
        EncodeVendor::Vendor(GpuVendor::Apple) => {
            args.extend(
                [
                    "-q:v",
                    &qp_to_percent_quality(qp, qp_max).to_string(),
                    "-allow_sw",
                    "0",
                    "-realtime",
                    "0",
                ]
                .map(str::to_string),
            );
            if effort == EncodeEffort::Fast {
                args.extend(["-prio_speed", "1"].map(str::to_string));
            }
        }
        EncodeVendor::Vendor(GpuVendor::Qualcomm) => {
            args.extend(
                [
                    "-hw_encoding",
                    "1",
                    "-rate_control",
                    "quality",
                    "-quality",
                    &qp_to_percent_quality(qp, qp_max).to_string(),
                ]
                .map(str::to_string),
            );
        }
        EncodeVendor::Vendor(GpuVendor::Cpu) | EncodeVendor::Cpu => {
            args.extend(["-crf", &quality.to_string()].map(str::to_string));
        }
    }
    args
}

/// v1's effectiveConversionGpu: the vendor a conversion should request before
/// the encoder check, given platform/codec limits.
pub fn effective_conversion_gpu(
    gpu: GpuVendor,
    codec: Option<GpuCodec>,
    platform: &str,
    arch: &str,
) -> GpuVendor {
    if gpu == GpuVendor::Qualcomm && !crate::gpu::supports_qualcomm(platform, arch) {
        return GpuVendor::Cpu;
    }
    if gpu == GpuVendor::Apple && codec == Some(GpuCodec::Av1) {
        return GpuVendor::Cpu;
    }
    gpu
}

/// The codec a preset will encode with, used to check GPU support first.
pub fn preset_gpu_codec(preset: &Preset, advanced: &AdvancedFormatSettings) -> Option<GpuCodec> {
    match preset.tier {
        Some(PresetTier::Av1(_)) => Some(GpuCodec::Av1),
        Some(PresetTier::H264(_)) => Some(GpuCodec::H264),
        Some(PresetTier::H265(_)) => Some(GpuCodec::H265),
        Some(PresetTier::Avi(tier)) => Some(avi_gpu_codec(
            avi_tier_settings(&advanced.avi.tiers, tier).codec,
        )),
        Some(PresetTier::Gif(_) | PresetTier::Webp(_)) | None => preset.gpu_codec,
    }
}

// ── argument builders ──────────────────────────────────────────────────────

fn advanced(context: PresetContext<'_>) -> AdvancedFormatSettings {
    context
        .advanced_format_settings
        .copied()
        .unwrap_or_else(default_advanced_format_settings)
}

fn gif_tier(tier: GifTier, context: PresetContext<'_>) -> GifTierSettings {
    let tiers = advanced(context).gif.tiers;
    match tier {
        GifTier::BestQuality => tiers.best_quality,
        GifTier::Quality => tiers.quality,
        GifTier::Balanced => tiers.balanced,
        GifTier::BestCompression => tiers.best_compression,
    }
}

fn webp_tier(tier: WebpTier, context: PresetContext<'_>) -> WebpTierSettings {
    let tiers = advanced(context).webp.tiers;
    match tier {
        WebpTier::BestQuality => tiers.best_quality,
        WebpTier::Quality => tiers.quality,
        WebpTier::Balanced => tiers.balanced,
        WebpTier::BestCompression => tiers.best_compression,
    }
}

fn av1_tier(tier: Av1Tier, context: PresetContext<'_>) -> Av1TierSettings {
    let tiers = advanced(context).av1.tiers;
    match tier {
        Av1Tier::BestQuality => tiers.best_quality,
        Av1Tier::Quality => tiers.quality,
        Av1Tier::Balanced => tiers.balanced,
        Av1Tier::BestCompression => tiers.best_compression,
        Av1Tier::Compression => tiers.compression,
        Av1Tier::CompressPreserve => tiers.compress_preserve,
    }
}

fn h264_tier(tier: H264Tier, context: PresetContext<'_>) -> H264TierSettings {
    let tiers = advanced(context).h264.tiers;
    match tier {
        H264Tier::Fast => tiers.fast,
        H264Tier::Quality => tiers.quality,
    }
}

fn h265_tier(tier: H265Tier, context: PresetContext<'_>) -> H265TierSettings {
    let tiers = advanced(context).h265.tiers;
    match tier {
        H265Tier::BestQuality => tiers.best_quality,
        H265Tier::Quality => tiers.quality,
        H265Tier::Balanced => tiers.balanced,
        H265Tier::BestCompression => tiers.best_compression,
        H265Tier::CompressPreserve => tiers.compress_preserve,
    }
}

fn avi_tier_settings(tiers: &AviTierCollection, tier: AviTier) -> AviTierSettings {
    match tier {
        AviTier::BestQuality => tiers.best_quality,
        AviTier::BestCompression => tiers.best_compression,
        AviTier::Balanced => tiers.balanced,
    }
}

fn avi_tier(tier: AviTier, context: PresetContext<'_>) -> AviTierSettings {
    avi_tier_settings(&advanced(context).avi.tiers, tier)
}

/// v1's AviCodec is a subset of the GPU codecs, so argument helpers take the
/// wider type.
fn avi_gpu_codec(codec: crate::types::AviCodec) -> GpuCodec {
    match codec {
        crate::types::AviCodec::H264 => GpuCodec::H264,
        crate::types::AviCodec::H265 => GpuCodec::H265,
    }
}

fn bitrate_kbps(value: u32) -> String {
    format!("{value}k")
}

pub(crate) fn tier_quality_args(
    gpu: GpuVendor,
    tier: Option<PresetTier>,
    context: PresetContext<'_>,
) -> Vec<String> {
    let (codec, quality, effort) = match tier {
        Some(PresetTier::Av1(tier)) => {
            let settings = av1_tier(tier, context);
            (
                GpuCodec::Av1,
                settings.quality,
                effort_from_cpu_preset(settings.cpu_preset),
            )
        }
        Some(PresetTier::H264(tier)) => {
            let settings = h264_tier(tier, context);
            (
                GpuCodec::H264,
                settings.quality,
                effort_from_preset(settings.preset),
            )
        }
        Some(PresetTier::H265(tier)) => {
            let settings = h265_tier(tier, context);
            (
                GpuCodec::H265,
                settings.quality,
                effort_from_preset(settings.preset),
            )
        }
        Some(PresetTier::Avi(tier)) => {
            let settings = avi_tier(tier, context);
            (
                avi_gpu_codec(settings.codec),
                settings.quality,
                effort_from_preset(settings.preset),
            )
        }
        _ => return Vec::new(),
    };
    quality_args(gpu, quality, codec, effort, context.platform)
}

fn animated_frame_filter(fps: u32, max_dimension: u32) -> String {
    format!(
        "select='isnan(prev_selected_t)+gt(floor(t*{fps}+0.00001),floor(prev_selected_t*{fps}+0.00001))',scale='min({max_dimension},iw)':'min({max_dimension},ih)':flags=bicubic:force_original_aspect_ratio=decrease:reset_sar=1"
    )
}

fn multichannel_bitrate_args(base_kbps: u32, context: PresetContext<'_>) -> Vec<String> {
    let channels = context
        .source_streams
        .and_then(|streams| streams.audio_channels.as_ref())
        .cloned()
        .unwrap_or_default();
    let mut args = Vec::new();
    for (index, count) in channels.into_iter().enumerate() {
        if count <= 2 {
            continue;
        }
        let scale = if count > 6 { 3.5 } else { 2.5 };
        let bitrate = (f64::from(base_kbps) * scale).round().min(640.0) as u32;
        args.push(format!("-b:a:{index}"));
        args.push(bitrate_kbps(bitrate));
    }
    args
}

/// `-c:a copy` plus each track's title, which MP4 keeps only when re-stated.
fn copy_audio_args(context: PresetContext<'_>) -> Vec<String> {
    let mut args = vec!["-c:a".to_string(), "copy".to_string()];
    let titles = context.source_streams.and_then(|s| s.audio_titles.as_ref());
    for (index, title) in titles.into_iter().flatten().enumerate() {
        let Some(title) = title else { continue };
        for key in ["title", "handler_name"] {
            args.extend([format!("-metadata:s:a:{index}"), format!("{key}={title}")]);
        }
    }
    args
}

fn gif_args(input: &str, output: &str, tier: GifTier, context: PresetContext<'_>) -> Vec<String> {
    let settings = gif_tier(tier, context);
    let loop_arg = if advanced(context).gif.loop_mode == crate::types::GifLoopMode::Once {
        "-1"
    } else {
        "0"
    };
    let bscale = if settings.dither == crate::types::GifDither::Bayer {
        ":bayer_scale=5"
    } else {
        ""
    };
    let frames = animated_frame_filter(settings.fps, settings.max_dimension);
    let filter = format!(
        "[0:V:0]{frames},split[v0][v1];[v0]palettegen=max_colors={}:stats_mode=full[palette];[v1][palette]paletteuse=dither={}{bscale}:diff_mode=rectangle[gifout]",
        settings.max_colors,
        settings.dither.as_str()
    );
    [
        "-i",
        input,
        "-filter_complex",
        &filter,
        "-map",
        "[gifout]",
        "-fps_mode",
        "vfr",
        "-an",
        "-sn",
        "-dn",
        "-loop",
        loop_arg,
        output,
    ]
    .map(str::to_string)
    .to_vec()
}

/// Expand the internal GIF graph into two sequential, memory-bounded commands.
pub fn gif_passes(args: &[String], palette: &str) -> Option<(Vec<String>, Vec<String>)> {
    let graph_index = args.iter().position(|arg| arg == "-filter_complex")?;
    let graph = args.get(graph_index + 1)?;
    let (frames, palette_graph) = graph.split_once(",split[v0][v1];[v0]")?;
    let (generate, apply) = palette_graph.split_once("[palette];[v1][palette]")?;
    let mut first = args[..graph_index].to_vec();
    first.extend([
        "-filter_complex".into(),
        format!("{frames},{generate}[pal]"),
        "-map".into(),
        "[pal]".into(),
        "-frames:v".into(),
        "1".into(),
        "-update".into(),
        "1".into(),
        palette.into(),
    ]);
    let mut second = args[..graph_index].to_vec();
    second.extend([
        "-protocol_whitelist".into(),
        "file".into(),
        "-i".into(),
        palette.into(),
        "-filter_complex".into(),
        format!("{frames}[v];[v][1:v:0]{apply}"),
    ]);
    second.extend_from_slice(&args[graph_index + 2..]);
    Some((first, second))
}

fn webp_args(input: &str, output: &str, tier: WebpTier, context: PresetContext<'_>) -> Vec<String> {
    let settings = webp_tier(tier, context);
    let loop_arg = if advanced(context).webp.loop_mode == crate::types::GifLoopMode::Once {
        "1"
    } else {
        "0"
    };
    [
        "-i",
        input,
        "-vf",
        &animated_frame_filter(settings.fps, settings.max_dimension),
        "-map",
        "0:V:0",
        "-fps_mode",
        "vfr",
        "-c:v",
        "libwebp_anim",
        "-quality",
        &settings.quality.to_string(),
        "-compression_level",
        if tier == WebpTier::BestCompression {
            "6"
        } else {
            "4"
        },
        "-loop",
        loop_arg,
        "-an",
        "-sn",
        "-dn",
        output,
    ]
    .map(str::to_string)
    .to_vec()
}

const SVTAV1_ADVANCED_PARAMS: &str = "tune=0:enable-overlays=1:enable-qm=1:qm-min=0:keyint=10s";
const X265_ADVANCED_PARAMS: &str = "aq-mode=3:psy-rd=2.0:psy-rdoq=1.0:rc-lookahead=60:bframes=8";
const AVI_X265_PARAMS: &str =
    "aq-mode=3:rd=6:psy-rd=2.0:psy-rdoq=1.0:rdoq-level=2:rc-lookahead=60:bframes=8:ref=6";
const OPUS_SAFE_LAYOUTS: &str = "aformat=channel_layouts=mono|stereo|3.0|quad|5.0|5.1|6.1|7.1";
/// The native AAC encoder rejects height, cube and binaural layouts.
const AAC_SAFE_LAYOUTS: &str = "aformat=channel_layouts=mono|stereo|2.1|3.0|3.0(back)|4.0|quad|quad(side)|3.1|5.0|5.0(side)|4.1|5.1|5.1(side)|6.0|6.0(front)|hexagonal|6.1|6.1(back)|6.1(front)|7.0|7.0(front)|7.1|7.1(wide)|7.1(wide-side)|octagonal";
/// FLAC supports at most 8 channels; this also drops height layouts.
const FLAC_SAFE_LAYOUTS: &str =
    "aformat=channel_layouts=mono|stereo|3.0|quad|quad(side)|5.0|5.0(side)|5.1|5.1(side)|6.1|7.1";

fn av1_args(
    input: &str,
    output: &str,
    gpu: GpuVendor,
    tier: Av1Tier,
    context: PresetContext<'_>,
) -> Vec<String> {
    let settings = av1_tier(tier, context);
    let platform = context.platform;
    let mut args: Vec<String> = [
        "-i",
        input,
        "-map",
        "0:V:0",
        "-map",
        "0:a?",
        "-c:v",
        &resolve_encoder(GpuCodec::Av1, gpu, platform),
    ]
    .map(str::to_string)
    .to_vec();
    args.extend(tier_quality_args(gpu, Some(PresetTier::Av1(tier)), context));
    if resolve_encode_vendor(GpuCodec::Av1, gpu, platform) == EncodeVendor::Cpu {
        args.extend(["-preset", &settings.cpu_preset.to_string()].map(str::to_string));
        if !matches!(tier, Av1Tier::BestCompression | Av1Tier::Compression) {
            args.extend(["-svtav1-params", SVTAV1_ADVANCED_PARAMS].map(str::to_string));
        }
        args.extend(["-pix_fmt", "yuv420p10le"].map(str::to_string));
    }
    if PresetTier::Av1(tier).copies_audio() {
        args.extend(copy_audio_args(context));
    } else {
        args.extend(
            [
                "-af",
                OPUS_SAFE_LAYOUTS,
                "-c:a",
                "libopus",
                "-b:a",
                &bitrate_kbps(settings.audio_bitrate_kbps.min(256)),
            ]
            .map(str::to_string),
        );
        args.extend(multichannel_bitrate_args(
            settings.audio_bitrate_kbps,
            context,
        ));
        if settings.audio_bitrate_kbps > 256 {
            if let Some(channels) = context
                .source_streams
                .and_then(|s| s.audio_channels.as_ref())
            {
                for (index, _) in channels
                    .iter()
                    .enumerate()
                    .filter(|(_, count)| **count == 2)
                {
                    args.extend([
                        format!("-b:a:{index}"),
                        bitrate_kbps(settings.audio_bitrate_kbps),
                    ]);
                }
            }
        }
    }
    args.push(output.to_string());
    args
}

fn h264_args(
    input: &str,
    output: &str,
    gpu: GpuVendor,
    tier: H264Tier,
    context: PresetContext<'_>,
) -> Vec<String> {
    let settings = h264_tier(tier, context);
    let platform = context.platform;
    let mut args: Vec<String> = [
        "-i",
        input,
        "-map",
        "0:V:0",
        "-map",
        "0:a?",
        "-c:v",
        &resolve_encoder(GpuCodec::H264, gpu, platform),
    ]
    .map(str::to_string)
    .to_vec();
    args.extend(tier_quality_args(
        gpu,
        Some(PresetTier::H264(tier)),
        context,
    ));
    if resolve_encode_vendor(GpuCodec::H264, gpu, platform) == EncodeVendor::Cpu {
        args.extend(["-preset", settings.preset.as_str()].map(str::to_string));
        args.extend(["-pix_fmt", "yuv420p"].map(str::to_string));
    }
    args.extend(
        [
            "-af",
            AAC_SAFE_LAYOUTS,
            "-c:a",
            "aac",
            "-b:a",
            &bitrate_kbps(settings.audio_bitrate_kbps),
        ]
        .map(str::to_string),
    );
    args.extend(multichannel_bitrate_args(
        settings.audio_bitrate_kbps,
        context,
    ));
    args.push(output.to_string());
    args
}

fn h265_args(
    input: &str,
    output: &str,
    gpu: GpuVendor,
    tier: H265Tier,
    context: PresetContext<'_>,
) -> Vec<String> {
    let settings = h265_tier(tier, context);
    let platform = context.platform;
    let mut args: Vec<String> = [
        "-i",
        input,
        "-map",
        "0:V:0",
        "-map",
        "0:a?",
        "-c:v",
        &resolve_encoder(GpuCodec::H265, gpu, platform),
    ]
    .map(str::to_string)
    .to_vec();
    args.extend(tier_quality_args(
        gpu,
        Some(PresetTier::H265(tier)),
        context,
    ));
    if resolve_encode_vendor(GpuCodec::H265, gpu, platform) == EncodeVendor::Cpu {
        args.extend(["-preset", settings.preset.as_str()].map(str::to_string));
        if settings.use_advanced_params {
            args.extend(
                [
                    "-x265-params",
                    X265_ADVANCED_PARAMS,
                    "-pix_fmt",
                    "yuv420p10le",
                ]
                .map(str::to_string),
            );
        }
    }
    if PresetTier::H265(tier).copies_audio() {
        args.extend(copy_audio_args(context));
    } else {
        args.extend(
            [
                "-af",
                AAC_SAFE_LAYOUTS,
                "-c:a",
                "aac",
                "-b:a",
                &bitrate_kbps(settings.audio_bitrate_kbps),
            ]
            .map(str::to_string),
        );
        args.extend(multichannel_bitrate_args(
            settings.audio_bitrate_kbps,
            context,
        ));
    }
    args.push(output.to_string());
    args
}

fn avi_args(
    input: &str,
    output: &str,
    gpu: GpuVendor,
    tier: AviTier,
    context: PresetContext<'_>,
) -> Vec<String> {
    let settings = avi_tier(tier, context);
    let platform = context.platform;
    let codec = avi_gpu_codec(settings.codec);
    let mut args: Vec<String> = [
        "-i",
        input,
        "-map",
        "0:V:0",
        "-map",
        "0:a?",
        "-c:v",
        &resolve_encoder(codec, gpu, platform),
    ]
    .map(str::to_string)
    .to_vec();
    args.extend(tier_quality_args(gpu, Some(PresetTier::Avi(tier)), context));
    if resolve_encode_vendor(codec, gpu, platform) == EncodeVendor::Cpu {
        args.extend(["-preset", settings.preset.as_str()].map(str::to_string));
        args.extend(["-pix_fmt", "yuv420p"].map(str::to_string));
        if codec == GpuCodec::H265 && settings.use_advanced_params {
            args.extend(["-x265-params", AVI_X265_PARAMS].map(str::to_string));
        }
    }
    args.extend(
        [
            "-af",
            "aformat=sample_rates=32000|44100|48000",
            "-c:a",
            "libmp3lame",
            "-b:a",
            &bitrate_kbps(crate::settings::mp3_bitrate_kbps(
                settings.audio_bitrate_kbps,
            )),
        ]
        .map(str::to_string),
    );
    args.push(output.to_string());
    args
}

const TEXT_SUBTITLE_CODECS: &[&str] = &[
    "ass",
    "jacosub",
    "microdvd",
    "mov_text",
    "mpl2",
    "pjs",
    "realtext",
    "sami",
    "ssa",
    "srt",
    "stl",
    "subrip",
    "subviewer",
    "subviewer1",
    "text",
    "vplayer",
    "webvtt",
];

pub fn is_text_subtitle_codec(codec: Option<&str>) -> bool {
    codec.is_some_and(|codec| {
        TEXT_SUBTITLE_CODECS
            .iter()
            .any(|known| known.eq_ignore_ascii_case(codec))
    })
}

fn remux_args(
    input: &str,
    output: &str,
    extension: &str,
    context: PresetContext<'_>,
) -> Vec<String> {
    if extension == "mkv" {
        // Matroska rejects data streams; mov_text subtitles need srt.
        let mut args: Vec<String> = [
            "-fflags",
            "+genpts",
            "-i",
            input,
            "-map",
            "0:v?",
            "-map",
            "0:a?",
            "-map",
            "0:s?",
            "-map",
            "0:t?",
            "-map_metadata",
            "0",
            "-c",
            "copy",
        ]
        .map(str::to_string)
        .to_vec();
        let codecs = context
            .source_streams
            .and_then(|streams| streams.subtitle_codecs.as_ref());
        for (index, codec) in codecs.into_iter().flatten().enumerate() {
            if codec.eq_ignore_ascii_case("mov_text") {
                args.extend([format!("-c:s:{index}"), "srt".to_string()]);
            }
        }
        args.push(output.to_string());
        return args;
    }
    let subtitle_codecs = context
        .source_streams
        .and_then(|streams| streams.subtitle_codecs.as_ref())
        .cloned()
        .unwrap_or_default();
    let text_indices: Vec<usize> = subtitle_codecs
        .iter()
        .enumerate()
        .filter(|(_, codec)| is_text_subtitle_codec(Some(codec)))
        .map(|(index, _)| index)
        .collect();
    let mut args: Vec<String> = [
        "-fflags", "+genpts", "-i", input, "-map", "0:V:0?", "-map", "0:a?",
    ]
    .map(str::to_string)
    .to_vec();
    for index in &text_indices {
        args.push("-map".into());
        args.push(format!("0:s:{index}"));
    }
    args.extend(["-map_metadata", "0", "-c", "copy"].map(str::to_string));
    let subtitle_encoder = match extension {
        "mp4" => Some("mov_text"),
        "webm" => Some("webvtt"),
        _ => None,
    };
    if !text_indices.is_empty() {
        if let Some(encoder) = subtitle_encoder {
            args.extend(["-c:s", encoder].map(str::to_string));
        }
    }
    args.push(output.to_string());
    args
}

/// v1's preset getArgs for one input/output pair.
pub fn build_args(
    preset: &Preset,
    input: &str,
    output: &str,
    gpu: GpuVendor,
    context: PresetContext<'_>,
) -> Vec<String> {
    match preset.tier {
        Some(PresetTier::Av1(tier)) => av1_args(input, output, gpu, tier, context),
        Some(PresetTier::H264(tier)) => h264_args(input, output, gpu, tier, context),
        Some(PresetTier::H265(tier)) => h265_args(input, output, gpu, tier, context),
        Some(PresetTier::Avi(tier)) => avi_args(input, output, gpu, tier, context),
        Some(PresetTier::Gif(tier)) => gif_args(input, output, tier, context),
        Some(PresetTier::Webp(tier)) => webp_args(input, output, tier, context),
        None => match preset.category {
            "remux" => remux_args(input, output, preset.extension, context),
            "audio" => audio_args(preset, input, output, context),
            _ => Vec::new(),
        },
    }
}

fn audio_args(
    preset: &Preset,
    input: &str,
    output: &str,
    context: PresetContext<'_>,
) -> Vec<String> {
    match preset.id {
        "audio-mp3" => [
            "-i",
            input,
            "-vn",
            "-map_metadata",
            "0",
            "-c:a",
            "libmp3lame",
            "-q:a",
            "2",
            output,
        ]
        .map(str::to_string)
        .to_vec(),
        "audio-aac" => [
            "-i",
            input,
            "-vn",
            "-map_metadata",
            "0",
            "-af",
            AAC_SAFE_LAYOUTS,
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            output,
        ]
        .map(str::to_string)
        .to_vec(),
        _ => {
            let mut args: Vec<String> = ["-i", input, "-vn", "-map_metadata", "0"]
                .map(str::to_string)
                .to_vec();
            let too_many_channels = context
                .source_streams
                .and_then(|streams| streams.audio_channels.as_ref())
                .is_some_and(|channels| channels.iter().any(|count| *count > 8));
            if too_many_channels {
                args.extend(["-af", FLAC_SAFE_LAYOUTS].map(str::to_string));
            }
            args.extend(["-c:a", "flac", "-compression_level", "8", output].map(str::to_string));
            args
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args_for(id: &str, streams: Option<&SourceStreamInfo>) -> Vec<String> {
        let context = PresetContext {
            advanced_format_settings: None,
            source_streams: streams,
            platform: "win32",
        };
        build_args(
            get_preset(id).unwrap(),
            "in",
            "out",
            GpuVendor::Cpu,
            context,
        )
    }

    fn position(args: &[String], flag: &str) -> usize {
        args.iter().position(|arg| arg == flag).unwrap()
    }

    fn value<'a>(args: &'a [String], flag: &str) -> &'a str {
        &args[position(args, flag) + 1]
    }

    #[test]
    fn avi_h265_cpu_is_forced_to_420() {
        let mut settings = default_advanced_format_settings();
        settings.avi.tiers.balanced.codec = crate::types::AviCodec::H265;
        let context = PresetContext {
            advanced_format_settings: Some(&settings),
            source_streams: None,
            platform: "win32",
        };
        let preset = get_preset("avi-balanced").unwrap();
        let args = build_args(preset, "in", "out", GpuVendor::Cpu, context);
        assert_eq!(value(&args, "-c:v"), "libx265");
        assert_eq!(value(&args, "-pix_fmt"), "yuv420p");
    }

    #[test]
    fn mkv_remux_skips_data_streams_and_converts_mov_text() {
        let streams = SourceStreamInfo {
            subtitle_codecs: Some(vec!["subrip".into(), "mov_text".into()]),
            ..Default::default()
        };
        let args = args_for("remux-mkv", Some(&streams));
        assert!(!args.windows(2).any(|pair| pair == ["-map", "0"]));
        for map in ["0:v?", "0:a?", "0:s?", "0:t?"] {
            assert!(args.windows(2).any(|pair| pair == ["-map", map]), "{map}");
        }
        assert!(position(&args, "-c:s:1") > position(&args, "-c"));
        assert_eq!(value(&args, "-c:s:1"), "srt");
        assert!(!args.contains(&"-c:s:0".to_string()));
        assert_eq!(value(&args, "-map_metadata"), "0");
    }

    #[test]
    fn every_remux_regenerates_timestamps_before_input() {
        for id in ["remux-mp4", "remux-mkv", "remux-webm"] {
            let args = args_for(id, None);
            let genpts = position(&args, "-fflags");
            assert_eq!(args[genpts + 1], "+genpts", "{id}");
            assert!(genpts < position(&args, "-i"), "{id}");
        }
    }

    #[test]
    fn aac_encodes_get_safe_layouts_and_copies_do_not() {
        for id in ["h264-fast", "h264-quality", "h265-balanced", "audio-aac"] {
            let args = args_for(id, None);
            assert_eq!(args.iter().filter(|arg| *arg == "-af").count(), 1, "{id}");
            assert_eq!(value(&args, "-af"), AAC_SAFE_LAYOUTS, "{id}");
            assert_eq!(value(&args, "-c:a"), "aac", "{id}");
        }
        let copied = args_for("h265-compress-preserve", None);
        assert!(!copied.contains(&"-af".to_string()));
        assert_eq!(value(&copied, "-c:a"), "copy");
    }
}
