import { pcSampleMask } from "@benchtop-riscv/core";
import type {
  CpuCsr,
  CpuSnapshot,
  MachineState,
  MachineStatus,
  MachineToUiMessage,
  MemoryAccess,
} from "@benchtop-riscv/core";
import { disassemble } from "@benchtop-riscv/riscv";
import { nextConnection, type Connection } from "./connection.js";
import { formatHex } from "./format.js";
import { GuestConsole } from "./guest-console.js";
import { fetchLinuxImages, fetchLinuxSymbols } from "./linux-images.js";
import type { ClientEvent, MachineClient } from "./machine-client.js";
import { csrExplanations, decodeCsr, describeCpu } from "./observation/cpu-state.js";
import type { ProfileSymbols } from "./observation/kernel-profile.js";
import type { SbiLogSnapshot } from "./observation/sbi-log.js";
import type { SyscallLogSnapshot } from "./observation/syscall-log.js";
import { formatTranslationWalk, parseWalkAddress } from "./observation/translation-walk.js";
import { uartReceiveMask } from "./observation/uart-receive.js";

export type Command = "run" | "pause" | "step" | "reset";

export type ProfileCommand = "start" | "stop" | "clear";

type StateMessage = Extract<MachineToUiMessage, { type: "state" }>;

type Pending =
  | { kind: "reading" | "download" }
  | { kind: "load"; requestId: number; name: string }
  | { kind: "rejectedLoad" | "boot" | "startLinux" | "reboot" | "command"; requestId: number };

export function controlsFor(
  status: MachineStatus,
  available: boolean,
  busy: boolean,
  hasProgram: boolean,
) {
  const enabled = available && !busy;
  return {
    load: enabled && status !== "running",
    run: enabled && (status === "loaded" || status === "paused"),
    pause: enabled && status === "running",
    step: enabled && (status === "loaded" || status === "paused"),
    reset: enabled && hasProgram,
  };
}

const cpuCsrNames = Object.keys(csrExplanations) as CpuCsr[];

export function cpuStateView(cpu: CpuSnapshot | undefined) {
  if (!cpu) return undefined;
  return {
    ...describeCpu(cpu),
    attemptCount: cpu.attemptCount.toString(),
    csrs: cpuCsrNames.map((name) => {
      const value = cpu.csrs[name];
      return {
        name,
        value: value === undefined ? "—" : formatHex(value),
        decoded: value === undefined ? undefined : decodeCsr(name, value),
        explanation: csrExplanations[name],
      };
    }),
  };
}

const abiNames = [
  "zero",
  "ra",
  "sp",
  "gp",
  "tp",
  "t0",
  "t1",
  "t2",
  "s0",
  "s1",
  "a0",
  "a1",
  "a2",
  "a3",
  "a4",
  "a5",
  "a6",
  "a7",
  "s2",
  "s3",
  "s4",
  "s5",
  "s6",
  "s7",
  "s8",
  "s9",
  "s10",
  "s11",
  "t3",
  "t4",
  "t5",
  "t6",
];

export function registerRows(state?: MachineState, previous?: MachineState) {
  const row = (name: string, abi: string, value?: number, before?: number) => ({
    name,
    abi,
    value: value === undefined ? "—" : formatHex(value),
    changed: value !== undefined && before !== undefined && value >>> 0 !== before >>> 0,
  });
  return [
    row("pc", "", state?.pc, previous?.pc),
    ...abiNames.map((abi, index) => row(`x${index}`, abi, state?.x[index], previous?.x[index])),
  ];
}

export function describeStatus(state?: MachineState): string {
  if (!state) return "empty";
  if (state.status === "halted" && state.stopReason?.kind === "halt") {
    const code = state.stopReason.exitCode;
    return `halted · exit code ${code}${code === 0 ? " (pass)" : ""}`;
  }
  if (state.status === "fault" && state.stopReason?.kind === "fatal") {
    return `fault · ${state.stopReason.message}`;
  }
  return state.status;
}

function connectionText(connection: Connection): string {
  switch (connection.state) {
    case "connecting":
      return "Connecting";
    case "ready":
      return `Ready (${connection.isa})`;
    case "error":
      return "Worker error";
  }
}

