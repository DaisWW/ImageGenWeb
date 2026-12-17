# Run with Windows PowerShell 5.1. No live Docker resources or scheduled tasks are used.
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
foreach ($file in @("deploy-docker.ps1", "scripts\install-backup-task.ps1")) {
    $errors = $null
    $tree = [Management.Automation.Language.Parser]::ParseFile((Join-Path $root $file), [ref]$null, [ref]$errors)
    if ($errors) { throw $errors }
    $functions = $tree.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)
    foreach ($definition in $functions) {
        . ([ScriptBlock]::Create($definition.Extent.Text))
    }
}

$state = @{ Reply = "N"; Task = $null }
function Read-TestAnswer { return $state.Reply }
function Get-TestTask { return $state.Task }
Set-Alias -Name Read-Host -Value Read-TestAnswer -Scope Local
Set-Alias -Name Get-ScheduledTask -Value Get-TestTask -Scope Local

$oldLocal = $env:LOCALAPPDATA
$dir = Join-Path ([IO.Path]::GetTempPath()) ("snow-deploy-" + [Guid]::NewGuid().ToString("N"))
[IO.Directory]::CreateDirectory($dir) | Out-Null
try {
    $env:LOCALAPPDATA = $dir
    $envPath = Join-Path $dir ".env"
    $Port = 18081
    $lanBindHost = "0.0.0.0"
    $loopbackBindHost = "127.0.0.1"
    $AdminUsername = "test"
    $null = Initialize-EnvironmentFile $true $false $null
    $initial = [IO.File]::ReadAllLines($envPath)
    $oldKey = Get-EnvValue $initial "CONFIG_ENCRYPTION_KEY"
    if (-not $oldKey) { throw "Missing initial encryption key" }
    $before = [IO.File]::GetLastWriteTimeUtc($envPath)
    $null = Initialize-EnvironmentFile $true $true $initial
    if ([IO.File]::GetLastWriteTimeUtc($envPath) -ne $before) { throw "Unexpected rewrite" }

    Sync-DeploymentEnvironment "test-volumes" -Save
    $original = Join-Path $dir "original"
    [IO.File]::Move($envPath, $original)
    foreach ($volume in @("unrelated-volumes", "test-volumes")) {
        $refused = $false
        try { Sync-DeploymentEnvironment $volume } catch { $refused = $true }
        if (-not $refused -or [IO.File]::Exists($envPath)) { throw "Unexpected recovery" }
    }
    $state.Reply = "Y"
    Sync-DeploymentEnvironment "test-volumes"
    if ([IO.File]::ReadAllText($envPath) -cne [IO.File]::ReadAllText($original)) { throw "Recovery mismatch" }

    $legacy = $initial -replace '^CONFIG_ENCRYPTION_KEY=.*$', 'CONFIG_ENCRYPTION_KEY='
    [IO.File]::WriteAllLines($envPath, [string[]]$legacy)
    $null = Initialize-EnvironmentFile $false $true $legacy
    $updated = [IO.File]::ReadAllLines($envPath)
    foreach ($key in @("SECRET_KEY", "CONFIG_ENCRYPTION_KEY", "POSTGRES_PASSWORD")) {
        if ((Get-EnvValue $updated $key) -cne (Get-EnvValue $legacy $key)) { throw "Changed $key" }
    }
    if ((Get-EnvValue $updated "IMAGEGEN_BIND_HOST") -ne $loopbackBindHost) { throw "Wrong bind" }

    $TaskName = "test-snow-backup-" + [Guid]::NewGuid().ToString("N")
    $At = "03:00"
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $AccountSid = $identity.User.Value
    $account = $identity.Name
    $arguments = "-File test.ps1"
    $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arguments
    $trigger = New-ScheduledTaskTrigger -Daily -At $At
    $principal = New-ScheduledTaskPrincipal -UserId $account -LogonType S4U -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 2)
    $state.Task = New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings
    if (-not (Test-DailyBackupTask)) { throw "Matching task not reused" }
    $At = "04:15"
    if (Test-DailyBackupTask) { throw "Changed schedule ignored" }
    $At = "03:00"
    $arguments = "-File new-location.ps1"
    if (Test-DailyBackupTask) { throw "Changed source path ignored" }
    Write-Output "Windows deployment checks passed."
} finally {
    $env:LOCALAPPDATA = $oldLocal
    if ([IO.Path]::GetDirectoryName($dir) -eq [IO.Path]::GetTempPath().TrimEnd('\') -and
        [IO.Path]::GetFileName($dir) -match '^snow-deploy-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $dir -Recurse -Force
    }
}
