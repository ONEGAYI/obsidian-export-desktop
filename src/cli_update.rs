//! CLI presentation and dispatch for the optional `update` subcommand.

use std::env;
use std::io::{IsTerminal, Write};
use std::path::PathBuf;

use eyre::{eyre, Result};
use gumdrop::Options;
use obsidian_export::{
    normalize_proxy_url,
    AssetTarget,
    DownloadProgress,
    DownloadProgressReporter,
    UpdateChannel,
    UpdateClient,
    UpdateStatus,
    UreqUpdateClient,
};
use serde_json::json;

use super::{
    print_line,
    progress_format_from_str,
    ProgressFormat,
    JSON_EVENT_SCHEMA_VERSION,
    VERSION,
};

fn asset_target_from_str(input: &str) -> Result<AssetTarget> {
    match input {
        "cli" => Ok(AssetTarget::Cli),
        "desktop" => Ok(AssetTarget::Desktop),
        _ => Err(eyre!("must be one of: cli, desktop")),
    }
}

/// Options for `obsidian-export update`: check GitHub for a newer release
/// and optionally download the matching asset.
#[derive(Debug, Options)]
struct UpdateOpts {
    #[options(help = "Display program help")]
    help: bool,

    #[options(help = "Display version information")]
    version: bool,

    #[options(
        no_short,
        help = "Download the matching release asset instead of just checking"
    )]
    download: bool,

    #[options(
        no_short,
        help = "Directory to save the downloaded asset into (default: current directory)"
    )]
    output: Option<PathBuf>,

    #[options(
        no_short,
        help = "Which release asset to select (one of: cli, desktop)",
        long = "asset",
        parse(try_from_str = "asset_target_from_str"),
        default = "cli"
    )]
    asset: AssetTarget,

    #[options(
        no_short,
        help = "HTTP proxy for updates, as host:port or http://host:port. Checks go direct first and retry through the proxy on failure; downloads always use it",
        long = "proxy",
        parse(try_from_str = "normalize_proxy_url")
    )]
    proxy: Option<String>,

    #[options(
        no_short,
        help = "Progress output format (one of: none, json). json emits machine-readable JSON Lines events on stdout",
        long = "progress",
        parse(try_from_str = "progress_format_from_str"),
        default = "none"
    )]
    progress: ProgressFormat,
}

/// First-position dispatch for the `update` subcommand (same shape as the
/// `check` dispatch in `main`): version must work without any options
/// present, parse errors exit 2.
pub fn dispatch(argv: &[String]) -> ! {
    let rest = argv.get(1..).unwrap_or(&[]);
    if rest
        .first()
        .is_some_and(|arg| arg == "-v" || arg == "--version")
    {
        print_line(&format!("obsidian-export {VERSION}"));
        std::process::exit(0);
    }
    let opts = UpdateOpts::parse_args_default(rest).unwrap_or_else(|err| {
        eprintln!("Error: {err}\n\n{}", UpdateOpts::usage());
        std::process::exit(2);
    });
    run_update(&opts)
}

