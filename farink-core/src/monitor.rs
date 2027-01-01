//! Shared SSH telemetry collection and parsing for desktop and HarmonyOS.
use std::collections::HashMap;
use std::time::{Duration, Instant};

use russh::{client, ChannelMsg};

use crate::models::{
    Connections, DiskInfo, DiskIo, GpuInfo, GpuProcess, InodeInfo, MemoryDetail, MonitorSnapshot,
    NetInterface, NpuInfo, NpuProcess, PressureInfo, Pressures, ProcessInfo, SwapInfo, TcpErrors, ThermalZone,
};

pub const FIRST_SAMPLE_DELAY: Duration = Duration::from_millis(600);
pub const SAMPLE_INTERVAL: Duration = Duration::from_secs(2);

pub fn sample_interval(background: bool, seconds: Option<u64>) -> Duration {
    if background {
        Duration::from_secs(15)
    } else {
        Duration::from_secs(seconds.unwrap_or(SAMPLE_INTERVAL.as_secs()).clamp(2, 15))
    }
}

#[test]
fn sampling_period_bounds_and_legacy_defaults() {
    assert_eq!(sample_interval(false, None), SAMPLE_INTERVAL);
    assert_eq!(sample_interval(false, Some(0)), SAMPLE_INTERVAL);
    assert_eq!(sample_interval(false, Some(5)), Duration::from_secs(5));
    assert_eq!(sample_interval(false, Some(u64::MAX)), Duration::from_secs(15));
    assert_eq!(sample_interval(true, Some(2)), Duration::from_secs(15));
}


/// On-demand query used only while the GPU-process dialog is open.
const GPU_PROCESS_QUERY: &str = r#"
nvidia-smi --query-gpu=uuid,index,name --format=csv,noheader,nounits 2>/dev/null || exit 1
printf '\n__PSEP__\n'
apps=$(nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory --format=csv,noheader,nounits 2>/dev/null) || exit 1
printf '%s\n' "$apps" | while IFS=, read -r uuid pid mem; do
  [ -n "$uuid" ] || continue
  pid=$(echo "$pid" | tr -d ' ')
  mem=$(echo "$mem" | tr -d ' ')
  info=$(ps -p "$pid" -o user=,args= 2>/dev/null)
  printf '%s\t%s\t%s\t%s\n' "$uuid" "$pid" "$mem" "$info"
done
printf '\n__FARINK_GPU_END__\n'
"#;

/// The metrics one sample needs. Unknown ids are ignored.
#[derive(Clone)]
pub struct Plan {
    pub metrics: Vec<String>,
}

impl Plan {
    fn has(&self, id: &str) -> bool {
        self.metrics.iter().any(|item| item == id)
    }

    fn any(&self, ids: &[&str]) -> bool {
        ids.iter().any(|id| self.has(id))
    }
}

fn source(id: &str, command: &str) -> String {
    format!("printf '__SEC__{id}\\n'\n{command}\n")
}

/// Builds a script containing only the sections the enabled metrics need;
/// shared sources (meminfo, /proc/stat, …) are emitted once.
pub fn collect_script(plan: &Plan) -> String {
    let mut parts: Vec<String> = vec!["set +e".to_string()];
    if plan.any(&["cpu", "iowait"]) {
        parts.push(source("stat", "sed -n '/^cpu/!q;p' /proc/stat 2>/dev/null"));
    }
    if plan.any(&["memory", "memDetail", "swap"]) {
        parts.push(source("meminfo", "cat /proc/meminfo 2>/dev/null"));
    }
    if plan.any(&["net", "interfaces"]) {
        parts.push(source("netdev", "cat /proc/net/dev 2>/dev/null"));
    }
    if plan.has("cpu") {
        parts.push(source("loadavg", "cat /proc/loadavg 2>/dev/null"));
    }
    if plan.has("disk") {
        parts.push(source(
            "df",
            "df -Pk -x tmpfs -x devtmpfs -x overlay -x squashfs 2>/dev/null",
        ));
    }
    if plan.has("inodes") {
        parts.push(source(
            "dfi",
            "df -Pi -x tmpfs -x devtmpfs -x overlay -x squashfs 2>/dev/null",
        ));
    }
    if plan.any(&["cpu", "hotZones"]) {
        parts.push(source(
            "thermal",
            r#"for z in /sys/class/thermal/thermal_zone*; do
  [ -r "$z/temp" ] || continue
  printf '%s\t' "$(cat "$z/type" 2>/dev/null)"
  cat "$z/temp"
done"#,
        ));
    }
    if plan.any(&["gpu", "gpuExtra"]) {
        parts.push(source(
            "nvidia",
            "nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null",
        ));
    }
    if plan.has("npu") {
        // Do not transfer the process table. A hung driver must not block other metrics.
        parts.push(source(
            "ascend",
            r#"if command -v npu-smi >/dev/null 2>&1; then
  if command -v timeout >/dev/null 2>&1; then
    timeout 3 npu-smi info
  else
    npu-smi info
  fi 2>/dev/null | sed '/[Pp]rocess/,$d; 512q'
fi"#,
        ));
    }
    if plan.has("gpuExtra") {
        // Separate queries: a driver without one field must not cost the rest.
        parts.push(source(
            "nvx",
            "nvidia-smi --query-gpu=index,power.draw,fan.speed,utilization.encoder,utilization.decoder --format=csv,noheader,nounits 2>/dev/null",
        ));
        parts.push(source(
            "nvm",
            "nvidia-smi --query-gpu=index,temperature.memory --format=csv,noheader,nounits 2>/dev/null",
        ));
    }
    if plan.has("diskIo") {
        parts.push(source("diskstats", "cat /proc/diskstats 2>/dev/null"));
    }
    if plan.has("processes") {
        parts.push(source(
            "ps",
            "ps -eo pid=,user=,pcpu=,pmem=,args= 2>/dev/null | sort -k3 -rn | head -n 6",
        ));
    }
    if plan.has("connections") {
        parts.push(source(
            "tcp",
            r#"cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk '
              $4 ~ /^[[:xdigit:]][[:xdigit:]]$/ {
                total++; if ($4 == "01") established++; if ($4 == "06") waiting++; if ($4 == "0A") listening++
              }
              END { if (NR) print established+0, waiting+0, listening+0, total+0 }
            '"#,
        ));
    }
    if plan.has("tcpErrors") {
        parts.push(source("snmp", "cat /proc/net/snmp 2>/dev/null"));
    }
    if plan.has("pressure") {
        parts.push(source(
            "psi",
            r#"for r in cpu memory io; do
  cat "/proc/pressure/$r" 2>/dev/null | while read -r line; do printf '%s %s\n' "$r" "$line"; done
done"#,
        ));
    }
    parts.push(r"printf '\n__FARINK_SAMPLE_END__\n'".to_string());
    parts.join("\n")
}

