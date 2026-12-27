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
} from '@shared/customAcp';
import { rlog } from '../log/logger';

interface CustomAcpStore {
  snapshot: AdminCustomAcpStoreSnapshot;
  loaded: boolean;
  loading: boolean;
  probingId: string | null;
  lastProbeById: Record<string, CustomAcpProbeResult>;
  load(): Promise<void>;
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

export const useCustomAcpStore = create<CustomAcpStore>((set, get) => ({
  snapshot: EMPTY_SNAPSHOT,
  loaded: false,
  loading: false,
  probingId: null,
  lastProbeById: {},

  async load() {
    if (get().loading) return;
    if (typeof window === 'undefined' || !window.cyberslots?.customAcpList) return;
    set({ loading: true });
    try {
      const snapshot = await window.cyberslots.customAcpList();
      set({ snapshot, loaded: true, loading: false });
    } catch (err) {
      rlog.warn('custom-acp', 'failed to load custom ACP profiles', {
        err: err instanceof Error ? err.message : String(err),
      });
      set({ loading: false });
    }
  },

  subscribe() {
    if (typeof window === 'undefined' || !window.cyberslots?.onCustomAcpUpdated) {
      return () => undefined;
    }
    return window.cyberslots.onCustomAcpUpdated((snapshot) => {
      set({ snapshot, loaded: true });
    });
  },

  async upsert(input) {
    const snapshot = await window.cyberslots.customAcpUpsert(input);
    set({ snapshot, loaded: true });
    return snapshot;
  },

  async remove(id) {
    const snapshot = await window.cyberslots.customAcpDelete(id);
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
    set({ probingId: id });
    try {
      const result = await window.cyberslots.customAcpProbe(id, mode);
      set((s) => ({
        probingId: s.probingId === id ? null : s.probingId,
        lastProbeById: { ...s.lastProbeById, [id]: result },
      }));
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
