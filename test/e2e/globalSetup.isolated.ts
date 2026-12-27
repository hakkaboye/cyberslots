import { freezeHarnessEvidenceFromDevHome } from '../../scripts/harness/evidence-freeze.mjs';
import { downProfile, harnessRequest, profilePaths, readLiveInstance, upProfile } from '../../scripts/harness/profile.mjs';
import { uniqueProfileName } from './sdk/profiles';

export default async function globalSetupIsolated(): Promise<() => Promise<void>> {
  const profile = uniqueProfileName('desktop-isolated');
  process.env.CS_HARNESS_E2E_PROFILE = profile;
  const paths = profilePaths(profile);
  try {
    await upProfile(paths, { fresh: true, live: false });
  } catch (error) {
    await freezeHarnessEvidenceFromDevHome({
      devHome: process.env.CS_DEV_HOME?.trim() || undefined,
      runsDir: paths.runsDir,
    }).catch(() => undefined);
    throw error;
  }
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
    if (errors.length > 0) {
      throw new AggregateError(errors, `Isolated desktop E2E teardown failed for ${profile}`);
    }
  };
}
