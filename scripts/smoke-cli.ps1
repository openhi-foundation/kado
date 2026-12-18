# Run with pwsh against local release artifacts. No published download or persistent PATH change.
param(
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [ValidatePattern('^\d+\.\d+\.\d+$')][string]$Previous
)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'Run the Windows smoke test on Windows.' }
$dist = Join-Path $PSScriptRoot '..\dist\cli'
$out = Join-Path $dist $Version
if (!(Get-Command winget.exe -ErrorAction SilentlyContinue)) {
    if (!$env:GITHUB_ACTIONS) { throw 'Install WinGet before running this smoke test.' }
    Install-Module Microsoft.WinGet.Client -Repository PSGallery -Force -Scope CurrentUser
    Repair-WinGetPackageManager -AllUsers
}
winget.exe validate --manifest (Join-Path $out 'winget')
if ($LASTEXITCODE -ne 0) { throw 'Invalid WinGet manifest.' }

$dir = Join-Path ([IO.Path]::GetTempPath()) "kado smoke $([Guid]::NewGuid())"
$original = @{}
foreach ($key in 'Path','KADO_DIST_BASE','KADO_ROOT','KADO_BIN','KADO_NO_PATH','KADO_HOME','KADO_STATE_DIR') {
    $original[$key] = [Environment]::GetEnvironmentVariable($key)
}
try {
    $env:KADO_ROOT = Join-Path $dir 'versions'
    $env:KADO_BIN = Join-Path $dir 'bin'
    $env:KADO_HOME = Join-Path $dir 'state'
    $env:KADO_STATE_DIR = $env:KADO_HOME
    $env:KADO_DIST_BASE = ([Uri]$dir).AbsoluteUri
    $env:KADO_NO_PATH = '1'
    $first = if ($Previous) { $Previous } else { $Version }
    foreach ($v in @($first, $Version) | Select-Object -Unique) {
        $target = Join-Path $dir "kado\releases\$v"
        $null = New-Item -ItemType Directory -Path $target -Force
        Copy-Item (Join-Path $dist "$v\kado-$v-windows-x64.exe") $target
    }
    Copy-Item (Join-Path $out 'install.sh') (Join-Path $dir 'kado')
    $installer = Join-Path $dist "$first\install.ps1"
    $file = Join-Path $dir "kado\releases\$first\kado-$first-windows-x64.exe"
    Set-Content -LiteralPath $file -Value 'corrupt'
    try {
        & $installer
        throw 'Accepted a bad download.'
    } catch {
        if ($_.Exception.Message -notmatch 'SHA-256') { throw }
    }
    Copy-Item (Join-Path $dist "$first\kado-$first-windows-x64.exe") $file -Force
    & $installer
    & $installer
    if ((Get-Command kado).Source -ne (Join-Path $env:KADO_BIN 'kado.exe')) { throw 'Wrong PATH.' }
    if ((kado --version) -ne $first) { throw 'Incorrect initial version.' }
    kado worker setup --help
    if ($LASTEXITCODE -ne 0) { throw 'Worker setup is unavailable.' }
    kado update --check
    if ($LASTEXITCODE -ne 0 -or (kado --version) -ne $first) { throw 'Update check failed.' }
    # Antivirus can hold the running executable for a moment. The update waits for it to let go.
    $held = [IO.File]::Open((Join-Path $env:KADO_BIN 'kado.exe'), 'Open', 'Read', 'Read')
    $letGo = Start-ThreadJob { Start-Sleep -Seconds 3; ($using:held).Dispose() }
    kado update
    $updated = $LASTEXITCODE
    Receive-Job $letGo -Wait -AutoRemoveJob
    if ($updated -ne 0 -or (kado --version) -ne $Version) { throw 'Update failed.' }
    # The first updater has now exited, so its old executable can be deleted.
    kado update
    if ($LASTEXITCODE -ne 0 -or (Get-ChildItem -LiteralPath $env:KADO_BIN -Force -Filter '.kado-update-*')) {
        throw 'The next update did not clean up the retired executable.'
    }
    # Simulate a retired worker image held open across reinstall. PATH setup must still run.
    $backup = Join-Path $env:KADO_BIN ".kado-previous-$([Guid]::NewGuid().ToString('N')).exe"
    $handle = [IO.File]::Open($backup, 'CreateNew', 'Write', 'None')
    try {
        $env:Path = $original.Path
        & (Join-Path $out 'install.ps1')
        if ($env:KADO_BIN -notin ($env:Path -split ';')) { throw 'Reinstall skipped PATH setup.' }
    } finally {
        $handle.Dispose()
    }
    & (Join-Path $out 'install.ps1')
    if (Test-Path -LiteralPath $backup) { throw 'Reinstall left an unlocked backup behind.' }
    if (Test-Path (Join-Path $env:KADO_ROOT '.install.lock')) { throw 'Install lock left behind.' }

    # A killed installer leaves its lock behind. The next run must say how to recover.
    $stale = Join-Path $env:KADO_ROOT '.install.lock'
    $null = New-Item -ItemType Directory -Path $stale
    $gone = (Start-Process cmd.exe '/c exit' -PassThru -Wait -WindowStyle Hidden).Id
    Set-Content -LiteralPath (Join-Path $stale 'pid') -Value $gone
    try {
        & (Join-Path $out 'install.ps1')
        throw 'Installed over a lock whose holder stopped.'
    } catch {
        if ($_.Exception.Message -notmatch "process $gone no longer runs.*remove") { throw }
    }
    # A live holder is waited for, and the install goes ahead once it lets go.
    Set-Content -LiteralPath (Join-Path $stale 'pid') -Value $PID
    $release = Start-ThreadJob {
        Start-Sleep -Seconds 1
        # The installer may be reading the pid file at this instant.
        while (Test-Path -LiteralPath $using:stale) {
            Remove-Item -LiteralPath $using:stale -Recurse -ErrorAction SilentlyContinue
        }
    }
    & (Join-Path $out 'install.ps1')
    Receive-Job $release -Wait -AutoRemoveJob
    if (Test-Path -LiteralPath $stale) { throw 'Install lock left behind after waiting.' }

    # Exercise the system Windows PowerShell separately, including marker replacement.
    $env:KADO_ROOT = Join-Path $dir 'legacy versions'
    $env:KADO_BIN = Join-Path $dir 'legacy bin'
    foreach ($script in @($installer, (Join-Path $out 'install.ps1'))) {
        powershell.exe -NoProfile -NonInteractive -File $script
        if ($LASTEXITCODE -ne 0) { throw "Windows PowerShell failed to install $script." }
    }
    if ((& (Join-Path $env:KADO_BIN 'kado.exe') --version) -ne $Version) {
        throw 'Windows PowerShell installed the wrong version.'
    }
    # Windows PowerShell must refuse a stopped holder's lock the same way.
    $stale = Join-Path $env:KADO_ROOT '.install.lock'
    $null = New-Item -ItemType Directory -Path $stale
    Set-Content -LiteralPath (Join-Path $stale 'pid') -Value $gone
    $refusal = powershell.exe -NoProfile -NonInteractive -File (Join-Path $out 'install.ps1') 2>&1 | Out-String
    if ($LASTEXITCODE -eq 0 -or $refusal -notmatch 'no longer runs') {
        throw "Windows PowerShell did not refuse a stopped holder's lock: $refusal"
    }
    Remove-Item -LiteralPath $stale -Recurse
    # Removing the folder is the whole recovery. This also leaves a zero exit code for the CI step.
    powershell.exe -NoProfile -NonInteractive -File (Join-Path $out 'install.ps1')
    if ($LASTEXITCODE -ne 0) { throw 'Windows PowerShell did not install after the lock was removed.' }
    Write-Host "Installed and verified Kado $Version on Windows."
} finally {
    foreach ($key in $original.Keys) { [Environment]::SetEnvironmentVariable($key, $original[$key]) }
    if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
}
