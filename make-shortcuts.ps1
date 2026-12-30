# Creates a Start menu shortcut and a shortcut in the Cutline folder.
param([string]$InstallDir = $PSScriptRoot)
$shell = New-Object -ComObject WScript.Shell
$targets = @(
  (Join-Path ([Environment]::GetFolderPath('Programs')) 'Cutline.lnk'),
  (Join-Path $InstallDir 'Cutline.lnk')
)
foreach ($lnkPath in $targets) {
  $s = $shell.CreateShortcut($lnkPath)
  $s.TargetPath = Join-Path $InstallDir 'start.bat'
  $s.WorkingDirectory = $InstallDir
  $s.IconLocation = (Join-Path $InstallDir 'cutline.ico') + ',0'
  $s.WindowStyle = 7   # start minimised
  $s.Description = 'Cutline video editor'
  $s.Save()
  Write-Output "Created $lnkPath"
}