/** Owns UI transitions and async file reads; React only renders its cached view. */
export class Workbench {
  private connection: Connection = { state: "connecting" };
  private state: StateMessage | undefined;
  private previous: MachineState | undefined;
  private pending: Pending | undefined;
  private program: { kind: "elf"; name: string } | { kind: "linux" } | undefined;
  private loadError = "";
  private bootError = "";
  private bootRequest: AbortController | undefined;
  private devicesOpen = false;
  private maskRequest: { id: number; mask: number } | undefined;
  private profileRequest: { id: number; command: ProfileCommand } | undefined;
  private profileDirectory: string | undefined;
  private profileDownload: AbortController | undefined;
  private profileSymbols: ProfileSymbols | undefined;
  private profileError = "";
  private walkAddress = "";
  private walkAccess: MemoryAccess = "fetch";
  private walkRequestId: number | undefined;
  private walkResult: ReturnType<typeof formatTranslationWalk> | undefined;
  private walkError = "";
  readonly guestConsole = new GuestConsole((bytes) => {
    if (this.view.consoleInputEnabled) this.client.send({ type: "consoleInput", bytes });
  });
  private active = false;
  private readonly listeners = new Set<() => void>();
  private view: ReturnType<Workbench["createView"]>;

  constructor(
    private readonly client: Pick<
      MachineClient,
      | "allocateRequestId"
      | "send"
      | "subscribe"
      | "getObservation"
      | "getSbiLog"
      | "getSyscallLog"
      | "getDeviceView"
      | "getProfileStatus"
      | "getProfileTable"
      | "clearProfile"
    >,
  ) {
    this.view = this.createView();
  }

  getSnapshot = () => this.view;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  connect(): () => void {
    this.active = true;
    const unsubscribe = this.client.subscribe((event) => this.receive(event));
    this.client.send({ type: "hello" });
    return () => {
      this.active = false;
      this.maskRequest = undefined;
      this.profileRequest = undefined;
      this.clearTranslationWalk();
      if (this.bootRequest) {
        this.bootRequest.abort();
        this.bootRequest = undefined;
        this.pending = undefined;
        this.publish();
      }
      this.profileDownload?.abort();
      this.profileDownload = undefined;
      unsubscribe();
    };
  }

  async loadFile(file: Pick<File, "name" | "arrayBuffer"> | undefined): Promise<void> {
    if (!file || !this.view.controls.load) return;
    this.pending = { kind: "reading" };
    this.loadError = "";
    this.bootError = "";
    this.publish();
    try {
      const image = await file.arrayBuffer();
      if (!this.active || this.connection.state !== "ready") return;
      const requestId = this.client.allocateRequestId();
      this.pending = { kind: "load", requestId, name: file.name };
      this.client.send({ type: "load", requestId, name: file.name, image });
    } catch (error) {
      if (!this.active) return;
      this.pending = undefined;
      this.loadError = `${file.name}: ${error instanceof Error ? error.message : "Cannot read file"}`;
      this.publish();
    }
  }

  async bootLinux(directory: string): Promise<void> {
    if (!this.view.controls.load) return;
    const request = new AbortController();
    this.bootRequest = request;
    this.pending = { kind: "download" };
    this.loadError = "";
    this.bootError = "";
    this.publish();
    try {
      const boot = await fetchLinuxImages(directory, request.signal);
      if (request.signal.aborted) return;
      const requestId = this.client.allocateRequestId();
      this.pending = { kind: "boot", requestId };
      this.publish();
      this.client.send({ ...boot, requestId });
    } catch (error) {
      if (request.signal.aborted) return;
      this.pending = undefined;
      this.bootError = error instanceof Error ? error.message : "Cannot load Linux images";
      this.publish();
    } finally {
      // Abort any other fetches if one of the parallel downloads failed.
      request.abort();
      if (this.bootRequest === request) this.bootRequest = undefined;
    }
  }

  getObservation = () => this.client.getObservation();
  getSbiLog = (): SbiLogSnapshot => this.client.getSbiLog();

  getSyscallLog = (): SyscallLogSnapshot => this.client.getSyscallLog();

  setWalkAddress(address: string): void {
    this.walkAddress = address;
    this.clearTranslationWalk();
    this.publish();
  }

  setWalkAccess(access: MemoryAccess): void {
    this.walkAccess = access;
    this.clearTranslationWalk();
    this.publish();
  }

