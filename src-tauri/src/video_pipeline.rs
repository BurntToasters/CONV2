//! Colour tags, bit depth, HDR tone-mapping, and GPU frame residency
//! (v1 videoPipeline.ts).

use crate::command_builders::EncodeVendor;
use crate::types::{GpuCodec, GpuVendor};

pub const TONEMAP_FILTER: &str =
    "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p,sidedata=delete:type=MASTERING_DISPLAY_METADATA,sidedata=delete:type=CONTENT_LIGHT_LEVEL";

const EIGHT_BIT_CATEGORIES: &[&str] = &["h264", "avi", "gif", "webp"];
const HDR_TRANSFERS: &[&str] = &["smpte2084", "arib-std-b67"];
const UNKNOWN_COLOR: &[&str] = &["unknown", "unspecified", "reserved"];

#[derive(Clone, Copy, Default)]
pub struct SourceColor<'a> {
    pub pix_fmt: Option<&'a str>,
    pub color_primaries: Option<&'a str>,
    pub color_transfer: Option<&'a str>,
    pub color_space: Option<&'a str>,
    pub color_range: Option<&'a str>,
}

pub struct PipelineInput<'a> {
    pub category: &'a str,
    pub encode_vendor: EncodeVendor,
    pub source: Option<SourceColor<'a>>,
    pub decode_args: Vec<String>,
    pub can_tonemap: bool,
}

#[derive(Default)]
pub struct PipelinePlan {
    pub decode_args: Vec<String>,
    pub output_args: Vec<String>,
    pub filter: Option<String>,
    #[cfg_attr(not(test), allow(dead_code))]
    pub tonemapped: bool,
    pub warning: Option<String>,
}

fn usable_color(value: Option<&str>) -> Option<&str> {
    let value = value?;
    let safe = value
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || character == '-');
    (safe && !UNKNOWN_COLOR.contains(&value)).then_some(value)
}

fn is_high_bit_depth(pix_fmt: Option<&str>) -> bool {
    let Some(pix_fmt) = pix_fmt else {
        return false;
    };
    let lower = pix_fmt.to_ascii_lowercase();
    ["10", "12", "16"]
        .iter()
        .any(|depth| lower.contains(&format!("{depth}le")) || lower.contains(&format!("{depth}be")))
        || lower.contains("p010")
        || lower.contains("p016")
}

/// Drops `-hwaccel_output_format` so decoded frames are downloaded to system
/// memory.
fn with_software_frames(decode_args: &[String]) -> Vec<String> {
    let Some(index) = decode_args
        .iter()
        .position(|arg| arg == "-hwaccel_output_format")
    else {
        return decode_args.to_vec();
    };
    let mut next = decode_args[..index].to_vec();
    next.extend(
        decode_args
            .get(index + 2..)
            .unwrap_or_default()
            .iter()
            .cloned(),
    );
    next
}

const RGB_PIX_FMT_PREFIXES: &[&str] = &[
    "rgb", "bgr", "gbr", "argb", "abgr", "rgba", "bgra", "x2rgb", "x2bgr", "0rgb", "0bgr", "pal8",
];

fn is_rgb_source(source: SourceColor<'_>) -> bool {
    let space_is_rgb = source
        .color_space
        .is_some_and(|space| matches!(space.to_ascii_lowercase().as_str(), "gbr" | "rgb"));
    let pix_fmt_is_rgb = source.pix_fmt.is_some_and(|pix_fmt| {
        let lower = pix_fmt.to_ascii_lowercase();
        RGB_PIX_FMT_PREFIXES
            .iter()
            .any(|prefix| lower.starts_with(prefix))
    });
    space_is_rgb || pix_fmt_is_rgb
}

