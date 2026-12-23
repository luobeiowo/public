param(
  [int]$Port = 18960
)

$ErrorActionPreference = 'Stop'
$ruleName = "Human-AI Studio ($Port)"
$existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if ($existing) {
  Write-Output "Firewall rule already exists: $ruleName (Enabled=$($existing.Enabled))"
  exit 0
}

New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -Profile Private,Domain | Out-Null
Write-Output "Added inbound TCP $Port firewall rule: $ruleName"
