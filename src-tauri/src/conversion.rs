//! Conversion queue: request validation, sequential FFmpeg runs with CPU and
//! software-decode fallbacks, cancellation, and progress reporting (v1
//! conversionController.ts + conversionQueue.ts + ffmpeg.ts convertVideo).

use crate::app_state;
use crate::command_builders::{self, get_preset, Preset, PresetContext, SourceStreamInfo};
use crate::ffmpeg_args;
use crate::ffmpeg_failure;
use crate::ffmpeg_progress;
use crate::ffmpeg_status;
use crate::gpu;
use crate::ipc::{self, FalliblePayload, IpcResult, JsonObject, INTERNAL_ERROR, VALIDATION_ERROR};
use crate::media_info;
use crate::os_integration;
use crate::process_util::{self, ManagedChild};
use crate::settings;
use crate::types::{
    AppSettings, ConversionProgress, GpuCodec, GpuVendor, QueueItemSnapshot, QueueItemStatus,
    QueueSnapshot, StartConversionQueuePayload,
};
use crate::validation;
use crate::video_pipeline;
mod staging;

use staging::StagedOutput;
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

/// A single batch is bounded because every state change broadcasts a snapshot.
pub const MAX_QUEUE_ITEMS: usize = 500;

/// v1 MAX_PROGRESS_EMIT_INTERVAL_MS.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);
/// v1's stop() wait, then its second, shorter wait.
const STOP_WAIT: Duration = Duration::from_secs(3);
const STOP_RETRY_WAIT: Duration = Duration::from_millis(1500);

struct QueueState {
    active: bool,
    /// An update install owns the filesystem/restart window; queue claims and
    /// other installs are refused until its guard drops.
    install_reserved: bool,
    run: u64,
    cancelled: bool,
    child: Option<Arc<ManagedChild>>,
}

static STATE: Mutex<QueueState> = Mutex::new(QueueState {
    active: false,
    install_reserved: false,
    run: 0,
    cancelled: false,
    child: None,
});
static IDLE: Condvar = Condvar::new();
/// Latest snapshot of the running batch, for renderer rehydration.
static LAST_SNAPSHOT: Mutex<Option<QueueSnapshot>> = Mutex::new(None);
/// FFmpeg silent (no stdout/stderr) this long is treated as hung.
const STALL_TIMEOUT: Duration = Duration::from_secs(600);
const STALL_MESSAGE: &str = "FFmpeg stopped responding (no output for 10 minutes) and was stopped.";
/// Bound on waiting for the output readers once the child is gone.
const READER_JOIN_TIMEOUT: Duration = Duration::from_secs(2);
/// Lock-free mirror of `state.cancelled` for probes and reader threads.
static CANCELLED: AtomicBool = AtomicBool::new(false);

fn lock_state() -> std::sync::MutexGuard<'static, QueueState> {
    STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Reserves the queue against conversions for one update install. Released by
/// Drop on success, failure, or a refused restart.
pub struct InstallReservation {
    _private: (),
}

impl Drop for InstallReservation {
    fn drop(&mut self) {
        {
            let mut state = lock_state();
            state.install_reserved = false;
        }
        IDLE.notify_all();
    }
}

/// Atomically acquire the install reservation only while no batch runs.
pub fn reserve_install() -> Option<InstallReservation> {
    let mut state = lock_state();
    if state.active || state.install_reserved {
        return None;
    }
    state.install_reserved = true;
    Some(InstallReservation { _private: () })
}

/// Initialize queue state at startup. v1 persisted no queue: every batch was
/// in-memory only, so there is nothing to load.
pub fn init() {}

pub fn is_active() -> bool {
    lock_state().active
}

fn is_cancelled(run: u64) -> bool {
    if CANCELLED.load(Ordering::SeqCst) {
        return true;
    }
    let state = lock_state();
    state.run != run || state.cancelled
}

/// v1 cancel(): mark the batch, stop the preflight probe, and terminate the
/// running FFmpeg. The worker also observes the flag and kills the tree.
pub fn cancel(force: bool) {
    CANCELLED.store(true, Ordering::SeqCst);
    media_info::cancel_conversion_probe();
    let (child, probes) = {
        let mut state = lock_state();
        state.cancelled = true;
        // Flag under the lock so a finishing batch's reset cannot be
        // overtaken; kills run after it is released.
        let probes = if state.active {
            gpu::begin_cancel_probes()
        } else {
            Vec::new()
        };
        (state.child.clone(), probes)
    };
    gpu::kill_probes(probes);
    if let Some(child) = child {
        if force {
            process_util::kill_tree(&child);
        } else {
            process_util::terminate_tree(&child);
        }
    }
}

/// Cancel and wait for the worker to finish, so FFmpeg cannot outlive CONV2.
pub fn stop() {
    if !is_active() {
        return;
    }
    cancel(true);
    if wait_for_idle(STOP_WAIT) {
        return;
    }
    cancel(true);
    let _ = wait_for_idle(STOP_RETRY_WAIT);
}

fn wait_for_idle(timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    let mut state = lock_state();
    while state.active {
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        let (next, _) = IDLE
            .wait_timeout(state, deadline.saturating_duration_since(now))
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state = next;
    }
    true
}

struct RunGuard {
    run: u64,
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        os_integration::conversion_activity_ended();
        {
            let mut state = lock_state();
            if state.run == self.run {
                state.active = false;
                state.cancelled = false;
                state.child = None;
                gpu::reset_probe_cancel();
                *last_snapshot() = None;
                CANCELLED.store(false, Ordering::SeqCst);
            }
        }
        IDLE.notify_all();
        // After release: removal retries sleep, and no lock may be held.
        staging::retry_pending_removals();
    }
}

// ---------------------------------------------------------------------------
// Request validation (v1 validateQueueRequest).
// ---------------------------------------------------------------------------

struct QueueRequest {
    input_paths: Vec<String>,
    preset: &'static Preset,
    preset_id: String,
    gpu: GpuVendor,
    remove_spaces_from_filenames: Option<bool>,
    output_directory: Option<String>,
    show_debug_output: Option<bool>,
}

enum Validation {
    Run(QueueRequest),
    Reject(QueueSnapshot),
}

fn empty_snapshot() -> QueueSnapshot {
    QueueSnapshot {
        active: false,
        preset_id: String::new(),
        current_index: 0,
        total: 0,
        items: Vec::new(),
    }
}

fn file_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .filter(|name| !name.is_empty())
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string())
}

fn reject_all(input_paths: &[String], prefix: &str, error: &str, total: usize) -> QueueSnapshot {
    let mut snapshot = empty_snapshot();
    snapshot.total = total;
    snapshot.items = input_paths
        .iter()
        .take(MAX_QUEUE_ITEMS)
        .enumerate()
        .map(|(index, input_path)| QueueItemSnapshot {
            id: format!("{prefix}-{index}"),
            input_path: input_path.clone(),
            file_name: file_name(input_path),
            status: QueueItemStatus::Failed,
            error: Some(error.to_string()),
            error_detail: None,
            output_path: None,
            used_cpu_fallback: None,
            warning: None,
        })
        .collect();
    snapshot
}