#[derive(Default, Clone, Copy)]
struct CpuTimes {
    total: u64,
    busy: u64,
}

#[derive(Default)]
pub struct Cursor {
    cpu: Vec<CpuTimes>,
    last: Option<Instant>,
    ifaces: HashMap<String, (u64, u64)>,
    disks: HashMap<String, (u64, u64, u64)>,
    iowait: Option<(u64, u64)>,
}

pub async fn collect<H: client::Handler>(
    handle: &client::Handle<H>,
    script: &str,
) -> Result<String, String> {
    let deadline = Duration::from_secs(8);
    let output = exec_script(handle, script, deadline).await?;
    output
        .trim_end()
        .strip_suffix("\n__FARINK_SAMPLE_END__")
        .map(str::to_owned)
        .ok_or_else(|| "远程监控采样未完成".to_string())
}

/// Runs a one-shot remote script and returns its combined output.
pub(crate) async fn exec_script<H: client::Handler>(
    handle: &client::Handle<H>,
    script: &str,
    timeout: Duration,
) -> Result<String, String> {
    let deadline = tokio::time::Instant::now() + timeout;
    let timeout_error = || "远程查询超时".to_string();
    let mut channel = tokio::time::timeout_at(deadline, handle.channel_open_session())
        .await
        .map_err(|_| timeout_error())?
        .map_err(|error| format!("打开监控通道失败：{error}"))?;
    let query = async {
        channel
            .exec(true, script)
            .await
            .map_err(|error| format!("启动远程查询失败：{error}"))?;
        let mut output = super::terminal::Utf8Stream::default();
        let mut text = String::new();
        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } => {
                    if text.len() + data.len() > 4 * 1024 * 1024 {
                        return Err("远程查询输出过大".into());
                    }
                    text.push_str(&output.push(&data));
                }
                ChannelMsg::Failure => return Err("服务器拒绝远程查询".into()),
                ChannelMsg::ExitStatus { .. } | ChannelMsg::Close => break,
                _ => {}
            }
        }
        Ok(text)
    };
    let result = tokio::time::timeout_at(deadline, query).await;
    let _ = tokio::time::timeout(Duration::from_secs(1), channel.close()).await;
    result.map_err(|_| timeout_error())?
}

// Keep process names out of background snapshots. Only query on explicit request.
pub async fn list_npu_processes<H: client::Handler>(
    handle: &client::Handle<H>,
) -> Result<Vec<NpuProcess>, String> {
    let script = r#"if command -v timeout >/dev/null 2>&1; then
  timeout 6 npu-smi info
else
  npu-smi info
fi && printf '\n__FARINK_NPU_END__\n'"#;
    let raw = exec_script(handle, script, Duration::from_secs(9)).await?;
    let table = raw.trim_end().strip_suffix("__FARINK_NPU_END__")
        .ok_or("无法运行 npu-smi info")?;
    parse_npu_processes(table)
}

fn parse_npu_processes(raw: &str) -> Result<Vec<NpuProcess>, String> {
    let mut rows = Vec::new();
    let mut header = false;
    let mut empty = false;
    let mut invalid = false;
    for line in raw.lines() {
        let lower = line.to_ascii_lowercase();
        if lower.contains("process id") && lower.contains("process name") {
            header = true;
            continue;
        }
        if !header || !line.trim_start().starts_with('|') {
            continue;
        }
        if lower.contains("no running process") || lower.contains("no process") {
            empty = true;
            continue;
        }
        let mut parts = line.trim().trim_matches('|').split('|').map(str::trim);
        let mut ids = parts.next().unwrap_or_default().split_whitespace();
        let (Some(card), Some(chip), Some(pid), Some(name)) = (
            ids.next().and_then(|n| n.parse::<u32>().ok()),
            ids.next().and_then(|n| n.parse::<u32>().ok()),
            parts.next().and_then(|n| n.parse::<u32>().ok()),
            parts.next(),
        ) else {
            invalid = true;
            continue;
        };
        let memory_mb = parts.next().and_then(|v| v.split_whitespace().next())
            .and_then(|n| n.parse().ok());
        rows.push(NpuProcess {
            chip_id: format!("{card}.{chip}"),
            pid,
            name: name.chars().filter(|c| !c.is_control()).take(128).collect(),
            memory_mb,
        });
    }
    if !header || (rows.is_empty() && invalid && !empty) {
        return Err("无法识别 NPU 进程表".into());
    }
    rows.sort_by_key(|p| std::cmp::Reverse(p.memory_mb));
    Ok(rows)
}

pub async fn list_gpu_processes<H: client::Handler>(
    handle: &client::Handle<H>,
) -> Result<Vec<GpuProcess>, String> {
    let raw = exec_script(handle, GPU_PROCESS_QUERY, Duration::from_secs(10)).await?;
    let table = raw.trim_end().strip_suffix("__FARINK_GPU_END__")
        .ok_or("无法读取 nvidia-smi 进程列表")?;
    Ok(parse_gpu_processes(table))
}

