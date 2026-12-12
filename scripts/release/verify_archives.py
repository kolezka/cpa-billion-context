#!/usr/bin/env python3
"""Aggregate release gate: verifies all six native release ZIPs, then stages them.

Usage: python3 scripts/release/verify_archives.py VERSION DOWNLOAD_DIRECTORY OUTPUT_DIRECTORY

DOWNLOAD_DIRECTORY holds `gh run download` results: one directory per artifact, or
flat ZIPs. OUTPUT_DIRECTORY must not exist. It is created only after every archive
passes, and receives the six ZIPs plus a sha256sum-format checksums.txt.
Exit codes: 0 staged, 1 verification failed, 2 usage error.
"""

import hashlib
import io
import os
import re
import struct
import sys
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
VERSION_PATTERN = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?")
TARGETS = [(goos, goarch) for goos in ("linux", "darwin", "windows") for goarch in ("amd64", "arm64")]
LIBRARY_NAMES = {"linux": "bili-executor.so", "darwin": "bili-executor.dylib", "windows": "bili-executor.dll"}
MAX_MEMBER_BYTES = 512 * 1024 * 1024

ELF_MACHINES = {"amd64": 0x3E, "arm64": 0xB7}
ELF_ET_DYN = 3
MACHO_MAGIC_64 = 0xFEEDFACF
MACHO_CPU_TYPES = {"amd64": 0x01000007, "arm64": 0x0100000C}
MACHO_MH_DYLIB = 6
PE_MACHINES = {"amd64": 0x8664, "arm64": 0xAA64}
PE_IMAGE_FILE_EXECUTABLE_IMAGE = 0x0002
PE_IMAGE_FILE_DLL = 0x2000
PE_OPTIONAL_MAGIC_PE32_PLUS = 0x20B


class VerificationError(Exception):
    pass


def archive_name(version, goos, goarch):
    return f"bili-executor_{version}_{goos}_{goarch}.zip"


def check_elf(data, goarch):
    if len(data) < 64 or data[:4] != b"\x7fELF":
        raise VerificationError("not an ELF file")
    if data[4] != 2 or data[5] != 1:
        raise VerificationError(f"ELF class/data is {data[4]}/{data[5]}, expected 64-bit little-endian (2/1)")
    e_type, e_machine = struct.unpack_from("<HH", data, 16)
    if e_type != ELF_ET_DYN:
        raise VerificationError(f"ELF type is {e_type}, expected ET_DYN shared object ({ELF_ET_DYN})")
    if e_machine != ELF_MACHINES[goarch]:
        raise VerificationError(f"ELF machine is {e_machine:#x}, expected {ELF_MACHINES[goarch]:#x} for {goarch}")


def check_macho(data, goarch):
    if len(data) < 32 or struct.unpack_from("<I", data, 0)[0] != MACHO_MAGIC_64:
        raise VerificationError("not a thin 64-bit little-endian Mach-O file")
    cputype, _, filetype = struct.unpack_from("<iiI", data, 4)
    if cputype != MACHO_CPU_TYPES[goarch]:
        raise VerificationError(f"Mach-O CPU type is {cputype:#x}, expected {MACHO_CPU_TYPES[goarch]:#x} for {goarch}")
    if filetype != MACHO_MH_DYLIB:
        raise VerificationError(f"Mach-O file type is {filetype}, expected MH_DYLIB ({MACHO_MH_DYLIB})")


def check_pe(data, goarch):
    if len(data) < 64 or data[:2] != b"MZ":
        raise VerificationError("not a PE file (missing MZ header)")
    pe_offset = struct.unpack_from("<I", data, 0x3C)[0]
    if pe_offset + 24 + 2 > len(data) or data[pe_offset : pe_offset + 4] != b"PE\0\0":
        raise VerificationError("not a PE file (missing PE signature)")
    machine, _, _, _, _, optional_size, characteristics = struct.unpack_from("<HHIIIHH", data, pe_offset + 4)
    if machine != PE_MACHINES[goarch]:
        raise VerificationError(f"PE machine is {machine:#x}, expected {PE_MACHINES[goarch]:#x} for {goarch}")
    if not characteristics & PE_IMAGE_FILE_DLL:
        raise VerificationError(f"PE characteristics {characteristics:#x} lack IMAGE_FILE_DLL")
    if not characteristics & PE_IMAGE_FILE_EXECUTABLE_IMAGE:
        raise VerificationError(f"PE characteristics {characteristics:#x} lack IMAGE_FILE_EXECUTABLE_IMAGE")
    optional_magic = struct.unpack_from("<H", data, pe_offset + 24)[0] if optional_size >= 2 else None
    if optional_magic != PE_OPTIONAL_MAGIC_PE32_PLUS:
        raise VerificationError(f"PE optional header magic is {optional_magic!r}, expected PE32+ (0x20b)")


LIBRARY_CHECKS = {"linux": check_elf, "darwin": check_macho, "windows": check_pe}


