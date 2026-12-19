# Registers the weekly LMS backup in Windows Task Scheduler (Sunday 8 PM).
# Run it yourself, from the permanent copy of the repo (not a worktree):
#   powershell -ExecutionPolicy Bypass -File tools\lms-agent\backup-schedule.ps1
# It shows what it will register and does nothing unless you answer Y.
# The task runs as you, so your user env vars (LMS_ADMIN_KEY, LMS_OWNER_EMAIL,
# LMS_BACKUP_DIR) apply.
$ErrorActionPreference = "Stop"

$taskName = "LMS weekly backup"
$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$dest = [Environment]::GetEnvironmentVariable("LMS_BACKUP_DIR", "User")
if (-not $dest) { $dest = "G:\My Drive\LMS Backups\" }

Write-Host "Task name : $taskName"
Write-Host "When      : every Sunday 8:00 PM (runs as soon as possible after a missed start)"
Write-Host "Command   : cmd.exe /c npm run backup"
Write-Host "Folder    : $repo"
Write-Host "Backup to : $dest"

foreach ($name in "LMS_ADMIN_KEY", "LMS_OWNER_EMAIL") {
    if (-not [Environment]::GetEnvironmentVariable($name, "User")) {
        Write-Warning "$name is not set as a user env var; the scheduled backup will fail until it is."
    }
}

$answer = Read-Host "Register this task? (Y/N)"
if ($answer -notmatch '^[Yy]$') {
    Write-Host "Nothing registered."
    exit 0
}

$action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c npm run backup" -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At "8:00PM"
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Host "Registered. Check it in Task Scheduler; 'Last Run Result' 0x0 means the backup succeeded."
