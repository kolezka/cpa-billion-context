$ErrorActionPreference = 'Stop'
$version = '20261202'
switch ($env:RUNNER_ARCH) {
    'X64'   { $cpu = 'x86_64'; $sha256 = '89853ceeae5863c9e69b13576d0da910b586aff5b250a3a4c2951cd71b497158' }
    'ARM64' { $cpu = 'aarch64'; $sha256 = 'cd0f47fbc4ce22b9b584fc57e0b9a0107fca4230c462c26302415834fa880d0a' }
    default { throw "Unsupported Windows runner architecture: $env:RUNNER_ARCH" }
}
$name = "llvm-mingw-$version-ucrt-$cpu"
$zip = Join-Path $env:RUNNER_TEMP "$name.zip"
Invoke-WebRequest "https://github.com/mstorsjo/llvm-mingw/releases/download/$version/$name.zip" -OutFile $zip
if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $sha256) { throw 'LLVM-MinGW archive digest mismatch' }
tar.exe -xf $zip -C $env:RUNNER_TEMP
if ($LASTEXITCODE -ne 0) { throw 'Cannot extract LLVM-MinGW' }
$bin = Join-Path $env:RUNNER_TEMP "$name/bin"
$cc = "$cpu-w64-mingw32-clang"
& (Join-Path $bin "$cc.exe") --version
if ($LASTEXITCODE -ne 0) { throw 'Cannot run the pinned C compiler' }
$bin >> $env:GITHUB_PATH
"CC=$cc" >> $env:GITHUB_ENV
