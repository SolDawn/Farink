import { tr } from "./i18n.ts";
import { peak, publishSummary, useOverviewOpen } from "./monitorSummary";
import { systemNotify } from "./systemNotifications";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { hasNativeHost, Channel, invoke } from "./platform";
import type {
  MonitorConnections,
  MonitorDisk,
  MonitorDiskIo,
  MonitorInterface,
  MonitorInode,
  MonitorMemoryDetail,
  MonitorNpu,
  MonitorPressures,
  MonitorProcess,
  MonitorSnapshot,
  MonitorSwap,
  MonitorTcpErrors,
  MonitorThermalZone,
} from "./types";
import { ALERTS, activeMonitorMetrics, type AlertId, type MonitorSettings } from "./settings";

type DiskStat = MonitorDisk;
type BackendSnapshot = MonitorSnapshot;
let monitorGeneration = Date.now() * 1024;
function nextMonitorGeneration() {
  monitorGeneration = Math.max(monitorGeneration + 1, Date.now() * 1024);
  return monitorGeneration;
}

interface GpuStat {
  name: string;
  util: number;
  vramUsed: number;
  vramTotal: number;
  temp: number;
  power?: number;
  fan?: number;
  memTemp?: number;
  enc?: number;
  dec?: number;
}

interface MonitorState {
  cpu: number;
  cpuTemp: number | null;
  memory: number;
  memoryUsed: number;
  memoryTotal: number;
  netUp: number;
  netDown: number;
  load: [number, number, number];
  cores: number[];
  gpus: GpuStat[];
  npus: MonitorNpu[];
  npuHistory: Record<string, number[]>;
  disks: DiskStat[];
  memoryDetail: MonitorMemoryDetail | null;
  swap: MonitorSwap | null;
  diskIo: MonitorDiskIo[];
  processes: MonitorProcess[];
  connections: MonitorConnections | null;
  tcpErrors: MonitorTcpErrors | null;
  pressures: MonitorPressures | null;
  interfaces: MonitorInterface[];
  inodes: MonitorInode[];
  iowait: number | null;
  hotZones: MonitorThermalZone[];
  gpuHistory: number[][];
  sampleTimes: number[];
  cpuHistory: number[];
  memoryHistory: number[];
  netDownHistory: number[];
  netUpHistory: number[];
}

const HISTORY = 300;

/** 连续三个采样越线才提醒；提醒后五分钟内不重复。 */
const ALERT_STREAK = 3;
const ALERT_COOLDOWN_MS = 5 * 60_000;

function initialMonitor(): MonitorState {
  return {
    cpu: 0,
    cpuTemp: null,
    memory: 0,
    memoryUsed: 0,
    memoryTotal: 0,
    netUp: 0,
    netDown: 0,
    load: [0, 0, 0],
    cores: [],
    gpus: [],
    npus: [],
    npuHistory: {},
    disks: [],
    memoryDetail: null,
    swap: null,
    diskIo: [],
    processes: [],
    connections: null,
    tcpErrors: null,
    pressures: null,
    interfaces: [],
    inodes: [],
    iowait: null,
    hotZones: [],
    gpuHistory: [],
    sampleTimes: [],
    cpuHistory: [],
    memoryHistory: [],
    netDownHistory: [],
    netUpHistory: [],
  };
}

function pushHistory(values: number[], value: number) {
  return [...values, value].slice(-HISTORY);
}

function mergeSnapshot(prev: MonitorState, snapshot: BackendSnapshot, receivedAt: number): MonitorState {
  const gpus = snapshot.gpus.map((gpu, index) => ({
    name: gpu.name || `GPU ${index}`,
    util: gpu.util,
    vramUsed: gpu.vramUsed,
    vramTotal: gpu.vramTotal || 1,
    temp: gpu.temp,
    power: gpu.power,
    fan: gpu.fan,
    memTemp: gpu.memTemp,
    enc: gpu.enc,
    dec: gpu.dec,
  }));

  const gpuHistory = gpus.map((gpu, index) =>
    pushHistory(prev.gpuHistory[index] ?? [], gpu.util)
  );

  return {
    ...prev,
    cpu: snapshot.cpu,
    cpuTemp: snapshot.cpuTemp,
    cores: snapshot.cores,
    memory: snapshot.memory,
    memoryUsed: snapshot.memoryUsed,
    memoryTotal: snapshot.memoryTotal,
    netUp: snapshot.netUp,
    netDown: snapshot.netDown,
    load: snapshot.load,
    gpus,
    npus: snapshot.npus ?? [],
    npuHistory: Object.fromEntries((snapshot.npus ?? []).map((npu) => [
      npu.id, npu.util === null ? [] : pushHistory(prev.npuHistory[npu.id] ?? [], npu.util),
    ])),
    disks: snapshot.disks,
    memoryDetail: snapshot.memoryDetail ?? null,
    swap: snapshot.swap ?? null,
    diskIo: snapshot.diskIo,
    processes: snapshot.processes,
    connections: snapshot.connections ?? null,
    tcpErrors: snapshot.tcpErrors ?? null,
    pressures: snapshot.pressures ?? null,
    interfaces: snapshot.interfaces,
    inodes: snapshot.inodes,
    iowait: snapshot.iowait ?? null,
    hotZones: snapshot.hotZones,
    gpuHistory,
    sampleTimes: pushHistory(prev.sampleTimes, receivedAt),
    cpuHistory: pushHistory(prev.cpuHistory, snapshot.cpu),
    memoryHistory: pushHistory(prev.memoryHistory, snapshot.memory),
    netDownHistory: pushHistory(prev.netDownHistory, snapshot.netDown),
    netUpHistory: pushHistory(prev.netUpHistory, snapshot.netUp),
  };
}

