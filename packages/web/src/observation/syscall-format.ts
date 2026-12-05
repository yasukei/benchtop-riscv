import type { SyscallArgumentCapture } from "@benchtop-riscv/core";
import { formatHex } from "../format.js";
import { linuxErrnoNames } from "./linux-rv32-numbers.js";
import { syscallDetails, syscallName, syscallReturnsAddress } from "./syscall-table.js";

function quoteBytes(bytes: Uint8Array): string {
  let text = '"';
  for (const byte of bytes) {
    switch (byte) {
      case 9:
        text += "\\t";
        break;
      case 10:
        text += "\\n";
        break;
      case 13:
        text += "\\r";
        break;
      case 34:
        text += '\\"';
        break;
      case 92:
        text += "\\\\";
        break;
      default:
        text +=
          byte >= 32 && byte <= 126
            ? String.fromCharCode(byte)
            : `\\x${byte.toString(16).padStart(2, "0")}`;
    }
  }
  return text + '"';
}

function formatCapture(address: number, capture: SyscallArgumentCapture): string {
  if (capture.status === "unreadable" && capture.bytes.length === 0) {
    return `${formatHex(address)} (unreadable)`;
  }
  const text = quoteBytes(capture.bytes);
  if (capture.status === "complete") return text;
  if (capture.status === "unreadable") {
    return `${formatHex(address)} ${text}… (unreadable suffix)`;
  }
  if (capture.originalLength === undefined) return `${text}… (truncated, length unknown)`;
  return `${text}… (truncated, ${capture.bytes.length} of ${capture.originalLength} bytes)`;
}

export function formatSyscall(
  words: readonly number[],
  captures?: readonly SyscallArgumentCapture[],
) {
  const number = words[7]!;
  const detail = syscallDetails(number);
  const args = detail?.args ?? ["a0", "a1", "a2", "a3", "a4", "a5"];
  return {
    name: syscallName(number),
    explanation: detail?.explanation,
    args: args.map((arg, index) => {
      const [name, format] = typeof arg === "string" ? [arg, undefined] : arg;
      const word = words[index]!;
      const capture = captures?.find((item) => item.argument === index);
      let value = formatHex(word);
      if (capture) value = formatCapture(word, capture);
      else if (format === "signed") value = String(word | 0);
      else if (format === "unsigned") value = String(word >>> 0);
      return { name, value };
    }),
  };
}

export function formatSyscallResult(word: number, syscallNumber: number): string {
  const signed = word | 0;
  if (signed < -4095 || (signed >= 0 && syscallReturnsAddress(syscallNumber))) {
    return formatHex(word);
  }
  const errno = linuxErrnoNames[-signed];
  return errno ? `${signed} ${errno}` : String(signed);
}