  walkTranslation(): void {
    if (!this.view.translation.available) return;
    const address = parseWalkAddress(this.walkAddress);
    this.clearTranslationWalk();
    if (address === null) {
      this.walkError = "Enter a 32-bit address in decimal or hexadecimal (0x…).";
      this.publish();
      return;
    }
    const requestId = this.client.allocateRequestId();
    this.walkRequestId = requestId;
    this.publish();
    this.client.send({
      type: "walkTranslation",
      requestId,
      access: this.walkAccess,
      ...(address === undefined ? {} : { address }),
    });
  }

  private clearTranslationWalk(): void {
    this.walkRequestId = undefined;
    this.walkResult = undefined;
    this.walkError = "";
  }

  showDevices(open: boolean): void {
    this.devicesOpen = open;
    if (open) this.armDevices();
    this.publish();
  }

  private armDevices(): void {
    const mask = this.observationMask();
    const nextMask = mask | uartReceiveMask;
    if (nextMask !== mask) this.setObservationMask(nextMask);
  }

  private observationMask(): number {
    return this.maskRequest?.mask ?? this.client.getProfileStatus().mask;
  }

  profileCommand(command: ProfileCommand): void {
    if (this.connection.state !== "ready" || this.profileRequest) return;
    const mask = this.observationMask();
    const nextMask =
      command === "start" ? mask | pcSampleMask : command === "stop" ? mask & ~pcSampleMask : mask;
    const id = this.client.allocateRequestId();
    this.profileRequest = { id, command };
    this.publish();
    this.sendMask(id, nextMask);
  }

  showKernelProfile(open: boolean, directory: string): void {
    this.profileDirectory = open ? directory : undefined;
    if (open) {
      this.profileError = "";
      void this.loadProfileSymbols();
    }
    this.publish();
  }

  private async loadProfileSymbols(): Promise<void> {
    const directory = this.profileDirectory;
    if (
      !directory ||
      this.program?.kind !== "linux" ||
      this.client.getProfileStatus().total === 0n ||
      this.profileSymbols ||
      this.profileError ||
      this.profileDownload
    )
      return;
    const request = new AbortController();
    this.profileDownload = request;
    try {
      const symbols = await fetchLinuxSymbols(directory, request.signal);
      if (!request.signal.aborted) this.profileSymbols = symbols;
    } catch (error) {
      if (request.signal.aborted) return;
      this.profileError = error instanceof Error ? error.message : "Cannot load guest symbols";
    } finally {
      request.abort();
      if (this.profileDownload === request) {
        this.profileDownload = undefined;
        this.publish();
      }
    }
  }

  setObservationMask(mask: number): number | undefined {
    if (this.connection.state !== "ready") return;
    const requestId = this.client.allocateRequestId();
    this.sendMask(requestId, mask);
    return requestId;
  }

  private sendMask(id: number, mask: number): void {
    // Profile and device commands can overlap before the Worker acknowledges either.
    this.maskRequest = { id, mask };
    this.client.send({ type: "setObservationMask", requestId: id, mask });
  }

  command(command: Command): void {
    if (!this.view.controls[command]) return;
    const requestId = this.client.allocateRequestId();
    const kind = command === "reset" && this.program?.kind === "linux" ? "reboot" : "command";
    this.pending = { kind, requestId };
    this.loadError = "";
    this.bootError = "";
    this.publish();
    this.client.send(
      command === "step" ? { type: "step", requestId, count: 1 } : { type: command, requestId },
    );
  }

  private receive(event: ClientEvent): void {
    this.connection = nextConnection(this.connection, event);
    switch (event.type) {
      case "state":
        this.receiveState(event);
        void this.loadProfileSymbols();
        break;
      case "loadError":
        if (this.pending?.kind === "load" && this.pending.requestId === event.requestId) {
          this.loadError = event.message;
          // A rejected load still has a matching state snapshot on the way.
          this.pending = { kind: "rejectedLoad", requestId: event.requestId };
        }
        break;
      case "translationWalk":
        if (
          event.requestId !== this.walkRequestId ||
          event.generation !== this.state?.observation.generation
        )
          return;
        this.walkRequestId = undefined;
        if (event.walk) this.walkResult = formatTranslationWalk(event.walk);
        else this.walkError = "Address translation is unavailable.";
        break;
      case "connectionError":
        this.clearTranslationWalk();
        if (this.linuxProgress()) this.bootError = "The machine Worker disconnected";
        this.bootRequest?.abort();
        this.profileRequest = undefined;
        this.maskRequest = undefined;
        this.pending = undefined;
        break;
      case "ready":
        if (this.devicesOpen) this.armDevices();
        break;
      case "consoleOutput":
        if (this.program?.kind === "linux") this.guestConsole.write(event.bytes);
        return;
    }
    this.publish();
  }

