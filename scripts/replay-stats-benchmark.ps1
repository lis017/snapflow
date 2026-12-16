param(
    [Parameter(Mandatory)][string]$Before,
    [Parameter(Mandatory)][string]$After,
    [Parameter(Mandatory)][string]$BeforeDatabaseUrl,
    [Parameter(Mandatory)][string]$AfterDatabaseUrl,
    [Parameter(Mandatory)][string]$BrowserExecutable,
    [Parameter(Mandatory)][string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$expected = @{ before = 'stats-before'; after = 'stats-after' }
$repos = @{ before = $Before; after = $After }
$urls = @{ before = $BeforeDatabaseUrl; after = $AfterDatabaseUrl }
$node = (Get-Command node.exe).Source
$env:BROWSER_EXECUTABLE = (Resolve-Path -LiteralPath $BrowserExecutable).Path
$teardownLimitSeconds = 8
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$out = (Resolve-Path -LiteralPath $OutputDirectory).Path
$runDirectory = Join-Path $out ('replay-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Path $runDirectory | Out-Null
$out = $runDirectory
$resultFile = Join-Path $out 'samples.jsonl'

foreach ($variant in @('before', 'after')) {
    $actual = git -C $repos[$variant] rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw "Cannot resolve $variant HEAD" }
    $tagCommit = git -C $repos[$variant] rev-parse ($expected[$variant] + '^{commit}')
    if ($LASTEXITCODE -ne 0 -or $actual -ne $tagCommit) {
        throw "Unexpected $variant commit: $actual"
    }
    $changes = git -C $repos[$variant] status --porcelain
    if ($LASTEXITCODE -ne 0 -or $changes) { throw "The $variant checkout must be clean" }
    if (!$urls[$variant].StartsWith('jdbc:mysql://127.0.0.1:')) {
        throw "Use a disposable local MySQL database for $variant"
    }
}

function Stop-ReplayProcess($process) {
    # The old Oracle Java launcher may leave a descendant after its shim exits.
    # These runs are sequential. Match the dedicated test command and its start window.
    $started = $process.StartTime.AddSeconds(-1)
    $testJvms = Get-CimInstance Win32_Process -Filter "Name = 'java.exe'" | Where-Object {
        $_.CreationDate -ge $started -and $_.CommandLine -match 'target[/\\]backend-0\.1\.0-SNAPSHOT\.jar' -and
        $_.CommandLine -match '--server\.port=0' -and $_.CommandLine -match 'app\.reminders\.scheduler-enabled=false'
    }
    $orphans = @($testJvms)
    foreach ($jvm in $orphans) { Stop-Process -Id $jvm.ProcessId -ErrorAction SilentlyContinue }
    if (!$process.WaitForExit(2500)) {
        Stop-Process -Id $process.Id -ErrorAction SilentlyContinue
        $process.WaitForExit()
    }
    return $orphans.Count
}

function Invoke-Replay([string]$variant, [string]$round) {
    $env:DB_URL = $urls[$variant]
    $label = "$round-$variant"
    $log = Join-Path $out "$label-verify.log"
    Push-Location -LiteralPath $repos[$variant]
    try {
        $build = [Diagnostics.Stopwatch]::StartNew()
        & $node scripts/verify.mjs *> $log
        $verified = $LASTEXITCODE
        $build.Stop()
    } finally { Pop-Location }
    if ($verified) { Get-Content -LiteralPath $log -Tail 30; throw "Verification failed: $label" }

    $browserLog = Join-Path $out "$label-browser.log"
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $launch = @{
        FilePath = $node
        ArgumentList = 'frontend/scripts/stats-acceptance.mjs'
        WorkingDirectory = $repos[$variant]
        WindowStyle = 'Hidden'
        PassThru = $true
        RedirectStandardOutput = $browserLog
        RedirectStandardError = Join-Path $out "$label-browser.err"
    }
    $process = Start-Process @launch
    $passed = $false
    $orphans = 0
    $cutoff = $false
    try {
        do {
            $passed = [bool](Select-String -LiteralPath $browserLog -Pattern '^Stats acceptance: 5/5' -Quiet -ErrorAction SilentlyContinue)
            if ($passed -or $process.HasExited) { break }
            Start-Sleep -Milliseconds 50
        } while ($timer.Elapsed.TotalSeconds -lt 75)
        $acceptanceTime = $timer.Elapsed.TotalSeconds
        if (!$passed) {
            Get-Content -LiteralPath (Join-Path $out "$label-browser.err") -Tail 20
            throw "Browser acceptance did not pass: $label"
        }
        if (!$process.WaitForExit($teardownLimitSeconds * 1000)) {
            $cutoff = $true
        } elseif ($process.ExitCode -ne 0) {
            throw "Acceptance returned unsuccessful exit: $label"
        }
        $teardownTime = $timer.Elapsed.TotalSeconds - $acceptanceTime
    } finally {
        if (!$process.HasExited) { $orphans = Stop-ReplayProcess $process }
    }

    $row = [ordered]@{
        round = $round
        variant = $variant
        tag = $expected[$variant]
        commit = git -C $repos[$variant] rev-parse --short HEAD
        implementation_s = $null
        common_checks_s = [math]::Round($build.Elapsed.TotalSeconds, 2)
        browser_until_pass_s = [math]::Round($acceptanceTime, 2)
        validation_total_s = [math]::Round($build.Elapsed.TotalSeconds + $acceptanceTime, 2)
        teardown_s = if ($cutoff) { $null } else { [math]::Round($teardownTime, 2) }
        teardown_timeout_s = if ($cutoff) { $teardownLimitSeconds } else { $null }
        orphan_jvms = $orphans
        acceptance_checks_passed = 5
    }
    $json = $row | ConvertTo-Json -Compress
    Add-Content -LiteralPath $resultFile -Value $json -Encoding UTF8
    $json
}

Invoke-Replay before warmup
Invoke-Replay after warmup
Invoke-Replay before p1
Invoke-Replay after p1
Invoke-Replay after p2
Invoke-Replay before p2
Invoke-Replay before p3
Invoke-Replay after p3
"RESULT_FILE=$resultFile"
