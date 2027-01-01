#!/usr/bin/env python3
"""Static preflight for a browser iOS runtime; this does not execute the IPA."""
from __future__ import annotations

import argparse
import hashlib
import plistlib
import struct
import sys
import zipfile
from pathlib import PurePosixPath

ARM64 = 0x0100000C
ARM64E_SUBTYPE = 2
LC_MAIN = 0x80000028
LC_DYLD_CHAINED_FIXUPS = 0x80000034
LC_ENCRYPTION_INFO = 0x21
LC_ENCRYPTION_INFO_64 = 0x2C
MAX_IPA_BYTES = 128 * 1024 * 1024
FAT_MAGIC = bytes.fromhex("cafebabe")
FAT_MAGIC_64 = bytes.fromhex("cafebabf")
MACHO_64_LE = bytes.fromhex("cffaedfe")
MACHO_64_BE = bytes.fromhex("feedfacf")


def macho_slices(data: bytes) -> list[tuple[int, int, bytes]]:
    """Return (cpu_type, cpu_subtype, slice_bytes) for thin/fat Mach-O images."""
    if len(data) < 28:
        raise ValueError("Executable is too small to be a Mach-O image.")

    magic = data[:4]
    if magic in (FAT_MAGIC, FAT_MAGIC_64):
        is_64 = magic == FAT_MAGIC_64
        count = struct.unpack_from(">I", data, 4)[0]
        entry_size = 32 if is_64 else 20
        if count < 1 or count > 64 or 8 + count * entry_size > len(data):
            raise ValueError("Invalid universal Mach-O header.")
        result = []
        for index in range(count):
            offset = 8 + index * entry_size
            if is_64:
                cpu, subtype, start, size, _align, _reserved = struct.unpack_from(">iiQQII", data, offset)
            else:
                cpu, subtype, start, size, _align = struct.unpack_from(">iiIII", data, offset)
            if start + size > len(data):
                raise ValueError("Universal Mach-O slice exceeds executable size.")
            result.append((cpu, subtype, data[start:start + size]))
        return result

    if magic == MACHO_64_LE:
        endian = "<"
    elif magic == MACHO_64_BE:
        endian = ">"
    else:
        raise ValueError(f"Unsupported Mach-O magic: {magic.hex()}")

    cpu, subtype, _filetype, _ncmds, _sizeofcmds, _flags = struct.unpack_from(endian + "iiIIII", data, 4)
    return [(cpu, subtype, data)]


