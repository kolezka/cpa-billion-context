"""Package one native build, then register the extracted library before publishing the ZIP."""

import json
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

from verify_archives import LIBRARY_NAMES, archive_name, load_notices, verify_archive


def main(version, goos, goarch, built, smoke, output):
    source = Path(built).resolve()
    name = archive_name(version, goos, goarch)
    archive = source.parent / name
    notices = load_notices()
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED) as z:
        z.write(source, LIBRARY_NAMES[goos])
        for member, data in notices.items():
            z.writestr(member, data)
    verify_archive(archive.read_bytes(), goos, goarch, notices)
    extracted = source.parent / "unpacked"
    with zipfile.ZipFile(archive) as z:
        library = z.extract(LIBRARY_NAMES[goos], extracted)
    env = {"BILI_CALLER_SCOPE": "0" * 64, "BILI_SIDECAR_URL": "http://127.0.0.1:14001"}
    if goos == "windows":
        # Do not let the runner's compiler PATH supply missing application DLLs.
        env.update(SystemRoot=os.environ["SystemRoot"], PATH=str(Path(os.environ["SystemRoot"]) / "System32"))
    response = subprocess.check_output([smoke, library], env=env, cwd=extracted, timeout=30)
    body = json.loads(response)
    expected = {"Name": "bili-executor", "Version": version, "GitHubRepository": "https://github.com/kolezka/cpa-billion-context"}
    metadata = body.get("result", {}).get("metadata", {})
    if body.get("ok") is not True or any(metadata.get(k) != v for k, v in expected.items()):
        raise SystemExit(f"registration mismatch: {body!r}")
    destination = Path(output) / name
    with archive.open("rb") as src, destination.open("xb") as dest:
        shutil.copyfileobj(src, dest)
    print(f"registered from ZIP: {goos}/{goarch} {metadata['Name']} {metadata['Version']} ({LIBRARY_NAMES[goos]})")


if __name__ == "__main__":
    main(*sys.argv[1:])
