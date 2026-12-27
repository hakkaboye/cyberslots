export type E2eCapability = 'desktop-shared' | 'desktop-isolated' | 'remote-mobile';

export interface E2eProfileSpec {
  capability: E2eCapability;
  prefix: string;
  withRemote: boolean;
  freshPerSuite: boolean;
}

export const E2E_CAPABILITY_SPECS: Record<E2eCapability, E2eProfileSpec> = {
  'desktop-shared': {
    capability: 'desktop-shared',
    prefix: 'e2e',
    withRemote: false,
    freshPerSuite: true,
  },
  'desktop-isolated': {
    capability: 'desktop-isolated',
    prefix: 'e2e-iso',
    withRemote: false,
    freshPerSuite: true,
  },
  'remote-mobile': {
    capability: 'remote-mobile',
    prefix: 'mobile-e2e',
    withRemote: true,
    freshPerSuite: true,
  },
};

export function uniqueProfileName(capability: E2eCapability, suffix = String(process.pid)): string {
  const safeSuffix = suffix.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40) || String(process.pid);
  return `${E2E_CAPABILITY_SPECS[capability].prefix}-${safeSuffix}`;
}
