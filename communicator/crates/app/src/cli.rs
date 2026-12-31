//! The command line.

use std::path::PathBuf;

use comm_core::layout::{find_preset, Preset};
use comm_dashboard::Page;
use comm_panel::paths;

pub const USAGE: &str = "Usage: frame-communicator [options]
  (none)                    run as a SteamVR overlay (waits for SteamVR if it is not running)
  --print [--count N]       read every enabled reading once a second and print them N times (default 5)
      --vr                  also connect to SteamVR in the background (frame timing, controllers, the game)
  --dump-png PATH           without SteamVR, draw the panel to a PNG
      --preset NAME         a built-in layout instead of the config's (classic, cards, redux)
      --layout FILE         a layout from a file instead (a layout object, or a whole config)
      --seconds S           collect readings for S seconds first (default 4), so the graphs have data
      --fake-frames         made-up frame timings, controllers and game session, to check the look
      --fake-warnings       made-up bad values, to check the warning colours
  --dump-settings-png PATH  without SteamVR, draw the dashboard tab to a PNG
      --page P              lobby (default), placement, layout, profiles or logs
      --thumbnail-png PATH  also write the dashboard icon
      --size N              side of that icon in pixels (default 256)
  --dump-frame-timings [S]  print SteamVR's raw frame timings for S seconds (default 5)
  --debug-dump              print the running copy's sources, read counts and every metric
  --mcp                     talk MCP on stdio with the running copy (to troubleshoot and configure it)
  --type TEXT               type TEXT into the app in front, to check that typing works
  --transcribe FILE         write down a 16 kHz mono WAV file through the dictation bridge
  --ask TEXT                ask the coach, print its answer and fetch the spoken one (this takes the bridge's line
                            from a running copy, which opens it again when next used)
  --contrast-report         print the contrast of every text and background colour pair
  --config PATH             the config file (default ~/.config/frame-communicator/config.json)
  --version                 print the version
";

#[derive(Debug, Default, PartialEq)]
pub enum Mode {
    #[default]
    Overlay,
    Print,
    DumpPng(PathBuf),
    DumpSettingsPng(PathBuf),
    DumpFrameTimings,
    DebugDump,
    Mcp,
    Type(String),
    Transcribe(PathBuf),
    Ask(String),
    ContrastReport,
    Help,
    Version,
}

#[derive(Default)]
pub struct Options {
    pub mode: Mode,
    pub config: PathBuf,
    pub count: u32,
    pub vr: bool,
    pub preset: Option<&'static Preset>,
    pub layout: Option<PathBuf>,
    pub seconds: f64,
    pub fake_frames: bool,
    pub fake_warnings: bool,
    pub page: Page,
    pub thumbnail: Option<PathBuf>,
    pub size: u32,
}

pub fn parse(args: impl IntoIterator<Item = String>) -> Result<Options, String> {
    let mut options = Options { count: 5, seconds: 4.0, size: 256, ..Options::default() };
    let mut seconds = None;
    let mut args = args.into_iter().peekable();
    while let Some(arg) = args.next() {
        let mut value = || args.next().ok_or_else(|| format!("{arg} needs a value"));
        match arg.as_str() {
            "--print" => options.mode = Mode::Print,
            "--count" => options.count = number::<u32>(&value()?)?.max(1),
            "--vr" => options.vr = true,
            "--dump-png" => options.mode = Mode::DumpPng(value()?.into()),
            "--dump-settings-png" => options.mode = Mode::DumpSettingsPng(value()?.into()),
            "--dump-frame-timings" => {
                options.mode = Mode::DumpFrameTimings;
                seconds = args.next_if(|a| !a.starts_with('-')).map(|s| number::<f64>(&s)).transpose()?.or(seconds);
            }
            "--debug-dump" => options.mode = Mode::DebugDump,
            "--mcp" => options.mode = Mode::Mcp,
            "--type" => options.mode = Mode::Type(value()?),
            "--transcribe" => options.mode = Mode::Transcribe(value()?.into()),
            "--ask" => options.mode = Mode::Ask(value()?),
            "--contrast-report" => options.mode = Mode::ContrastReport,
            "--help" | "-h" => options.mode = Mode::Help,
            "--version" => options.mode = Mode::Version,
            "--preset" => {
                let name = value()?;
                options.preset = Some(find_preset(&name).ok_or_else(|| format!("no built-in layout {name}"))?);
            }
            "--layout" => options.layout = Some(value()?.into()),
            "--seconds" => seconds = Some(number::<f64>(&value()?)?),
            "--fake-frames" => options.fake_frames = true,
            "--fake-warnings" => options.fake_warnings = true,
            "--page" => {
                let name = value()?;
                let page = Page::ALL.into_iter().find(|p| p.name() == name);
                options.page = page.ok_or_else(|| format!("no page {name}"))?;
            }
            "--thumbnail-png" => options.thumbnail = Some(value()?.into()),
            "--size" => options.size = number::<u32>(&value()?)?.clamp(16, 1024),
            "--config" => options.config = value()?.into(),
            _ => return Err(format!("unknown argument: {arg}")),
        }
    }
    if options.mode == Mode::DumpFrameTimings {
        options.seconds = seconds.unwrap_or(5.0).max(0.5);
    } else if let Some(seconds) = seconds {
        options.seconds = seconds.max(0.0);
    }
    if options.config.as_os_str().is_empty() {
        options.config = paths::config_dir().join("config.json");
    }
    Ok(options)
}

fn number<T: std::str::FromStr>(text: &str) -> Result<T, String> {
    text.parse().map_err(|_| format!("not a number: {text}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(line: &str) -> Result<Options, String> {
        parse(line.split_whitespace().map(str::to_owned))
    }

    #[test]
    fn options_are_read() {
        let o = parsed("--dump-png a.png --preset redux --seconds 1").unwrap();
        assert_eq!(o.mode, Mode::DumpPng("a.png".into()));
        assert_eq!((o.preset.map(|p| p.key), o.seconds), (Some("redux"), 1.0));
        assert_eq!(parsed("--dump-frame-timings").unwrap().seconds, 5.0);
        assert_eq!(parsed("--dump-frame-timings 2").unwrap().seconds, 2.0);
        assert!(parsed("--nope").is_err());
        assert!(parsed("--count").is_err());
        assert!(parsed("").unwrap().config.ends_with("config.json"));
    }
}
