param([switch]$DryRun)

# 收紧 scripts/upstream-probe.env 的 ACL:文档承诺「只留当前用户」,但从仓库目录
# 继承下来的是 Authenticated Users:(M) + Users:(RX) —— 本机任意已认证用户可读、可改。
# 这个文件里放着云端写端点要用的 PROBE_TOKEN。
#
# 默认拒绝继承(vault 里的凭据不该继承兄弟目录的权限),只授予当前用户读写。
# 原状可恢复:icacls upstream-probe.env /inheritance:e

$ErrorActionPreference = 'Stop'
$file = Join-Path $PSScriptRoot 'upstream-probe.env'
if (-not (Test-Path $file)) {
  Write-Error "找不到 $file"
  exit 2
}

if ($DryRun) {
  Write-Output "would run: icacls `"$file`" /inheritance:r"
  Write-Output "would run: icacls `"$file`" /grant:r `"[WindowsIdentity]::GetCurrent().Name`":(R,W)"
  exit 0
}

# 必须用带域/机器名的完整账号:只写 "Logic" 会被 icacls 当成域名,
# 生成一条指向「域 SID」的无效 ACE(实测 SID 少了用户 RID,谁都对不上)。
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$meSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
icacls "$file" /inheritance:r | Out-Null
# 已经存在的显式 ACE 里除了我自己的一律移除(含历史误配的「域 SID」ACE)
foreach ($ace in (Get-Acl "$file").Access) {
  $sid = $ace.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
  if ($sid -ne $meSid) {
    icacls "$file" /remove:g "*$sid" | Out-Null
  }
}
icacls "$file" /grant:r "${me}:(R,W)" | Out-Null

$broad = (Get-Acl "$file").Access | Where-Object {
  $_.IdentityReference -match 'Authenticated Users|BUILTIN\\Users|Everyone'
}
if ($broad) {
  Write-Error "ACL 仍然过宽: $($broad.IdentityReference -join ', ')"
  exit 1
}
Write-Output "OK: $file 只保留 $me 的读写权限"