impl Cursor {
    pub fn prime(&mut self, raw: &str, plan: &Plan) {
        let sections = named(raw);
        if plan.any(&["cpu", "iowait"]) {
            let stat = section(&sections, "stat");
            self.cpu = parse_cpu(stat);
            self.iowait = parse_iowait(stat);
        }
        if plan.any(&["net", "interfaces"]) {
            let netdev = section(&sections, "netdev");
            self.ifaces = interface_counters(netdev)
                .map(|(name, rx, tx)| (name, (rx, tx)))
                .collect();
        }
        if plan.has("diskIo") {
            self.disks = disk_counters(section(&sections, "diskstats"))
                .into_iter()
                .map(|(name, read, write, busy)| (name, (read, write, busy)))
                .collect();
        }
        self.last = Some(Instant::now());
    }

    pub fn build(&mut self, raw: &str, now: Instant, plan: &Plan) -> MonitorSnapshot {
        let elapsed = self
            .last
            .map(|last| now.duration_since(last).as_secs_f32())
            .unwrap_or(SAMPLE_INTERVAL.as_secs_f32())
            .max(0.25);
        self.last = Some(now);

        let sections = named(raw);

        let stat = section(&sections, "stat");
        let next_cpu = parse_cpu(stat);
        let mut cpu = 0.0;
        let mut cores = Vec::new();
        if next_cpu.len() == self.cpu.len() && !next_cpu.is_empty() {
            for (index, (next, previous)) in next_cpu.iter().zip(self.cpu.iter()).enumerate() {
                let total_delta = next.total.saturating_sub(previous.total);
                let busy_delta = next.busy.saturating_sub(previous.busy);
                let percent = if total_delta > 0 {
                    (busy_delta as f32 / total_delta as f32) * 100.0
                } else {
                    0.0
                };
                if index == 0 {
                    cpu = percent;
                } else {
                    cores.push(percent);
                }
            }
        }
        self.cpu = next_cpu;

        let iowait = if plan.has("iowait") {
            let current = parse_iowait(stat);
            let value = match (current, self.iowait) {
                (Some((io, total)), Some((prev_io, prev_total))) => {
                    let total_delta = total.saturating_sub(prev_total);
                    if total_delta > 0 {
                        Some(io.saturating_sub(prev_io) as f32 / total_delta as f32 * 100.0)
                    } else {
                        Some(0.0)
                    }
                }
                _ => None,
            };
            self.iowait = current;
            value
        } else {
            None
        };

        let meminfo = section(&sections, "meminfo");
        let (memory_used, memory_total, memory) = parse_memory(meminfo);

        let load = parse_load(section(&sections, "loadavg"));
        let disks = parse_disks(section(&sections, "df"));
        let hot_zones = if plan.has("hotZones") {
            parse_hot_zones(section(&sections, "thermal"))
        } else {
            Vec::new()
        };
        let cpu_temp = if plan.has("cpu") {
            parse_temp(section(&sections, "thermal"))
        } else {
            None
        };

        let extras = if plan.has("gpuExtra") {
            gpu_extras(section(&sections, "nvx"), section(&sections, "nvm"))
        } else {
            HashMap::new()
        };
        let gpus = parse_gpus(section(&sections, "nvidia"), &extras);

        let memory_detail = if plan.has("memDetail") {
            parse_mem_detail(meminfo)
        } else {
            None
        };
        let swap = if plan.has("swap") {
            parse_swap(meminfo)
        } else {
            None
        };

        let mut interfaces = Vec::new();
        let (mut net_down, mut net_up) = (0.0, 0.0);
        let show_interfaces = plan.has("interfaces");
        if plan.has("net") || show_interfaces {
            let previous = std::mem::take(&mut self.ifaces);
            for (name, rx, tx) in interface_counters(section(&sections, "netdev")) {
                let (old_rx, old_tx) = previous.get(&name).copied().unwrap_or((rx, tx));
                let down_kbps = rx.saturating_sub(old_rx) as f32 / elapsed / 1024.0;
                let up_kbps = tx.saturating_sub(old_tx) as f32 / elapsed / 1024.0;
                net_down += down_kbps;
                net_up += up_kbps;
                if show_interfaces {
                    interfaces.push(NetInterface { name: name.clone(), down_kbps, up_kbps });
                }
                self.ifaces.insert(name, (rx, tx));
            }
            interfaces.sort_by(|a, b| a.name.cmp(&b.name));
        }

        let disk_io = if plan.has("diskIo") {
            let counters = disk_counters(section(&sections, "diskstats"));
            let mut list = Vec::new();
            for (name, read, write, busy) in &counters {
                let previous = self
                    .disks
                    .get(name)
                    .copied()
                    .unwrap_or((*read, *write, *busy));
                list.push(DiskIo {
                    device: name.clone(),
                    // 512-byte sectors → KiB per second.
                    read_kbps: read.saturating_sub(previous.0) as f32 / 2.0 / elapsed,
                    write_kbps: write.saturating_sub(previous.1) as f32 / 2.0 / elapsed,
                    util: (busy.saturating_sub(previous.2) as f32 / (elapsed * 1000.0) * 100.0)
                        .min(100.0),
                });
            }
            self.disks = counters
                .into_iter()
                .map(|(name, read, write, busy)| (name, (read, write, busy)))
                .collect();
            list
        } else {
            Vec::new()
        };

        let processes = if plan.has("processes") {
            parse_processes(section(&sections, "ps"))
        } else {
            Vec::new()
        };
        let connections = if plan.has("connections") {
            parse_connections(section(&sections, "tcp"))
        } else {
            None
        };
        let tcp_errors = if plan.has("tcpErrors") {
            parse_tcp_errors(section(&sections, "snmp"))
        } else {
            None
        };
        let pressures = if plan.has("pressure") {
            parse_pressures(section(&sections, "psi"))
        } else {
            None
        };
        let inodes = if plan.has("inodes") {
            parse_inodes(section(&sections, "dfi"))
        } else {
            Vec::new()
        };

        MonitorSnapshot {
            cpu,
            cpu_temp,
            cores,
            memory,
            memory_used,
            memory_total,
            net_down,
            net_up,
            load,
            gpus,
            npus: parse_npus(section(&sections, "ascend")),
            disks,
            memory_detail,
            swap,
            disk_io,
            processes,
            connections,
            tcp_errors,
            pressures,
            interfaces,
            inodes,
            iowait,
            hot_zones,
        }
    }
}

