//! The CPU and RAM lists: one pass over `/proc` with each process's share of CPU since the last pass.

use crate::hide::{cgroup_v2_path, HideRules};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::PathBuf;

#[derive(Clone, Debug, PartialEq)]
pub struct ProcStat {
    /// Between the first `(` and the last `)`: it may hold spaces and parentheses.
    pub comm: String,
    pub ticks: u64,
    /// Since boot; tells a reused pid apart.
    pub start: u64,
    pub rss_pages: u64,
}

pub fn parse_stat(text: &str) -> Option<ProcStat> {
    let (_, after_open) = text.split_once('(')?;
    let (comm, rest) = after_open.rsplit_once(')')?;
    // rest[0] is field 3, the state.
    let fields: Vec<&str> = rest.split_ascii_whitespace().take(22).collect();
    let number = |field: usize| fields.get(field - 3)?.parse::<u64>().ok();
    fields.get(21)?;
    Some(ProcStat {
        comm: comm.to_string(),
        ticks: number(14)? + number(15)?,
        start: number(22)?,
        rss_pages: number(24).unwrap_or(0),
    })
}

/// The thread name is cut at 15 bytes, so the executable's name is used when it completes or clips it.
pub fn display_name<'a>(comm: &'a str, exe: &'a str) -> &'a str {
    const COMM_MAX: usize = 15;
    let cut = comm.len() == COMM_MAX && exe.len() > COMM_MAX && exe.starts_with(comm);
    let shorter = comm.len() == COMM_MAX && !exe.is_empty() && exe.len() < COMM_MAX && comm.starts_with(exe);
    if cut || shorter {
        exe
    } else {
        comm
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Row {
    /// [`display_name`]; "sum same name" groups by it.
    pub name: String,
    pub comm: String,
    /// Empty for other users' processes.
    pub exe: String,
    /// 0 for a summed row.
    pub pid: i32,
    pub count: i32,
    /// Percent of one core: four busy cores are 400.
    pub cpu_core_pct: f64,
    pub rss_mib: f64,
}

#[derive(Debug, Default)]
pub struct Lists {
    /// Empty until the second scan.
    pub by_cpu: Vec<Row>,
    pub by_ram: Vec<Row>,
    pub cpu_valid: bool,
    pub scanned: u32,
    /// Listed but gone by the time they were read.
    pub vanished: u32,
    pub scan_ms: f64,
    pub hide_rules_error: bool,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Options {
    pub cpu_max: usize,
    pub ram_max: usize,
    pub cpu_sum_same_name: bool,
    pub ram_sum_same_name: bool,
    pub cpu_hide_system: bool,
    pub ram_hide_system: bool,
}

/// The highest rows first, optionally one per name.
pub fn top_rows(mut rows: Vec<Row>, sum_same_name: bool, max: usize, by_cpu: bool) -> Vec<Row> {
    if sum_same_name {
        let mut merged: BTreeMap<String, Row> = BTreeMap::new();
        for row in rows {
            merged
                .entry(row.name.clone())
                .and_modify(|m| {
                    m.count += row.count;
                    m.cpu_core_pct += row.cpu_core_pct;
                    m.rss_mib += row.rss_mib;
                })
                .or_insert(Row { pid: 0, ..row });
        }
        rows = merged.into_values().collect();
    }
    let key = |r: &Row| if by_cpu { r.cpu_core_pct } else { r.rss_mib };
    rows.sort_by(|a, b| key(b).total_cmp(&key(a)).then_with(|| (&a.name, a.pid).cmp(&(&b.name, b.pid))));
    rows.truncate(max);
    rows
}

/// What is remembered about a process: read once, not every pass.
struct Known {
    start: u64,
    comm: String,
    ticks: u64,
    exe: String,
    /// The cgroup, and the verdict with the rules' generation.
    cgroup: Option<String>,
    hidden: (u64, bool),
}

pub struct Scanner {
    root: PathBuf,
    ticks_per_s: f64,
    page_mib: f64,
    known: HashMap<i32, Known>,
    previous_at: Option<f64>,
    hide_rules: Option<HideRules>,
}

impl Scanner {
    pub fn new(root: PathBuf, ticks_per_s: f64, page_size: f64) -> Self {
        Self {
            root,
            ticks_per_s,
            page_mib: page_size / (1024.0 * 1024.0),
            known: HashMap::new(),
            previous_at: None,
            hide_rules: None,
        }
    }

    /// `/proc` of this machine.
    pub fn system() -> Self {
        // SAFETY: sysconf takes no pointers.
        let (ticks, page) = unsafe { (libc::sysconf(libc::_SC_CLK_TCK), libc::sysconf(libc::_SC_PAGESIZE)) };
        let ticks = if ticks > 0 { ticks as f64 } else { 100.0 };
        let page = if page > 0 { page as f64 } else { 4096.0 };
        Self::new("/proc".into(), ticks, page)
    }

    pub fn set_hide_rules(&mut self, rules: HideRules) {
        self.hide_rules = Some(rules);
    }

    /// Starts the CPU shares over, after a pause.
    pub fn reset(&mut self) {
        self.previous_at = None;
    }

    fn read(&mut self, pid: i32, elapsed: Option<f64>) -> Option<Row> {
        let dir = self.root.join(pid.to_string());
        let stat = parse_stat(&String::from_utf8_lossy(&fs::read(dir.join("stat")).ok()?))?;
        let before = self.known.remove(&pid).filter(|k| k.start == stat.start);
        let cpu_core_pct = match (&before, elapsed) {
            (Some(before), Some(elapsed)) if stat.ticks >= before.ticks => {
                (stat.ticks - before.ticks) as f64 / self.ticks_per_s / elapsed * 100.0
            }
            _ => 0.0,
        };
        // An exec keeps pid and start but changes the name: then the rest is read again.
        let mut known = before.filter(|k| k.comm == stat.comm).unwrap_or_else(|| {
            let target = fs::read_link(dir.join("exe")).ok().unwrap_or_default();
            let exe = target.file_name().unwrap_or_default().to_string_lossy();
            Known {
                start: stat.start,
                comm: stat.comm.clone(),
                ticks: 0,
                exe: exe.strip_suffix(" (deleted)").unwrap_or(&exe).to_string(),
                cgroup: None,
                hidden: (0, false),
            }
        });
        known.ticks = stat.ticks;
        let row = Row {
            name: display_name(&stat.comm, &known.exe).to_string(),
            exe: known.exe.clone(),
            comm: stat.comm,
            pid,
            count: 1,
            cpu_core_pct,
            rss_mib: stat.rss_pages as f64 * self.page_mib,
        };
        self.known.insert(pid, known);
        Some(row)
    }

    fn hidden(&mut self, row: &Row) -> bool {
        let (Some(rules), Some(known)) = (&self.hide_rules, self.known.get_mut(&row.pid)) else { return false };
        if known.hidden.0 != rules.generation() {
            let cgroup = known.cgroup.get_or_insert_with(|| {
                let text = fs::read_to_string(self.root.join(row.pid.to_string()).join("cgroup")).unwrap_or_default();
                cgroup_v2_path(&text).to_string()
            });
            known.hidden = (rules.generation(), rules.hides(&row.comm, &row.exe, cgroup));
        }
        known.hidden.1
    }

    pub fn scan(&mut self, now: f64, options: &Options) -> Lists {
        let started = std::time::Instant::now();
        let mut lists = Lists::default();
        let elapsed = self.previous_at.map(|at| now - at).filter(|e| *e > 0.0);
        let entries = fs::read_dir(&self.root);
        let readable = entries.is_ok();
        let pids: Vec<i32> = entries
            .into_iter()
            .flatten()
            .filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok())
            .filter(|pid| *pid > 0)
            .collect();
        let mut rows = Vec::with_capacity(pids.len());
        for pid in &pids {
            match self.read(*pid, elapsed) {
                Some(row) => rows.push(row),
                None => lists.vanished += 1,
            }
        }
        let alive: std::collections::HashSet<i32> = rows.iter().map(|r| r.pid).collect();
        self.known.retain(|pid, _| alive.contains(pid));
        lists.scanned = rows.len() as u32;
        lists.cpu_valid = elapsed.is_some() && readable;

        let hiding = self.hide_rules.is_some() && (options.cpu_hide_system || options.ram_hide_system);
        let mut visible = Vec::new();
        if hiding {
            if let Some(rules) = &mut self.hide_rules {
                rules.refresh(now);
                lists.hide_rules_error = rules.load_failed();
            }
            visible = rows.iter().filter(|r| !self.hidden(r)).cloned().collect();
        }
        let pick = |hide: bool| if hiding && hide { visible.clone() } else { rows.clone() };
        if lists.cpu_valid {
            let rows = pick(options.cpu_hide_system);
            lists.by_cpu = top_rows(rows, options.cpu_sum_same_name, options.cpu_max, true);
        }
        let ram = pick(options.ram_hide_system);
        lists.by_ram = top_rows(ram, options.ram_sum_same_name, options.ram_max, false);
        self.previous_at = readable.then_some(now);
        lists.scan_ms = started.elapsed().as_secs_f64() * 1000.0;
        lists
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stat(comm: &str, ticks: u64, start: u64, rss: u64) -> String {
        format!("1 ({comm}) S 0 0 0 0 0 0 0 0 0 0 {ticks} 0 0 0 0 0 0 0 {start} 0 {rss} 0")
    }

    #[test]
    fn stat_lines_and_names() {
        let parsed = parse_stat(&stat("a) (b", 7, 9, 3)).unwrap();
        assert_eq!(parsed, ProcStat { comm: "a) (b".into(), ticks: 7, start: 9, rss_pages: 3 });
        assert!(parse_stat("1 (x) S 1 2").is_none());
        assert_eq!(display_name("steamwebhelper_", "steamwebhelper_long"), "steamwebhelper_long");
        assert_eq!(display_name("short", "other"), "short");
    }

    #[test]
    fn shares_over_an_interval_and_hiding() {
        let root = std::env::temp_dir().join(format!("comm-system-proc-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let write = |pid: u32, comm: &str, ticks, rss| {
            fs::create_dir_all(root.join(pid.to_string())).unwrap();
            fs::write(root.join(format!("{pid}/stat")), stat(comm, ticks, 5, rss)).unwrap();
            fs::write(root.join(format!("{pid}/cgroup")), "0::/system.slice/x.service\n").unwrap();
        };
        write(10, "game", 100, 25600);
        write(11, "daemon", 100, 512);
        fs::write(root.join("11/cgroup"), "0::/system.slice/x.service\n").unwrap();
        fs::write(root.join("10/cgroup"), "0::/user.slice/app.scope\n").unwrap();
        let mut scanner = Scanner::new(root.clone(), 100.0, 4096.0);
        let options = Options { cpu_max: 5, ram_max: 5, cpu_hide_system: true, ..Options::default() };
        let first = scanner.scan(1.0, &options);
        assert!(!first.cpu_valid && first.by_cpu.is_empty());
        assert_eq!(first.by_ram[0].rss_mib, 100.0);
        fs::write(root.join("10/stat"), stat("game", 250, 5, 25600)).unwrap();
        let mut scanner_rules = HideRules::new(root.join("hide.json"));
        scanner_rules.refresh(0.0);
        scanner.set_hide_rules(scanner_rules);
        let second = scanner.scan(3.0, &options);
        assert_eq!(second.by_cpu.len(), 1, "{:?}", second.by_cpu);
        assert_eq!(second.by_cpu[0].cpu_core_pct, 75.0);
        assert_eq!(second.by_ram.len(), 2);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn summed_by_name() {
        let row =
            |pid, cpu, rss| Row { name: "a".into(), pid, count: 1, cpu_core_pct: cpu, rss_mib: rss, ..Row::default() };
        let summed = top_rows(vec![row(1, 1.0, 2.0), row(2, 3.0, 4.0)], true, 5, true);
        assert_eq!(summed.len(), 1);
        assert_eq!((summed[0].pid, summed[0].count, summed[0].cpu_core_pct, summed[0].rss_mib), (0, 2, 4.0, 6.0));
    }
}
