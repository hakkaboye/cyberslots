/**
 * customAcpStore — 桌面自定义 ACP CLI 配置的渲染层单一真相源。
 *
 * 仅通过本地 Electron IPC（`customAcp*`）读写管理快照，绝不持有任何明文 env 值。
 */

import { create } from 'zustand';

import type {
  AdminCustomAcpProfile,
  AdminCustomAcpProfileInput,
  AdminCustomAcpStoreSnapshot,
  CustomAcpGroupAnchor,
  CustomAcpProbeResult,
  DiscoveredCustomAcpCandidate,
} from '@shared/customAcp';
import { rlog } from '../log/logger';

interface CustomAcpStore {
  snapshot: AdminCustomAcpStoreSnapshot;
  loaded: boolean;
  loading: boolean;
  discovered: DiscoveredCustomAcpCandidate[];
  discovering: boolean;
  discoverScannedAt: number | null;
  probingId: string | null;
  lastProbeById: Record<string, CustomAcpProbeResult>;
  load(): Promise<void>;
  discover(): Promise<void>;
  pickExecutable(): Promise<string | null>;
  subscribe(): () => void;
  upsert(input: AdminCustomAcpProfileInput): Promise<AdminCustomAcpStoreSnapshot>;
  remove(id: string): Promise<AdminCustomAcpStoreSnapshot>;
  reorder(ids: string[]): Promise<AdminCustomAcpStoreSnapshot>;
  setGroupAnchor(anchor: CustomAcpGroupAnchor): Promise<AdminCustomAcpStoreSnapshot>;
  probe(id: string, mode: 'handshake' | 'session'): Promise<CustomAcpProbeResult>;
}

const EMPTY_SNAPSHOT: AdminCustomAcpStoreSnapshot = {
  profiles: [],
  groupAnchor: {},
  encryptionAvailable: false,
};

function probesAfterSnapshot(
  previous: AdminCustomAcpStoreSnapshot,
  probes: Record<string, CustomAcpProbeResult>,
  next: AdminCustomAcpStoreSnapshot,
): Record<string, CustomAcpProbeResult> {
  const out: Record<string, CustomAcpProbeResult> = {};
  for (const [id, probe] of Object.entries(probes)) {
    const before = previous.profiles.find((p) => p.id === id);
    const after = next.profiles.find((p) => p.id === id);
    if (after && before?.generation === after.generation && before?.configRevision === after.configRevision) out[id] = probe;
  }
  return out;
}

let customAcpLoadSeq = 0;

export const useCustomAcpStore = create<CustomAcpStore>((set, get) => ({
  snapshot: EMPTY_SNAPSHOT,
  loaded: false,
  loading: false,
  discovered: [],
  discovering: false,
  discoverScannedAt: null,
  probingId: null,
  lastProbeById: {},

  async load() {
    if (get().loading) return;
    if (typeof window === 'undefined' || !window.cyberslots?.customAcpList) return;
    const requestId = ++customAcpLoadSeq;
    set({ loading: true });
    try {
      const snapshot = await window.cyberslots.customAcpList();
      if (requestId !== customAcpLoadSeq) {
        set({ loading: false });
        return;
      }
      set((s) => ({
        snapshot,
        loaded: true,
        loading: false,
        lastProbeById: probesAfterSnapshot(s.snapshot, s.lastProbeById, snapshot),
      }));
    } catch (err) {
      rlog.warn('custom-acp', 'failed to load custom ACP profiles', {
        err: err instanceof Error ? err.message : String(err),
      });
      set({ loading: false });
    }
  },

  async discover() {
    if (get().discovering) return;
    if (typeof window === 'undefined' || !window.cyberslots?.customAcpDiscover) return;
    set({ discovering: true });
    try {
      const result = await window.cyberslots.customAcpDiscover();
      set({
        discovered: result.items,
        discoverScannedAt: result.scannedAt,
        discovering: false,
      });
    } catch (err) {
      rlog.warn('custom-acp', 'failed to discover local ACP CLIs', {
        err: err instanceof Error ? err.message : String(err),
      });
      set({ discovering: false });
    }
  },

  async pickExecutable() {
    if (typeof window === 'undefined' || !window.cyberslots?.customAcpPickExecutable) return null;
    return window.cyberslots.customAcpPickExecutable();
  },

  subscribe() {
    if (typeof window === 'undefined' || !window.cyberslots?.onCustomAcpUpdated) {
      return () => undefined;
    }
    return window.cyberslots.onCustomAcpUpdated((snapshot) => {
      customAcpLoadSeq += 1;
      set((s) => ({
        snapshot,
        loaded: true,
        lastProbeById: probesAfterSnapshot(s.snapshot, s.lastProbeById, snapshot),
      }));
    });
  },

  async upsert(input) {
    const snapshot = await window.cyberslots.customAcpUpsert(input);
    customAcpLoadSeq += 1;
    set((s) => ({
      snapshot,
      loaded: true,
      lastProbeById: probesAfterSnapshot(s.snapshot, s.lastProbeById, snapshot),
    }));
    return snapshot;
  },

  async remove(id) {
    const snapshot = await window.cyberslots.customAcpDelete(id);
    customAcpLoadSeq += 1;
    set((s) => {
      const nextProbes = { ...s.lastProbeById };
      delete nextProbes[id];
      return { snapshot, loaded: true, lastProbeById: nextProbes };
    });
    return snapshot;
  },

  async reorder(ids) {
    const snapshot = await window.cyberslots.customAcpReorder(ids);
    set({ snapshot, loaded: true });
    return snapshot;
  },

  async setGroupAnchor(anchor) {
    const snapshot = await window.cyberslots.customAcpSetGroupAnchor(anchor);
    set({ snapshot, loaded: true });
    return snapshot;
  },

  async probe(id, mode) {
    const started = get().snapshot.profiles.find((p) => p.id === id);
    set({ probingId: id });
    try {
      const result = await window.cyberslots.customAcpProbe(id, mode);
      set((s) => {
        const current = s.snapshot.profiles.find((p) => p.id === id);
        const currentMatches = current && current.generation === started?.generation && current.configRevision === started?.configRevision;
        return {
          probingId: s.probingId === id ? null : s.probingId,
          lastProbeById: currentMatches ? { ...s.lastProbeById, [id]: result } : s.lastProbeById,
        };
      });
      return result;
    } catch (err) {
      set((s) => ({ probingId: s.probingId === id ? null : s.probingId }));
      throw err;
    }
  },
}));

export function selectEnabledCustomAcpProfiles(snapshot: AdminCustomAcpStoreSnapshot): AdminCustomAcpProfile[] {
  return snapshot.profiles.filter((p) => p.enabled && !p.needsRebind);
}
