# Volta os drivers da placa que estavam na VM antes da ultima atualizacao (copia guardada dentro da VM)
[void](Stop-SosVM $VMName)
$letter = Open-SosVhd $VMName
$ok = $false
try {
    $bk = $letter + '\ProgramData\PieceHelper\drivers-backup'
    if (-not (Test-Path ($bk + '\info.json'))) { throw 'Nao achei a copia dos drivers antigos dentro da VM.' }
    $info = Get-Content ($bk + '\info.json') -Raw | ConvertFrom-Json
    $store = $letter + '\Windows\System32\HostDriverStore\FileRepository'
    if (Test-Path $store) { Remove-Item $store -Recurse -Force -EA Stop }
    if (Test-Path ($bk + '\FileRepository')) { Move-Item -Path ($bk + '\FileRepository') -Destination $store -EA Stop; 'Pacotes do driver antigo de volta.' }
    if (Test-Path ($bk + '\novos.json')) {
        foreach ($rel in @(Get-Content ($bk + '\novos.json') -Raw | ConvertFrom-Json)) { if ($rel) { Remove-Item (Join-Path ($letter + '\') $rel) -Force -EA SilentlyContinue } }
    }
    $base = (Resolve-Path ($bk + '\files')).Path.TrimEnd('\') + '\'
    $n = 0
    foreach ($f in @(Get-ChildItem $base -Recurse -File -EA SilentlyContinue)) {
        $dst = Join-Path ($letter + '\') $f.FullName.Substring($base.Length)
        try { New-Item -ItemType Directory -Force -Path (Split-Path $dst -Parent) | Out-Null; Copy-Item $f.FullName $dst -Force -EA Stop; $n++ } catch {}
    }
    ('Arquivos avulsos restaurados: ' + $n)
    Remove-Item $bk -Recurse -Force -EA SilentlyContinue
    $ok = $true
    ('Drivers da VM voltaram para a versao ' + $(if ($info.version) { $info.version } else { 'anterior' }) + '.')
} finally { Close-SosVhd }
@{ ok = $ok } | ConvertTo-Json | Set-Content -Path $ResultFile -Encoding UTF8
