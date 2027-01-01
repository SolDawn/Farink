//! Explicit, on-demand operations on the current SSH transport.
use russh::client;
use std::time::Duration;

fn quote(text: &str) -> Result<String, String> {
    if text.is_empty() || text.len() > 4096 || text.chars().any(char::is_control) {
        return Err("Invalid argument".into());
    }
    Ok(format!("'{}'", text.replace('\'', "'\\''")))
}

fn script(action: &str, target: &str, query: &str) -> Result<String, String> {
    let invalid = || "Invalid operation or target".to_owned();
    let command = match action {
        "overview" => r#"
printf 'OS\t'; sed -n 's/^PRETTY_NAME=//p' /etc/os-release | head -1 | tr -d '"'
printf 'Host\t'; uname -n
printf 'Kernel\t'; uname -r
printf 'Architecture\t'; uname -m
printf 'CPU\t'; awk -F ': ' '/model name|Hardware|Processor/{print $2;exit}' /proc/cpuinfo
printf 'Threads\t'; getconf _NPROCESSORS_ONLN
awk '/MemTotal:/{printf "RAM\t%.1f GB\n",$2/1048576}' /proc/meminfo
awk '{printf "Uptime\t%dd %dh %dm\n",$1/86400,$1/3600%24,$1/60%60}' /proc/uptime
df -Ph / | awk 'NR==2{print "Disk (/)\t"$3" / "$2" ("$5")"}'
if command -v nvidia-smi >/dev/null; then nvidia-smi --query-gpu=name --format=csv,noheader | sort | uniq -c | sed 's/^/GPU\t/'; fi
if command -v npu-smi >/dev/null; then npu-smi info -l | head -10 | sed 's/^/NPU\t/'; fi
true"#.to_string(),
        "ai" => r#"
for tool in python3 pip3 conda docker; do
  if command -v "$tool" >/dev/null; then printf '%s\t' "$tool"; "$tool" --version 2>&1 | head -1; fi
done
if command -v nvcc >/dev/null; then nvcc --version | sed -n 's/.*release /CUDA\t/p'; fi
if command -v nvidia-smi >/dev/null; then nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -1 | sed 's/^/NVIDIA\t/'; fi
for f in /usr/local/Ascend/ascend-toolkit/latest/version.cfg /usr/local/Ascend/ascend-toolkit/latest/*-linux/ascend_toolkit_install.info /usr/local/Ascend/cann/latest/version.cfg; do
  if [ -r "$f" ]; then sed -n 's/^version=/CANN\t/p' "$f" | head -1; break; fi
done
if command -v python3 >/dev/null; then python3 -c 'import importlib.metadata as m
for p in ["torch","torch-npu","tensorflow","transformers","vllm","mindspore"]:
 try: print(p+"\t"+m.version(p))
 except m.PackageNotFoundError: pass' 2>/dev/null; fi
if command -v conda >/dev/null; then conda env list | awk '!/^#/ && $1 ~ /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/{print "Conda\t"$1}'; fi
true"#.to_string(),
        "packages" if !target.is_empty() && target.len() <= 128 &&
            !target.starts_with(['-', '.']) && target.bytes().all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c)) => {
            format!("conda list --name {target} --export")
        }
        "containers" => "docker ps -a --no-trunc --format '{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.State}}\\t{{.Status}}'".to_owned(),
        "start" | "stop" | "restart" | "containerLogs" => {
            if target.len() != 64 || !target.bytes().all(|c| c.is_ascii_hexdigit()) {
                return Err(invalid());
            }
            if action == "containerLogs" {
                format!("docker logs --tail 200 {target} 2>&1")
            } else {
                format!("docker {action} {target}")
            }
        }
        "processes" => r#"ps -eo pid=,user=,pcpu=,pmem=,comm= --sort=-pcpu | head -200 | while read -r pid user cpu mem name; do
  case "$pid" in ''|*[!0-9]*) continue;; esac
  IFS= read -r stat 2>/dev/null < "/proc/$pid/stat" || continue
  set -f
  set -- ${stat##*) }
  start=${20}
  [ -z "$start" ] || printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$pid" "$user" "$cpu" "$mem" "$name" "$start"
done"#.to_owned(),
        "terminate" => {
            let (pid, start) = target.split_once(':').ok_or_else(invalid)?;
            let pid = pid.parse::<u32>().map_err(|_| invalid())?;
            let start = start.parse::<u64>().map_err(|_| invalid())?;
            if pid <= 1 || start == 0 { return Err(invalid()); }
            format!(r#"[ "$(sed 's/^.*) //' /proc/{pid}/stat | awk '{{print $20}}')" = "{start}" ] && kill -TERM {pid}"#)
        }
        "journal" => "journalctl --no-pager -n 200 -o short-iso".to_owned(),
        "log" if target.starts_with('/') => {
            let file = quote(target)?;
            format!("[ -f {file} ] && tail -n 200 -- {file}")
        }
        "search" if target.starts_with('/') => {
            let root = quote(target)?;
            let text = quote(query)?;
            format!(r#"test -d {root} && test -r {root} && command -v grep >/dev/null && find {root} -xdev -type f -size -2097153c -exec grep -IlFZ -- {text} {{}} + 2>/dev/null | head -c 262144"#)
        }
        _ => return Err(invalid()),
    };
    Ok(format!(
        "(\n{command}\n) && printf '\\n__FARINK_OP_OK__\\n'"
    ))
}

pub async fn run<H: client::Handler>(
    handle: &client::Handle<H>,
    action: &str,
    target: &str,
    query: &str,
) -> Result<String, String> {
    let script = script(action, target, query)?;
    let output = crate::monitor::exec_script(handle, &script, Duration::from_secs(25)).await?;
    let result = output
        .trim_end()
        .strip_suffix("\n__FARINK_OP_OK__")
        .ok_or("Operation failed. Check permissions and installed tools.")?;
    Ok(result.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_targets() {
        assert!(script("restart", &"a".repeat(64), "").is_ok());
        assert!(script("stop", "id; echo", "").is_err());
        assert!(script("terminate", "1:2", "").is_err());
        assert!(script("terminate", "30:100", "").is_ok());
        assert!(script("log", "relative", "").is_err());
        assert!(script("search", "/home/a b", "it's")
            .unwrap()
            .contains("'it'\\''s'"));
        assert!(script("packages", "py310", "").is_ok());
        assert!(script("packages", "-c", "").is_err());
        assert!(script("packages", "py;id", "").is_err());
        assert!(script("other", "", "").is_err());
    }
}