/// Run `obsidian-export update`: check GitHub for a newer release and
/// optionally download the matching asset. Exits 0 when the check succeeds
/// (regardless of whether an update exists — scripts must not treat "new
/// version available" as a failure), 1 when the check/download/save itself
/// fails.
#[allow(clippy::too_many_lines)]
fn run_update(opts: &UpdateOpts) -> ! {
    if opts.help {
        print_line(&format!(
            "Usage: obsidian-export update [OPTIONS]\n\n{}",
            UpdateOpts::usage()
        ));
        std::process::exit(0);
    }
    if opts.version {
        print_line(&format!("obsidian-export {VERSION}"));
        std::process::exit(0);
    }

    // Client pair construction goes before the schema line so a bad --proxy
    // value exits with a clean stdout (no half stream). The value was
    // normalized during parsing; new_with_proxy re-normalizes purely as
    // defensive depth (normalize's output shape is always accepted by
    // ureq's Proxy::new, so this exit is not a real second gate).
    let direct_client = UreqUpdateClient::new();
    let proxied_client = opts
        .proxy
        .as_deref()
        .map(UreqUpdateClient::new_with_proxy)
        .transpose()
        .unwrap_or_else(|err| {
            eprintln!("Error: invalid --proxy value: {err}");
            std::process::exit(2);
        });
    let proxied_dyn: Option<&dyn UpdateClient> = proxied_client.as_ref().map(as_dyn_client);

    let json_mode = opts.progress == ProgressFormat::Json;
    // Same emission point as exports and check: the schema line goes out
    // before any network action, so a JSON consumer always knows the
    // stream's dialect even when the check fails immediately.
    if json_mode {
        print_line(
            &json!({
                "type": "schema",
                "version": JSON_EVENT_SCHEMA_VERSION,
            })
            .to_string(),
        );
    }

    // Dual-channel check: direct first (never spends the proxy's shared
    // GitHub API quota while it works), one retry through the proxy on any
    // direct failure. Without --proxy this is the plain single channel.
    let (status, channel) = match obsidian_export::check_update_with_fallback(
        &direct_client,
        proxied_dyn,
        opts.asset,
    ) {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("Error: {}", err.full_message());
            if err.is_transient() {
                // The hint must not suggest --proxy to someone who already
                // passed it (the proxy channel just failed too).
                let hint = if opts.proxy.is_some() {
                    "this is usually transient (rate limiting or connectivity); check the proxy, or retry later"
                } else {
                    "this is usually transient (rate limiting or connectivity); retry later, or pass --proxy host:port to route through an HTTP proxy"
                };
                eprintln!("\nHint: {hint}");
            } else {
                eprintln!("\nHint: the release response was malformed; retrying will not help");
            }
            std::process::exit(1);
        }
    };
    // UpdateChannel is #[non_exhaustive]: a future variant degrades to
    // "direct" here by design — new variants must update this mapping and
    // the event contract (see the enum's doc comment).
    let channel_str = if matches!(channel, UpdateChannel::Proxied) {
        "proxied"
    } else {
        "direct"
    };
    if !json_mode && channel_str == "proxied" {
        print_line("Checked via proxy (the direct connection failed).");
    }

    match status {
        UpdateStatus::NoRelease => {
            if json_mode {
                print_line(
                    &json!({
                        "type": "update-result",
                        "outcome": "no-release",
                        "channel": channel_str,
                    })
                    .to_string(),
                );
            } else {
                print_line("No releases have been published yet.");
            }
            std::process::exit(0);
        }
        UpdateStatus::UpToDate => {
            if json_mode {
                print_line(
                    &json!({
                        "type": "update-result",
                        "outcome": "up-to-date",
                        "channel": channel_str,
                    })
                    .to_string(),
                );
            } else {
                print_line(&format!("obsidian-export {VERSION} is up to date."));
            }
            std::process::exit(0);
        }
        UpdateStatus::Available {
            ref version,
            ref html_url,
            ref notes,
            ref asset,
        } => {
            if json_mode {
                print_line(
                    &json!({
                        "type": "update-result",
                        "outcome": "available",
                        "channel": channel_str,
                        "version": version,
                        "htmlUrl": html_url,
                        "notes": notes,
                        "assetName": asset.as_ref().map(|a| a.name.clone()),
                        "assetSize": asset.as_ref().map(|a| a.size),
                    })
                    .to_string(),
                );
            } else {
                print_available_text(
                    version,
                    html_url,
                    notes.as_deref(),
                    asset.as_ref(),
                    !opts.download,
                );
            }
            if !opts.download {
                std::process::exit(0);
            }
            let Some(asset) = asset else {
                // Already told the user (text) or carried htmlUrl (json);
                // nothing further to do without a matching asset.
                std::process::exit(0);
            };
            // Configured proxy means downloads go through it too (large
            // transfers belong on the proxy); otherwise plain direct.
            let download_client = proxied_client.as_ref().unwrap_or(&direct_client);
            download_update_asset(download_client, asset, opts, json_mode);
        }
        // UpdateStatus is #[non_exhaustive]: a future variant from a newer
        // library build degrades to an explicit `unknown` verdict (consumers
        // have a typed degradation path for it) instead of failing the
        // command — same policy as unparsable tags (never false-alarm).
        _ => {
            if json_mode {
                print_line(
                    &json!({
                        "type": "update-result",
                        "outcome": "unknown",
                        "channel": channel_str,
                    })
                    .to_string(),
                );
            } else {
                print_line("Update status could not be determined for this release.");
            }
            std::process::exit(0);
        }
    }
}