/// Splits `__SEC__id`-prefixed output into named sections.
fn named(raw: &str) -> HashMap<&str, &str> {
    let mut map = HashMap::new();
    for block in raw.split("__SEC__").skip(1) {
        if let Some((id, body)) = block.split_once('\n') {
            map.insert(id.trim(), body);
        }
    }
    map
}

fn section<'a>(sections: &HashMap<&str, &'a str>, id: &str) -> &'a str {
    sections.get(id).copied().unwrap_or("")
}

/// Positional split used by the one-shot GPU-process query.
fn separated(raw: &str) -> Vec<&str> {
    raw.split("__PSEP__").collect()
}

fn parse_cpu(section: &str) -> Vec<CpuTimes> {
    section
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let label = parts.next()?;
            if !label.starts_with("cpu") {
                return None;
            }
            let values: Vec<u64> = parts.filter_map(|value| value.parse().ok()).collect();
            if values.len() < 7 {
                return None;
            }
            let total: u64 = values[0..7].iter().sum();
            let idle = values[3] + values[4];
            Some(CpuTimes {
                total,
                busy: total.saturating_sub(idle),
            })
        })
        .collect()
}

/// Aggregate iowait ticks and total ticks, for a per-interval percentage.
fn parse_iowait(section: &str) -> Option<(u64, u64)> {
    let line = section.lines().find(|line| line.starts_with("cpu "))?;
    let values: Vec<u64> = line
        .split_whitespace()
        .skip(1)
        .filter_map(|value| value.parse().ok())
        .collect();
    if values.len() < 5 {
        return None;
    }
    let total: u64 = values[0..7.min(values.len())].iter().sum();
    Some((values[4], total))
}

fn meminfo_kb(section: &str, key: &str) -> u64 {
    section
        .lines()
        .find_map(|line| {
            let rest = line.strip_prefix(key)?;
            rest.split_whitespace().next()?.parse::<u64>().ok()
        })
        .unwrap_or(0)
}

fn parse_memory(section: &str) -> (u64, u64, f32) {
    let total = meminfo_kb(section, "MemTotal:") * 1024;
    let available = meminfo_kb(section, "MemAvailable:") * 1024;
    let used = total.saturating_sub(available);
    let percent = if total > 0 {
        used as f32 / total as f32 * 100.0
    } else {
        0.0
    };
    (used, total, percent)
}

fn parse_mem_detail(section: &str) -> Option<MemoryDetail> {
    let total = meminfo_kb(section, "MemTotal:") * 1024;
    if total == 0 {
        return None;
    }
    let available = meminfo_kb(section, "MemAvailable:") * 1024;
    let cached = (meminfo_kb(section, "Cached:") + meminfo_kb(section, "SReclaimable:")) * 1024;
    let buffers = meminfo_kb(section, "Buffers:") * 1024;
    Some(MemoryDetail {
        used: total.saturating_sub(available),
        cached,
        buffers,
        available,
        total,
    })
}

fn parse_swap(section: &str) -> Option<SwapInfo> {
    if !section.contains("SwapTotal:") {
        return None;
    }
    let total = meminfo_kb(section, "SwapTotal:") * 1024;
    let free = meminfo_kb(section, "SwapFree:") * 1024;
    Some(SwapInfo {
        used: total.saturating_sub(free),
        total,
    })
}

fn interface_counters(section: &str) -> impl Iterator<Item = (String, u64, u64)> + '_ {
    section
        .lines()
        .filter_map(|line| {
            let (name, rest) = line.split_once(':')?;
            let name = name.trim();
            if name.is_empty() || name == "lo" {
                return None;
            }
            let mut fields = rest.split_whitespace();
            let rx = fields.next()?.parse().ok()?;
            let tx = fields.nth(7)?.parse().ok()?;
            Some((name.to_string(), rx, tx))
        })
}

fn parse_load(section: &str) -> [f32; 3] {
    let values: Vec<f32> = section
        .split_whitespace()
        .take(3)
        .filter_map(|value| value.parse().ok())
        .collect();
    [
        values.first().copied().unwrap_or(0.0),
        values.get(1).copied().unwrap_or(0.0),
        values.get(2).copied().unwrap_or(0.0),
    ]
}

fn parse_disks(section: &str) -> Vec<DiskInfo> {
    section
        .lines()
        .skip(1)
        .filter_map(|line| {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() < 6 {
                return None;
            }
            let total = parts[1].parse::<u64>().ok()? * 1024;
            let used = parts[2].parse::<u64>().ok()? * 1024;
            let percent = parts[4].trim_end_matches('%').parse::<f32>().unwrap_or(0.0);
            Some(DiskInfo {
                mount: parts[5].to_string(),
                used,
                total,
                percent,
            })
        })
        .collect()
}

/// `df -Pi`: total, used, free, percent, mount.
fn parse_inodes(section: &str) -> Vec<InodeInfo> {
    section
        .lines()
        .skip(1)
        .filter_map(|line| {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() < 6 {
                return None;
            }
            Some(InodeInfo {
                mount: parts[5].to_string(),
                used: parts[2].parse().ok()?,
                total: parts[1].parse().ok()?,
                percent: parts[4].trim_end_matches('%').parse().unwrap_or(0.0),
            })
        })
        .collect()
}