/// Validates and claims the single queue slot atomically, so two concurrent
/// invocations cannot both start a batch.
fn validate_and_claim(payload: &StartConversionQueuePayload) -> Validation {
    let input_paths: Vec<String> = payload
        .input_paths
        .iter()
        .filter(|path| !path.is_empty())
        .cloned()
        .collect();
    let mut state = lock_state();
    if state.active || state.install_reserved {
        let message = if state.active {
            "Another conversion is already in progress"
        } else {
            "An update is being installed. Try again after CONV2 restarts."
        };
        let snapshot = reject_all(&input_paths, "busy", message, input_paths.len());
        return Validation::Reject(snapshot);
    }
    if input_paths.is_empty() {
        return Validation::Reject(empty_snapshot());
    }
    if input_paths.len() > MAX_QUEUE_ITEMS {
        return Validation::Reject(reject_all(
            &input_paths,
            "too-many",
            &format!("A single batch is limited to {MAX_QUEUE_ITEMS} files"),
            input_paths.len(),
        ));
    }
    let Some(preset) = get_preset(&payload.preset_id) else {
        let mut snapshot = reject_all(
            &input_paths,
            "invalid",
            "Invalid preset selected",
            input_paths.len(),
        );
        snapshot.preset_id = payload.preset_id.clone();
        return Validation::Reject(snapshot);
    };
    state.active = true;
    state.run = state.run.wrapping_add(1);
    state.cancelled = false;
    state.child = None;
    CANCELLED.store(false, Ordering::SeqCst);
    gpu::reset_probe_cancel();
    Validation::Run(QueueRequest {
        input_paths,
        preset,
        preset_id: payload.preset_id.clone(),
        gpu: payload.gpu,
        remove_spaces_from_filenames: payload.remove_spaces_from_filenames,
        output_directory: payload.output_directory.clone(),
        show_debug_output: payload.show_debug_output,
    })
}

// ---------------------------------------------------------------------------
// Queue commands.
// ---------------------------------------------------------------------------

/// Resolves when the whole batch ends, as v1's handler did. The batch runs on
/// the blocking pool so a long queue never occupies an async worker.
#[tauri::command]
pub async fn start_conversion_queue(
    payload: FalliblePayload<JsonObject<StartConversionQueuePayload>>,
) -> IpcResult<QueueSnapshot> {
    let request = match payload.into_typed(VALIDATION_ERROR, "Invalid conversion queue request.") {
        Ok(request) => request.0,
        Err(error) => return ipc::from_error(error),
    };
    match validate_and_claim(&request) {
        Validation::Reject(snapshot) => ipc::ok(snapshot),
        Validation::Run(request) => {
            let run = lock_state().run;
            match tauri::async_runtime::spawn_blocking(move || run_queue(run, request)).await {
                Ok(snapshot) => ipc::ok(snapshot),
                Err(error) => {
                    // The closure never ran (or panicked before its guard reset
                    // the slot), so release the claim the validation took.
                    drop(RunGuard { run });
                    ipc::err(INTERNAL_ERROR, error.to_string())
                }
            }
        }
    }
}

#[tauri::command(async)]
pub fn cancel_conversion(force: Option<FalliblePayload<bool>>) -> IpcResult<()> {
    let force = match force {
        None => false,
        Some(payload) => match payload.into_typed(VALIDATION_ERROR, "Invalid cancel request.") {
            Ok(value) => value,
            Err(error) => return ipc::from_error(error),
        },
    };
    cancel(force);
    ipc::ok(())
}

/// The running batch's latest snapshot (None when idle), so a reloaded
/// renderer can rehydrate.
#[tauri::command(async)]
pub fn get_queue_snapshot() -> IpcResult<Option<QueueSnapshot>> {
    ipc::ok(last_snapshot().clone())
}

// ---------------------------------------------------------------------------
// Queue runner (v1 runConversionQueue).
// ---------------------------------------------------------------------------

fn last_snapshot() -> std::sync::MutexGuard<'static, Option<QueueSnapshot>> {
    LAST_SNAPSHOT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Remember the batch snapshot (for `get_queue_snapshot`), then broadcast it.
fn publish_snapshot(snapshot: QueueSnapshot) {
    *last_snapshot() = Some(snapshot.clone());
    app_state::emit("conversion-queue-updated", snapshot);
}

fn snapshot_of(preset_id: &str, items: &[QueueItemSnapshot]) -> QueueSnapshot {
    QueueSnapshot {
        active: items.iter().any(|item| {
            matches!(
                item.status,
                QueueItemStatus::Pending | QueueItemStatus::Running
            )
        }),
        preset_id: preset_id.to_string(),
        current_index: items
            .iter()
            .position(|item| {
                matches!(
                    item.status,
                    QueueItemStatus::Running | QueueItemStatus::Pending
                )
            })
            .unwrap_or(0),
        total: items.len(),
        items: items.to_vec(),
    }
}

// Warning failure modes:
// 1. A CPU retry drops it: it lives on the item, not on an attempt.
// 2. It only appears at the end: publish when raised.
// 3. A second warning replaces the first: append the sentence.
// 4. It leaks a home path: redact as errors are.
fn raise_warning(preset_id: &str, items: &mut [QueueItemSnapshot], index: usize, sentence: &str) {
    let sentence = validation::redact_paths(sentence);
    match &mut items[index].warning {
        Some(warning) => {
            warning.push(' ');
            warning.push_str(&sentence);
        }
        empty => *empty = Some(sentence),
    }
    publish_snapshot(snapshot_of(preset_id, items));
}

