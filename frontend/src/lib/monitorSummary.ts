import { tr } from "./i18n.ts";
import { useEffect, useSyncExternalStore } from "react";
import type { MonitorSnapshot } from "./types";

// Reuse enabled metrics only. Opening the home page must not start extra
// samplers or rerender the whole workspace tree on every reading.
type OverviewSample = {
  time: number;
  cpu?: number;
  memory?: number;
  disk?: number;
  gpu?: number;
  npu?: number;
  down?: number;
  up?: number;
};

const summaries = new Map<string, OverviewSample>();
const listeners = new Map<string, Set<() => void>>();
const overviewListeners = new Set<() => void>();
let openCount = 0;

export function useOverviewOpen() {
  return useSyncExternalStore((notify) => {
    overviewListeners.add(notify);
    return () => { overviewListeners.delete(notify); };
  }, () => openCount > 0);
}

// Only the open overview can request additional visible metrics. Existing
// per-workspace samplers still own channels, retries and the 15s background rate.
export function useOverviewSubscription() {
  useEffect(() => {
    openCount++;
    overviewListeners.forEach((notify) => notify());
    return () => {
      openCount--;
      overviewListeners.forEach((notify) => notify());
    };
  }, []);
}

export function peak<T>(readings: T[], value: (item: T) => number | null): number | null {
  let highest: number | null = null;
  for (const item of readings) {
    const n = value(item);
    if (n !== null && Number.isFinite(n) && (highest === null || n > highest)) highest = n;
  }
  return highest;
}

export function publishSummary(id: string, metrics: string[], sample: MonitorSnapshot | null) {
  if (sample) {
    summaries.set(id, {
      time: Date.now(),
      cpu: metrics.includes("cpu") ? sample.cpu : undefined,
      memory: metrics.includes("memory") ? sample.memory : undefined,
      disk: metrics.includes("disk") ? peak(sample.disks, (d) => d.percent) ?? undefined : undefined,
      gpu: metrics.includes("gpu") ? peak(sample.gpus, (g) => g.util) ?? undefined : undefined,
      npu: metrics.includes("npu") ? peak(sample.npus ?? [], (n) => n.util) ?? undefined : undefined,
      down: metrics.includes("net") ? sample.netDown : undefined,
      up: metrics.includes("net") ? sample.netUp : undefined,
    });
  } else summaries.delete(id);
  listeners.get(id)?.forEach((notify) => notify());
}

function subscribe(id: string) {
  return (notify: () => void) => {
    const group = listeners.get(id) ?? new Set();
    group.add(notify);
    listeners.set(id, group);
    return () => {
      group.delete(notify);
      if (!group.size) listeners.delete(id);
    };
  };
}

export function useMonitorOverview(id: string) {
  return useSyncExternalStore(subscribe(id), () => summaries.get(id));
}

export function useMonitorSummary(id: string) {
  return useSyncExternalStore(subscribe(id), () => {
    const sample = summaries.get(id);
    const parts: string[] = [];
    if (sample?.cpu != null && Number.isFinite(sample.cpu)) parts.push("CPU " + Math.round(sample.cpu) + "%");
    if (sample?.memory != null && Number.isFinite(sample.memory)) parts.push(tr("内存 ") + Math.round(sample.memory) + "%");
    return parts.join(" · ");
  });
}
