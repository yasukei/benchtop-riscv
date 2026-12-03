import { Terminal } from "@xterm/headless";
import { expect, it, vi } from "vitest";
import { GuestConsole } from "./guest-console.js";

it("renders split UTF-8, carriage returns and BusyBox line edits from UART bytes", async () => {
  const terminal = new Terminal({ allowProposedApi: true, convertEol: true });
  const console = new GuestConsole(vi.fn());
  const detach = console.attach(terminal);
  const encoder = new TextEncoder();
  const write = (text: string) => console.write(encoder.encode(text));
  const output = encoder.encode("starting…");
  try {
    console.write(output.subarray(0, -1));
    console.write(output.subarray(-1));
    await new Promise<void>((resolve) => terminal.write("", resolve));
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("starting…");
    write("\rready\x1b[K\n# echp");
    write("\b");
    write("o 1\x1b[1D2");
    await new Promise<void>((resolve) => terminal.write("", resolve));
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("ready");
    expect(terminal.buffer.active.getLine(1)?.translateToString(true)).toBe("# echo 2");

    write("\r\n# café");
    await new Promise<void>((resolve) => terminal.write("", resolve));
    expect(terminal.buffer.active.getLine(2)?.translateToString(true)).toBe("# café");

    console.reset();
    write("new boot");
    await new Promise<void>((resolve) => terminal.write("", resolve));
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("new boot");
    expect(terminal.buffer.active.getLine(1)?.translateToString(true)).toBe("");
  } finally {
    detach();
    terminal.dispose();
  }
});

it("encodes terminal key sequences and pasted Unicode as UART bytes", () => {
  const terminal = new Terminal();
  const send = vi.fn();
  const console = new GuestConsole(send);
  const detach = console.attach(terminal);
  try {
    terminal.input("\x1b[D\x7f\x03\r");
    expect(send).toHaveBeenNthCalledWith(1, Uint8Array.of(27, 91, 68, 127, 3, 13));
    terminal.input("é");
    expect(send).toHaveBeenNthCalledWith(2, Uint8Array.of(195, 169));
    detach();
    terminal.input("ignored");
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    terminal.dispose();
  }
});