fn run_queue(run: u64, request: QueueRequest) -> QueueSnapshot {
    let _guard = RunGuard { run };
    let now = app_state::now_ms();
    let mut items: Vec<QueueItemSnapshot> = request
        .input_paths
        .iter()
        .enumerate()
        .map(|(index, input_path)| QueueItemSnapshot {
            id: format!("q-{index}-{now}"),
            input_path: input_path.clone(),
            file_name: file_name(input_path),
            status: QueueItemStatus::Pending,
            error: None,
            error_detail: None,
            output_path: None,
            used_cpu_fallback: None,
            warning: None,
        })
        .collect();

    let settings = settings::current();
    let codec =
        command_builders::preset_gpu_codec(request.preset, &settings.advanced_format_settings);
    let show_debug = request
        .show_debug_output
        .unwrap_or(settings.show_debug_output);
    let remove_spaces = request
        .remove_spaces_from_filenames
        .unwrap_or(settings.remove_spaces_from_filenames);

    publish_snapshot(snapshot_of(&request.preset_id, &items));
    os_integration::set_queue_scope(None);
    os_integration::conversion_activity_started(&settings);

    let swept = Arc::new(Mutex::new(HashSet::new()));
    let low_disk_warned = Arc::new(Mutex::new(HashSet::new()));
    let mut gpu = request.gpu;
    for index in 0..items.len() {
        if is_cancelled(run) {
            for item in items.iter_mut().skip(index) {
                if item.status == QueueItemStatus::Pending {
                    item.status = QueueItemStatus::Cancelled;
                }
            }
            publish_snapshot(snapshot_of(&request.preset_id, &items));
            break;
        }
        items[index].status = QueueItemStatus::Running;
        publish_snapshot(snapshot_of(&request.preset_id, &items));
        os_integration::set_queue_scope(Some(os_integration::ProgressScope {
            file_index: index,
            file_count: items.len(),
        }));
        let reporter = Reporter { show_debug };
        if show_debug && items.len() > 1 {
            reporter.log(&format!(
                "\n=== [{}/{}] {} ===\n",
                index + 1,
                items.len(),
                items[index].file_name
            ));
        }

        // Capture identity per file without holding open handles across the batch.
        let original = settings
            .move_original_to_trash_on_success
            .then(|| FileIdentity::capture(Path::new(&items[index].input_path)))
            .flatten();
        let options = ConvertOptions {
            settings: &settings,
            original: original.as_ref(),
            suppress_gpu_error_event: true,
            remove_spaces,
            output_directory: request.output_directory.clone(),
            show_debug,
            swept: Arc::clone(&swept),
            low_disk_warned: Arc::clone(&low_disk_warned),
        };
        let input_path = items[index].input_path.clone();
        let mut outcome = convert_one(
            run,
            request.preset,
            &input_path,
            gpu,
            &options,
            &mut |sentence| raise_warning(&request.preset_id, &mut items, index, sentence),
        );
        let mut used_cpu_fallback = gpu == GpuVendor::Cpu && request.gpu != GpuVendor::Cpu;
        if !is_cancelled(run)
            && ffmpeg_failure::should_retry_with_cpu(
                outcome.success,
                outcome.error.as_deref() == Some(os_integration::CANCELLED_MESSAGE),
                gpu,
                codec.is_some(),
                &format!(
                    "{}\n{}",
                    outcome.error.as_deref().unwrap_or(""),
                    outcome.error_detail.as_deref().unwrap_or("")
                ),
                outcome.retry_with_cpu_suggested,
            )
        {
            reporter.log(&format!(
                "[GPU fallback] Retry with CPU for {}\n",
                items[index].file_name
            ));
            outcome = convert_one(
                run,
                request.preset,
                &input_path,
                GpuVendor::Cpu,
                &options,
                &mut |sentence| raise_warning(&request.preset_id, &mut items, index, sentence),
            );
            used_cpu_fallback = true;
            if gpu != GpuVendor::Cpu {
                gpu = GpuVendor::Cpu;
            }
        }

        if outcome.success {
            items[index].status = QueueItemStatus::Done;
            items[index].output_path = Some(outcome.output_path.clone());
            items[index].used_cpu_fallback = used_cpu_fallback.then_some(true);
        } else if outcome.error.as_deref() == Some(os_integration::CANCELLED_MESSAGE)
            || is_cancelled(run)
        {
            items[index].status = QueueItemStatus::Cancelled;
            items[index].error = outcome.error.clone();
            for item in items.iter_mut().skip(index + 1) {
                item.status = QueueItemStatus::Cancelled;
            }
            publish_snapshot(snapshot_of(&request.preset_id, &items));
            break;
        } else {
            items[index].status = QueueItemStatus::Failed;
            items[index].error = outcome.error.clone();
            items[index].error_detail = outcome.error_detail.clone();
            items[index].used_cpu_fallback = used_cpu_fallback.then_some(true);
        }
        publish_snapshot(snapshot_of(&request.preset_id, &items));
    }

    let mut final_snapshot = snapshot_of(&request.preset_id, &items);
    final_snapshot.active = false;
    publish_snapshot(final_snapshot.clone());
    os_integration::set_queue_scope(None);
    let summary = os_integration::summarize_queue(final_snapshot.total, &items);
    os_integration::notify_conversion_complete(&summary, &items);
    final_snapshot
}

// ---------------------------------------------------------------------------
// One conversion (v1 performSingleConversion + convertVideo).
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct ConvertOptions<'a> {
    settings: &'a AppSettings,
    original: Option<&'a FileIdentity>,
    suppress_gpu_error_event: bool,
    remove_spaces: bool,
    output_directory: Option<String>,
    show_debug: bool,
    /// Output folders already swept for stale stage dirs in this batch.
    swept: Arc<Mutex<HashSet<PathBuf>>>,
    /// Output drives already warned about low space in this batch.
    low_disk_warned: Arc<Mutex<HashSet<String>>>,
}

impl ConvertOptions<'_> {
    fn sweep_once(&self, dir: &Path) {
        let first = self
            .swept
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(dir.to_path_buf());
        if first {
            staging::sweep_stale(dir);
        }
    }
}

/// Where a finished conversion is published; the name is picked at publish.
struct OutputTarget {
    dir: PathBuf,
    base: String,
    extension: &'static str,
    output_identity: Option<std::cell::OnceCell<FileIdentity>>,
}

#[derive(Clone, Copy)]
struct Reporter {
    show_debug: bool,
}

impl Reporter {
    fn progress(&self, progress: ConversionProgress) {
        os_integration::update_taskbar_progress(progress.percent);
        app_state::emit("conversion-progress", progress);
    }

    fn log(&self, message: &str) {
        if self.show_debug {
            self.log_always(message);
        }
    }

    fn log_always(&self, message: &str) {
        app_state::emit("conversion-log", validation::redact_paths(message));
    }
}

struct Outcome {
    success: bool,
    output_path: String,
    error: Option<String>,
    error_detail: Option<String>,
    retry_with_cpu_suggested: bool,
}

impl Outcome {
    fn failed(message: impl Into<String>) -> Self {
        Self {
            success: false,
            output_path: String::new(),
            error: Some(message.into()),
            error_detail: None,
            retry_with_cpu_suggested: false,
        }
    }
}

/// Replace only the argv output operand with the staged path, preserving the
/// output extension/format.
fn replace_output_operand(args: &[String], staged: &Path) -> Option<Vec<String>> {
    let mut next = args.to_vec();
    let output = next.pop()?;
    if output.is_empty() {
        return None;
    }
    next.push(staged.to_string_lossy().into_owned());
    Some(next)
}

fn cancelled_outcome() -> Outcome {
    Outcome {
        success: false,
        output_path: String::new(),
        error: Some(os_integration::CANCELLED_MESSAGE.to_string()),
        error_detail: None,
        retry_with_cpu_suggested: false,
    }
}

fn ffmpeg_unavailable_message(status: &crate::types::FFmpegStatus) -> String {
    use crate::types::FFmpegStatusReason;
    if !status.using_bundled {
        return "FFmpeg was not found on your system PATH. Install FFmpeg, or turn off System FFmpeg in Settings.".to_string();
    }
    match status.reason {
        FFmpegStatusReason::VerificationFailed => {
            "CONV2's bundled FFmpeg failed its integrity check. Reinstall CONV2, or enable System FFmpeg in Settings.".to_string()
        }
        FFmpegStatusReason::NotRunnable => {
            "CONV2's bundled FFmpeg could not start. Reinstall CONV2.".to_string()
        }
        _ => "CONV2's bundled FFmpeg is missing. Reinstall CONV2, or enable System FFmpeg in Settings."
            .to_string(),
    }
}

