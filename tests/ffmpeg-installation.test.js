const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

// 本体を実行せず、インストーラーから展開関数だけを取り出してダミーZIPに適用する
const extractionHarness = `
param([string]$InstallerPath, [string]$WorkDirectory, [string]$EntryName)
$ErrorActionPreference = 'Stop'
try {
  $ast = [System.Management.Automation.Language.Parser]::ParseFile($InstallerPath, [ref]$null, [ref]$null)
  $definition = $ast.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
      $node.Name -eq 'Expand-FfmpegArchiveEntry'
  }, $true)
  if (-not $definition) { throw 'Expand-FfmpegArchiveEntry was not found.' }
  . ([scriptblock]::Create($definition.Extent.Text))

  $source = Join-Path $WorkDirectory 'source'
  $archive = Join-Path $WorkDirectory 'ffmpeg.zip'
  $destination = Join-Path $WorkDirectory 'ffmpeg.exe'
  # 展開関数自身のアセンブリ読み込みも検証するため、ZIP作成は別プロセスで行う
  $createZip = {
    param($Source, $Archive, $EntryName)
    Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::Open($Archive, 'Create')
    try {
      foreach ($name in @('ffmpeg-8.1.2-essentials_build/doc/ffmpeg.exe', $EntryName)) {
        $file = if ($name -eq $EntryName) { 'payload' } else { 'decoy' }
        [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $Source $file), $name)
      }
    } finally {
      $zip.Dispose()
    }
  }
  powershell -NoProfile -ExecutionPolicy Bypass -Command $createZip -args $source, $archive, $EntryName
  if ($LASTEXITCODE -ne 0) { throw 'Failed to create the test archive.' }

  Expand-FfmpegArchiveEntry $archive $destination
  # ハンドルが残っていれば、ここで排他オープンに失敗する
  foreach ($path in @($archive, $destination)) {
    [System.IO.File]::Open($path, 'Open', 'ReadWrite', 'None').Dispose()
  }
  [Console]::Out.Write("PS$($PSVersionTable.PSVersion.Major)")
  exit 0
} catch {
  [Console]::Out.Write($_.Exception.Message)
  exit 1
}
`;

function runExtraction(entryName, verify) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'socialdeck-ffmpeg-test-'));
  try {
    const payload = Buffer.alloc(256 * 1024, 'ffmpeg-payload');
    const harnessPath = path.join(directory, 'harness.ps1');
    fs.mkdirSync(path.join(directory, 'source'));
    fs.writeFileSync(path.join(directory, 'source', 'payload'), payload);
    fs.writeFileSync(path.join(directory, 'source', 'decoy'), 'decoy');
    // BOMなしのUTF-8はWindows PowerShell 5.1でANSIとして読まれるため、BOMを付ける
    fs.writeFileSync(harnessPath, `\ufeff${extractionHarness}`);
    const result = spawnSync('powershell', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harnessPath,
      path.join(root, 'scripts', 'install-ffmpeg.ps1'), directory, entryName,
    ], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
    assert.ifError(result.error);
    verify(result, path.join(directory, 'ffmpeg.exe'), payload);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('pins and verifies the Windows FFmpeg distribution', () => {
  const installer = fs.readFileSync(path.join(root, 'scripts', 'install-ffmpeg.ps1'), 'utf8');
  assert.match(installer, /releases\/download\/\$version\/ffmpeg-\$version-essentials_build\.zip/);
  assert.match(installer, /db580001caa24ac104c8cb856cd113a87b0a443f7bdf47d8c12b1d740584a2ec/);
  assert.match(installer, /System\.Security\.Cryptography\.SHA256/);
  assert.match(installer, /Get-Sha256Hash \$archivePath/);
  assert.doesNotMatch(installer, /Get-FileHash/);
});

test('extracts the archive without the PowerShell Archive module', () => {
  const installer = fs.readFileSync(path.join(root, 'scripts', 'install-ffmpeg.ps1'), 'utf8');
  assert.doesNotMatch(installer, /Expand-Archive/);
  assert.match(installer, /System\.IO\.Compression\.ZipFile/);
});

test('extracts bin/ffmpeg.exe under Windows PowerShell 5.1', { skip: process.platform !== 'win32' }, () => {
  runExtraction('ffmpeg-8.1.2-essentials_build/bin/ffmpeg.exe', (result, destination, payload) => {
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout, 'PS5');
    assert.ok(fs.readFileSync(destination).equals(payload));
  });
});

test('rejects an archive without bin/ffmpeg.exe', { skip: process.platform !== 'win32' }, () => {
  runExtraction('ffmpeg-8.1.2-essentials_build/bin/ffprobe.exe', (result, destination) => {
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.stdout, 'The verified FFmpeg archive did not contain bin/ffmpeg.exe.');
    assert.equal(fs.existsSync(destination), false);
  });
});

test('packages only the verified binary and no deprecated FFmpeg wrappers', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies['ffmpeg-static'], undefined);
  assert.equal(pkg.dependencies['fluent-ffmpeg'], undefined);
  assert.ok(pkg.scripts['build-win'].startsWith('npm run ffmpeg:install:win'));
  assert.deepEqual(pkg.build.win.extraResources, [
    {
      from: 'vendor/ffmpeg/win32-x64/ffmpeg.exe',
      to: 'ffmpeg/ffmpeg.exe',
    },
    {
      from: 'vendor/ffmpeg/README.md',
      to: 'ffmpeg/README.md',
    },
  ]);
});
