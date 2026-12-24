param(
    [Parameter(Mandatory)][ValidateSet('init', 'baseline', 'query-only', 'candidate', 'stop')][string]$Action,
    [string]$Image
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$network = 'sf-capacity-399185'
$db = 'sf-capacity-db-399185'
$app = 'sf-capacity-app-399185'
$lab = 'snapflow.dashboard-capacity'
$fixture = Join-Path $PSScriptRoot 'fixture.mjs'

function Remove-LabContainer([string]$Name) {
    $owned = docker ps -aq --filter "name=^/$Name$" --filter "label=$lab"
    if ($owned) { docker rm -fv $owned | Out-Null }
}

function Start-App([int]$Slots) {
    Remove-LabContainer $app
    docker run -d --name $app --label $lab --network $network --network-alias app --cpus 2 --memory 1g `
        -p 127.0.0.1:28474:8080 -e 'DB_PASSWORD=isolated-synthetic-capacity-db' `
        -e 'DB_URL=jdbc:mysql://db:3306/ai_work_scheduler?connectTimeout=10000' `
        -e SESSION_COOKIE_SECURE=false -e REMINDER_SCHEDULER_ENABLED=false `
        -e 'JAVA_TOOL_OPTIONS=-Xms256m -Xmx512m' `
        -e "APP_CAMPAIGN_STATISTICS_MAX_CONCURRENT_QUERIES=$Slots" $Image | Out-Null
    node -e "for(let i=0;i<45;i++){try{if((await fetch('http://127.0.0.1:28474/api/auth/csrf')).ok)process.exit(0)}catch{}await new Promise(r=>setTimeout(r,1000))}process.exit(1)"
}

if ($Action -eq 'stop') {
    Remove-LabContainer $app
    Remove-LabContainer $db
    if (docker network ls -q --filter "name=^$network$" --filter "label=$lab") {
        docker network rm $network | Out-Null
    }
    exit
}

if (!$Image) { throw 'Pass a locally built SnapFlow image as -Image.' }
if ($Action -eq 'init') {
    docker network create --label $lab $network | Out-Null
    docker run -d --name $db --label $lab --network $network --network-alias db --cpus 2 --memory 1g `
        -e MYSQL_USER=scheduler -e MYSQL_DATABASE=ai_work_scheduler -e MYSQL_RANDOM_ROOT_PASSWORD=yes `
        -e 'MYSQL_PASSWORD=isolated-synthetic-capacity-db' mysql:8.4.13 | Out-Null
    docker exec $db sh -ec 'for i in $(seq 1 45); do mysqladmin ping --protocol=tcp --silent >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1'
    Start-App 3
    node $fixture seed
    exit
}

$ownedDb = docker ps -q --filter "name=^/$db$" --filter "label=$lab"
if (!$ownedDb) { throw 'Initialize the dedicated dashboard capacity database first.' }
$visibility = if ($Action -eq 'baseline') { 'invisible' } else { 'visible' }
node $fixture $visibility
$slots = if ($Action -eq 'query-only') { 200 } else { 3 }
Start-App $slots
node $fixture smoke | Out-Host
node $fixture plan | Out-Host
docker run --rm --cpus 2 --memory 1g --network $network -e LAB_RATES -e LAB_DURATION `
    --mount "type=bind,source=$PSScriptRoot,target=/lab,readonly" `
    grafana/k6:0.50.0 run --quiet /lab/load.js