fn convert_one(
    run: u64,
    preset: &'static Preset,
    input_path: &str,
    gpu_override: GpuVendor,
    options: &ConvertOptions<'_>,
    warn: &mut dyn FnMut(&str),
) -> Outcome {
    let Some(input) = validation::existing_file(input_path) else {
        return Outcome::failed("Invalid input file path");
    };
    let settings = options.settings;
    let platform = crate::types_ffmpeg::node_platform();
    let arch = crate::types_ffmpeg::node_arch();
    let requested_gpu = gpu_override;
    let codec = command_builders::preset_gpu_codec(preset, &settings.advanced_format_settings);
    let effective_gpu =
        command_builders::effective_conversion_gpu(requested_gpu, codec, platform, arch);
    let reporter = Reporter {
        show_debug: options.show_debug,
    };

    if is_cancelled(run) {
        return cancelled_outcome();
    }
    if let Some(codec) = codec {
        let quality_args = command_builders::tier_quality_args(
            effective_gpu,
            preset.tier,
            PresetContext {
                advanced_format_settings: Some(&settings.advanced_format_settings),
                source_streams: None,
                platform,
            },
        );
        let support = gpu::check_encoder_support(effective_gpu, codec, quality_args, &CANCELLED);
        if is_cancelled(run) {
            return cancelled_outcome();
        }
        if !support.available {
            if effective_gpu == GpuVendor::Cpu {
                return Outcome::failed(format!(
                    "The active FFmpeg build lacks the required software encoder {}.",
                    support.encoder
                ));
            }
            if let Some(error) = support.error {
                if !options.suppress_gpu_error_event {
                    app_state::emit("gpu-encoder-error", error.clone());
                }
                return Outcome {
                    success: false,
                    output_path: String::new(),
                    error: Some(error.message),
                    error_detail: None,
                    retry_with_cpu_suggested: error.can_retry_with_cpu,
                };
            }
        }
    }

    let selected = options
        .output_directory
        .as_deref()
        .filter(|v| !v.is_empty())
        .unwrap_or(&settings.output_directory);
    let output_dir = if selected.is_empty() {
        Path::new(&input)
            .parent()
            .unwrap_or(Path::new("."))
            .to_path_buf()
    } else {
        match validation::validate_output_directory(selected) {
            Ok(dir) => PathBuf::from(dir),
            Err(_) => return Outcome::failed("Selected output directory is unavailable."),
        }
    };

    let input_basename = Path::new(&input)
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_else(|| input.clone());
    let basename_without_spaces: String = input_basename
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect();
    let output_base_name = if options.remove_spaces && !basename_without_spaces.is_empty() {
        basename_without_spaces
    } else {
        input_basename
    };
    if !is_dir_writable(&output_dir) {
        return Outcome::failed(format!(
            "Output directory is not writable: {}",
            output_dir.display()
        ));
    }
    options.sweep_once(&output_dir);
    let target = OutputTarget {
        dir: output_dir,
        base: output_base_name,
        extension: preset.extension,
        output_identity: settings
            .move_original_to_trash_on_success
            .then(Default::default),
    };
    // Argv placeholder only: the spawn swaps it for the staged path.
    let output_path = target.dir.join(ffmpeg_args::output_file_name(
        &target.base,
        0,
        target.extension,
    ));

    let mut total_duration = 0.0;
    let mut video_info = None;
    match media_info::probe_for_conversion(&input, &|| is_cancelled(run)) {
        Ok(info) => {
            total_duration = info.duration;
            video_info = Some(info);
        }
        Err(media_info::ProbeError::Cancelled) => return cancelled_outcome(),
        Err(media_info::ProbeError::Failed) => {}
    }
    if video_info
        .as_ref()
        .is_some_and(|info| info.has_video == Some(false))
        && ffmpeg_args::is_video_output_category(preset.category)
    {
        return Outcome::failed(ffmpeg_failure::NO_VIDEO_MESSAGE);
    }
    if preset.category == "audio"
        && video_info
            .as_ref()
            .is_some_and(|info| info.mapped_audio_codecs.is_empty())
    {
        return Outcome::failed(ffmpeg_failure::NO_AUDIO_MESSAGE);
    }
    if preset.category == "remux" {
        let Some(info) = video_info.as_ref() else {
            return Outcome::failed(
                "Could not read input media for remux. The file may be unreadable or corrupt.",
            );
        };
        let preflight = |audio| {
            ffmpeg_args::get_remux_incompatibility_reason(
                Some(&info.codec),
                preset.extension,
                audio,
            )
        };
        if let Some(reason) = preflight(None).or_else(|| {
            info.mapped_audio_codecs
                .iter()
                .find_map(|audio| preflight(Some(audio.as_str())))
        }) {
            return Outcome::failed(reason);
        }
    }
    if preset
        .tier
        .is_some_and(command_builders::PresetTier::copies_audio)
    {
        let Some(info) = video_info.as_ref() else {
            return Outcome::failed(
                "Could not read the input's audio tracks, so they cannot be copied safely. The file may be unreadable or corrupt.",
            );
        };
        if let Some(reason) =
            ffmpeg_args::get_mp4_audio_copy_incompatibility_reason(&info.mapped_audio_codecs)
        {
            return Outcome::failed(reason);
        }
    }
    if total_duration <= 0.0 {
        match media_info::probe_duration_for_conversion(&input, &|| is_cancelled(run)) {
            Ok(duration) => total_duration = duration,
            Err(media_info::ProbeError::Cancelled) => return cancelled_outcome(),
            Err(media_info::ProbeError::Failed) => {
                crate::logging::warn("Could not get video duration, progress may be inaccurate");
            }
        }
    }
    if let Some(sentence) =
        warn_when_disk_space_is_low(&input, &target.dir, &options.low_disk_warned, &reporter)
    {
        warn(&sentence);
    }

    let is_video_preset = codec.is_some();
    let mut active_gpu = effective_gpu;
    let render_node = if is_video_preset && gpu::uses_vaapi(effective_gpu, platform) {
        match gpu::find_vaapi_render_node(effective_gpu) {
            Some(node) => Some(node),
            None => {
                reporter.log(&format!(
                    "No {} render node found under /dev/dri; converting on CPU.\n",
                    gpu::gpu_name(effective_gpu)
                ));
                active_gpu = GpuVendor::Cpu;
                None
            }
        }
    } else {
        None
    };
    let use_hardware_decode =
        is_video_preset && !(settings.use_cpu_decoding_when_gpu && active_gpu != GpuVendor::Cpu);
    let input_codec = video_info.as_ref().map(|info| info.codec.clone());
    let decode_args = if use_hardware_decode {
        gpu::hardware_decode_args(active_gpu, input_codec.as_deref())
    } else {
        Vec::new()
    };
    if is_cancelled(run) {
        return cancelled_outcome();
    }

    let streams = video_info.as_ref().map(|info| SourceStreamInfo {
        subtitle_codecs: info.subtitle_codecs.clone(),
        audio_channels: info.audio_channels.clone(),
        audio_titles: Some(info.audio_titles.clone()),
    });
    let context = PresetContext {
        advanced_format_settings: Some(&settings.advanced_format_settings),
        source_streams: streams.as_ref(),
        platform,
    };
    let mut preset_args = command_builders::build_args(
        preset,
        &input,
        &output_path.to_string_lossy(),
        active_gpu,
        context,
    );
    preset_args = ffmpeg_args::ensure_mp4_playback_compatibility_args(
        preset,
        &preset_args,
        input_codec.as_deref(),
    );
    let Some(guarded) = ffmpeg_args::with_input_protocol_args(&preset_args, &input) else {
        return Outcome::failed("Internal error: preset has no input.");
    };
    preset_args = guarded;
    if let Some(node) = &render_node {
        // Upload first, so a tone-map prepended later runs before it.
        preset_args = ffmpeg_args::insert_before_input(
            &preset_args,
            &["-vaapi_device".to_string(), node.clone()],
        );
        preset_args = video_pipeline::apply_video_filter(
            &preset_args,
            &video_pipeline::vaapi_upload_filter(
                preset.category,
                codec.unwrap_or(GpuCodec::H264),
                video_info.as_ref().and_then(|info| info.pix_fmt.as_deref()),
            ),
        );
    }

    let mut active_decode_args = decode_args.clone();
    let needs_video_plan = is_video_preset || matches!(preset.category, "gif" | "webp");
    if needs_video_plan
        && (video_info.is_some() || active_gpu == GpuVendor::Qualcomm)
        && !preset_args.is_empty()
    {
        let source = video_info.as_ref().map(|info| video_pipeline::SourceColor {
            pix_fmt: info.pix_fmt.as_deref(),
            color_primaries: info.color_primaries.as_deref(),
            color_transfer: info.color_transfer.as_deref(),
            color_space: info.color_space.as_deref(),
            color_range: info.color_range.as_deref(),
        });
        let pipeline = video_pipeline::plan_video_pipeline(video_pipeline::PipelineInput {
            category: preset.category,
            encode_vendor: command_builders::resolve_encode_vendor(
                codec.unwrap_or(GpuCodec::H264),
                active_gpu,
                platform,
            ),
            source,
            decode_args: decode_args.clone(),
            can_tonemap: gpu::can_tonemap_hdr(),
        });
        active_decode_args = pipeline.decode_args;
        if let Some(filter) = pipeline.filter {
            preset_args = video_pipeline::apply_video_filter(&preset_args, &filter);
            reporter.log("HDR source: tone-mapping to SDR (BT.709) for an 8-bit output.\n");
        }
        if let Some(warning) = pipeline.warning {
            return Outcome::failed(warning);
        }
        let output_args = if matches!(preset.category, "gif" | "webp") {
            Vec::new()
        } else {
            pipeline.output_args
        };
        preset_args = ffmpeg_args::splice_output_args(&preset_args, &output_args);
    }

    if needs_video_plan {
        if let Some(info) = &video_info {
            let odd = info.width % 2 == 1 || info.height % 2 == 1;
            if odd && codec.is_some() {
                active_decode_args.clear();
                preset_args = video_pipeline::apply_video_filter(
                    &preset_args,
                    "pad=ceil(iw/2)*2:ceil(ih/2)*2",
                );
            }
            if info.rotated {
                // Hardware frames skip autorotate.
                active_decode_args.clear();
            }
            if info.interlaced {
                active_decode_args.clear();
                preset_args = video_pipeline::apply_video_filter(
                    &preset_args,
                    "bwdif=mode=send_frame:parity=auto:deint=all",
                );
            }
        }
    }

    if settings.move_original_to_trash_on_success {
        preset_args.insert(0, "-xerror".into());
    }
    let mut outcome = run_attempts(
        run,
        &preset_args,
        active_decode_args,
        &target,
        total_duration,
        &reporter,
    );
    if !outcome.success
        && outcome.error.as_deref() != Some(os_integration::CANCELLED_MESSAGE)
        && outcome.error.as_deref().is_some()
        && active_gpu != GpuVendor::Cpu
    {
        if let Some(codec) = codec {
            // v1: errorDetail ?? error, so message-only failures classify too.
            let stderr = outcome
                .error_detail
                .as_deref()
                .or(outcome.error.as_deref())
                .unwrap_or("");
            if let Some(error) = gpu::parse_gpu_error(stderr, active_gpu, Some(codec)) {
                outcome.retry_with_cpu_suggested = error.can_retry_with_cpu;
                if !options.suppress_gpu_error_event {
                    app_state::emit("gpu-encoder-error", error);
                }
            }
        }
    }

    if outcome.success {
        if settings.move_original_to_trash_on_success {
            let result = maybe_trash_original(
                &input,
                &outcome.output_path,
                total_duration,
                options.original,
                target
                    .output_identity
                    .as_ref()
                    .and_then(std::cell::OnceCell::get),
                run,
                &reporter,
            );
            if let Err(reason) = result {
                reporter.log_always(&format!("Original retained: {reason}\n"));
                warn(&format!(
                    "The original file was kept, not moved to the Trash: {}.",
                    reason.trim_end_matches('.')
                ));
            }
        }
        #[cfg(windows)]
        crate::platform::remember_network_output(Path::new(&outcome.output_path));
        os_integration::register_recent_output(&outcome.output_path);
    }
    if let Some(error) = outcome.error.as_mut() {
        *error = validation::redact_paths(error);
    }
    if let Some(detail) = outcome.error_detail.as_mut() {
        *detail = validation::redact_paths(detail);
    }
    outcome
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OsFileId {
    #[cfg(unix)]
    Unix { dev: u64, ino: u64 },
    #[cfg(windows)]
    Windows { volume_serial: u32, file_index: u64 },
}

#[derive(Clone, Copy)]
struct FileIdentity {
    id: OsFileId,
    size: u64,
    modified: std::time::SystemTime,
}

impl FileIdentity {
    fn capture(path: &Path) -> Option<Self> {
        if !std::fs::symlink_metadata(path).ok()?.is_file() {
            return None;
        }
        let file = std::fs::File::open(path).ok()?;
        let meta = file.metadata().ok()?;
        #[cfg(unix)]
        let id = {
            use std::os::unix::fs::MetadataExt;
            OsFileId::Unix {
                dev: meta.dev(),
                ino: meta.ino(),
            }
        };
        #[cfg(windows)]
        let id = {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Storage::FileSystem::{
                GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
            };
            let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
            let ok =
                unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, info.as_mut_ptr()) };
            if ok == 0 {
                return None;
            }
            let info = unsafe { info.assume_init() };
            OsFileId::Windows {
                volume_serial: info.dwVolumeSerialNumber,
                file_index: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
            }
        };
        Some(Self {
            id,
            size: meta.len(),
            modified: meta.modified().ok()?,
        })
    }

    fn matches(&self, path: &Path) -> bool {
        Self::capture(path).is_some_and(|other| {
            self.id == other.id && self.size == other.size && self.modified == other.modified
        })
    }
}