fn parse_temp(section: &str) -> Option<f32> {
    section
        .lines()
        .filter_map(|line| {
            let value = line.rsplit('\t').next()?.trim();
            value.parse::<f32>().ok()
        })
        .map(|milli| milli / 1000.0)
        .filter(|value| *value > 0.0 && *value < 150.0)
        .reduce(f32::max)
}

fn parse_hot_zones(section: &str) -> Vec<ThermalZone> {
    let mut zones: Vec<ThermalZone> = section
        .lines()
        .filter_map(|line| {
            let (name, temp) = line.rsplit_once('\t')?;
            let temp = temp.trim().parse::<f32>().ok()? / 1000.0;
            if !(temp > 0.0 && temp < 150.0) {
                return None;
            }
            let name = name.trim();
            Some(ThermalZone {
                name: if name.is_empty() {
                    "thermal".to_string()
                } else {
                    name.to_string()
                },
                temp,
            })
        })
        .collect();
    zones.sort_by(|a, b| b.temp.total_cmp(&a.temp));
    zones
}

/// `power fan enc dec` and `mem_temp` keyed by GPU index.
fn gpu_extras(power_section: &str, mem_section: &str) -> HashMap<u32, GpuExtra> {
    let mut map: HashMap<u32, GpuExtra> = HashMap::new();
    for line in power_section.lines() {
        let parts: Vec<&str> = line.split(',').map(str::trim).collect();
        if parts.len() < 5 {
            continue;
        }
        let Ok(index) = parts[0].parse::<u32>() else {
            continue;
        };
        map.insert(
            index,
            GpuExtra {
                power: parts[1].parse().ok(),
                fan: parts[2].parse().ok(),
                enc: parts[3].parse().ok(),
                dec: parts[4].parse().ok(),
                mem_temp: None,
            },
        );
    }
    for line in mem_section.lines() {
        let parts: Vec<&str> = line.split(',').map(str::trim).collect();
        if parts.len() < 2 {
            continue;
        }
        let Ok(index) = parts[0].parse::<u32>() else {
            continue;
        };
        if let Ok(temp) = parts[1].parse::<f32>() {
            map.entry(index).or_default().mem_temp = Some(temp);
        }
    }
    map
}

#[derive(Default, Clone, Copy)]
struct GpuExtra {
    power: Option<f32>,
    fan: Option<f32>,
    enc: Option<f32>,
    dec: Option<f32>,
    mem_temp: Option<f32>,
}

fn parse_npus(section: &str) -> Vec<NpuInfo> {
    // npu-smi prints a pair of rows per chip. Some models report DDR only,
    // others also report HBM. Prefer HBM when it has a usable capacity.
    let number = |s: &str| {
        s.parse::<f32>().ok().filter(|v| v.is_finite() && *v >= 0.0)
    };
    let mut devices = Vec::new();
    let mut card = None;
    let mut hbm_column = None;
    for line in section.lines().take(512) {
        if line.contains("AICore") {
            hbm_column = line.contains("HBM").then_some(if line.contains("Memory-Usage") { 2 } else { 1 });
        }
        if line.contains("Process") {
            break;
        }
        if line.len() > 1024 {
            card = None;
            continue;
        }
        let Some(row) = line.trim().strip_prefix('|') else {
            continue;
        };
        let mut fields = row.split('|').map(str::trim);
        let (Some(identity), Some(status), Some(stats)) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        let Some((first, second)) = identity.split_once(char::is_whitespace) else {
            continue;
        };
        let Ok(index) = first.parse::<u32>() else {
            continue;
        };
        if !status.contains(':') && status != "NA" && status != "N/A" {
            let mut values = stats.split_whitespace();
            let power = values.next().and_then(number);
            let temp = values.next().and_then(number);
            card = Some((index, second.trim(), status, power, temp));
            continue;
        }
        let Some((npu, name, health, power, temp)) = card.take() else {
            continue;
        };
        let (core, usage) = stats.split_once(char::is_whitespace).unwrap_or((stats, ""));
        let util = number(core).filter(|v| *v <= 100.0);
        let mut memory = (None, None);
        // Accept both "123 / 456" and "123/456".
        let mut parts = usage.split('/');
        let mut left = parts.next().unwrap_or_default();
        let mut hbm = false;
        for (column, right) in parts.enumerate() {
            let used = left.split_whitespace().next_back().and_then(number);
            let total = right.split_whitespace().next().and_then(number);
            if let (Some(used), Some(total)) = (used, total) {
                if total > 0.0 && used <= total {
                    memory = (Some(used), Some(total));
                    hbm = hbm_column == Some(column + 1);
                }
            }
            left = right;
        }
        devices.push(NpuInfo {
            hbm,
            id: format!("{npu}.{index}"),
            name: name.to_owned(),
            health: health.to_owned(),
            util,
            memory_used: memory.0,
            memory_total: memory.1,
            temp,
            power,
        });
    }
    devices
}

fn parse_gpus(section: &str, extras: &HashMap<u32, GpuExtra>) -> Vec<GpuInfo> {
    section
        .lines()
        .filter_map(|line| {
            let parts: Vec<&str> = line.split(',').map(str::trim).collect();
            if parts.len() < 6 {
                return None;
            }
            let index: u32 = parts[0].parse().ok()?;
            let extra = extras.get(&index).copied().unwrap_or_default();
            Some(GpuInfo {
                index,
                name: parts[1].to_string(),
                util: parts[2].parse().unwrap_or(0.0),
                vram_used: parts[3].parse::<f32>().ok().filter(|n| n.is_finite() && *n >= 0.0).map(|n| n / 1024.0),
                vram_total: parts[4].parse::<f32>().unwrap_or(0.0) / 1024.0,
                temp: parts[5].parse().unwrap_or(0.0),
                power: extra.power,
                fan: extra.fan,
                mem_temp: extra.mem_temp,
                enc: extra.enc,
                dec: extra.dec,
            })
        })
        .collect()
}

