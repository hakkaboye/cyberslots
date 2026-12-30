import { memo } from 'react';
import {
  RaceRepairRoundStepper as SharedRaceRepairRoundStepper,
  type RaceRepairRoundStepperProps as SharedRaceRepairRoundStepperProps,
} from '@shared-ui/components/RaceRepairRoundStepper';

export type RaceRepairRoundStepperProps = Omit<SharedRaceRepairRoundStepperProps, 'variant'>;

export const RaceRepairRoundStepper = memo(function RaceRepairRoundStepper(
  props: RaceRepairRoundStepperProps,
): JSX.Element {
  return <SharedRaceRepairRoundStepper {...props} variant="touch" />;
});