  private receiveState(state: StateMessage): void {
    if (state.observation.generation !== this.state?.observation.generation) {
      // A walk queued after the machine change can still be awaiting its reply.
      this.walkResult = undefined;
      this.walkError = "";
    }
    if (this.maskRequest?.id === state.requestId && state.observationArming) {
      this.maskRequest = undefined;
    }
    const profileRequest = this.profileRequest;
    if (profileRequest && profileRequest.id === state.requestId && state.observationArming) {
      // The client has already consumed samples before this Worker command boundary.
      if (profileRequest.command === "clear") this.client.clearProfile();
      this.profileRequest = undefined;
    }
    this.previous = this.state;
    this.state = state;
    const pending = this.pending;
    if (!pending || !("requestId" in pending) || pending.requestId !== state.requestId) return;
    this.pending = undefined;
    if (state.status === "loaded") {
      if (pending.kind === "load") {
        if (this.program?.kind === "linux") this.guestConsole.reset();
        this.program = { kind: "elf", name: pending.name };
      }
      if (pending.kind === "boot" || pending.kind === "reboot") {
        this.program = { kind: "linux" };
        this.guestConsole.reset();
        const requestId = this.client.allocateRequestId();
        this.pending = { kind: "startLinux", requestId };
        this.client.send({ type: "run", requestId });
      }
    }
    if (state.status === "fault" && (pending.kind === "boot" || pending.kind === "reboot")) {
      this.bootError =
        state.stopReason?.kind === "fatal" ? state.stopReason.message : "Machine fault";
    }
  }

  private linuxProgress(): string {
    const kind = this.pending?.kind;
    if (kind === "download") return "Downloading Linux images…";
    if (kind === "boot" || kind === "startLinux") return "Starting Linux…";
    if (kind === "reboot") return "Restarting Linux…";
    return "";
  }

  private profileView() {
    const { mask, total, dropped } = this.client.getProfileStatus();
    const symbols = this.profileSymbols;
    return {
      available: this.connection.state === "ready" && !this.profileRequest,
      recording: (mask & pcSampleMask) !== 0,
      linuxLoaded: this.program?.kind === "linux",
      total,
      dropped,
      loading: this.profileDownload !== undefined,
      error: this.profileError,
      table:
        this.profileDirectory && this.program?.kind === "linux" && symbols && total > 0n
          ? this.client.getProfileTable(symbols)
          : undefined,
    };
  }

  private createView() {
    const state = this.state;
    return {
      connection: connectionText(this.connection),
      profile: this.profileView(),
      translation: {
        available: this.connection.state === "ready" && state?.cpu !== undefined,
        addressPlaceholder:
          state?.cpu && state.status !== "running" ? formatHex(state.pc) : "Current PC",
        address: this.walkAddress,
        access: this.walkAccess,
        pending: this.walkRequestId !== undefined,
        result: this.walkResult,
        error: this.walkError,
      },
      fileName: this.program?.kind === "elf" ? this.program.name : "No ELF loaded",
      linuxLoaded: this.program?.kind === "linux",
      linuxProgress: this.linuxProgress(),
      bootError: this.bootError,
      consoleInputEnabled:
        this.program?.kind === "linux" &&
        this.connection.state === "ready" &&
        !this.pending &&
        state?.status === "running",
      loading: this.pending?.kind === "reading" || this.pending?.kind === "load",
      loadError: this.loadError,
      status: describeStatus(state),
      instret: String(state?.instret ?? 0),
      controls: controlsFor(
        state?.status ?? "empty",
        this.connection.state === "ready",
        !!this.pending,
        !!this.program,
      ),
      registers: registerRows(state, this.previous),
      cpu: cpuStateView(state?.cpu),
      devices: this.devicesOpen ? this.client.getDeviceView() : undefined,
      observationGeneration: state?.observation.generation ?? 0,
      virtualAttemptsPerSecond: state?.cpu?.virtualAttemptsPerSecond,
      instruction:
        state && state.status !== "empty"
          ? `${formatHex(state.pc)}: ${state.instruction === undefined ? "unavailable" : `${formatHex(state.instruction)}  ${disassemble(state.instruction, state.pc)}`}`
          : "No instruction",
    };
  }

  private publish(): void {
    this.view = this.createView();
    for (const listener of this.listeners) listener();
  }
}
