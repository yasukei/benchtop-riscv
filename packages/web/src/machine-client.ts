import type { MachineToUiMessage, UiToMachineMessage } from "@benchtop-riscv/core";
import { ObservationHistory } from "./observation/history.js";
import type { ProfileSymbols } from "./observation/kernel-profile.js";
import type { SbiLogSnapshot } from "./observation/sbi-log.js";
import type { SyscallLogSnapshot } from "./observation/syscall-log.js";

/** The small Worker surface used by the client, also implemented by test doubles. */
export interface MachineWorker {
  postMessage(message: UiToMachineMessage, transfer?: Transferable[]): void;
  addEventListener(type: "message" | "error" | "messageerror", listener: EventListener): void;
  removeEventListener(type: "message" | "error" | "messageerror", listener: EventListener): void;
  terminate(): void;
}

export type ClientEvent = MachineToUiMessage | { type: "connectionError" };

/** Talks to the machine Worker and fans its messages out to subscribers. */
export class MachineClient {
  private lastRequestId = 0;
  private readonly observation = new ObservationHistory();
  private readonly listeners = new Set<(event: ClientEvent) => void>();
  private readonly onMessage: EventListener = (event) => {
    const message = (event as MessageEvent<MachineToUiMessage>).data;
    if (
      message.type !== "state" ||
      this.observation.accept(
        message.observation,
        message.observationArming,
        message.cpu?.board === "virt",
        message.devices,
      )
    ) {
      this.emit(message);
    }
  };
  private readonly onError: EventListener = () => {
    this.emit({ type: "connectionError" });
  };

  constructor(private readonly worker: MachineWorker) {
    worker.addEventListener("message", this.onMessage);
    worker.addEventListener("error", this.onError);
    worker.addEventListener("messageerror", this.onError);
  }

  subscribe(listener: (event: ClientEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getObservation() {
    return this.observation.snapshot();
  }

  getSbiLog(): SbiLogSnapshot {
    return this.observation.sbiSnapshot();
  }

  getSyscallLog(): SyscallLogSnapshot {
    return this.observation.syscallSnapshot();
  }

  getDeviceView() {
    return this.observation.deviceView();
  }

  getProfileStatus() {
    return this.observation.profileStatus();
  }

  getProfileTable(symbols: ProfileSymbols) {
    return this.observation.profileTable(symbols);
  }

  clearProfile(): void {
    this.observation.clearProfile();
  }

  /** Reserve an ID before posting so the caller can record the pending request. */
  allocateRequestId(): number {
    return ++this.lastRequestId;
  }

  send(message: UiToMachineMessage): void {
    if (message.type === "load") {
      this.worker.postMessage(message, [message.image]);
    } else if (message.type === "boot") {
      const images = new Set([message.firmware.image, message.kernel, message.initramfs]);
      this.worker.postMessage(message, [...images]);
    } else {
      this.worker.postMessage(message);
    }
  }

  close(): void {
    this.worker.removeEventListener("message", this.onMessage);
    this.worker.removeEventListener("error", this.onError);
    this.worker.removeEventListener("messageerror", this.onError);
    this.worker.terminate();
    this.listeners.clear();
  }

  private emit(event: ClientEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