export function useWorkspaceMonitor(sessionId: string | null, monitorSettings: MonitorSettings,
  foregroundMonitor: boolean, name: string, onAlert: (title: string, body: string) => void) {
  const [monitor, setMonitor] = useState<MonitorState>(initialMonitor);
  const [hasSnapshot, setHasSnapshot] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const retryCount = useRef(0);
  const retryMonitor = () => {
    retryCount.current = 0;
    setRetryTick((n) => n + 1);
  };
  const [monitorStale, setMonitorStale] = useState(false);
  const alertStateRef = useRef<Record<string, { streak: number; last: number }>>({});

  // Disabled rules and threshold changes start a new run of samples.
  const previousRules = useRef(monitorSettings.alerts);
  useLayoutEffect(() => {
    for (const { id } of ALERTS) {
      const next = monitorSettings.alerts[id];
      const prev = previousRules.current[id];
      if (!next?.enabled || prev?.value !== next.value || !prev?.enabled) delete alertStateRef.current[id];
    }
    previousRules.current = monitorSettings.alerts;
  }, [monitorSettings.alerts]);

  // Thresholds read the raw sample: no merged state, so this stays a plain
  // side effect of receiving a snapshot.
  const checkAlerts = (snapshot: BackendSnapshot) => {
    const now = Date.now();
    const readings: Record<AlertId, number | null> = {
      cpu: snapshot.cpu,
      memory: snapshot.memory,
      disk: peak(snapshot.disks, (disk) => disk.percent),
      gpu: peak(snapshot.gpus, (gpu) => gpu.util),
      temp: snapshot.cpuTemp,
      npu: peak(snapshot.npus ?? [], (chip) => chip.util),
    };

    for (const alert of ALERTS) {
      const rule = monitorSettings.alerts[alert.id];
      const value = readings[alert.id];
      if (!rule?.enabled || value == null || !Number.isFinite(value)) {
        const prior = alertStateRef.current[alert.id];
        if (prior) prior.streak = 0;
        continue;
      }

      const state = alertStateRef.current[alert.id] ?? { streak: 0, last: 0 };
      state.streak = value >= rule.value ? state.streak + 1 : 0;
      if (state.streak >= ALERT_STREAK && now - state.last > ALERT_COOLDOWN_MS) {
        state.last = now;
        state.streak = 0;
        const text = tr("{0} {1}{2}，超过阈值 {3}{4}", alert.label, value.toFixed(0), alert.unit, rule.value, alert.unit);
        onAlert(name, text);
        systemNotify("monitor");
      }
      alertStateRef.current[alert.id] = state;
    }
  };

  const applySnapshot = (snapshot: BackendSnapshot) => {
    setHasSnapshot(true);
    const receivedAt = Date.now();
    setMonitor((prev) => mergeSnapshot(prev, snapshot, receivedAt));
    checkAlerts(snapshot);
  };

  const overviewOpen = useOverviewOpen();
  const enabledKey = activeMonitorMetrics(monitorSettings, foregroundMonitor, overviewOpen).join(",");
  const lastMonitorTransport = useRef<string | null>(null);
  const applySnapshotRef = useRef(applySnapshot);
  applySnapshotRef.current = applySnapshot;
  const checkAlertsRef = useRef(checkAlerts);
  checkAlertsRef.current = checkAlerts;

  useEffect(() => {
    if (lastMonitorTransport.current !== sessionId) {
      lastMonitorTransport.current = sessionId;
      retryCount.current = 0;
      setMonitor(initialMonitor());
      setHasSnapshot(false);
      setMonitorStale(false);
      alertStateRef.current = {};
    } else if (foregroundMonitor && enabledKey) {
      setMonitorStale((stale) => stale || hasSnapshot);
    }
    if (!hasNativeHost || !sessionId || !enabledKey) return;

    let active = true;
    const metrics = enabledKey.split(",");
    const channel = new Channel<BackendSnapshot | null>();
    let timer: number | undefined;
    const scheduleRetry = () => {
      if (!active || timer !== undefined) return;
      channel.onmessage(null);
      const delay = Math.min(30_000, 2_000 * 2 ** Math.min(retryCount.current++, 4));
      timer = window.setTimeout(() => setRetryTick((n) => n + 1), delay);
    };
    channel.onFailure = scheduleRetry;
    channel.onmessage = (sample) => {
      if (!active) return;
      publishSummary(sessionId, metrics, sample);
      if (foregroundMonitor) setMonitorStale(sample === null);
      if (sample) {
        window.clearTimeout(timer);
        timer = undefined;
        retryCount.current = 0;
        if (foregroundMonitor) applySnapshotRef.current(sample);
        else checkAlertsRef.current(sample);
      }
      else {
        for (const state of Object.values(alertStateRef.current)) state.streak = 0;
      }
    };
    void invoke("start_monitor", {
      sessionId, metrics, onSample: channel,
      intervalSeconds: monitorSettings.intervalSeconds,
      background: !foregroundMonitor, generation: nextMonitorGeneration(),
    }).catch(scheduleRetry);
    return () => {
      active = false;
      window.clearTimeout(timer);
      channel.onFailure = undefined;
      publishSummary(sessionId, metrics, null);
      channel.onmessage = () => undefined;
      void invoke("stop_monitor", { sessionId, generation: nextMonitorGeneration() }).catch(() => undefined);
    };
  }, [sessionId, enabledKey, foregroundMonitor, monitorSettings.intervalSeconds, retryTick]);

  return { monitor, hasSnapshot, monitorStale, retryMonitor };
}
