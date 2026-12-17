[CmdletBinding()]
param(
    [ValidatePattern('^[^"\\/]+$')]
    [string]$TaskName = "Snow AI Studio Daily Backup",
    [ValidatePattern("^([01]\d|2[0-3]):[0-5]\d$")]
    [string]$At = "03:00",
    [switch]$AutoElevate,
    [ValidatePattern('^S-1-[0-9-]+$')]
    [string]$AccountSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$runner = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "run-backup.ps1")).Path
$projectDir = Split-Path -Parent $PSScriptRoot
$arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$runner`" -ProjectDir `"$projectDir`""
$account = [Security.Principal.SecurityIdentifier]::new($AccountSid).Translate([Security.Principal.NTAccount]).Value

function Test-DailyBackupTask {
    $task = Get-ScheduledTask -TaskPath "\" -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task -or $task.Actions.Count -ne 1 -or $task.Triggers.Count -ne 1) {
        return $false
    }
    $daily = $task.Triggers[0]
    return (
        $task.Settings.Enabled -and $task.Settings.StartWhenAvailable -and
        $task.Principal.UserId -in @($account, $AccountSid) -and
        $task.Principal.LogonType -eq "S4U" -and $task.Principal.RunLevel -eq "Limited" -and
        $task.Actions[0].Execute -eq "powershell.exe" -and $task.Actions[0].Arguments -eq $arguments -and
        $daily.CimClass.CimClassName -eq "MSFT_TaskDailyTrigger" -and
        $daily.Enabled -and $daily.DaysInterval -eq 1 -and
        ([DateTimeOffset]::Parse($daily.StartBoundary).ToLocalTime().ToString("HH:mm") -eq $At)
    )
}

if (Test-DailyBackupTask) {
    Write-Host "每日备份任务已配置，每天 $At 运行。"
    return
}

$caller = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if ($AutoElevate -and -not $caller.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "安装或更新每日备份任务需要 Windows 管理员授权。"
    $params = @(
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "`"$PSCommandPath`"",
        "-TaskName", "`"$TaskName`"", "-At", $At, "-AccountSid", $AccountSid
    )
    $process = Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList $params `
        -Verb RunAs -WindowStyle Hidden -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Windows 未能安装或验证备份任务。" }
    Write-Host "每日备份任务已配置，每天 $At 运行。"
    return
}

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arguments
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 2)
Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Principal $principal `
    -Settings $settings `
    -Description "Daily verified Snow AI Studio backup and restore drill." `
    -Force | Out-Null

if (-not (Test-DailyBackupTask)) { throw "每日备份任务注册后校验失败。" }
Write-Host "每日备份任务已配置，每天 $At 运行。"