fn maybe_trash_original(
    input: &str,
    output: &str,
    duration: f64,
    original: Option<&FileIdentity>,
    published: Option<&FileIdentity>,
    run: u64,
    reporter: &Reporter,
) -> Result<(), String> {
    let input = Path::new(input);
    let original = original.ok_or("input identity unavailable")?;
    if !original.matches(input) {
        return Err("input changed during conversion".into());
    }
    let published = published.ok_or("output identity unavailable")?;
    if !published.matches(Path::new(output)) {
        return Err("published output changed".into());
    }
    let probe = media_info::probe_for_conversion(output, &|| is_cancelled(run))
        .map_err(|_| "could not verify the completed output")?;
    if duration <= 0.0
        || !duration.is_finite()
        || !probe.duration.is_finite()
        || probe.duration <= 0.0
        || (probe.duration - duration).abs() > (duration * 0.01).clamp(0.05, 0.25)
    {
        return Err("output duration could not be matched to the input".into());
    }
    if is_cancelled(run) {
        return Err("queue cancelled".into());
    }
    let tools = ffmpeg_status::effective_tools().ok_or("FFmpeg unavailable for verification")?;
    let verify = [
        "-nostdin",
        "-v",
        "error",
        "-xerror",
        "-progress",
        "pipe:1",
        "-protocol_whitelist",
        "file,pipe,crypto,data",
        "-i",
        output,
        "-map",
        "0:v?",
        "-map",
        "0:a?",
        "-f",
        "null",
        "-",
    ]
    .map(str::to_owned);
    run_media_child(
        run,
        &tools.ffmpeg,
        &verify,
        duration,
        reporter,
        (100.0, 0.0),
    )
    .map_err(|_| "could not decode the entire published output")?;
    if !published.matches(Path::new(output)) || !original.matches(input) || is_cancelled(run) {
        return Err("file changed or queue cancelled during verification".into());
    }
    // Delete the real path directly so OS Trash keeps the original folder for Restore.
    move_to_trash(input)
}

