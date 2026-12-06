import type {
  AccessSize,
  DeviceObserver,
  ObservedDevice,
  ObservedInterruptLine,
} from "@benchtop-riscv/core";

/** Shared attachment for devices using one observer and one board clock. */
export class DeviceObservation {
  constructor(
    private readonly observer: DeviceObserver,
    private readonly getAttemptCount: () => bigint,
  ) {}

  access(
    device: ObservedDevice,
    offset: number,
    size: AccessSize,
    value: number,
    write: boolean,
  ): void {
    try {
      const callback = this.observer.onMmioAccess;
      if (callback === undefined) return;
      const mask = size === 1 ? 0xff : size === 2 ? 0xffff : 0xffff_ffff;
      callback.call(
        this.observer,
        this.getAttemptCount(),
        device,
        offset,
        size,
        (value & mask) >>> 0,
        write,
      );
    } catch {
      // Recording failures must stay outside guest execution.
    }
  }

  line(device: ObservedDevice, line: ObservedInterruptLine, asserted: boolean, source = 0): void {
    try {
      this.observer.onInterruptLine?.(this.getAttemptCount(), device, line, asserted, source);
    } catch {
      // Recording failures must stay outside guest execution.
    }
  }
}
