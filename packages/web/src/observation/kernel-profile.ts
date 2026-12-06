import type { PcSample } from "@benchtop-riscv/core";
import type { GuestSymbols } from "./guest-symbols.js";

// Address mapping for the pinned Linux guest in tests/fixtures/linux-rv32/README.md.
const firmwareLoadAddress = 0x8000_0000;
const kernelLoadAddress = 0x8040_0000;
const kernelLinkAddress = 0xc000_0000;
const addressCapacity = 32_768;
const functionsPerLayer = 10;

export interface ProfileSymbols {
  readonly firmware: GuestSymbols;
  readonly kernel: GuestSymbols;
}

interface ProfileRow {
  readonly key: string;
  readonly name: string;
  readonly samples: bigint;
}

interface LayerSamples {
  readonly addresses: Map<number, bigint>;
  unresolved: bigint;
  untracked: bigint;
  ranking?: { symbols: GuestSymbols; rows: ProfileRow[] };
}

function layerSamples(): LayerSamples {
  return { addresses: new Map(), unresolved: 0n, untracked: 0n };
}

function layerRows(layer: LayerSamples, symbols: GuestSymbols): ProfileRow[] {
  if (layer.ranking?.symbols === symbols) return layer.ranking.rows;
  const functions = new Map<number, { name: string; samples: bigint }>();
  let unresolved = layer.unresolved;
  for (const [address, samples] of layer.addresses) {
    const match = symbols.lookup(address);
    if (!match) {
      unresolved += samples;
      continue;
    }
    const { symbol } = match;
    const row = functions.get(symbol.address);
    if (row) row.samples += samples;
    else functions.set(symbol.address, { name: symbol.name, samples });
  }
  const rows = [...functions]
    .sort(([leftAddress, left], [rightAddress, right]) =>
      left.samples === right.samples
        ? leftAddress - rightAddress
        : left.samples > right.samples
          ? -1
          : 1,
    )
    .slice(0, functionsPerLayer)
    .map(([address, row]) => ({ key: String(address), ...row }));
  if (unresolved > 0n)
    rows.push({ key: "unresolved", name: "Unresolved addresses", samples: unresolved });
  if (layer.untracked > 0n) {
    rows.push({
      key: "untracked",
      name: "Other addresses (storage limit)",
      samples: layer.untracked,
    });
  }
  layer.ranking = { symbols, rows };
  return rows;
}

function share(samples: bigint, total: bigint): string {
  const hundredths = (samples * 10_000n) / total;
  if (hundredths === 0n) return "<0.01%";
  return `${hundredths / 100n}.${String(hundredths % 100n).padStart(2, "0")}%`;
}

interface ProfileStatus {
  readonly total: bigint;
  /** Lost Worker records. A record can represent multiple waiting sample points. */
  readonly dropped: bigint;
}

/** Retain cumulative counts before loading symbols, even while the view is closed. */
export class KernelProfile {
  private firmware = layerSamples();
  private kernel = layerSamples();
  private user = 0n;
  private idle = 0n;
  private total = 0n;
  private dropped = 0n;
  private cachedTable?: { symbols: ProfileSymbols; rows: ReturnType<KernelProfile["buildTable"]> };

  constructor(private readonly maxAddresses = addressCapacity) {}

  clear(): void {
    this.firmware = layerSamples();
    this.kernel = layerSamples();
    this.user = this.idle = this.total = this.dropped = 0n;
    this.cachedTable = undefined;
  }

  record(sample: PcSample): void {
    this.cachedTable = undefined;
    if (sample.waiting) {
      const count = BigInt(sample.count);
      this.total += count;
      this.idle += count;
      return;
    }
    this.total++;
    switch (sample.privilege) {
      case 0:
        this.user++;
        break;
      case 1:
        this.recordAddress(
          this.kernel,
          sample.paged ? sample.pc : sample.pc - kernelLoadAddress + kernelLinkAddress,
          sample.paged || sample.pc >= kernelLoadAddress,
        );
        break;
      case 3:
        this.recordAddress(
          this.firmware,
          sample.pc - firmwareLoadAddress,
          sample.pc >= firmwareLoadAddress,
        );
        break;
    }
  }

  private recordAddress(layer: LayerSamples, address: number, inImage: boolean): void {
    layer.ranking = undefined;
    if (!inImage || address > 0xffff_ffff) {
      layer.unresolved++;
      return;
    }
    const previous = layer.addresses.get(address);
    if (previous !== undefined) {
      layer.addresses.set(address, previous + 1n);
    } else if (this.firmware.addresses.size + this.kernel.addresses.size < this.maxAddresses) {
      layer.addresses.set(address, 1n);
    } else {
      layer.untracked++;
    }
  }

  addDropped(records: bigint): void {
    this.dropped += records;
  }

  status(): ProfileStatus {
    return { total: this.total, dropped: this.dropped };
  }

  table(symbols: ProfileSymbols) {
    if (this.cachedTable?.symbols !== symbols) {
      this.cachedTable = { symbols, rows: this.buildTable(symbols) };
    }
    return this.cachedTable.rows;
  }

  private buildTable(symbols: ProfileSymbols) {
    const layers = [
      { name: "OpenSBI", rows: layerRows(this.firmware, symbols.firmware) },
      { name: "Linux kernel", rows: layerRows(this.kernel, symbols.kernel) },
      {
        name: "User programs",
        rows: [{ key: "user", name: "All user programs", samples: this.user }],
      },
      { name: "Idle", rows: [{ key: "idle", name: "Waiting in WFI", samples: this.idle }] },
    ];
    return layers
      .map(({ name, rows }) => ({
        name,
        rows: rows
          .filter(({ samples }) => samples > 0n)
          .map(({ key, name, samples }) => ({
            key,
            name,
            samples: samples.toString(),
            share: share(samples, this.total),
          })),
      }))
      .filter(({ rows }) => rows.length > 0);
  }
}