#[cfg(not(target_os = "linux"))]
fn move_to_trash(path: &Path) -> Result<(), String> {
    trash::delete(path).map_err(|e| e.to_string())
}

// Flatpak hides `trash` crate deletions in the app's private data, so use GIO.
// Failure modes, each must keep the original and report:
// 1. Trash portal missing.
// 2. File outside the portal's reach, or not openable.
// 3. Portal refuses, including a drive without Trash support.
// 4. Call stalls: runs on the queue's blocking worker, never the UI thread;
//    D-Bus times it out.
// 5. File on another drive: the host decides; no copy or delete fallback.
#[cfg(target_os = "linux")]
fn move_to_trash(path: &Path) -> Result<(), String> {
    if crate::platform::flatpak_build() {
        use gio::prelude::FileExt;
        return gio::File::for_path(path)
            .trash(gio::Cancellable::NONE)
            .map_err(|e| format!("the desktop's Trash service did not accept the file ({e})"));
    }
    trash::delete(path).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// FFmpeg attempts, stderr capture, and progress throttling.
// ---------------------------------------------------------------------------

/// A finished attempt as an outcome, or None when it needs the exit-code path.
fn settle(attempt: &Attempt) -> Option<Outcome> {
    if attempt.cancelled {
        return Some(cancelled_outcome());
    }
    if let Some(message) = &attempt.failure_message {
        return Some(Outcome::failed(message.clone()));
    }
    attempt.published.as_ref().map(|path| Outcome {
        success: true,
        output_path: path.to_string_lossy().into_owned(),
        error: None,
        error_detail: None,
        retry_with_cpu_suggested: false,
    })
}

fn run_attempts(
    run: u64,
    preset_args: &[String],
    decode_args: Vec<String>,
    target: &OutputTarget,
    total_duration: f64,
    reporter: &Reporter,
) -> Outcome {
    let args: Vec<String> = {
        let mut args = ["-hide_banner", "-y", "-progress", "pipe:1"]
            .map(str::to_string)
            .to_vec();
        args.extend(decode_args.iter().cloned());
        args.extend(preset_args.iter().cloned());
        args
    };
    let mut attempt = run_ffmpeg(run, &args, target, total_duration, reporter);
    if let Some(outcome) = settle(&attempt) {
        return outcome;
    }
    // Each attempt stages privately; nothing is published until one succeeds.
    if !decode_args.is_empty() && ffmpeg_failure::should_retry_with_software_decode(&attempt.stderr)
    {
        reporter.log("Hardware decode failed; retrying with software decode.\n");
        attempt = run_ffmpeg(
            run,
            &args_without_decode(&args, decode_args.len()),
            target,
            total_duration,
            reporter,
        );
        if let Some(outcome) = settle(&attempt) {
            return outcome;
        }
    }
    Outcome {
        success: false,
        output_path: String::new(),
        error: Some(ffmpeg_failure::describe(Some(&attempt.stderr))),
        error_detail: Some(ffmpeg_failure::detail(Some(&attempt.stderr))),
        retry_with_cpu_suggested: false,
    }
}

fn args_without_decode(args: &[String], decode_len: usize) -> Vec<String> {
    // `run_attempts` builds `-hide_banner -y -progress pipe:1`, then decode
    // options, then the preset argv.
    const PREFIX_LEN: usize = 4;
    let mut next = args[..PREFIX_LEN].to_vec();
    next.extend(args[PREFIX_LEN + decode_len..].iter().cloned());
    next
}

struct Attempt {
    cancelled: bool,
    failure_message: Option<String>,
    /// The published output; set only after FFmpeg exited 0 and publishing worked.
    published: Option<PathBuf>,
    stderr: String,
}

impl Attempt {
    fn cancelled() -> Self {
        Self {
            cancelled: true,
            failure_message: None,
            published: None,
            stderr: String::new(),
        }
    }

    fn failed(message: String) -> Self {
        Self {
            cancelled: false,
            failure_message: Some(message),
            published: None,
            stderr: String::new(),
        }
    }
}

struct ProgressGate {
    last_emit: Option<Instant>,
    pending: Option<ConversionProgress>,
}

impl ProgressGate {
    fn new() -> Self {
        Self {
            last_emit: None,
            pending: None,
        }
    }

    fn offer(&mut self, progress: ConversionProgress, now: Instant) -> Option<ConversionProgress> {
        let due = self
            .last_emit
            .map(|last| now.duration_since(last) >= PROGRESS_INTERVAL)
            .unwrap_or(true)
            || progress.percent >= 100.0;
        if due {
            self.last_emit = Some(now);
            self.pending = None;
            return Some(progress);
        }
        self.pending = Some(progress);
        None
    }

    fn due(&mut self, now: Instant) -> Option<ConversionProgress> {
        let pending = self.pending.as_ref()?;
        let last = self.last_emit?;
        if now.duration_since(last) < PROGRESS_INTERVAL && pending.percent < 100.0 {
            return None;
        }
        let progress = self.pending.take();
        self.last_emit = Some(now);
        progress
    }

    fn flush(&mut self) -> Option<ConversionProgress> {
        self.pending.take()
    }
}

struct AttemptShared {
    phase: (f64, f64),
    total_duration: f64,
    reporter: Reporter,
    stderr: Mutex<String>,
    gate: Mutex<ProgressGate>,
    /// Last time FFmpeg wrote to stdout or stderr, for stall detection.
    last_output: Mutex<Instant>,
}

impl AttemptShared {
    fn new(total_duration: f64, reporter: Reporter, phase: (f64, f64)) -> Self {
        Self {
            phase,
            total_duration,
            reporter,
            stderr: Mutex::new(String::new()),
            gate: Mutex::new(ProgressGate::new()),
            last_output: Mutex::new(Instant::now()),
        }
    }

    fn touch(&self) {
        if let Ok(mut at) = self.last_output.lock() {
            *at = Instant::now();
        }
    }

    fn silent_for(&self) -> Duration {
        self.last_output
            .lock()
            .map(|at| at.elapsed())
            .unwrap_or_default()
    }

    fn offer(&self, mut progress: ConversionProgress) {
        progress.percent = self.phase.0 + self.phase.1 * progress.percent;
        let emit = self
            .gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .offer(progress, Instant::now());
        if let Some(progress) = emit {
            self.reporter.progress(progress);
        }
    }

    fn flush_due(&self) {
        let emit = self
            .gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .due(Instant::now());
        if let Some(progress) = emit {
            self.reporter.progress(progress);
        }
    }

    fn flush(&self) {
        let emit = self
            .gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .flush();
        if let Some(progress) = emit {
            self.reporter.progress(progress);
        }
    }

    fn append_stderr(&self, chunk: &str) {
        if let Ok(mut buffer) = self.stderr.lock() {
            ffmpeg_failure::append_bounded_error_output(&mut buffer, chunk);
        }
    }

    fn stderr(&self) -> String {
        self.stderr
            .lock()
            .map(|buffer| buffer.clone())
            .unwrap_or_default()
    }
}

#[derive(Default)]
struct ProgressLines {
    pending: Vec<u8>,
    oversized: bool,
}

impl ProgressLines {
    fn feed(&mut self, bytes: &[u8], mut line: impl FnMut(&str)) {
        for &byte in bytes {
            if matches!(byte, b'\r' | b'\n') {
                if !self.oversized && !self.pending.is_empty() {
                    if let Ok(text) = std::str::from_utf8(&self.pending) {
                        line(text);
                    }
                }
                self.pending.clear();
                self.oversized = false;
            } else if self.pending.len() < 8192 {
                self.pending.push(byte);
            } else {
                self.oversized = true;
            }
        }
    }
}

fn pump_stdout(mut stream: std::process::ChildStdout, shared: Arc<AttemptShared>) {
    let mut chunk = [0u8; 16384];
    let mut lines = ProgressLines::default();
    loop {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(read) => {
                shared.touch();
                let text = String::from_utf8_lossy(&chunk[..read]).into_owned();
                shared.reporter.log(&text);
                lines.feed(&chunk[..read], |line| {
                    if let Some((percent, seconds)) =
                        ffmpeg_progress::parse_out_time_ms(line, shared.total_duration)
                    {
                        shared.offer(ConversionProgress {
                            percent,
                            frame: 0,
                            fps: 0.0,
                            time: ffmpeg_progress::format_time(seconds),
                            bitrate: "N/A".to_string(),
                            speed: "N/A".to_string(),
                        });
                    }
                });
            }
        }
    }
}