fn parse_processes(section: &str) -> Vec<ProcessInfo> {
    section
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let pid = parts.next()?.parse::<u32>().ok()?;
            let user = parts.next()?.to_string();
            let cpu = parts.next()?.parse::<f32>().unwrap_or(0.0);
            let mem = parts.next()?.parse::<f32>().unwrap_or(0.0);
            let command: String = parts.collect::<Vec<_>>().join(" ");
            if command.is_empty() {
                return None;
            }
            Some(ProcessInfo {
                pid,
                user,
                cpu,
                mem,
                command: truncate(&command, 120),
            })
        })
        .collect()
}

/// Only the four counters cross the SSH connection, regardless of socket count.
fn parse_connections(section: &str) -> Option<Connections> {
    let mut counts = section.split_whitespace();
    Some(Connections {
        established: counts.next()?.parse().ok()?,
        time_wait: counts.next()?.parse().ok()?,
        listen: counts.next()?.parse().ok()?,
        total: counts.next()?.parse().ok()?,
    })
}

/// `/proc/net/snmp`: the `Tcp:` header and value rows share a field order.
fn parse_tcp_errors(section: &str) -> Option<TcpErrors> {
    let mut header: Option<Vec<&str>> = None;
    for line in section.lines() {
        let Some(rest) = line.strip_prefix("Tcp:") else {
            continue;
        };
        let fields: Vec<&str> = rest.split_whitespace().collect();
        match header.take() {
            None => header = Some(fields),
            Some(names) => {
                let value = |name: &str| -> u64 {
                    names
                        .iter()
                        .position(|field| *field == name)
                        .and_then(|index| fields.get(index))
                        .and_then(|value| value.parse().ok())
                        .unwrap_or(0)
                };
                return Some(TcpErrors {
                    retrans: value("RetransSegs"),
                    in_errs: value("InErrs"),
                    out_rsts: value("OutRsts"),
                });
            }
        }
    }
    None
}

/// PSI lines look like `cpu some avg10=0.00 avg60=0.00 avg300=0.00 total=12`.
fn parse_pressures(section: &str) -> Option<Pressures> {
    let mut values: HashMap<(&str, &str), f32> = HashMap::new();
    for line in section.lines() {
        let mut parts = line.split_whitespace();
        let Some(resource) = parts.next() else {
            continue;
        };
        let Some(kind) = parts.next() else {
            continue;
        };
        if !matches!(resource, "cpu" | "memory" | "io") || !matches!(kind, "some" | "full") {
            continue;
        }
        let score = parts.take(3).find_map(|token| {
            token
                .strip_prefix("avg10=")
                .and_then(|value| value.parse::<f32>().ok())
        });
        if let Some(score) = score {
            values.insert((resource, kind), score);
        }
    }
    if values.is_empty() {
        return None;
    }
    let entry = |resource: &str| PressureInfo {
        some: values.get(&(resource, "some")).copied().unwrap_or(0.0),
        full: values.get(&(resource, "full")).copied(),
    };
    Some(Pressures {
        cpu: entry("cpu"),
        memory: entry("memory"),
        io: entry("io"),
    })
}

/// Whole disks only: partitions and pseudo devices would double-count bytes.
fn disk_counters(section: &str) -> Vec<(String, u64, u64, u64)> {
    let mut list: Vec<(String, u64, u64, u64)> = section
        .lines()
        .filter_map(|line| {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() < 13 {
                return None;
            }
            let name = parts[2];
            if !is_whole_disk(name) {
                return None;
            }
            Some((
                name.to_string(),
                parts[5].parse().ok()?,
                parts[9].parse().ok()?,
                parts[12].parse().ok()?,
            ))
        })
        .collect();
    list.sort_by(|a, b| a.0.cmp(&b.0));
    list
}

fn is_whole_disk(name: &str) -> bool {
    if name.starts_with("loop") || name.starts_with("ram") || name.starts_with("zram") {
        return false;
    }
    if name.starts_with("nvme") {
        // nvme0n1 is a disk, nvme0n1p1 is a partition.
        return !name
            .rsplit_once('p')
            .is_some_and(|(_, tail)| !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit()));
    }
    if name.starts_with("mmcblk") {
        return !name.contains('p');
    }
    // sdX/vdX/xvdX are disks, sdX1 is a partition.
    name.chars()
        .last()
        .is_some_and(|last| last.is_ascii_alphabetic())
}

fn truncate(value: &str, limit: usize) -> String {
    if value.chars().count() <= limit {
        return value.to_string();
    }
    let mut text: String = value.chars().take(limit).collect();
    text.push('…');
    text
}

