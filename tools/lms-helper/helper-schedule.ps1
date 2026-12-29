# Registers the laptop helper in Windows Task Scheduler (starts at sign-in).
# Run it yourself, from the permanent copy of the repo (not a worktree):
#   powershell -ExecutionPolicy Bypass -File tools\lms-helper\helper-schedule.ps1
# It shows what it will register and does nothing unless you answer Y.
# The task runs as you, so your user env vars apply.
$ErrorActionPreference = "Stop"

$taskName = "LMS laptop helper"
$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path

Write-Host "Task name : $taskName"
Write-Host "When      : when you sign in (one copy only; restarts after a failure)"
Write-Host "Command   : cmd.exe /c npm run helper"
Write-Host "Folder    : $repo"

foreach ($name in "LMS_ADMIN_KEY", "LMS_OWNER_EMAIL", "LMS_HELPER_DIR", "LMS_PRIVATE_DIR") {
    if (-not [Environment]::GetEnvironmentVariable($name, "User")) {
        Write-Warning "$name is not set as a user env var; the helper will not start until it is."
    }
}

$answer = Read-Host "Register this task? (Y/N)"
if ($answer -notmatch '^[Yy]$') {
    Write-Host "Nothing registered."
    exit 0
}

$user = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c npm run helper" -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 5) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Host "Registered. Sign out and in, or start it from Task Scheduler."
