import { afterEach } from 'vitest';

import { captureTestEvidence } from './sdk/evidence';

afterEach(async (context) => {
  const task = context.task;
  const result = task.result;
  const failed = result?.state === 'fail';
  const firstError = result?.errors?.[0];
  await captureTestEvidence({
    name: task.name,
    suiteName: task.suite?.name,
    file: task.file?.name,
    failed,
    error: firstError,
    attempt: (result?.retryCount ?? 0) + 1,
  });
});
