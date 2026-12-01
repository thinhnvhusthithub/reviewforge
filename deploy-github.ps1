# Dua ReviewForge len GitHub Pages (chay lai bat ky luc nao de cap nhat ban moi).
# Chay: powershell -ExecutionPolicy Bypass -File deploy-github.ps1
param([string]$RepoName = 'reviewforge')
$ErrorActionPreference = 'Continue'
$env:Path = 'C:\Program Files\Git\cmd;' + $env:Path
$gh = 'C:\Program Files\GitHub CLI\gh.exe'
$git = 'C:\Program Files\Git\cmd\git.exe'
Set-Location (Split-Path -Parent $MyInvocation.MyCommand.Path)

& $gh auth status 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { & $gh auth login --web --git-protocol https --hostname github.com }
& $gh auth setup-git | Out-Null

$login = (& $gh api user --jq .login).Trim()
$uid = (& $gh api user --jq .id).Trim()
if (-not (Test-Path .git)) { & $git init -b main | Out-Null }
& $git config user.name $login
& $git config user.email "$uid+$login@users.noreply.github.com"
& $git add -A
& $git diff --cached --quiet
if ($LASTEXITCODE -ne 0) { & $git commit -m "ReviewForge update $(Get-Date -Format 'yyyy-MM-dd HH:mm')" | Out-Null }

& $gh repo view "$login/$RepoName" 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) {
  & $gh repo create $RepoName --public --description "ReviewForge - AI assistant for writing international review articles" --source . --remote origin --push
} else {
  if (-not (& $git remote)) { & $git remote add origin "https://github.com/$login/$RepoName.git" }
  & $git push -u origin main
}

& $gh api -X POST "repos/$login/$RepoName/pages" -f "source[branch]=main" -f "source[path]=/" 2>$null | Out-Null
$url = "https://$login.github.io/$RepoName/"
Write-Host ""
Write-Host "Repo : https://github.com/$login/$RepoName"
Write-Host "Link : $url  (lan dau mat 1-2 phut de GitHub Pages xay dung)"
