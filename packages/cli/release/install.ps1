# Rendered by render.sh from the same SHA256SUMS as the Windows updater and WinGet.
# Run in a child scope even if piped to Invoke-Expression in an interactive shell.
& {
    $ErrorActionPreference = 'Stop'
    $version = '@VERSION@'
    $file = '@WINDOWS_X64_FILE@'
    $sha = '@WINDOWS_X64_SHA256@'
    if ($sha -cnotmatch '^[a-f0-9]{64}$' -or $file -ne "kado-$version-windows-x64.exe") {
        throw 'Use the install.ps1 published with a Kado release.'
    }
    $arch = $env:PROCESSOR_ARCHITEW6432
    if (!$arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
    if ([Environment]::OSVersion.Platform -ne 'Win32NT' -or $arch -ne 'AMD64' -or
        $PSVersionTable.PSVersion -lt [version]'5.1') {
        throw 'Use Windows PowerShell 5.1 or PowerShell 7 or later on x64 Windows.'
    }

    $base = $env:KADO_DIST_BASE
    if (!$base) { $base = '@DIST_BASE@' }
    if ($base -notmatch '^(https|file)://') { throw 'KADO_DIST_BASE must use https:// or file://.' }
    $source = [Uri]($base.TrimEnd('/') + "/kado/releases/$version/$file")
    $root = $env:KADO_ROOT
    if (!$root) { $root = Join-Path $HOME '.openhi\kado' }
    $bin = $env:KADO_BIN
    if (!$bin) { $bin = Join-Path $HOME '.local\bin' }
    # Windows PowerShell 5.1 lacks IsPathFullyQualified. Require a drive root or UNC share.
    $absolute = '^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)'
    if ($root -notmatch $absolute -or $bin -notmatch $absolute -or $bin.Contains(';')) {
        throw 'KADO_ROOT and KADO_BIN must be absolute paths. KADO_BIN cannot contain a semicolon.'
    }
    $null = [IO.Directory]::CreateDirectory($root)
    $null = [IO.Directory]::CreateDirectory($bin)
    $dest = Join-Path $root $version
    $current = Join-Path $root 'current.txt'
    $exe = Join-Path $bin 'kado.exe'
    $lock = Join-Path $root '.install.lock'
    $id = [Guid]::NewGuid().ToString('N')
    $stage = Join-Path $root ".staging.$id"
    $pending = Join-Path $bin ".kado-$id.exe"
    $backup = Join-Path $bin ".kado-previous-$id.exe"
    $locked = $false
    $null = [IO.Directory]::CreateDirectory($stage)
    try {
        # Move a prepared directory to claim the same lock as kado update.
        $claim = Join-Path $stage 'lock'
        $null = [IO.Directory]::CreateDirectory($claim)
        [IO.File]::WriteAllText((Join-Path $claim 'pid'), "$PID")
        # The same rules as kado update: wait for a live holder, refuse one that stopped.
        for ($waited = 0; ; $waited++) {
            try { [IO.Directory]::Move($claim, $lock); break } catch { $busy = $_ }
            # No lock to wait for: it was released just now (try once more) or the failure is something else.
            if (![IO.Directory]::Exists($lock)) {
                if ($missing) { throw $busy }
                $missing = $true
                continue
            }
            $holder = "$(Get-Content -LiteralPath (Join-Path $lock 'pid') -ErrorAction SilentlyContinue)".Trim()
            if ($holder -match '^\d{1,9}$' -and !(Get-Process -Id $holder -ErrorAction SilentlyContinue)) {
                throw "An earlier Kado installer stopped while holding its lock (process $holder no longer runs). Check that no installer or kado update is running, then remove $lock and run this again."
            }
            if ($waited -ge 600) {
                throw "Cannot acquire $lock. If no Kado installer or kado update is running, remove that folder and run this again. $busy"
            }
            Start-Sleep -Milliseconds 200
        }
        $locked = $true

        if (Test-Path -LiteralPath (Join-Path $bin 'kado.cmd')) {
            throw "Another kado.cmd exists in $bin. Move it aside before installing."
        }
        $replace = Test-Path -LiteralPath $exe
        if (Test-Path -LiteralPath $current) {
            $active = [IO.File]::ReadAllText($current).Trim()
            if ($active -notmatch '^\d+\.\d+\.\d+$' -or [version]$active -gt [version]$version) {
                throw "Refusing to replace Kado version '$active' with $version."
            }
            $previous = [IO.File]::ReadAllText((Join-Path $root "$active\KADO.sha256")).Trim()
        } else {
            $previous = ''
        }
        if ($replace -and (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash -ne $previous) {
            throw "Refusing to replace an unrecognized $exe."
        }

        $binary = Join-Path $dest 'bin\kado.exe'
        if (Test-Path -LiteralPath $dest) {
            if ([IO.File]::ReadAllText((Join-Path $dest 'KADO.sha256')).Trim() -ne $sha -or
                (Get-FileHash -Algorithm SHA256 -LiteralPath $binary).Hash -ne $sha) {
                throw "$dest exists but does not match this release."
            }
        } else {
            $tree = Join-Path $stage 'tree'
            $null = [IO.Directory]::CreateDirectory((Join-Path $tree 'bin'))
            $download = Join-Path $tree 'bin\kado.exe'
            if ($source.IsFile) {
                [IO.File]::Copy($source.LocalPath, $download)
            } else {
                # Windows PowerShell 5.1 redraws its progress bar for every chunk, which slows a download this size to a crawl.
                $ProgressPreference = 'SilentlyContinue'
                Write-Host "Downloading Kado $version..."
                Invoke-WebRequest -UseBasicParsing -Uri $source -OutFile $download
            }
            if ((Get-FileHash -Algorithm SHA256 -LiteralPath $download).Hash -ne $sha) {
                throw 'The downloaded kado.exe failed SHA-256 verification.'
            }
            $reported = & $download --version
            if ($LASTEXITCODE -ne 0 -or "$reported" -ne $version) { throw "Expected Kado $version, got '$reported'." }
            [IO.File]::WriteAllText((Join-Path $tree 'KADO.sha256'), "$sha`n")
            # Windows or antivirus can hold the executable for a moment after it ran.
            for ($attempt = 1; ; $attempt++) {
                try { [IO.Directory]::Move($tree, $dest); break }
                catch {
                    $cause = $_.Exception.GetBaseException()
                    $held = $cause -is [IO.IOException] -or $cause -is [UnauthorizedAccessException]
                    if ($attempt -ge 20 -or !$held) { throw }
                }
                Start-Sleep -Milliseconds 250
            }
        }

        if (!$replace -or $previous -ne $sha) {
            $marker = Join-Path $stage 'current.txt'
            [IO.File]::WriteAllText($marker, "$version`n")
            [IO.File]::Copy($binary, $pending)
            if ($replace) { [IO.File]::Replace($pending, $exe, $backup) }
            else { [IO.File]::Move($pending, $exe) }
            try {
                if ([IO.File]::Exists($current)) {
                    [IO.File]::Replace($marker, $current, (Join-Path $stage 'previous.txt'))
                } else {
                    [IO.File]::Move($marker, $current)
                }
            }
            catch {
                if ($replace) { [IO.File]::Replace($backup, $exe, $pending) }
                else { [IO.File]::Delete($exe) }
                throw
            }
        }
        # A running worker may keep a retired image locked until the next install.
        foreach ($old in Get-ChildItem -LiteralPath $bin -Filter '.kado-previous-*.exe' -File -Force -ErrorAction SilentlyContinue) {
            if ($old.Name -match '^\.kado-previous-[a-f0-9]{32}\.exe$') {
                try { [IO.File]::Delete($old.FullName) }
                catch { Write-Verbose "Will retry removing $($old.FullName) on the next install." }
            }
        }
    } finally {
        if ($locked) { [IO.Directory]::Delete($lock, $true) }
        [IO.File]::Delete($pending)
        [IO.Directory]::Delete($stage, $true)
    }

    if ($env:KADO_NO_PATH -ne '1') {
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        if ($bin -notin ($userPath -split ';')) {
            [Environment]::SetEnvironmentVariable('Path', "$bin;$userPath".TrimEnd(';'), 'User')
        }
    }
    if ($bin -notin ($env:Path -split ';')) { $env:Path = "$bin;$env:Path" }
    Write-Host "Installed Kado $version at $exe. Run kado login to sign in."
}
