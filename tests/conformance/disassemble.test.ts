import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { disassemble } from "@benchtop-riscv/riscv";

// GNU objdump output copied from the committed fixtures, excluding symbol annotations
// and address comments. Keep source, pc and word so the table remains independently checkable.
const objdumpTable = [
  ["rv32ui-p-add", 0x80000004, 0x34202f73, "csrr\tt5,mcause"],
  ["rv32ui-p-add", 0x80000008, 0x00800f93, "li\tt6,8"],
  ["rv32ui-p-add", 0x8000000c, 0x03ff0863, "beq\tt5,t6,8000003c"],
  ["rv32ui-p-add", 0x80000024, 0x000f0463, "beqz\tt5,8000002c"],
  ["rv32ui-p-add", 0x80000028, 0x000f0067, "jr\tt5"],
  ["rv32ui-p-add", 0x80000030, 0x000f5463, "bgez\tt5,80000038"],
  ["rv32ui-p-add", 0x80000034, 0x0040006f, "j\t80000038"],
  ["rv32ui-p-add", 0x80000038, 0x5391e193, "or\tgp,gp,1337"],
  ["rv32ui-p-add", 0x8000003c, 0x00001f17, "auipc\tt5,0x1"],
  ["rv32ui-p-add", 0x80000040, 0xfc3f2223, "sw\tgp,-60(t5)"],
  ["rv32ui-p-add", 0x8000004c, 0xff1ff06f, "j\t8000003c"],
  ["rv32ui-p-add", 0x800000dc, 0x30529073, "csrw\tmtvec,t0"],
  ["rv32ui-p-add", 0x800000e0, 0x74445073, "csrw\t0x744,8"],
  ["rv32ui-p-add", 0x800000f0, 0x18005073, "csrw\tsatp,0"],
  ["rv32ui-p-add", 0x80000100, 0x800002b7, "lui\tt0,0x80000"],
  ["rv32ui-p-add", 0x80000148, 0x0ff0000f, "fence"],
  ["rv32ui-p-srai", 0x800001e8, 0x41f6d713, "sra\ta4,a3,0x1f"],
  ["rv32ui-p-sw", 0x8000028c, 0xff412703, "lw\ta4,-12(sp)"],
  ["rv32ui-p-jalr", 0x8000019c, 0x000302e7, "jalr\tt0,t1"],
  ["rv32ui-p-jalr", 0x80000258, 0xffc30067, "jr\t-4(t1)"],
  ["rv32ui-p-add", 0x8000069c, 0xc0001073, "unimp"],
  ["rv32ui-p-lw", 0x8000200c, 0xf00ff00f, ".4byte\t0xf00ff00f"],
  ["rv32ui-p-lh", 0x80002006, 0x0000f00f, ".4byte\t0xf00f"],
  ["rv32ui-p-jal", 0x80000194, 0x0100026f, "jal\ttp,800001a4"],
  ["rv32um-p-mul", 0x800001a0, 0x02c58733, "mul\ta4,a1,a2"],
  ["rv32um-p-mulh", 0x80000198, 0x02c59733, "mulh\ta4,a1,a2"],
  ["rv32um-p-mulhsu", 0x80000198, 0x02c5a733, "mulhsu\ta4,a1,a2"],
  ["rv32um-p-mulhu", 0x80000198, 0x02c5b733, "mulhu\ta4,a1,a2"],
  ["rv32um-p-div", 0x80000198, 0x02c5c733, "div\ta4,a1,a2"],
  ["rv32um-p-divu", 0x80000198, 0x02c5d733, "divu\ta4,a1,a2"],
  ["rv32um-p-rem", 0x80000198, 0x02c5e733, "rem\ta4,a1,a2"],
  ["rv32um-p-remu", 0x80000198, 0x02c5f733, "remu\ta4,a1,a2"],
  ["rv32ua-p-amoadd_w", 0x800001a4, 0x06b6a72f, "amoadd.w.aqrl\ta4,a1,(a3)"],
  ["rv32ua-p-amoand_w", 0x800001c8, 0x60b6a72f, "amoand.w\ta4,a1,(a3)"],
  ["rv32ua-p-amomax_w", 0x80000200, 0xa4b6a72f, "amomax.w.aq\ta4,a1,(a3)"],
  ["rv32ua-p-amomaxu_w", 0x800001cc, 0xe0b6a72f, "amomaxu.w\ta4,a1,(a3)"],
  ["rv32ua-p-amomin_w", 0x800001cc, 0x80b6a72f, "amomin.w\ta4,a1,(a3)"],
  ["rv32ua-p-amominu_w", 0x800001cc, 0xc0b6a72f, "amominu.w\ta4,a1,(a3)"],
  ["rv32ua-p-amoor_w", 0x800001c8, 0x40b6a72f, "amoor.w\ta4,a1,(a3)"],
  ["rv32ua-p-amoswap_w", 0x800001c8, 0x08b6a72f, "amoswap.w\ta4,a1,(a3)"],
  ["rv32ua-p-amoxor_w", 0x800001d0, 0x20b6a72f, "amoxor.w\ta4,a1,(a3)"],
  ["rv32ua-p-lrsc", 0x800001f0, 0x1005272f, "lr.w\ta4,(a0)"],
  ["rv32ua-p-lrsc", 0x800001f8, 0x18e5272f, "sc.w\ta4,a4,(a0)"],
  ["rv32mi-p-breakpoint", 0x800001c0, 0x7a0025f3, "csrr\ta1,tselect"],
  ["rv32mi-p-breakpoint", 0x800001d0, 0x7a261073, "csrw\ttdata2,a2"],
  ["rv32mi-p-breakpoint", 0x800001e0, 0x7a1025f3, "csrr\ta1,tdata1"],
  ["rv32mi-p-pmpaddr", 0x800001a8, 0x3b029073, "csrw\tpmpaddr0,t0"],
  ["rv32mi-p-pmpaddr", 0x800001c4, 0x3a0c6073, "csrs\tpmpcfg0,24"],
] as const;

describe("GNU objdump disassembly", () => {
  it.each(objdumpTable)("matches objdump from %s at %i", (source, pc, word, expected) => {
    const dump = readFileSync(
      new URL(`../fixtures/riscv-tests/${source}.dump`, import.meta.url),
      "utf8",
    );
    const line = dump.split("\n").find((line) => line.startsWith(`${pc.toString(16)}:`));
    expect(line).toBeDefined();
    const columns = line!.trim().split(/\s+/);
    expect(columns[1]).toBe(word.toString(16).padStart(8, "0"));
    const assembly = columns
      .slice(2)
      .join("\t")
      .split(/\t[<#]/)[0];
    expect(assembly).toBe(expected);
    expect(disassemble(word, pc)).toBe(expected);
  });
});