/// Unsize-coercion helper: `as` casts are disallowed (`as_conversions` lint)
/// and a let/return position is the sanctioned coercion site.
fn as_dyn_client(client: &UreqUpdateClient) -> &dyn UpdateClient {
    client
}

/// Download one release asset to the output directory, emit progress along
/// the way and exit. Split from [`run_update`] purely for readability.
fn download_update_asset(
    client: &UreqUpdateClient,
    asset: &obsidian_export::ReleaseAsset,
    opts: &UpdateOpts,
    json_mode: bool,
) -> ! {
    if !obsidian_export::validate_asset_name(&asset.name) {
        eprintln!(
            "Error: refusing to save asset with unexpected name: {:?}",
            asset.name
        );
        std::process::exit(1);
    }
    let Some(dir) = opts.output.clone().or_else(|| env::current_dir().ok()) else {
        eprintln!("Error: no --output given and the current directory is unavailable");
        std::process::exit(1);
    };
    if !dir.is_dir() {
        eprintln!("Error: output directory does not exist: {}", dir.display());
        std::process::exit(1);
    }
    let path = dir.join(&asset.name);

    let reporter = CliProgressReporter::new(json_mode);
    if json_mode {
        print_line(
            &json!({
                "type": "download-start",
                "total": asset.size,
            })
            .to_string(),
        );
    } else if reporter.enabled {
        // Interactive progress starts with a zero frame right away.
        reporter.report(DownloadProgress {
            downloaded_bytes: 0,
            total_bytes: (asset.size > 0).then_some(asset.size),
            bytes_per_second: 0,
        });
    } else {
        eprintln!("Downloading {}...", asset.name);
    }

    match client.download(&asset.browser_download_url, &reporter) {
        Ok(bytes) => {
            reporter.finish_line();
            if let Err(err) = obsidian_export::write_atomic_bytes(&path, &bytes) {
                eprintln!("Error: failed to save {}: {err}", path.display());
                std::process::exit(1);
            }
            if json_mode {
                print_line(
                    &json!({
                        "type": "download-end",
                        "path": path.display().to_string(),
                    })
                    .to_string(),
                );
            } else {
                print_line(&format!("Saved to {}", path.display()));
                // AssetTarget is #[non_exhaustive]: future variants get the
                // generic save hint.
                let hint = match opts.asset {
                    AssetTarget::Cli => {
                        "Extract the archive over the existing binary to complete the update."
                    }
                    _ => "Run the installer to complete the update.",
                };
                print_line(hint);
            }
            std::process::exit(0);
        }
        Err(err) => {
            reporter.finish_line();
            eprintln!("Error: download failed: {}", err.full_message());
            std::process::exit(1);
        }
    }
}

