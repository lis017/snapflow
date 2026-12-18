param(
    [Parameter(Mandatory)][string]$Kubeconfig,
    [string]$Helm = "helm",
    [string]$Image = "snapflow-operations:local",
    [string]$RawNamespace = "raw",
    [string]$ChartNamespace = "chart"
)

$ErrorActionPreference = "Stop"
$good = "local-initial"
$badImage = "127.0.0.1:9/unavailable:snapflow"
$watch = "25s"
$chart = Join-Path $PSScriptRoot "../deploy/helm/snapflow"
$env:KUBECONFIG = (Resolve-Path -LiteralPath $Kubeconfig).Path
$imageParts = $Image -split ":"
if ($imageParts.Length -ne 2) { throw "Use a local repository:tag image reference." }

function Require-Exit([int]$Code, [string]$Message) {
    if ($Code -ne 0) { throw "$Message (exit $Code)" }
}

function Assert-Release([string]$Namespace) {
    $page = kubectl get --raw "/api/v1/namespaces/$Namespace/services/snapflow:80/proxy/"
    Require-Exit $LASTEXITCODE "Service verification failed"
    if (($page -join " ") -notmatch "snapflow-release.*$good") { throw "Prior release is not serving." }
}

function Start-Probe([string]$Namespace) {
    Start-Job -ArgumentList $env:KUBECONFIG, $Namespace, $good -ScriptBlock {
        param($Config, $Ns, $Release)
        $env:KUBECONFIG = $Config
        for ($i = 0; $i -lt 20; $i++) {
            $page = kubectl get --raw "/api/v1/namespaces/$Ns/services/snapflow:80/proxy/" 2>$null
            $LASTEXITCODE -eq 0 -and ($page -join " ") -match "snapflow-release.*$Release"
            Start-Sleep -Milliseconds 1000
        }
    }
}

function Finish-Probe($Job) {
    try {
        $samples = @(Receive-Job $Job -Wait -ErrorAction Stop)
        if ($samples.Count -ne 20 -or $false -in $samples) { throw "One or more old-release probes failed." }
        $samples.Count
    } finally {
        Remove-Job $Job -Force
    }
}

Assert-Release $RawNamespace
& $Helm lint $chart
Require-Exit $LASTEXITCODE "Helm lint failed"
$set = @("--set-string", "image.repository=$($imageParts[0])", "--set-string", "image.tag=$($imageParts[1])",
    "--set-string", "releaseId=$good", "--set-string",
    "database.url=jdbc:mysql://mysql.$RawNamespace.svc.cluster.local:3306/snapflow?allowPublicKeyRetrieval=true")
& $Helm upgrade --install snapflow $chart -n $ChartNamespace @set --atomic --timeout 120s
Require-Exit $LASTEXITCODE "Initial Helm install failed"
Assert-Release $ChartNamespace

$probe = Start-Probe $RawNamespace
$timer = [Diagnostics.Stopwatch]::StartNew()
kubectl -n $RawNamespace set image deployment/snapflow "app=$badImage"
Require-Exit $LASTEXITCODE "Raw image change failed"
kubectl -n $RawNamespace rollout status deployment/snapflow --timeout=$watch
if ($LASTEXITCODE -eq 0) { throw "Bad raw rollout unexpectedly succeeded." }
Assert-Release $RawNamespace
kubectl -n $RawNamespace rollout undo deployment/snapflow
Require-Exit $LASTEXITCODE "Raw manual rollback failed"
kubectl -n $RawNamespace rollout status deployment/snapflow --timeout=60s
Require-Exit $LASTEXITCODE "Raw restored rollout failed"
Assert-Release $RawNamespace
$rawMs = $timer.ElapsedMilliseconds
$rawSamples = Finish-Probe $probe

$probe = Start-Probe $ChartNamespace
$timer.Restart()
& $Helm upgrade snapflow $chart -n $ChartNamespace --reuse-values --set-string image.repository=127.0.0.1:9/unavailable --set-string image.tag=snapflow --set-string releaseId=bad --atomic --timeout $watch
if ($LASTEXITCODE -eq 0) { throw "Bad Helm upgrade unexpectedly succeeded." }
$helmMs = $timer.ElapsedMilliseconds
Assert-Release $ChartNamespace
$helmSamples = Finish-Probe $probe
$history = & $Helm history snapflow -n $ChartNamespace -o json | ConvertFrom-Json
if ($history[-2].status -ne "failed" -or $history[-1].status -ne "deployed" -or
    $history[-1].description -notmatch "Rollback") { throw "Failed and rollback revisions were not recorded." }
& $Helm test snapflow -n $ChartNamespace --timeout 90s
Require-Exit $LASTEXITCODE "Helm Service smoke test failed"

[ordered]@{
    observationTimeout = $watch
    raw = @{ elapsedMs = $rawMs; successfulProbes = $rawSamples; manualRollbackCommands = 1 }
    helm = @{ elapsedMs = $helmMs; successfulProbes = $helmSamples; manualRollbackCommands = 0;
        failedRevision = $history[-2].revision; rollbackRevision = $history[-1].revision; smoke = "passed" }
} | ConvertTo-Json
