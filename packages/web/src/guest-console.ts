interface TerminalPort {
  write(text: string): void;
  onData(listener: (text: string) => void): { dispose(): void };
}

/** Bridges the terminal emulator's text input and the UART's byte stream. */
export class GuestConsole {
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private connection: { terminal: TerminalPort; input: { dispose(): void } } | undefined;

  constructor(private readonly send: (bytes: Uint8Array) => void) {}

  attach(terminal: TerminalPort): () => void {
    this.connection?.input.dispose();
    const input = terminal.onData((text) => this.send(this.encoder.encode(text)));
    const connection = { terminal, input };
    this.connection = connection;
    return () => {
      input.dispose();
      if (this.connection === connection) this.connection = undefined;
    };
  }

  write(bytes: Uint8Array): void {
    const text = this.decoder.decode(bytes, { stream: true });
    if (text) this.connection?.terminal.write(text);
  }

  reset(): void {
    this.decoder.decode();
    // Queue a terminal reset so it runs after old UART data and before the new boot's output.
    this.connection?.terminal.write("\x1bc");
  }
}
