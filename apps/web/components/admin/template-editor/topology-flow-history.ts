import { topologyRegionFields } from '@aliyun-cyber-range/scenario-runtime';
import type { TopologySnapshot } from './topology-flow-types';

export type TopologyHistory = {
  past: TopologySnapshot[];
  present: TopologySnapshot;
  future: TopologySnapshot[];
};

function sortObjectKeys(_key: string, value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
}

export function readTopologyGraphSignature(
  nodes: TopologySnapshot['nodes'],
  edges: TopologySnapshot['edges'],
  regions?: unknown,
): string {
  return JSON.stringify({ nodes, edges, ...topologyRegionFields(regions) }, sortObjectKeys);
}

function normalizeTopologySnapshot(snapshot: TopologySnapshot): TopologySnapshot {
  const { regions, ...rest } = snapshot;
  return {
    ...rest,
    ...topologyRegionFields(regions),
  };
}

function readSnapshotSignature(snapshot: TopologySnapshot): string {
  return JSON.stringify(normalizeTopologySnapshot(snapshot), sortObjectKeys);
}

function cloneTopologySnapshot(snapshot: TopologySnapshot): TopologySnapshot {
  return structuredClone(normalizeTopologySnapshot(snapshot));
}

function cloneTopologySnapshots(snapshots: TopologySnapshot[]): TopologySnapshot[] {
  return snapshots.map(cloneTopologySnapshot);
}

export function createTopologyHistory(present: TopologySnapshot): TopologyHistory {
  return {
    past: [],
    present: cloneTopologySnapshot(present),
    future: [],
  };
}

export function pushTopologySnapshot(history: TopologyHistory, next: TopologySnapshot): TopologyHistory {
  // Ordinary node edits carry the visual layer through the same undo history.
  if (next.regions === undefined && history.present.regions !== undefined) {
    next = { ...next, regions: history.present.regions };
  }
  const normalizedNext = normalizeTopologySnapshot(next);
  return readSnapshotSignature(history.present) === readSnapshotSignature(normalizedNext)
    ? history
    : {
      past: [...cloneTopologySnapshots(history.past), cloneTopologySnapshot(history.present)],
      present: cloneTopologySnapshot(normalizedNext),
      future: [],
    };
}

export function undoTopology(history: TopologyHistory): TopologyHistory {
  const previous = history.past.at(-1);

  return previous
    ? {
      past: cloneTopologySnapshots(history.past.slice(0, -1)),
      present: cloneTopologySnapshot(previous),
      future: [cloneTopologySnapshot(history.present), ...cloneTopologySnapshots(history.future)],
    }
    : history;
}

export function redoTopology(history: TopologyHistory): TopologyHistory {
  const next = history.future[0];

  return next
    ? {
      past: [...cloneTopologySnapshots(history.past), cloneTopologySnapshot(history.present)],
      present: cloneTopologySnapshot(next),
      future: cloneTopologySnapshots(history.future.slice(1)),
    }
    : history;
}
