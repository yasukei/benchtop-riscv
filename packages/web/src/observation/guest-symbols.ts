const addressSpaceSize = 0x1_0000_0000;

export interface GuestSymbol {
  readonly address: number;
  readonly size: number;
  readonly name: string;
}

export interface GuestSymbols {
  findByName(name: string): GuestSymbol | undefined;
  lookup(address: number): { readonly symbol: GuestSymbol; readonly offset: number } | undefined;
}

interface SymbolRange {
  readonly symbol: GuestSymbol;
  readonly end: number;
  readonly maxEnd: number;
}

/** Parse the decompressed symbol file. Addresses are in the ELF's link-time space. */
export function parseGuestSymbols(text: string): GuestSymbols {
  const symbols: GuestSymbol[] = [];
  const contents = text.trimEnd();
  const lines = contents ? contents.split(/\r?\n/) : [];
  for (const [index, line] of lines.entries()) {
    const match = /^([0-9a-f]{8}) ([0-9a-f]{1,8}) (\S+)$/.exec(line);
    if (!match) throw new Error(`Invalid guest symbol on line ${index + 1}`);
    const address = Number.parseInt(match[1]!, 16);
    const size = Number.parseInt(match[2]!, 16);
    if (address + size > addressSpaceSize) {
      throw new Error(`Guest symbol range exceeds RV32 on line ${index + 1}`);
    }
    symbols.push({ address, size, name: match[3]! });
  }

  // Prefer the longest range at an address, then the first name in lexical order.
  symbols.sort((a, b) => {
    const rangeOrder = a.address - b.address || b.size - a.size;
    if (rangeOrder !== 0 || a.name === b.name) return rangeOrder;
    return a.name < b.name ? -1 : 1;
  });
  const names = new Map<string, GuestSymbol>();
  const canonical: GuestSymbol[] = [];
  for (const symbol of symbols) {
    if (!names.has(symbol.name)) names.set(symbol.name, symbol);
    if (canonical.at(-1)?.address !== symbol.address) canonical.push(symbol);
  }

  let maxEnd = 0;
  const ranges: SymbolRange[] = canonical.map((symbol, index) => {
    const end =
      symbol.size > 0
        ? symbol.address + symbol.size
        : (canonical[index + 1]?.address ?? symbol.address + 1);
    maxEnd = Math.max(end, maxEnd);
    return { symbol, end, maxEnd };
  });

  return {
    findByName: (name) => names.get(name),
    lookup(address) {
      if (!Number.isInteger(address) || address < 0 || address >= addressSpaceSize)
        return undefined;
      let low = 0;
      let high = ranges.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (ranges[middle]!.symbol.address <= address) low = middle + 1;
        else high = middle;
      }

      // Keep a label as a fallback while looking for a sized function that covers the PC.
      let label: GuestSymbol | undefined;
      for (let index = low - 1; index >= 0; index--) {
        const { symbol, end, maxEnd } = ranges[index]!;
        if (address >= maxEnd) break;
        if (address >= end) continue;
        if (symbol.size > 0) return { symbol, offset: address - symbol.address };
        label = symbol;
      }
      return label && { symbol: label, offset: address - label.address };
    },
  };
}
