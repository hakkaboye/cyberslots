import { cleanupE2eProfile, downProfile, profilePaths, readLiveInstance, upProfile } from '../../scripts/harness/profile.mjs';

export default async function globalSetup(): Promise<() => Promise<void>> {
  const attach = process.env.CS_HARNESS_E2E_ATTACH === '1';
  const explicitProfile = process.env.CS_HARNESS_E2E_PROFILE?.trim();
  if (attach) {
    if (!explicitProfile) {
      throw new Error('CS_HARNESS_E2E_ATTACH=1 requires CS_HARNESS_E2E_PROFILE');
    }
    const paths = profilePaths(explicitProfile);
    const instance = await readLiveInstance(paths, { rendererReady: true });
    if (!instance) {
      throw new Error(`Harness ${explicitProfile} is not running; execute up --profile ${explicitProfile} first`);
    }
    return async () => {};
  }
  const profile = `e2e-${process.pid}`;
  process.env.CS_HARNESS_E2E_PROFILE = profile;
  const paths = profilePaths(profile);
  await upProfile(paths, { fresh: true, live: false });
  return async () => {
    await downProfile(paths);
    if (process.env.CS_HARNESS_KEEP_E2E_PROFILE !== '1') {
      await cleanupE2eProfile(paths).catch(() => undefined);
    }
  };
}