/// Human-readable report of an available update (text mode). `download_hint`
/// adds the "run with --download" line when the current invocation is only
/// checking.
fn print_available_text(
    version: &str,
    html_url: &str,
    notes: Option<&str>,
    asset: Option<&obsidian_export::ReleaseAsset>,
    download_hint: bool,
) {
    print_line(&format!("Current version: {VERSION}"));
    print_line(&format!("Latest version:  {version}"));
    print_line(&format!("Release page:    {html_url}"));
    if let Some(notes) = notes {
        print_line("Notes:");
        for line in notes.lines() {
            print_line(&format!("  {line}"));
        }
    }
    match asset {
        Some(asset) => {
            print_line(&format!(
                "Asset:           {} ({})",
                asset.name,
                format_bytes(asset.size)
            ));
            if download_hint {
                print_line("\nRun with --download to fetch it.");
            }
        }
        None => {
            print_line("\nNo asset matches this platform/target; download manually from the release page above.");
        }
    }
}

/// Progress sink for update downloads. JSON mode forwards every frame as a
/// `download-progress` event on stdout; text mode refreshes a single stderr
/// line when stderr is a terminal and stays silent otherwise.
struct CliProgressReporter {
    json_mode: bool,
    enabled: bool,
    previous_width: std::cell::Cell<usize>,
}

impl CliProgressReporter {
    fn new(json_mode: bool) -> Self {
        Self {
            json_mode,
            enabled: stderr_is_terminal(),
            previous_width: std::cell::Cell::new(0),
        }
    }

    /// Terminate the interactive `\r` progress line (a no-op otherwise).
    fn finish_line(&self) {
        if !self.json_mode && self.enabled {
            eprintln!();
        }
    }
}

impl DownloadProgressReporter for CliProgressReporter {
    fn report(&self, progress: DownloadProgress) {
        if self.json_mode {
            print_line(
                &json!({
                    "type": "download-progress",
                    "downloaded": progress.downloaded_bytes,
                    "total": progress.total_bytes,
                    "bytesPerSecond": progress.bytes_per_second,
                })
                .to_string(),
            );
            return;
        }
        if !self.enabled {
            return;
        }
        let line = format_text_progress(progress);
        let width = line.chars().count();
        let padding = self.previous_width.get().saturating_sub(width);
        eprint!("\r{line}{:padding$}", "");
        let _ = std::io::stderr().flush();
        self.previous_width.set(width);
    }
}

fn stderr_is_terminal() -> bool {
    std::io::stderr().is_terminal()
}

/// One-line human progress like `Downloading… 5.0 MB / 20.0 MB · 2.0 MB/s · 25%`.
fn format_text_progress(progress: DownloadProgress) -> String {
    let downloaded = format_bytes(progress.downloaded_bytes);
    let speed = format!("{}/s", format_bytes(progress.bytes_per_second));
    progress.total_bytes.filter(|total| *total > 0).map_or_else(
        || format!("Downloading... {downloaded} · {speed}"),
        |total| {
            // 整数百分比即可：仅展示用途
            #[allow(clippy::integer_division, clippy::arithmetic_side_effects)]
            let percent = progress.downloaded_bytes.saturating_mul(100) / total;
            format!(
                "Downloading... {downloaded} / {} · {speed} · {percent}%",
                format_bytes(total)
            )
        },
    )
}

/// Format a byte count as B/KB/MB/GB with one decimal for scaled units.
/// Fixed-point via `u128` keeps the lints (`as_conversions`, float lints)
/// clean while staying exact for every value a download can report.
#[allow(clippy::integer_division, clippy::arithmetic_side_effects)]
fn format_bytes(value: u64) -> String {
    const UNITS: [&str; 4] = ["B", "KB", "MB", "GB"];
    // 十分位定点：*10 后逐级 1024 进位，u64*10 恒落在 u128 内。
    let mut scaled = u128::from(value) * 10;
    let mut unit = 0_usize;
    while scaled >= 10_240 && unit < UNITS.len() - 1 {
        scaled /= 1024;
        unit += 1;
    }
    let whole = scaled / 10;
    let tenths = scaled % 10;
    let unit_label = UNITS.get(unit).copied().unwrap_or("B");
    if unit == 0 {
        format!("{whole} B")
    } else {
        format!("{whole}.{tenths} {unit_label}")
    }
}
