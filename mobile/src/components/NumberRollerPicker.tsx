import { memo } from 'react';

import {
  NumberRollerPicker as SharedNumberRollerPicker,
  type NumberRollerPickerProps as SharedNumberRollerPickerProps,
} from '@shared-ui/components/NumberRollerPicker';
import { haptics } from '../services/haptics';

export type NumberRollerPickerProps = Omit<SharedNumberRollerPickerProps, 'variant'>;

export const NumberRollerPicker = memo(function NumberRollerPicker({
  value,
  onChange,
  ...props
}: NumberRollerPickerProps): JSX.Element {
  return (
    <SharedNumberRollerPicker
      {...props}
      value={value}
      onChange={(next) => {
        if (next === value) return;
        haptics.selection();
        onChange(next);
      }}
      variant="touch"
    />
  );
});