fn parse_gpu_processes(raw: &str) -> Vec<GpuProcess> {
    let sections = separated(raw);
    let gpus: Vec<(String, u32, String)> = sections
        .first()
        .copied()
        .unwrap_or("")
        .lines()
        .filter_map(|line| {
            let parts: Vec<&str> = line.split(',').map(str::trim).collect();
            if parts.len() < 3 {
                return None;
            }
            Some((
                parts[0].to_string(),
                parts[1].parse().ok()?,
                parts[2].to_string(),
            ))
        })
        .collect();

    let mut processes: Vec<GpuProcess> = sections
        .get(1)
        .copied()
        .unwrap_or("")
        .lines()
        .filter_map(|line| {
            let parts: Vec<&str> = line.splitn(4, '\t').collect();
            if parts.len() < 4 {
                return None;
            }
            let uuid = parts[0].trim();
            let pid = parts[1].trim().parse::<u32>().ok()?;
            let used_memory = parts[2].trim().parse::<f32>().ok().filter(|n| n.is_finite() && *n >= 0.0);
            let info = parts[3].trim();
            let gpu = gpus.iter().find(|(gpu_uuid, _, _)| gpu_uuid == uuid)?;

            let mut tokens = info.split_whitespace();
            let user = tokens.next().unwrap_or("未知").to_string();
            let command = {
                let joined = tokens.collect::<Vec<_>>().join(" ");
                if joined.is_empty() {
                    "未知".to_string()
                } else {
                    truncate(&joined, 600)
                }
            };

            Some(GpuProcess {
                gpu_index: gpu.1,
                gpu_name: gpu.2.clone(),
                pid,
                user,
                command,
                used_memory,
            })
        })
        .collect();

    processes.sort_by(|a, b| {
        b.used_memory.unwrap_or(-1.0).total_cmp(&a.used_memory.unwrap_or(-1.0))
            .then(a.gpu_index.cmp(&b.gpu_index))
    });
    processes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gpu_processes_match_driver_ids_and_sort_unknown_memory_last() {
        let rows = parse_gpu_processes(
            "GPU-a, 2, A100\nGPU-b, 7, H100\n__PSEP__\nGPU-a\t44\tN/A\tuser python\nGPU-b\t45\t4096\tbob train\n",
        );
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].gpu_index, 7);
        assert_eq!(rows[0].used_memory, Some(4096.0));
        assert_eq!(rows[1].used_memory, None);
    }

    #[test]
    fn ascend_processes_preserve_chip_ids_and_missing_memory() {
        let header = "| NPU Chip | Process id | Process name | Process memory(MB) |";
        let rows = parse_npu_processes(&format!(
            "{header}\n| 7 1 | 32 | worker A | NA |\n| 0 0 | 32 | python | 10240 |"
        )).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].memory_mb, Some(10240));
        assert_eq!(rows[1].chip_id, "7.1");
        assert_eq!(rows[1].name, "worker A");
        assert_eq!(rows[1].memory_mb, None);
        assert!(parse_npu_processes(&format!("{header}\n| No running processes found |")).unwrap().is_empty());
        assert!(parse_npu_processes("permission denied").is_err());
        assert!(parse_npu_processes(&format!("{header}\n| bad format |")).is_err());
    }

    #[test]
    fn ascend_is_independent_of_nvidia_and_handles_driver_variants() {
        let script = collect_script(&Plan { metrics: vec!["npu".into()] });
        assert!(script.contains("npu-smi info"));
        assert!(!script.contains("nvidia-smi"));
        assert!(!collect_script(&Plan { metrics: vec!["gpu".into()] }).contains("npu-smi"));
        let devices = parse_npus(r#"
| NPU Name | Health | Power(W) Temp(C) Hugepages-Usage(page) |
| Chip Device | Bus-Id | AICore(%) Memory-Usage(MB) HBM-Usage(MB) |
| 0 910B1 | OK | 89.3 49 0 / 0 |
| 0 0 | 0000:20:00.0 | 57 1373 / 63085 40000 / 65536 |
| 1 310P | Warning | NA 57 0 / 0 |
| 0 1 | 0000:01:00.0 | NA 1358/44280 |
| NPU Chip | Process id | Process name |
| 2 0 | 100 | test |
"#);
        assert_eq!(devices.len(), 2);
        assert_eq!(devices[0].id, "0.0");
        assert_eq!(devices[0].name, "910B1");
        assert_eq!(devices[0].util, Some(57.0));
        assert_eq!(devices[0].memory_used, Some(40000.0));
        assert!(devices[0].hbm);
        assert!(!devices[1].hbm);
        assert_eq!(devices[0].memory_total, Some(65536.0));
        assert_eq!(devices[1].power, None);
        assert_eq!(devices[1].util, None);
        assert_eq!(devices[1].temp, Some(57.0));
        assert_eq!(devices[1].memory_used, Some(1358.0));
        assert!(parse_npus("driver unavailable").is_empty());
    }

    fn plan(ids: &[&str]) -> Plan {
        Plan {
            metrics: ids.iter().map(|id| id.to_string()).collect(),
        }
    }

    #[test]
    fn disabled_metrics_never_reach_the_script() {
        let script = collect_script(&plan(&["cpu"]));
        assert!(script.contains("__SEC__stat"));
        assert!(script.contains("__SEC__thermal"));
        assert!(!script.contains("meminfo"));
        assert!(!script.contains("nvidia-smi"));
        assert!(!script.contains("nvidia-smi --query-gpu=index,name"));
        assert!(!script.contains("/proc/pressure"));
        assert!(!script.contains("/proc/diskstats"));
    }

    #[test]
    fn shared_sources_are_emitted_once() {
        let script = collect_script(&plan(&["cpu", "iowait", "memory", "memDetail", "swap"]));
        assert_eq!(script.matches("__SEC__stat").count(), 1);
        assert_eq!(script.matches("__SEC__meminfo").count(), 1);
    }

    #[test]
    fn sections_are_found_by_name_not_position() {
        let raw = "set +e\n__SEC__meminfo\nMemTotal: 100 kB\n__SEC__stat\ncpu 1 2 3\n";
        let map = named(raw);
        assert_eq!(section(&map, "meminfo"), "MemTotal: 100 kB\n");
        assert_eq!(section(&map, "stat"), "cpu 1 2 3\n");
        assert_eq!(section(&map, "missing"), "");
    }

    #[test]
    fn memory_detail_keeps_cache_out_of_used() {
        let meminfo = "MemTotal: 1000 kB\nMemAvailable: 400 kB\nCached: 200 kB\nSReclaimable: 50 kB\nBuffers: 25 kB\n";
        let detail = parse_mem_detail(meminfo).unwrap();
        assert_eq!(detail.total, 1000 * 1024);
        assert_eq!(detail.used, 600 * 1024);
        assert_eq!(detail.cached, 250 * 1024);
        assert_eq!(detail.buffers, 25 * 1024);
        assert!(parse_mem_detail("").is_none());
    }

    #[test]
    fn swap_reports_used_and_total() {
        let swap = parse_swap("SwapTotal: 2048 kB\nSwapFree: 1024 kB\n").unwrap();
        assert_eq!(swap.total, 2048 * 1024);
        assert_eq!(swap.used, 1024 * 1024);
        assert!(parse_swap("MemTotal: 1 kB\n").is_none());
    }

    #[test]
    fn interface_counters_skip_loopback_and_merge_traffic() {
        let netdev = "Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n    lo: 500 1 0 0 0 0 0 0 500 1 0 0 0 0 0 0\n  eth0: 9000 2 0 0 0 0 0 0 4500 2 0 0 0 0 0 0\n";
        let list: Vec<_> = interface_counters(netdev).collect();
        assert_eq!(list, vec![("eth0".into(), 9000, 4500)]);
    }

    #[test]
    fn network_rates_survive_interfaces_appearing_and_disappearing() {
        let plan = plan(&["net", "interfaces"]);
        let mut cursor = Cursor::default();
        let first = "__SEC__netdev\neth0: 100 0 0 0 0 0 0 0 200\nold0: 900000 0 0 0 0 0 0 0 800000";
        cursor.prime(first, &plan);
        let next = cursor.last.unwrap() + Duration::from_secs(1);
        let second = "__SEC__netdev\neth0: 1124 0 0 0 0 0 0 0 2248\nnew0: 8000000 0 0 0 0 0 0 0 9000000";
        let snapshot = cursor.build(second, next, &plan);
        assert_eq!((snapshot.net_down, snapshot.net_up), (1.0, 2.0));
        assert_eq!(snapshot.interfaces[1].name, "new0");
        assert_eq!(snapshot.interfaces[1].down_kbps, 0.0);
    }

    #[test]
    fn whole_disk_filter_skips_partitions_and_pseudo_devices() {
        assert!(is_whole_disk("sda"));
        assert!(is_whole_disk("nvme0n1"));
        assert!(is_whole_disk("vda"));
        assert!(!is_whole_disk("sda1"));
        assert!(!is_whole_disk("nvme0n1p2"));
        assert!(!is_whole_disk("loop0"));
        assert!(!is_whole_disk("zram0"));
    }

    #[test]
    fn disk_stats_read_sectors_and_busy_time() {
        let stats = "   8       0 sda 100 0 2048 20 50 0 4096 30 0 40 50\n   8       1 sda1 100 0 2048 20 50 0 4096 30 0 40 50\n";
        let list = disk_counters(stats);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0], ("sda".to_string(), 2048, 4096, 40));
    }

    #[test]
    fn reads_remote_connection_totals() {
        assert!(parse_connections("").is_none());
        let counters = parse_connections("3 2 1 10\n").unwrap();
        assert_eq!(counters.listen, 1);
        assert_eq!(counters.established, 3);
        assert_eq!(counters.time_wait, 2);
        assert_eq!(counters.total, 10);
    }

    #[test]
    fn tcp_errors_use_the_header_row() {
        let snmp = "Tcp: RtoAlgorithm RtoMin RtoMax MaxConn ActiveOpens PassiveOpens AttemptFails EstabResets CurrEstab InSegs OutSegs RetransSegs InErrs OutRsts InCsumErrors\nTcp: 1 200 120000 -1 10 20 1 2 3 100 200 7 8 9 0\n";
        let errors = parse_tcp_errors(snmp).unwrap();
        assert_eq!(errors.retrans, 7);
        assert_eq!(errors.in_errs, 8);
        assert_eq!(errors.out_rsts, 9);
    }

    #[test]
    fn pressures_read_the_ten_second_average() {
        let psi = "cpu some avg10=1.50 avg60=0.40 avg300=0.10 total=123\nmemory some avg10=2.00 avg60=1.00 avg300=0.50 total=1\nmemory full avg10=0.50 avg60=0.20 avg300=0.10 total=1\nio some avg10=3.00 avg60=2.00 avg300=1.00 total=1\n";
        let pressures = parse_pressures(psi).unwrap();
        assert_eq!(pressures.cpu.some, 1.5);
        assert_eq!(pressures.cpu.full, None);
        assert_eq!(pressures.memory.some, 2.0);
        assert_eq!(pressures.memory.full, Some(0.5));
        assert_eq!(pressures.io.some, 3.0);
    }

    #[test]
    fn hot_zones_carry_their_names() {
        let zones = "x86_pkg_temp\t45000\nacpitz\t38000\n";
        let list = parse_hot_zones(zones);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].name, "x86_pkg_temp");
        assert_eq!(list[0].temp, 45.0);
    }

    #[test]
    fn iowait_is_a_delta_not_a_total() {
        let first = parse_iowait("cpu  100 0 100 700 100 0 0 0 0 0\n").unwrap();
        let second = parse_iowait("cpu  140 0 140 860 120 0 0 0 0 0\n").unwrap();
        assert_eq!(first, (100, 1000));
        assert_eq!(second, (120, 1260));
    }

    #[test]
    fn processes_keep_the_command_tail() {
        let ps = "  1200 root      12.5  1.2 /usr/bin/python3 worker.py --queue\n";
        let list = parse_processes(ps);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].pid, 1200);
        assert_eq!(list[0].user, "root");
        assert_eq!(list[0].cpu, 12.5);
        assert_eq!(list[0].command, "/usr/bin/python3 worker.py --queue");
    }

    #[test]
    fn gpu_extras_merge_by_index() {
        let extras = gpu_extras("0, 120.5, 45, 10, 5\n1, [N/A], [N/A], 0, 0\n", "0, 68\n");
        assert_eq!(extras[&0].power, Some(120.5));
        assert_eq!(extras[&0].mem_temp, Some(68.0));
        assert_eq!(extras[&1].power, None);
    }
}
