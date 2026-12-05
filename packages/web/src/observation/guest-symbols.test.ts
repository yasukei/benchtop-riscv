import { describe, expect, it } from "vitest";
import { parseGuestSymbols } from "./guest-symbols.js";

describe("guest symbols", () => {
  const table = parseGuestSymbols(
    [
      "c0000018 0 finish",
      "c0000000 4 second",
      "c0000008 0 label",
      "c0000000 c function",
      "c0000000 c other_alias",
      "c0000000 0 first",
      "c0000010 4 next",
    ].join("\n") + "\n",
  );
  const fn = { address: 0xc000_0000, size: 12, name: "function" };

  it("parses hexadecimal fields and retains aliases by name", () => {
    expect(table.findByName("function")).toEqual(fn);
    expect(table.findByName("other_alias")).toEqual({ ...fn, name: "other_alias" });
    expect(table.findByName("missing")).toBeUndefined();
  });

  it.each([0, 4, 11])("finds the canonical function at byte offset %i", (offset) => {
    expect(table.lookup(fn.address + offset)).toEqual({ symbol: fn, offset });
  });

  it.each([0xbfff_ffff, 0xc000_000c, 0xc000_0014, 0xc000_0019])(
    "leaves addresses outside the symbol ranges unresolved (%i)",
    (address) => {
      expect(table.lookup(address)).toBeUndefined();
    },
  );

  it("covers a zero-sized label at its start only, even inside a function", () => {
    expect(table.lookup(0xc000_0008)).toEqual({
      symbol: { address: 0xc000_0008, size: 0, name: "label" },
      offset: 0,
    });
    expect(table.lookup(0xc000_0009)).toEqual({ symbol: fn, offset: 9 });
    expect(table.lookup(0xc000_0018)?.symbol.name).toBe("finish");
  });

  it("chooses the lowest address for duplicate names", () => {
    const duplicate = parseGuestSymbols("00000002 1 local\n00000001 1 local\n");
    expect(duplicate.findByName("local")?.address).toBe(1);
  });

  it("handles the last RV32 address without wrapping", () => {
    const edge = parseGuestSymbols("ffffffff 1 last\n");
    expect(edge.lookup(0xffff_ffff)?.symbol.name).toBe("last");
    expect(edge.lookup(0x1_0000_0000)).toBeUndefined();
    expect(edge.lookup(-1)).toBeUndefined();
    expect(edge.lookup(Number.NaN)).toBeUndefined();
  });

  it("rejects malformed fields and ranges outside RV32", () => {
    expect(() => parseGuestSymbols("123z 1 invalid\n")).toThrow("Invalid guest symbol on line 1");
    expect(() => parseGuestSymbols("ffffffff 2 invalid\n")).toThrow("exceeds RV32");
  });
});