/// RGB sources get an explicit BT.709 matrix; FFmpeg rejects `-colorspace gbr`.
/// Non-YUV outputs just omit the matrix.
fn color_tag_args(source: SourceColor<'_>, yuv_output: bool) -> Vec<String> {
    let rgb = is_rgb_source(source);
    let mut args = Vec::new();
    if let Some(value) = usable_color(source.color_primaries) {
        args.extend(["-color_primaries".to_string(), value.to_string()]);
    }
    if let Some(value) = usable_color(source.color_transfer) {
        args.extend(["-color_trc".to_string(), value.to_string()]);
    }
    if rgb && yuv_output {
        args.extend(["-colorspace", "bt709", "-color_range", "tv"].map(str::to_string));
        return args;
    }
    if let Some(value) = usable_color(source.color_space).filter(|_| !rgb) {
        args.extend(["-colorspace".to_string(), value.to_string()]);
    }
    if let Some(value) = usable_color(source.color_range) {
        args.extend(["-color_range".to_string(), value.to_string()]);
    }
    args
}

/// Source formats the GPU encoder takes as-is for the target depth.
fn is_native_gpu_format(pix_fmt: &str, ten_bit: bool) -> bool {
    let lower = pix_fmt.to_ascii_lowercase();
    let native: &[&str] = if ten_bit {
        &["yuv420p10le", "p010le"]
    } else {
        &["yuv420p", "yuvj420p", "nv12"]
    };
    native.contains(&lower.as_str())
}

fn is_media_foundation(encode_vendor: EncodeVendor) -> bool {
    encode_vendor == EncodeVendor::Vendor(GpuVendor::Qualcomm)
}

pub fn plan_video_pipeline(input: PipelineInput<'_>) -> PipelinePlan {
    let mf_nv12_args: Vec<String> = if is_media_foundation(input.encode_vendor) {
        ["-pix_fmt", "nv12"].map(str::to_string).to_vec()
    } else {
        Vec::new()
    };
    let Some(source) = input.source else {
        return PipelinePlan {
            decode_args: input.decode_args,
            output_args: mf_nv12_args,
            ..Default::default()
        };
    };
    let is_hdr = usable_color(source.color_transfer)
        .is_some_and(|transfer| HDR_TRANSFERS.contains(&transfer));
    let eight_bit_target =
        EIGHT_BIT_CATEGORIES.contains(&input.category) || is_media_foundation(input.encode_vendor);
    let high_bit_depth = is_high_bit_depth(source.pix_fmt);

    if is_hdr && eight_bit_target && input.can_tonemap {
        let mut output_args = [
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
            "-colorspace",
            "bt709",
            "-color_range",
            "tv",
        ]
        .map(str::to_string)
        .to_vec();
        output_args.extend(mf_nv12_args);
        return PipelinePlan {
            decode_args: with_software_frames(&input.decode_args),
            output_args,
            filter: Some(TONEMAP_FILTER.to_string()),
            tonemapped: true,
            warning: None,
        };
    }

    let yuv_output = !matches!(input.category, "gif" | "webp");
    let output_args = color_tag_args(source, yuv_output);
    let mut plan = PipelinePlan {
        decode_args: input.decode_args.clone(),
        output_args,
        filter: None,
        tonemapped: false,
        warning: None,
    };
    if is_hdr && eight_bit_target {
        plan.warning = Some(
            "Cannot convert this HDR source to SDR. The active FFmpeg build lacks the required tone-mapping filters."
                .to_string(),
        );
    }
    // Always target 4:2:0; GIF/WebP are not YUV.
    if yuv_output {
        match input.encode_vendor {
            EncodeVendor::Cpu if input.category == "h265" => {
                let target = if high_bit_depth {
                    "yuv420p10le"
                } else {
                    "yuv420p"
                };
                plan.output_args
                    .extend(["-pix_fmt", target].map(str::to_string));
            }
            EncodeVendor::Cpu if input.category == "av1" && high_bit_depth => {
                plan.output_args
                    .extend(["-pix_fmt", "yuv420p10le"].map(str::to_string));
            }
            EncodeVendor::Vendor(GpuVendor::Nvidia | GpuVendor::Amd | GpuVendor::Intel) => {
                // Non-native frames are downloaded and converted in software.
                let ten_bit = high_bit_depth && !EIGHT_BIT_CATEGORIES.contains(&input.category);
                if let Some(pix_fmt) = source.pix_fmt {
                    if !is_native_gpu_format(pix_fmt, ten_bit) {
                        let target = match (ten_bit, input.category) {
                            (true, _) => "p010le",
                            (false, "h264" | "avi") if high_bit_depth => "yuv420p",
                            (false, _) => "nv12",
                        };
                        plan.decode_args = with_software_frames(&input.decode_args);
                        plan.output_args
                            .extend(["-pix_fmt", target].map(str::to_string));
                    }
                }
            }
            _ => {}
        }
    }
    if is_media_foundation(input.encode_vendor) {
        plan.decode_args = with_software_frames(&input.decode_args);
        plan.output_args
            .extend(["-pix_fmt", "nv12"].map(str::to_string));
    }
    plan
}