fn pump_stderr(mut stream: std::process::ChildStderr, shared: Arc<AttemptShared>) {
    let mut chunk = [0u8; 16384];
    let mut lines = ProgressLines::default();
    loop {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(read) => {
                shared.touch();
                let text = String::from_utf8_lossy(&chunk[..read]).into_owned();
                shared.reporter.log(&text);
                shared.append_stderr(&text);
                lines.feed(&chunk[..read], |line| {
                    if let Some(progress) =
                        ffmpeg_progress::parse_progress(line, shared.total_duration)
                    {
                        shared.offer(progress);
                    }
                });
            }
        }
    }
}

/// Spawns a reader that signals on `done` when its pipe ends, so the caller
/// can wait with a bound instead of joining a thread that may never finish.
fn spawn_reader(work: impl FnOnce() + Send + 'static) -> std::sync::mpsc::Receiver<()> {
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        work();
        let _ = sender.send(());
    });
    receiver
}

/// True when every reader finished within the shared deadline.
fn wait_for_readers(readers: Vec<std::sync::mpsc::Receiver<()>>) -> bool {
    let deadline = Instant::now() + READER_JOIN_TIMEOUT;
    readers.into_iter().all(|reader| {
        matches!(
            reader.recv_timeout(deadline.saturating_duration_since(Instant::now())),
            Ok(()) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
        )
    })
}

fn run_ffmpeg(
    run: u64,
    args: &[String],
    target: &OutputTarget,
    total_duration: f64,
    reporter: &Reporter,
) -> Attempt {
    if is_cancelled(run) {
        return Attempt::cancelled();
    }
    let status = ffmpeg_status::current_status();
    if !status.ok {
        return Attempt::failed(ffmpeg_unavailable_message(&status));
    }
    let Some(tools) = ffmpeg_status::effective_tools() else {
        let status = ffmpeg_status::current_status();
        return Attempt::failed(ffmpeg_unavailable_message(&status));
    };
    if is_cancelled(run) {
        return Attempt::cancelled();
    }
    // FFmpeg writes only into a private staging directory; the result is
    // installed under a free public name after a verified success.
    let stage = match StagedOutput::create(&target.dir, target.extension) {
        Ok(stage) => stage,
        Err(message) => {
            crate::logging::warn(&message);
            return Attempt::failed(message);
        }
    };
    let Some(staged_args) = replace_output_operand(args, stage.path()) else {
        return Attempt::failed("Internal error: preset has no output.".to_string());
    };
    let phase = if target.extension == "gif" {
        let Some(input) = staged_args.windows(2).find(|w| w[0] == "-i").map(|w| &w[1]) else {
            return Attempt::failed("GIF input is missing.".into());
        };
        let identity = |path: &str| -> std::io::Result<_> {
            let file = std::fs::File::open(path)?;
            let meta = file.metadata()?;
            Ok((
                same_file::Handle::from_file(file)?,
                meta.len(),
                meta.modified()?,
            ))
        };
        let Ok(original) = identity(input) else {
            return Attempt::failed("Cannot identify the GIF source.".into());
        };
        let palette = stage.path().with_file_name(staging::PALETTE_FILE);
        let Some((first, second)) =
            command_builders::gif_passes(&staged_args, &palette.to_string_lossy())
        else {
            return Attempt::failed("Invalid GIF palette plan.".into());
        };
        if let Err(attempt) = run_media_child(
            run,
            &tools.ffmpeg,
            &first,
            total_duration,
            reporter,
            (0.0, 0.5),
        ) {
            return attempt;
        }
        if !identity(input).is_ok_and(|current| current == original) {
            return Attempt::failed("The GIF source changed during palette generation.".into());
        }
        let result = run_media_child(
            run,
            &tools.ffmpeg,
            &second,
            total_duration,
            reporter,
            (50.0, 0.5),
        );
        if !identity(input).is_ok_and(|current| current == original) {
            return Attempt::failed("The GIF source changed between passes.".into());
        }
        let _ = std::fs::remove_file(palette);
        result
    } else {
        run_media_child(
            run,
            &tools.ffmpeg,
            &staged_args,
            total_duration,
            reporter,
            (0.0, 1.0),
        )
    };
    if let Err(attempt) = phase {
        return attempt;
    }
    if is_cancelled(run) {
        return Attempt::cancelled();
    }
    if let Some(slot) = &target.output_identity {
        if let Some(identity) = FileIdentity::capture(stage.path()) {
            let _ = slot.set(identity);
        }
    }
    match stage.publish(&target.dir, &target.base, target.extension) {
        Ok(path) => Attempt {
            cancelled: false,
            failure_message: None,
            published: Some(path),
            stderr: String::new(),
        },
        Err(message) => {
            crate::logging::warn(&message);
            Attempt::failed(message)
        }
    }
}

