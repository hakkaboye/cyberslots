import { freezeHarnessEvidenceFromDevHome } from '../../scripts/harness/evidence-freeze.mjs';
import {
  cleanupE2eProfile,
  downProfile,
  harnessRequest,
  profilePaths,
  readLiveInstance,
  upProfile,
} from '../../scripts/harness/profile.mjs';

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
  await upProfileOrFreeze(paths);
  return async () => {
    const errors: unknown[] = [];
    const live = await readLiveInstance(paths).catch(() => undefined);
    if (live) {
      await harnessRequest(live, 'POST', '/logs/flush', {}, 5000).catch(() => undefined);
    }
    await downProfile(paths).catch((error) => errors.push(error));
    await freezeHarnessEvidenceFromDevHome({
      devHome: process.env.CS_DEV_HOME?.trim() || undefined,
      runsDir: paths.runsDir,
    }).catch((error) => errors.push(error));
    if (process.env.CS_HARNESS_KEEP_E2E_PROFILE !== '1') {
      await cleanupE2eProfile(paths).catch(() => undefined);
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, `Desktop E2E teardown failed for ${profile}`);
    }
  };
}

async function upProfileOrFreeze(paths: ReturnType<typeof profilePaths>): Promise<void> {
  try {
    await upProfile(paths, { fresh: true, live: false });
  } catch (error) {
    await freezeHarnessEvidenceFromDevHome({
      devHome: process.env.CS_DEV_HOME?.trim() || undefined,
      runsDir: paths.runsDir,
    }).catch(() => undefined);
    throw error;
  }
}