def inspect_arm64_slice(data: bytes) -> dict[str, object]:
    magic = data[:4]
    if magic == MACHO_64_LE:
        endian = "<"
    elif magic == MACHO_64_BE:
        endian = ">"
    else:
        raise ValueError("ARM64 slice is not a 64-bit Mach-O image.")

    _magic, _cpu, _subtype, _filetype, ncmds, sizeofcmds, _flags, _reserved = struct.unpack_from(
        endian + "IiiIIIII", data, 0
    )
    command_offset = 32
    command_end = command_offset + sizeofcmds
    if ncmds > 100000 or command_end > len(data):
        raise ValueError("Invalid Mach-O load-command table.")

    has_main = False
    has_chained_fixups = False
    cryptids: list[int] = []
    for _ in range(ncmds):
        if command_offset + 8 > command_end:
            raise ValueError("Truncated Mach-O load command.")
        command, command_size = struct.unpack_from(endian + "II", data, command_offset)
        if command_size < 8 or command_offset + command_size > command_end:
            raise ValueError("Invalid Mach-O load-command size.")
        if command == LC_MAIN:
            has_main = True
        elif command == LC_DYLD_CHAINED_FIXUPS:
            has_chained_fixups = True
        elif command in (LC_ENCRYPTION_INFO, LC_ENCRYPTION_INFO_64):
            if command_size >= 20:
                cryptids.append(struct.unpack_from(endian + "I", data, command_offset + 16)[0])
        command_offset += command_size

    return {
        "lc_main": has_main,
        "chained_fixups": has_chained_fixups,
        "cryptids": cryptids,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("ipa")
    parser.add_argument("--expected-sha256", required=True)
    parser.add_argument("--expected-bundle-id", required=True)
    args = parser.parse_args()

    with open(args.ipa, "rb") as source:
        raw = source.read()
    digest = hashlib.sha256(raw).hexdigest()
    if digest.lower() != args.expected_sha256.lower():
        raise SystemExit(f"SHA-256 mismatch: got {digest}")

    checks: dict[str, bool] = {
        "release_digest": True,
        "archive_size_under_128_mib": len(raw) <= MAX_IPA_BYTES,
    }
    print(f"IPA bytes: {len(raw)}")
    print(f"SHA-256: {digest}")

    with zipfile.ZipFile(args.ipa) as archive:
        bad_member = archive.testzip()
        if bad_member:
            raise SystemExit(f"Corrupt ZIP member: {bad_member}")
        app_infos = [
            name for name in archive.namelist()
            if name.startswith("Payload/") and name.endswith(".app/Info.plist")
        ]
        if len(app_infos) != 1:
            raise SystemExit(f"Expected exactly one main app Info.plist; found {len(app_infos)}")
        info_path = app_infos[0]
        app_dir = info_path[:-len("Info.plist")]
        info = plistlib.loads(archive.read(info_path))

        bundle_id = info.get("CFBundleIdentifier")
        executable_name = info.get("CFBundleExecutable")
        minimum_os = info.get("MinimumOSVersion", "unknown")
        platforms = info.get("CFBundleSupportedPlatforms", [])
        device_platform = info.get("DTPlatformName") == "iphoneos" or "iPhoneOS" in platforms

        checks["expected_bundle_id"] = bundle_id == args.expected_bundle_id
        checks["device_ipa"] = device_platform
        checks["main_executable_declared"] = isinstance(executable_name, str) and bool(executable_name)

        print(f"Bundle ID: {bundle_id}")
        print(f"Minimum iOS: {minimum_os}")
        print(f"Platform: {info.get('DTPlatformName', platforms)}")
        print(f"Executable: {executable_name}")

        if not checks["expected_bundle_id"]:
            raise SystemExit(f"Unexpected bundle identifier: {bundle_id!r}")
        if not checks["main_executable_declared"]:
            raise SystemExit("CFBundleExecutable is missing or invalid.")

        executable_path = str(PurePosixPath(app_dir) / executable_name)
        if executable_path not in archive.namelist():
            raise SystemExit(f"Main executable not found in archive: {executable_path}")
        executable = archive.read(executable_path)

    slices = macho_slices(executable)
    arm_slices = [(cpu, subtype, image) for cpu, subtype, image in slices if cpu == ARM64]
    non_arm64e_slices = [item for item in arm_slices if (item[1] & 0x00FFFFFF) != ARM64E_SUBTYPE]
    checks["arm64_device_slice"] = bool(non_arm64e_slices)
    if non_arm64e_slices:
        _cpu, subtype, image = non_arm64e_slices[0]
        mach = inspect_arm64_slice(image)
        cryptids = mach["cryptids"]
        checks["not_encrypted"] = not cryptids or all(value == 0 for value in cryptids)
        checks["lc_main"] = bool(mach["lc_main"])
        checks["chained_fixups"] = bool(mach["chained_fixups"])
        print(f"ARM64 subtype: {subtype & 0x00FFFFFF}")
        print(f"LC_MAIN: {mach['lc_main']}")
        print(f"LC_DYLD_CHAINED_FIXUPS: {mach['chained_fixups']}")
        print(f"cryptid values: {cryptids if cryptids else 'no encryption load command'}")
    else:
        checks["not_encrypted"] = False
        checks["lc_main"] = False
        checks["chained_fixups"] = False
        print("No plain ARM64 device slice found (ARM64e-only or non-ARM64 binary).")

    for name, passed in checks.items():
        print(f"{'PASS' if passed else 'BLOCK'} {name}")

    ready = all(checks.values())
    print("WEBSIM_STATIC_PREFLIGHT=" + ("PASS" if ready else "BLOCKED"))
    print("Note: a passing preflight does not prove that KSign's iOS APIs or signing workflows run correctly.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, zipfile.BadZipFile, plistlib.InvalidFileException, struct.error, ValueError) as error:
        print(f"PRE-FLIGHT ERROR: {error}", file=sys.stderr)
        raise SystemExit(2)
