# create-shortcut.ps1 - makes a "Deltastream" shortcut on your Desktop, with the Deltastream icon,
# that runs start.bat. Optional. Run it once: right-click this file -> "Run with PowerShell".
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$desktop = [Environment]::GetFolderPath("Desktop")
$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut((Join-Path $desktop "Deltastream.lnk"))
$lnk.TargetPath = Join-Path $here "start.bat"
$lnk.WorkingDirectory = $here
$lnk.IconLocation = (Join-Path $here "assets\icon.ico") + ",0"
$lnk.Description = "Deltastream - local multistream relay and chat"
$lnk.Save()
Write-Host "Shortcut created on your Desktop."