/// Upload chain for VAAPI: p010 needs a 10-bit source, H.265/AV1, and a
/// category outside the 8-bit set; everything else is nv12.
pub fn vaapi_upload_filter(
    category: &str,
    codec: GpuCodec,
    source_pix_fmt: Option<&str>,
) -> String {
    let ten_bit = matches!(codec, GpuCodec::H265 | GpuCodec::Av1)
        && is_high_bit_depth(source_pix_fmt)
        && !EIGHT_BIT_CATEGORIES.contains(&category);
    if ten_bit {
        "format=p010,hwupload".to_string()
    } else {
        "format=nv12,hwupload".to_string()
    }
}

/// Adds a video filter before the output path, merging with an existing `-vf`
/// or GIF graph.
pub fn apply_video_filter(args: &[String], filter: &str) -> Vec<String> {
    let mut next = args.to_vec();
    if let Some(index) = next.iter().position(|arg| arg == "-filter_complex") {
        if let Some(graph) = next.get(index + 1) {
            if let Some(rest) = graph.strip_prefix("[0:V:0]") {
                next[index + 1] = format!("[0:V:0]{filter},{rest}");
                return next;
            }
        }
    }
    if let Some(index) = next.iter().position(|arg| arg == "-vf") {
        if let Some(value) = next.get(index + 1) {
            next[index + 1] = format!("{filter},{value}");
            return next;
        }
    }
    let Some(output) = next.pop() else {
        return next;
    };
    next.extend(["-vf".to_string(), filter.to_string(), output]);
    next
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source<'a>(pix_fmt: Option<&'a str>, transfer: Option<&'a str>) -> SourceColor<'a> {
        SourceColor {
            pix_fmt,
            color_transfer: transfer,
            color_primaries: Some("bt2020"),
            color_space: Some("bt2020nc"),
            color_range: Some("tv"),
        }
    }

    #[test]
    fn hdr_to_eight_bit_tonemaps_and_drops_hw_frames() {
        let plan = plan_video_pipeline(PipelineInput {
            category: "h264",
            encode_vendor: EncodeVendor::Vendor(GpuVendor::Nvidia),
            source: Some(source(Some("yuv420p10le"), Some("smpte2084"))),
            decode_args: ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"]
                .map(str::to_string)
                .to_vec(),
            can_tonemap: true,
        });
        assert!(plan.tonemapped);
        assert_eq!(plan.filter.as_deref(), Some(TONEMAP_FILTER));
        assert_eq!(plan.decode_args, ["-hwaccel", "cuda"]);
        assert!(plan.output_args.contains(&"-color_trc".to_string()));
    }

    #[test]
    fn hdr_without_tonemap_warns() {
        let plan = plan_video_pipeline(PipelineInput {
            category: "webp",
            encode_vendor: EncodeVendor::Cpu,
            source: Some(source(Some("yuv420p10le"), Some("arib-std-b67"))),
            decode_args: Vec::new(),
            can_tonemap: false,
        });
        assert!(plan.warning.is_some());
        assert!(!plan.tonemapped);
    }

    #[test]
    fn high_bit_depth_h264_gpu_drops_frames_and_forces_8bit() {
        let plan = plan_video_pipeline(PipelineInput {
            category: "h264",
            encode_vendor: EncodeVendor::Vendor(GpuVendor::Intel),
            source: Some(source(Some("yuv420p10le"), Some("bt709"))),
            decode_args: ["-hwaccel", "qsv", "-hwaccel_output_format", "qsv"]
                .map(str::to_string)
                .to_vec(),
            can_tonemap: true,
        });
        assert_eq!(plan.decode_args, ["-hwaccel", "qsv"]);
        assert!(plan
            .output_args
            .windows(2)
            .any(|pair| pair == ["-pix_fmt", "yuv420p"]));
    }

    #[test]
    fn qualcomm_always_outputs_nv12() {
        let plan = plan_video_pipeline(PipelineInput {
            category: "h264",
            encode_vendor: EncodeVendor::Vendor(GpuVendor::Qualcomm),
            source: None,
            decode_args: Vec::new(),
            can_tonemap: true,
        });
        assert_eq!(plan.output_args, ["-pix_fmt", "nv12"]);
    }

    fn untagged<'a>(pix_fmt: Option<&'a str>, color_space: Option<&'a str>) -> SourceColor<'a> {
        SourceColor {
            pix_fmt,
            color_space,
            ..Default::default()
        }
    }

    fn hw_decode() -> Vec<String> {
        ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"]
            .map(str::to_string)
            .to_vec()
    }

    fn run(category: &str, vendor: EncodeVendor, source: SourceColor<'_>) -> PipelinePlan {
        plan_video_pipeline(PipelineInput {
            category,
            encode_vendor: vendor,
            source: Some(source),
            decode_args: hw_decode(),
            can_tonemap: true,
        })
    }

    fn count_flag(plan: &PipelinePlan, flag: &str) -> usize {
        plan.output_args.iter().filter(|arg| *arg == flag).count()
    }

    fn has_pair(plan: &PipelinePlan, flag: &str, value: &str) -> bool {
        plan.output_args
            .windows(2)
            .any(|pair| pair[0] == flag && pair[1] == value)
    }

    const GPUS: [GpuVendor; 3] = [GpuVendor::Nvidia, GpuVendor::Amd, GpuVendor::Intel];

    #[test]
    fn gbr_tagged_source_never_emits_gbr_and_gets_bt709_tv() {
        for category in ["h264", "h265", "av1", "avi"] {
            let plan = run(
                category,
                EncodeVendor::Cpu,
                untagged(Some("gbrp"), Some("gbr")),
            );
            assert!(!plan.output_args.contains(&"gbr".to_string()));
            assert!(!plan.output_args.contains(&"rgb".to_string()));
            assert!(has_pair(&plan, "-colorspace", "bt709"));
            assert!(has_pair(&plan, "-color_range", "tv"));
            assert_eq!(count_flag(&plan, "-colorspace"), 1);
            assert_eq!(count_flag(&plan, "-color_range"), 1);
        }
        let plan = run("h264", EncodeVendor::Cpu, untagged(None, Some("rgb")));
        assert!(!plan.output_args.contains(&"rgb".to_string()));
        assert!(has_pair(&plan, "-colorspace", "bt709"));
    }

    #[test]
    fn rgb_pix_fmt_untagged_source_gets_bt709_tv() {
        for pix_fmt in [
            "rgb24",
            "bgr0",
            "gbrp10le",
            "argb",
            "abgr",
            "rgba",
            "bgra",
            "x2rgb10le",
            "x2bgr10le",
            "0rgb",
            "0bgr",
            "pal8",
        ] {
            let plan = run("h264", EncodeVendor::Cpu, untagged(Some(pix_fmt), None));
            assert!(has_pair(&plan, "-colorspace", "bt709"), "{pix_fmt}");
            assert!(has_pair(&plan, "-color_range", "tv"), "{pix_fmt}");
        }
    }

    #[test]
    fn rgb_source_keeps_usable_primaries_and_trc() {
        let source = SourceColor {
            pix_fmt: Some("gbrp"),
            color_primaries: Some("bt709"),
            color_transfer: Some("iec61966-2-1"),
            color_space: Some("gbr"),
            color_range: Some("pc"),
        };
        let plan = run("h265", EncodeVendor::Cpu, source);
        assert!(has_pair(&plan, "-color_primaries", "bt709"));
        assert!(has_pair(&plan, "-color_trc", "iec61966-2-1"));
        assert!(has_pair(&plan, "-color_range", "tv"));
        assert!(!has_pair(&plan, "-color_range", "pc"));
    }

    #[test]
    fn yuv_source_tags_are_unchanged() {
        let plan = run(
            "h264",
            EncodeVendor::Cpu,
            SourceColor {
                pix_fmt: Some("yuv420p"),
                color_space: Some("smpte170m"),
                color_range: Some("pc"),
                ..Default::default()
            },
        );
        assert_eq!(
            plan.output_args,
            ["-colorspace", "smpte170m", "-color_range", "pc"]
        );
    }

    #[test]
    fn gif_and_webp_get_no_rgb_flags() {
        for category in ["gif", "webp"] {
            let plan = run(category, EncodeVendor::Cpu, untagged(Some("rgb24"), None));
            assert!(plan.output_args.is_empty(), "{category}");
            let plan = run(
                category,
                EncodeVendor::Cpu,
                untagged(Some("rgb24"), Some("gbr")),
            );
            assert!(plan.output_args.is_empty(), "{category}");
            assert_eq!(plan.decode_args, hw_decode(), "{category}");
            let tagged = SourceColor {
                pix_fmt: Some("gbrp"),
                color_primaries: Some("bt709"),
                color_space: Some("gbr"),
                color_range: Some("pc"),
                ..Default::default()
            };
            let plan = run(category, EncodeVendor::Cpu, tagged);
            assert!(!plan.output_args.contains(&"gbr".to_string()), "{category}");
            assert_eq!(count_flag(&plan, "-colorspace"), 0, "{category}");
            assert!(has_pair(&plan, "-color_primaries", "bt709"), "{category}");
            assert!(has_pair(&plan, "-color_range", "pc"), "{category}");
        }
        for vendor in GPUS {
            let plan = run(
                "webp",
                EncodeVendor::Vendor(vendor),
                untagged(Some("yuv444p"), None),
            );
            assert!(plan.output_args.is_empty());
            assert_eq!(plan.decode_args, hw_decode());
        }
    }

    #[test]
    fn hdr_tonemap_keeps_bt709_tags_for_rgb_source() {
        let plan = run(
            "h264",
            EncodeVendor::Cpu,
            SourceColor {
                pix_fmt: Some("gbrp10le"),
                color_transfer: Some("smpte2084"),
                color_space: Some("gbr"),
                ..Default::default()
            },
        );
        assert!(plan.tonemapped);
        assert_eq!(
            plan.output_args,
            [
                "-color_primaries",
                "bt709",
                "-color_trc",
                "bt709",
                "-colorspace",
                "bt709",
                "-color_range",
                "tv"
            ]
        );
    }

    #[test]
    fn cpu_h265_always_targets_420() {
        for pix_fmt in [
            "yuv420p", "yuv444p", "yuv422p", "gray", "rgb24", "bgra", "gbrp",
        ] {
            let plan = run("h265", EncodeVendor::Cpu, untagged(Some(pix_fmt), None));
            assert!(has_pair(&plan, "-pix_fmt", "yuv420p"), "{pix_fmt}");
            assert_eq!(count_flag(&plan, "-pix_fmt"), 1, "{pix_fmt}");
        }
        for pix_fmt in ["yuv420p10le", "yuv422p10le", "gbrp12le"] {
            let plan = run("h265", EncodeVendor::Cpu, untagged(Some(pix_fmt), None));
            assert!(has_pair(&plan, "-pix_fmt", "yuv420p10le"), "{pix_fmt}");
            assert_eq!(count_flag(&plan, "-pix_fmt"), 1, "{pix_fmt}");
        }
    }

    #[test]
    fn cpu_other_categories_set_no_pix_fmt_for_8bit() {
        for category in ["h264", "av1", "avi", "gif", "webp"] {
            let plan = run(category, EncodeVendor::Cpu, untagged(Some("yuv444p"), None));
            assert_eq!(count_flag(&plan, "-pix_fmt"), 0, "{category}");
        }
    }

    #[test]
    fn gpu_non_native_source_downloads_frames_and_targets_nv12() {
        for vendor in GPUS {
            for category in ["h264", "h265", "av1", "avi"] {
                for pix_fmt in ["yuv444p", "yuv422p", "rgb24", "bgra", "gray", "gbrp"] {
                    let plan = run(
                        category,
                        EncodeVendor::Vendor(vendor),
                        untagged(Some(pix_fmt), None),
                    );
                    assert_eq!(
                        plan.decode_args,
                        ["-hwaccel", "cuda"],
                        "{category} {pix_fmt}"
                    );
                    assert!(has_pair(&plan, "-pix_fmt", "nv12"), "{category} {pix_fmt}");
                    assert_eq!(count_flag(&plan, "-pix_fmt"), 1, "{category} {pix_fmt}");
                }
            }
        }
    }

    #[test]
    fn gpu_non_native_ten_bit_source_targets_p010le() {
        for vendor in GPUS {
            for category in ["h265", "av1"] {
                for pix_fmt in ["yuv422p10le", "yuv444p10le", "yuv420p12le", "gbrp10le"] {
                    let plan = run(
                        category,
                        EncodeVendor::Vendor(vendor),
                        untagged(Some(pix_fmt), None),
                    );
                    assert_eq!(
                        plan.decode_args,
                        ["-hwaccel", "cuda"],
                        "{category} {pix_fmt}"
                    );
                    assert!(
                        has_pair(&plan, "-pix_fmt", "p010le"),
                        "{category} {pix_fmt}"
                    );
                    assert_eq!(count_flag(&plan, "-pix_fmt"), 1, "{category} {pix_fmt}");
                }
            }
        }
    }

    #[test]
    fn gpu_native_420_source_keeps_gpu_frames_and_no_pix_fmt() {
        for vendor in GPUS {
            for (category, pix_fmt) in [
                ("h265", "yuv420p"),
                ("h265", "yuvj420p"),
                ("av1", "nv12"),
                ("h264", "yuv420p"),
                ("h264", "nv12"),
                ("avi", "yuv420p"),
                ("avi", "nv12"),
                ("h265", "yuv420p10le"),
                ("av1", "p010le"),
            ] {
                let plan = run(
                    category,
                    EncodeVendor::Vendor(vendor),
                    untagged(Some(pix_fmt), None),
                );
                assert_eq!(plan.decode_args, hw_decode(), "{category} {pix_fmt}");
                assert_eq!(count_flag(&plan, "-pix_fmt"), 0, "{category} {pix_fmt}");
            }
        }
    }

    #[test]
    fn gpu_ten_bit_source_on_eight_bit_category_is_downconverted() {
        for vendor in GPUS {
            for category in ["h264", "avi"] {
                let plan = run(
                    category,
                    EncodeVendor::Vendor(vendor),
                    untagged(Some("yuv420p10le"), None),
                );
                assert_eq!(plan.decode_args, ["-hwaccel", "cuda"], "{category}");
                assert_eq!(count_flag(&plan, "-pix_fmt"), 1, "{category}");
                assert!(has_pair(&plan, "-pix_fmt", "yuv420p"), "{category}");
            }
        }
    }

    #[test]
    fn gpu_eight_bit_source_on_ten_bit_capable_category_stays_8bit() {
        let plan = run(
            "h265",
            EncodeVendor::Vendor(GpuVendor::Nvidia),
            untagged(Some("p010le"), None),
        );
        assert_eq!(count_flag(&plan, "-pix_fmt"), 0);
        let plan = run(
            "h265",
            EncodeVendor::Vendor(GpuVendor::Nvidia),
            untagged(Some("yuv422p"), None),
        );
        assert!(has_pair(&plan, "-pix_fmt", "nv12"));
    }

    #[test]
    fn gpu_unknown_pix_fmt_is_left_alone() {
        for vendor in GPUS {
            let plan = run("h265", EncodeVendor::Vendor(vendor), untagged(None, None));
            assert_eq!(plan.decode_args, hw_decode());
            assert_eq!(count_flag(&plan, "-pix_fmt"), 0);
        }
    }

    #[test]
    fn vaapi_apple_qualcomm_pix_fmt_unchanged() {
        for vendor in [EncodeVendor::Vaapi, EncodeVendor::Vendor(GpuVendor::Apple)] {
            let plan = run("h265", vendor, untagged(Some("yuv444p"), None));
            assert_eq!(plan.decode_args, hw_decode());
            assert_eq!(count_flag(&plan, "-pix_fmt"), 0);
            let plan = run("h264", vendor, untagged(Some("yuv420p10le"), None));
            assert_eq!(plan.decode_args, hw_decode());
            assert_eq!(count_flag(&plan, "-pix_fmt"), 0);
        }
        let plan = run(
            "h265",
            EncodeVendor::Vendor(GpuVendor::Qualcomm),
            untagged(Some("yuv444p"), None),
        );
        assert_eq!(plan.decode_args, ["-hwaccel", "cuda"]);
        assert_eq!(plan.output_args, ["-pix_fmt", "nv12"]);
    }

    #[test]
    fn preset_pix_fmt_is_never_duplicated() {
        let preset: Vec<String> = ["-i", "in", "-pix_fmt", "yuv420p10le", "out.mp4"]
            .map(str::to_string)
            .to_vec();
        for vendor in [
            EncodeVendor::Cpu,
            EncodeVendor::Vendor(GpuVendor::Nvidia),
            EncodeVendor::Vendor(GpuVendor::Qualcomm),
        ] {
            let plan = run("h265", vendor, untagged(Some("rgb24"), Some("gbr")));
            let merged = crate::ffmpeg_args::splice_output_args(&preset, &plan.output_args);
            assert_eq!(merged.iter().filter(|arg| *arg == "-pix_fmt").count(), 1);
            assert_eq!(count_flag(&plan, "-pix_fmt"), 1);
        }
    }

    #[test]
    fn apply_filter_merges_each_graph_style() {
        let vf = ["-i", "in.mp4", "-vf", "scale=2", "-c:v", "x", "out.mp4"]
            .map(str::to_string)
            .to_vec();
        assert_eq!(
            apply_video_filter(&vf, "fps=5")[3],
            "fps=5,scale=2".to_string()
        );
        let graph = ["-i", "in", "-filter_complex", "[0:V:0]split[a][b]", "out"]
            .map(str::to_string)
            .to_vec();
        assert_eq!(
            apply_video_filter(&graph, "fps=5")[3],
            "[0:V:0]fps=5,split[a][b]"
        );
        let bare = ["-i", "in", "out"].map(str::to_string).to_vec();
        assert_eq!(
            apply_video_filter(&bare, "fps=5"),
            ["-i", "in", "-vf", "fps=5", "out"]
        );
    }

    #[test]
    fn vaapi_upload_uses_p010_only_for_ten_bit_high_efficiency() {
        assert_eq!(
            vaapi_upload_filter("h265", GpuCodec::H265, Some("yuv420p10le")),
            "format=p010,hwupload"
        );
        assert_eq!(
            vaapi_upload_filter("avi", GpuCodec::H265, Some("yuv420p10le")),
            "format=nv12,hwupload"
        );
        assert_eq!(
            vaapi_upload_filter("h264", GpuCodec::H264, Some("yuv420p10le")),
            "format=nv12,hwupload"
        );
    }
}
