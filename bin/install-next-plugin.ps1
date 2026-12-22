# Compatibility entry for the former NEXT-only installation command.
$ErrorActionPreference = 'Stop'
$PreviousHost = $env:DSH_TAVERN_HOST
try {
  $env:DSH_TAVERN_HOST = 'next'
  $Channel = if ($env:DSH_TAVERN_RELEASE_CHANNEL -eq 'test') { 'test' } else { 'main' }
  $InstallerUrl = "https://cdn.jsdelivr.net/gh/tueyk/dsh-tavern@runtime-archive-$Channel/install.ps1"
  $Installer = Invoke-RestMethod -Uri $InstallerUrl -TimeoutSec 30
  & ([scriptblock]::Create($Installer))
} finally {
  $env:DSH_TAVERN_HOST = $PreviousHost
}
