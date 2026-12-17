$mirrorConfig = Get-Content -Raw -Encoding UTF8 -LiteralPath "$PSScriptRoot\..\docker\mirrors\sources.json" | ConvertFrom-Json

# Parallel curl writes the results in completion order. Keep failed probes as
# last resorts, since a server may reject ranges but allow a complete download.
function Get-MirrorOrder {
    param([string[]]$Urls, [switch]$Registry)

    $requests = foreach ($url in $Urls) { "--output"; "NUL"; $url }
    $order = @()
    if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
        $report = curl.exe -q --silent --parallel --location --proto '=https' --range 0-65535 `
            --max-filesize 131072 --max-time 4 --write-out '%{urlnum} %{http_code} %{size_download}\n' @requests
        foreach ($line in $report) {
            if ($line -match '^(\d+) (\d+) (\d+)$') {
                if (($Registry -and $Matches[2] -in '200','401') -or
                    ($Matches[2] -in '200','206' -and [int]$Matches[3] -ge 65536)) {
                    $order += [int]$Matches[1]
                }
            }
        }
    }
    $order
    0..($Urls.Count - 1) | Where-Object { $_ -notin $order }
}

function Resolve-PublicImage {
    param([string]$DefaultImage)

    $name = $DefaultImage.Split('/')[-1]
    $registries = $mirrorConfig.registries
    $images = @($registries | ForEach-Object { $_.Prefix + $name })
    foreach ($image in (@($DefaultImage) + $images | Select-Object -Unique)) {
        if (docker image ls --quiet $image) { return $image }
    }

    foreach ($i in Get-MirrorOrder $registries.Url -Registry) {
        $image = $images[$i]
        Write-Host "[Docker] $image"
        docker pull --quiet $image | Out-Host
        if ($LASTEXITCODE -eq 0) { return $image }
    }
    throw "All Docker registries failed for $name"
}