def read_member(archive, info):
    if info.flag_bits & 0x1:
        raise VerificationError(f"member {info.filename} is encrypted")
    if info.is_dir() or (info.external_attr >> 16) & 0o170000 not in (0, 0o100000):
        raise VerificationError(f"member {info.filename} is not a regular file")
    if info.file_size > MAX_MEMBER_BYTES:
        raise VerificationError(f"member {info.filename} declares {info.file_size} bytes, limit {MAX_MEMBER_BYTES}")
    try:
        with archive.open(info) as stream:
            data = stream.read(MAX_MEMBER_BYTES + 1)
    except (zipfile.BadZipFile, zipfile.LargeZipFile, NotImplementedError, OSError, EOFError) as error:
        raise VerificationError(f"member {info.filename} failed to read (CRC or data error): {error}") from error
    if len(data) != info.file_size:
        raise VerificationError(f"member {info.filename} is {len(data)} bytes, header says {info.file_size}")
    return data


def verify_archive(archive_bytes, goos, goarch, notices):
    library = LIBRARY_NAMES[goos]
    expected = sorted([library, *notices])
    try:
        archive = zipfile.ZipFile(io.BytesIO(archive_bytes))
    except zipfile.BadZipFile as error:
        raise VerificationError(f"not a valid ZIP: {error}") from error
    with archive:
        infos = archive.infolist()
        names = [info.filename for info in infos]
        duplicates = sorted({name for name in names if names.count(name) > 1})
        if duplicates:
            raise VerificationError(f"duplicate member(s): {', '.join(duplicates)}")
        if sorted(names) != expected:
            raise VerificationError(f"members are {sorted(names)}, expected exactly {expected}")
        contents = {info.filename: read_member(archive, info) for info in infos}
    for name, reference in notices.items():
        if contents[name] != reference:
            raise VerificationError(f"{name} differs from the repository copy")
    LIBRARY_CHECKS[goos](contents[library], goarch)


def collect_archives(download_dir, expected_names):
    """Maps archive name to path; accepts flat ZIPs or one directory per artifact."""
    found = {}
    errors = []

    def add(path):
        if path.is_symlink() or not path.is_file():
            errors.append(f"{path}: not a regular file")
        elif path.name not in expected_names:
            errors.append(f"{path}: unexpected file")
        elif path.name in found:
            errors.append(f"{path}: duplicate archive {path.name} (also {found[path.name]})")
        else:
            found[path.name] = path

    for entry in sorted(download_dir.iterdir()):
        if entry.is_dir() and not entry.is_symlink():
            for child in sorted(entry.iterdir()):
                if child.name != f"{entry.name}.zip":
                    errors.append(f"{child}: unexpected file (artifact {entry.name} must hold only {entry.name}.zip)")
                else:
                    add(child)
        else:
            add(entry)
    for name in sorted(expected_names - found.keys()):
        errors.append(f"missing archive {name}")
    return found, errors


def load_notices():
    notices = {"LICENSE": REPO / "LICENSE", "LICENSE.host": REPO / "plugin" / "LICENSE.host"}
    loaded = {}
    for name, path in notices.items():
        data = path.read_bytes()
        # The reference must be canonical: a CRLF checkout would accept CRLF archives.
        if b"\r" in data:
            raise VerificationError(f"reference {path} contains CR bytes; use an LF checkout")
        loaded[name] = data
    return loaded


def stage(output_dir, verified):
    output_dir.mkdir()  # raises FileExistsError if it appeared since the precheck
    lines = []
    for name in sorted(verified):
        data = verified[name]
        with open(output_dir / name, "xb") as handle:
            handle.write(data)
        lines.append(f"{hashlib.sha256(data).hexdigest()}  {name}\n")
    # checksums.txt is written last, so its presence marks a complete stage.
    with open(output_dir / "checksums.txt.tmp", "x", encoding="ascii", newline="\n") as handle:
        handle.writelines(lines)
    os.replace(output_dir / "checksums.txt.tmp", output_dir / "checksums.txt")


def main(argv):
    if len(argv) != 4:
        print(f"usage: {argv[0]} VERSION DOWNLOAD_DIRECTORY OUTPUT_DIRECTORY", file=sys.stderr)
        return 2
    version, download_dir, output_dir = argv[1], Path(argv[2]), Path(argv[3])
    if not VERSION_PATTERN.fullmatch(version):
        print(f"verify-archives: version '{version}' is not <major>.<minor>.<patch>[-prerelease]", file=sys.stderr)
        return 2
    if not download_dir.is_dir():
        print(f"verify-archives: download directory {download_dir} does not exist", file=sys.stderr)
        return 2
    if output_dir.exists() or output_dir.is_symlink():
        print(f"verify-archives: output {output_dir} already exists", file=sys.stderr)
        return 1

    try:
        notices = load_notices()
    except (OSError, VerificationError) as error:
        print(f"verify-archives: {error}", file=sys.stderr)
        return 1

    names = {archive_name(version, goos, goarch): (goos, goarch) for goos, goarch in TARGETS}
    found, errors = collect_archives(download_dir, set(names))
    verified = {}
    for name, path in sorted(found.items()):
        # Verify and stage the same bytes, so the file cannot change in between.
        data = path.read_bytes()
        try:
            verify_archive(data, *names[name], notices)
        except VerificationError as error:
            errors.append(f"{name}: {error}")
            continue
        verified[name] = data

    if errors:
        for error in errors:
            print(f"verify-archives: {error}", file=sys.stderr)
        print(f"verify-archives: FAILED, {len(errors)} problem(s); nothing staged", file=sys.stderr)
        return 1

    try:
        stage(output_dir, verified)
    except FileExistsError:
        print(f"verify-archives: output {output_dir} already exists", file=sys.stderr)
        return 1
    print(f"verify-archives: verified and staged {len(verified)} archives in {output_dir}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
