import { ObservationKind } from "@benchtop-riscv/core";

// Events that a decoder pairs share one retention limit.
export const retentionGroup: Record<ObservationKind, number> = {
  [ObservationKind.TrapEntry]: 0,
  [ObservationKind.TrapReturn]: 0,
  [ObservationKind.SatpWrite]: 1,
  [ObservationKind.WfiWait]: 2,
  [ObservationKind.WfiWake]: 2,
  [ObservationKind.PcSample]: 3,
};
export const retentionGroupCount = 4;
