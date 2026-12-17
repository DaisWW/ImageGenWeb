param([ValidateSet("Python", "Git")][string[]]$Tool = @("Python", "Git"))

$ErrorActionPreference = "Stop"
. "$PSScriptRoot\mirrors.ps1"

function Test-InstallerHash {
    param([string]$Path, [string]$Expected)

    $stream = [IO.File]::OpenRead($Path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace("-", "") -eq $Expected
    } finally {
        $stream.Dispose()
        $sha.Dispose()
    }
}

$folder = New-Item -ItemType Directory -Path "$PSScriptRoot\..\outputs\installers" -Force
foreach ($name in $Tool) {
    $item = $mirrorConfig.windows.$name
    $file = Join-Path $folder.FullName $item.File
    if (Test-Path -LiteralPath $file) {
        if (-not (Test-InstallerHash $file $item.Sha256)) {
            throw "现有文件校验失败，请先移走 $file"
        }
        Write-Host "复用已校验的安装包 $file"
        continue
    }

    $urls = @($item.Sources | ForEach-Object { "$_/$($item.File)" })
    $temp = "$file.$PID.part"
    try {
        foreach ($i in Get-MirrorOrder $urls) {
            Write-Host "[$name] $($urls[$i])"
            curl.exe -q --silent --fail --location --proto '=https' --connect-timeout 8 `
                --max-time 240 --speed-limit 1024 --speed-time 15 --output $temp $urls[$i]
            if ($LASTEXITCODE -eq 0 -and (Test-InstallerHash $temp $item.Sha256)) {
                [IO.File]::Move($temp, $file)
                Write-Host "SHA-256 校验通过 $file"
                break
            }
            Write-Warning "$name 下载或校验失败"
        }
        if (-not (Test-Path -LiteralPath $file)) { throw "$name 的所有下载源都失败了。" }
    } finally {
        Remove-Item -LiteralPath $temp -ErrorAction SilentlyContinue
    }
}