fn run_media_child(
    run: u64,
    ffmpeg: &Path,
    args: &[String],
    total_duration: f64,
    reporter: &Reporter,
    phase: (f64, f64),
) -> Result<(), Attempt> {
    if is_cancelled(run) {
        return Err(Attempt::cancelled());
    }
    reporter.log(&format!("Running command: ffmpeg {}\n", args.join(" ")));
    let mut command = process_util::command(ffmpeg, args, &[], true);
    let child = match process_util::spawn(&mut command) {
        Ok(child) => child,
        Err(error) => {
            crate::logging::warn(&format!("Failed to start FFmpeg: {error}"));
            return Err(Attempt::failed(format!("Could not start FFmpeg: {error}")));
        }
    };
    {
        let mut state = lock_state();
        if state.run != run || state.cancelled {
            drop(state);
            process_util::kill_tree(&child);
            return Err(Attempt::cancelled());
        }
        state.child = Some(Arc::clone(&child));
    }

    let shared = Arc::new(AttemptShared::new(total_duration, *reporter, phase));
    let mut readers = Vec::new();
    if let Some(stream) = child.take_stdout() {
        let shared = Arc::clone(&shared);
        readers.push(spawn_reader(move || pump_stdout(stream, shared)));
    }
    if let Some(stream) = child.take_stderr() {
        let shared = Arc::clone(&shared);
        readers.push(spawn_reader(move || pump_stderr(stream, shared)));
    }

    let mut cancelled = false;
    let mut stalled = false;
    let mut wait_failed = false;
    let exit = loop {
        if !cancelled && is_cancelled(run) {
            cancelled = true;
            process_util::terminate_tree(&child);
        }
        match child.wait_timeout(Duration::from_millis(50)) {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                shared.flush_due();
                // `-progress` reports about twice a second, so silence is a hang.
                if !cancelled && !stalled && shared.silent_for() >= STALL_TIMEOUT {
                    stalled = true;
                    crate::logging::warn("FFmpeg produced no output for 10 minutes; stopping it.");
                    process_util::terminate_tree(&child);
                }
            }
            Err(error) => {
                crate::logging::warn(&format!("FFmpeg wait failed: {error}"));
                wait_failed = true;
                process_util::terminate_tree(&child);
                break child.wait().ok();
            }
        }
    };
    if !wait_for_readers(readers) {
        crate::logging::warn("FFmpeg output readers did not finish in time.");
    }
    shared.flush();
    {
        let mut state = lock_state();
        if state
            .child
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, &child))
        {
            state.child = None;
        }
    }
    let code = exit.as_ref().and_then(|status| status.code());
    #[cfg(unix)]
    let killed = exit
        .as_ref()
        .and_then(std::os::unix::process::ExitStatusExt::signal)
        == Some(libc::SIGKILL);
    #[cfg(not(unix))]
    let killed = code == Some(0xC0000017u32 as i32);
    let cancelled = cancelled || is_cancelled(run);
    let stderr = shared.stderr();
    if cancelled {
        return Err(Attempt {
            cancelled: true,
            failure_message: None,
            published: None,
            stderr,
        });
    }
    let failure_message = if stalled {
        Some(STALL_MESSAGE.to_string())
    } else if wait_failed {
        Some("Lost track of the FFmpeg process, so the conversion was stopped.".to_string())
    } else if killed {
        Some("The operating system terminated FFmpeg. If memory is low, close other apps or try a faster preset.".to_string())
    } else {
        None
    };
    if failure_message.is_some() {
        return Err(Attempt {
            cancelled: false,
            failure_message,
            published: None,
            stderr,
        });
    }
    if code == Some(0) {
        Ok(())
    } else {
        Err(Attempt {
            cancelled: false,
            failure_message: None,
            published: None,
            stderr,
        })
    }
}

// ---------------------------------------------------------------------------
// Platform helpers.
// ---------------------------------------------------------------------------

fn is_dir_writable(dir: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(path) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
            return false;
        };
        unsafe { libc::access(path.as_ptr(), libc::W_OK) == 0 }
    }
    #[cfg(windows)]
    {
        tempfile::NamedTempFile::new_in(dir).is_ok()
    }
    #[cfg(not(any(unix, windows)))]
    {
        dir.is_dir()
    }
}

fn free_bytes(dir: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let path = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
        let mut stats: libc::statvfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statvfs(path.as_ptr(), &mut stats) } != 0 {
            return None;
        }
        Some(stats.f_bavail as u64 * stats.f_frsize as u64)
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
        let wide: Vec<u16> = dir
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut available = 0u64;
        let ok = unsafe {
            GetDiskFreeSpaceExW(
                wide.as_ptr(),
                &mut available,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        (ok != 0).then_some(available)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = dir;
        None
    }
}

/// Identifies the drive holding `dir`: device id on Unix, path prefix elsewhere.
fn drive_key(dir: &Path) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let Ok(meta) = std::fs::metadata(dir) {
            return meta.dev().to_string();
        }
    }
    dir.components()
        .next()
        .map(|root| root.as_os_str().to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

/// Logs once per output drive, and returns the sentence for the queue item.
fn warn_when_disk_space_is_low(
    input: &str,
    output_dir: &Path,
    warned: &Mutex<HashSet<String>>,
    reporter: &Reporter,
) -> Option<String> {
    let input_size = std::fs::metadata(input).ok()?.len();
    let available = free_bytes(output_dir)?;
    if available >= input_size
        || !warned
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(drive_key(output_dir))
    {
        return None;
    }
    let (available, input_size) = (available / 1024 / 1024, input_size / 1024 / 1024);
    let message =
        format!("Warning: Low disk space - available: {available} MB, input size: {input_size} MB");
    crate::logging::warn(&message);
    reporter.log_always(&format!("{message}\n"));
    Some(format!(
        "Low disk space on the output drive: {available} MB available for a {input_size} MB input."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_validation_rejects_and_claims_the_slot() {
        let mut payload = StartConversionQueuePayload {
            input_paths: vec!["/tmp/a.mp4".to_string(), String::new()],
            preset_id: "h264-fast".to_string(),
            gpu: GpuVendor::Cpu,
            remove_spaces_from_filenames: None,
            output_directory: None,
            show_debug_output: None,
        };
        match validate_and_claim(&payload) {
            Validation::Run(request) => {
                assert_eq!(request.input_paths, vec!["/tmp/a.mp4".to_string()]);
            }
            Validation::Reject(_) => panic!("expected a run"),
        }
        // A second request while the first holds the slot is rejected as busy.
        match validate_and_claim(&payload) {
            Validation::Reject(snapshot) => {
                assert_eq!(
                    snapshot.items[0].error.as_deref(),
                    Some("Another conversion is already in progress")
                );
            }
            Validation::Run(_) => panic!("expected busy rejection"),
        }
        {
            let mut state = lock_state();
            state.active = false;
        }
        payload.preset_id = "nope".to_string();
        match validate_and_claim(&payload) {
            Validation::Reject(snapshot) => {
                assert_eq!(snapshot.preset_id, "nope");
                assert_eq!(
                    snapshot.items[0].error.as_deref(),
                    Some("Invalid preset selected")
                );
            }
            Validation::Run(_) => panic!("expected preset rejection"),
        }
        payload.preset_id = "h264-fast".to_string();
        payload.input_paths = Vec::new();
        match validate_and_claim(&payload) {
            Validation::Reject(snapshot) => assert_eq!(snapshot.total, 0),
            Validation::Run(_) => panic!("expected empty rejection"),
        }
    }

    #[test]
    fn progress_gate_throttles_and_keeps_the_last_value() {
        let mut gate = ProgressGate::new();
        let progress = |percent: f64| ConversionProgress {
            percent,
            frame: 0,
            fps: 0.0,
            time: "00:00:00".to_string(),
            bitrate: "N/A".to_string(),
            speed: "N/A".to_string(),
        };
        let now = Instant::now();
        assert_eq!(
            gate.offer(progress(10.0), now).map(|p| p.percent),
            Some(10.0)
        );
        assert!(gate.offer(progress(20.0), now).is_none());
        assert!(gate.offer(progress(30.0), now).is_none());
        assert!(gate.due(now).is_none());
        let now = now + PROGRESS_INTERVAL;
        assert_eq!(gate.due(now).map(|p| p.percent), Some(30.0));
        assert!(gate.flush().is_none());
        assert_eq!(
            gate.offer(progress(100.0), now).map(|p| p.percent),
            Some(100.0)
        );
    }

    #[test]
    fn decode_args_are_spliced_out_for_the_retry() {
        let args: Vec<String> = [
            "-hide_banner",
            "-y",
            "-progress",
            "pipe:1",
            "-hwaccel",
            "cuda",
            "-i",
            "in",
            "out",
        ]
        .map(str::to_string)
        .to_vec();
        assert_eq!(
            args_without_decode(&args, 2),
            [
                "-hide_banner",
                "-y",
                "-progress",
                "pipe:1",
                "-i",
                "in",
                "out"
            ]
            .map(str::to_string)
            .to_vec()
        );
    }
}
