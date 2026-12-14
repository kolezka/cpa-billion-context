"""Tests for scripts/release/verify_archives.py using synthetic native headers."""

import hashlib
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import warnings
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SCRIPT = REPO / "scripts" / "release" / "verify_archives.py"
VERSION = "0.1.1"
TARGETS = [(goos, goarch) for goos in ("linux", "darwin", "windows") for goarch in ("amd64", "arm64")]
LIB_NAMES = {"linux": "bili-executor.so", "darwin": "bili-executor.dylib", "windows": "bili-executor.dll"}
MARKER = b"SYNTHETIC-LIBRARY-PAYLOAD"


def elf(goarch):
    machine = {"amd64": 0x3E, "arm64": 0xB7}[goarch]
    ident = b"\x7fELF" + bytes([2, 1, 1, 0]) + bytes(8)
    header = ident + struct.pack("<HHIQQQIHHHHHH", 3, machine, 1, 0, 64, 0, 0, 64, 56, 0, 64, 0, 0)
    return header + MARKER


def macho(goarch):
    cputype = {"amd64": 0x01000007, "arm64": 0x0100000C}[goarch]
    return struct.pack("<IiiIIIII", 0xFEEDFACF, cputype, 3, 6, 0, 0, 0, 0) + MARKER


def pe(goarch, characteristics=0x2022):
    machine = {"amd64": 0x8664, "arm64": 0xAA64}[goarch]
    dos = bytearray(64)
    dos[0:2] = b"MZ"
    struct.pack_into("<I", dos, 0x3C, 64)
    coff = struct.pack("<HHIIIHH", machine, 0, 0, 0, 0, 240, characteristics)
    optional = struct.pack("<H", 0x20B) + bytes(238)
    return bytes(dos) + b"PE\0\0" + coff + optional + MARKER


def native(goos, goarch):
    return {"linux": elf, "darwin": macho, "windows": pe}[goos](goarch)


def archive_name(goos, goarch, version=VERSION):
    return f"bili-executor_{version}_{goos}_{goarch}.zip"


def write_zip(path, members):
    path.parent.mkdir(parents=True, exist_ok=True)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")  # duplicate member names are deliberate in one test
        with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED) as archive:
            for name, data in members:
                archive.writestr(name, data)


class VerifyArchivesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.downloads = self.tmp / "downloads"
        self.downloads.mkdir()
        self.output = self.tmp / "release"
        self.license = (REPO / "LICENSE").read_bytes()
        self.license_host = (REPO / "plugin" / "LICENSE.host").read_bytes()

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def members(self, goos, goarch):
        return [
            (LIB_NAMES[goos], native(goos, goarch)),
            ("LICENSE", self.license),
            ("LICENSE.host", self.license_host),
        ]

    def write_valid_set(self, flat=False, overrides=None, skip=()):
        overrides = overrides or {}
        for goos, goarch in TARGETS:
            if (goos, goarch) in skip:
                continue
            name = archive_name(goos, goarch)
            path = self.downloads / name if flat else self.downloads / name[: -len(".zip")] / name
            write_zip(path, overrides.get((goos, goarch), self.members(goos, goarch)))

    def run_gate(self, version=VERSION):
        return subprocess.run(
            [sys.executable, "-I", str(SCRIPT), version, str(self.downloads), str(self.output)],
            cwd=REPO,
            capture_output=True,
            text=True,
            check=False,
        )

    def assert_rejected(self, result, fragment):
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn(fragment, result.stderr)
        self.assertFalse(self.output.exists(), "output must not be created on failure")

    def assert_staged(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        expected = sorted(archive_name(goos, goarch) for goos, goarch in TARGETS)
        self.assertEqual(sorted(p.name for p in self.output.iterdir()), sorted(expected + ["checksums.txt"]))
        lines = (self.output / "checksums.txt").read_text().splitlines()
        self.assertEqual(
            lines,
            [f"{hashlib.sha256((self.output / name).read_bytes()).hexdigest()}  {name}" for name in expected],
        )
        for name in expected:
            source = next(self.downloads.rglob(name))
            self.assertEqual((self.output / name).read_bytes(), source.read_bytes())

    def test_accepts_artifact_directories(self):
        self.write_valid_set()
        self.assert_staged(self.run_gate())

    def test_accepts_flat_zips(self):
        self.write_valid_set(flat=True)
        self.assert_staged(self.run_gate())

    def test_rejects_missing_windows_arm64(self):
        self.write_valid_set(skip={("windows", "arm64")})
        self.assert_rejected(self.run_gate(), archive_name("windows", "arm64"))

    def test_rejects_duplicate_archive(self):
        self.write_valid_set()
        name = archive_name("linux", "amd64")
        shutil.copy(self.downloads / name[: -len(".zip")] / name, self.downloads / name)
        self.assert_rejected(self.run_gate(), "duplicate archive")

    def test_rejects_unexpected_archive(self):
        self.write_valid_set()
        write_zip(self.downloads / archive_name("linux", "amd64", "0.1.0"), self.members("linux", "amd64"))
        self.assert_rejected(self.run_gate(), "unexpected file")

    def test_rejects_duplicate_member(self):
        members = self.members("darwin", "arm64") + [("LICENSE", self.license)]
        self.write_valid_set(overrides={("darwin", "arm64"): members})
        self.assert_rejected(self.run_gate(), "duplicate member")

    def test_rejects_swapped_elf_architecture(self):
        members = self.members("linux", "amd64")
        members[0] = ("bili-executor.so", elf("arm64"))
        self.write_valid_set(overrides={("linux", "amd64"): members})
        self.assert_rejected(self.run_gate(), "machine")

    def test_rejects_swapped_macho_architecture(self):
        members = self.members("darwin", "amd64")
        members[0] = ("bili-executor.dylib", macho("arm64"))
        self.write_valid_set(overrides={("darwin", "amd64"): members})
        self.assert_rejected(self.run_gate(), "CPU type")

    def test_rejects_swapped_pe_architecture(self):
        members = self.members("windows", "arm64")
        members[0] = ("bili-executor.dll", pe("amd64"))
        self.write_valid_set(overrides={("windows", "arm64"): members})
        self.assert_rejected(self.run_gate(), "machine")

    def test_rejects_pe_without_dll_characteristic(self):
        members = self.members("windows", "amd64")
        members[0] = ("bili-executor.dll", pe("amd64", characteristics=0x0022))
        self.write_valid_set(overrides={("windows", "amd64"): members})
        self.assert_rejected(self.run_gate(), "IMAGE_FILE_DLL")

    def test_rejects_wrong_library_format(self):
        members = self.members("windows", "amd64")
        members[0] = ("bili-executor.dll", elf("amd64"))
        self.write_valid_set(overrides={("windows", "amd64"): members})
        self.assert_rejected(self.run_gate(), "not a PE")

    def test_rejects_library_outside_root(self):
        members = self.members("linux", "arm64")
        members[0] = ("lib/bili-executor.so", members[0][1])
        self.write_valid_set(overrides={("linux", "arm64"): members})
        self.assert_rejected(self.run_gate(), "members")

    def test_rejects_missing_license_host(self):
        members = self.members("linux", "arm64")[:2]
        self.write_valid_set(overrides={("linux", "arm64"): members})
        self.assert_rejected(self.run_gate(), "members")

    def test_rejects_modified_license(self):
        members = self.members("darwin", "amd64")
        members[1] = ("LICENSE", self.license.replace(b"MIT", b"XYZ", 1))
        self.write_valid_set(overrides={("darwin", "amd64"): members})
        self.assert_rejected(self.run_gate(), "LICENSE differs")

    def test_rejects_crlf_license(self):
        members = self.members("windows", "amd64")
        members[2] = ("LICENSE.host", self.license_host.replace(b"\n", b"\r\n"))
        self.write_valid_set(overrides={("windows", "amd64"): members})
        self.assert_rejected(self.run_gate(), "LICENSE.host differs")

    def test_rejects_corrupted_member_data(self):
        self.write_valid_set(flat=True)
        path = self.downloads / archive_name("linux", "amd64")
        data = bytearray(path.read_bytes())
        offset = data.index(MARKER)
        data[offset] ^= 0xFF
        path.write_bytes(bytes(data))
        self.assert_rejected(self.run_gate(), "CRC")

    def test_rejects_existing_output(self):
        self.write_valid_set()
        self.output.mkdir()
        sentinel = self.output / "keep.txt"
        sentinel.write_text("keep")
        result = self.run_gate()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("already exists", result.stderr)
        self.assertEqual([p.name for p in self.output.iterdir()], ["keep.txt"])

    def test_rejects_invalid_version(self):
        self.write_valid_set()
        result = self.run_gate(version="v0.1.1")
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
