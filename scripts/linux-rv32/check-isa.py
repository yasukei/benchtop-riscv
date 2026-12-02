"""Check executable instructions in the guest ELF files with cross objdump."""

import re
import stat
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

ELF_MAGIC = b"\x7fELF"
INSTRUCTION = re.compile(r"^\s*([0-9a-f]+):\s+([0-9a-f]+)\s+(\S+)")
DATA_DIRECTIVES = {".byte", ".short", ".word", ".dword"}


def check_elf(objdump, path, name, linux_image=None):
    with path.open("rb") as elf:
        header = elf.read(52)
    if (
        len(header) != 52
        or header[:7] != ELF_MAGIC + b"\x01\x01\x01"
        or struct.unpack_from("<H", header, 18)[0] != 243  # EM_RISCV
        or struct.unpack_from("<I", header, 36)[0] & 0xF  # RVC, float ABI, RVE
    ):
        raise SystemExit(f"{name}: expected RV32 ELF with ilp32 ABI and no RVC flag")

    ranges = ([],)
    if linux_image is not None:
        with linux_image.open("rb") as image:
            boot_header = image.read(64)
        if len(boot_header) != 64 or boot_header[48:60] != b"RISCV\0\0\0RSC\x05":
            raise SystemExit(f"{linux_image}: expected a 64-byte RISC-V boot header")
        entry = struct.unpack_from("<I", header, 24)[0]
        # EFI is disabled. Only the first word of the boot header is code.
        ranges = ([f"--stop-address={entry + 4}"], [f"--start-address={entry + 64}"])

    decoded = []
    for addresses in ranges:
        dump = subprocess.run(
            [objdump, "-d", "-z", "-w", "-M", "max,no-aliases", *addresses, path],
            check=True,
            stdout=subprocess.PIPE,
            text=True,
        )
        for line in dump.stdout.splitlines():
            match = INSTRUCTION.match(line)
            if match:
                address, encoding, mnemonic = match.groups()
                # GNU objdump uses RISC-V mapping symbols to identify embedded data.
                if mnemonic not in DATA_DIRECTIVES:
                    decoded.append((int(address, 16), encoding, line.strip()))

    zero_halves = {address for address, encoding, _ in decoded if encoding == "0000"}
    padding = 0
    for address, encoding, line in decoded:
        if len(encoding) != 4:
            continue
        # GNU ld also leaves aligned zero words between input text sections.
        # Objdump splits those words into two permanently illegal encodings.
        if encoding == "0000" and address % 2 == 0 and (address ^ 2) in zero_halves:
            padding += 1
            continue
        raise SystemExit(f"{name}: compressed instruction: {line}")

    instructions = len(decoded) - padding
    print(f"{name}: checked {instructions:,} instructions for compressed encodings")



def newc_files(path):
    """Read regular file bodies from Buildroot's newc archive without creating devices."""
    archive = path.read_bytes()
    offset = 0
    while True:
        header = archive[offset : offset + 110]
        if len(header) != 110 or header[:6] != b"070701":
            raise SystemExit(f"{path}: expected a newc cpio header at byte {offset}")

        mode = int(header[14:22], 16)
        size = int(header[54:62], 16)
        namesize = int(header[94:102], 16)
        name_end = offset + 110 + namesize
        if namesize == 0 or name_end > len(archive) or archive[name_end - 1] != 0:
            raise SystemExit(f"{path}: invalid entry name at byte {offset}")
        name = archive[offset + 110 : name_end - 1].decode()
        if name == "TRAILER!!!":
            return

        start = (name_end + 3) & ~3
        end = start + size
        if end > len(archive):
            raise SystemExit(f"{path}: truncated entry {name}")
        if stat.S_ISREG(mode):
            yield name.removeprefix("./"), archive[start:end]
        offset = (end + 3) & ~3


def main():
    objdump, rootfs, raw_image, vmlinux, *elf_paths = sys.argv[1:]
    check_elf(objdump, Path(vmlinux), "vmlinux", Path(raw_image))
    for elf in map(Path, elf_paths):
        check_elf(objdump, elf, elf.name)

    with tempfile.TemporaryDirectory() as directory:
        extracted = Path(directory) / "rootfs.elf"
        found_busybox = False
        for name, data in newc_files(Path(rootfs)):
            if data.startswith(ELF_MAGIC):
                extracted.write_bytes(data)
                check_elf(objdump, extracted, f"initramfs/{name}")
                found_busybox |= name in ("bin/busybox", "usr/bin/busybox")
        if not found_busybox:
            raise SystemExit("No BusyBox ELF was found in the initramfs")


if __name__ == "__main__":
    main()
