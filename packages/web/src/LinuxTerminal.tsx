import { Terminal } from "@xterm/xterm";
import { useEffect, useRef } from "react";
import type { GuestConsole } from "./guest-console.js";
import "@xterm/xterm/css/xterm.css";

export function LinuxTerminal({
  guestConsole,
  inputEnabled,
}: {
  guestConsole: GuestConsole;
  inputEnabled: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal>(null);

  useEffect(() => {
    if (!host.current) return;
    const emulator = new Terminal({
      cols: 80,
      rows: 18,
      convertEol: true,
      disableStdin: true,
      screenReaderMode: true,
      theme: { background: "#101720", foreground: "#e6ebf2" },
    });
    // Tab and Shift+Tab navigate the page. Ctrl+I sends Tab to BusyBox.
    emulator.attachCustomKeyEventHandler((event) => event.key !== "Tab");
    emulator.open(host.current);
    emulator.textarea?.setAttribute("aria-describedby", "terminal-help");
    terminal.current = emulator;
    const detach = guestConsole.attach(emulator);
    return () => {
      detach();
      emulator.dispose();
      terminal.current = null;
    };
  }, [guestConsole]);

  useEffect(() => {
    if (terminal.current) terminal.current.options.disableStdin = !inputEnabled;
  }, [guestConsole, inputEnabled]);

  return (
    <section aria-labelledby="terminal-heading" className="panel">
      <h2 id="terminal-heading">Linux terminal</h2>
      <p id="terminal-help">
        Type while Linux is running. Use Tab to move focus and Ctrl+I for shell completion.
      </p>
      <div className="terminal-viewport">
        <div className="terminal" ref={host} />
      </div>
    </section>
  );
}
