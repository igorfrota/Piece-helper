# Memória do PC para a VM (ideias do SOS PC): ler quanto está livre, limpar as listas de memória do Windows,
# fechar programas que a pessoa escolheu e ligar a VM.
# $Acao = info | preparar | restaurar ; $VMName ; $Fechar (nomes separados por |) ; $RamGB (0 = não mexe) ; $Ligar (1/0)
# $Servicos (1 = pausa serviços do Windows que guardam memória enquanto a VM estiver ligada) ; $Caber (1 = liga com a memória que couber, mínimo 3 GB)
$ErrorActionPreference = 'Stop'
function Get-SosMem {
    $m = Get-CimInstance Win32_PerfRawData_PerfOS_Memory
    [ordered]@{ available = [int64]$m.AvailableBytes; free = [int64]$m.FreeAndZeroPageListBytes
        standby = [int64]($m.StandbyCacheCoreBytes + $m.StandbyCacheNormalPriorityBytes + $m.StandbyCacheReserveBytes)
        modified = [int64]$m.ModifiedPageListBytes }
}
$skip = @('system','idle','registry','smss','csrss','wininit','services','lsass','winlogon','svchost','dwm','fontdrvhost',
  'memory compression','secure system','lsaiso','audiodg','explorer','vmmem','vmmemwsl','vmwp','vmcompute','vmms','piecehelper',
  'searchhost','startmenuexperiencehost','shellexperiencehost','textinputhost','sihost','ctfmon','runtimebroker','wudfhost',
  'msmpeng','nissrv','securityhealthservice','securityhealthsystray','spoolsv','conhost','taskhostw','powershell','pwsh','dllhost',
  'smartscreen','applicationframehost','systemsettings','lockapp','wmiprvse','searchindexer','searchprotocolhost','searchfilterhost',
  'amdrsserv','amdrssrcext','atieclxx','atiesrxx','nvcontainer','nvdisplay.container','igfxem','rtkaudumservice64','vmconnect')
if ($Acao -eq 'info') {
    $os = Get-CimInstance Win32_OperatingSystem
    $vm = $null; if ($VMName) { $vm = Get-VM -Name $VMName -EA SilentlyContinue }
    $need = 0; if ($vm) { $need = [int64]$vm.MemoryStartup }
    $top = @(Get-Process | Where-Object { $_.Id -ne $PID -and $_.SessionId -ne 0 -and $skip -notcontains $_.ProcessName.ToLower() } |
        Group-Object ProcessName | ForEach-Object {
            $b = [int64](($_.Group | Measure-Object WorkingSet64 -Sum).Sum)
            $d = ($_.Group | Where-Object { $_.Description } | Select-Object -First 1).Description
            [pscustomobject]@{ name = $_.Name; label = $(if ($d) { [string]$d } else { $_.Name }); bytes = $b
                window = [bool]($_.Group | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1) }
        } | Where-Object { $_.bytes -ge 150MB } | Sort-Object bytes -Descending | Select-Object -First 8)
    $r = Get-SosMem
    $r.total = [int64]$os.TotalVisibleMemorySize * 1KB
    $r.need = $need; $r.state = $(if ($vm) { [string]$vm.State } else { '' }); $r.dyn = $(if ($vm) { [bool]$vm.DynamicMemoryEnabled } else { $false })
    $r.top = $top
    $r | ConvertTo-Json -Depth 4 -Compress
    return
}

$SOS_SVCS = @('SysMain', 'WSearch')  # Superfetch/Prefetch e a indexação da pesquisa: guardam bastante memória
if ($Acao -eq 'restaurar') {
    foreach ($n in ($Servicos -split '\|' | Where-Object { $_ })) {
        try { $sv = Get-Service -Name $n -EA Stop; if ($sv.Status -ne 'Running' -and $sv.StartType -ne 'Disabled') { Start-Service -Name $n -EA Stop; Write-Host ('Servico religado: ' + $n) } } catch {}
    }
    return
}

# ---- preparar: limpar, fechar o que a pessoa escolheu, ajustar e ligar
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class SosMem {
  [DllImport("ntdll.dll")] static extern int NtSetSystemInformation(int c, ref int v, int l);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr h, int a, out IntPtr t);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool LookupPrivilegeValue(string s, string n, out long l);
  [StructLayout(LayoutKind.Sequential, Pack=4)] struct TP { public int Count; public long Luid; public int Attr; }
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool AdjustTokenPrivileges(IntPtr t, bool d, ref TP n, int l, IntPtr p, IntPtr r);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  static void Priv(string n) { IntPtr t; if (!OpenProcessToken(GetCurrentProcess(), 0x28, out t)) return; TP tp = new TP(); tp.Count = 1; tp.Attr = 2; if (LookupPrivilegeValue(null, n, out tp.Luid)) AdjustTokenPrivileges(t, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero); CloseHandle(t); }
  public static int Cmd(int c) { Priv("SeProfileSingleProcessPrivilege"); Priv("SeIncreaseQuotaPrivilege"); int v = c; return NtSetSystemInformation(80, ref v, 4); }
}
"@
function Clear-SosMem {
    $antes = (Get-SosMem).free
    foreach ($c in 2, 3, 4) { try { [void][SosMem]::Cmd($c) } catch {} }  # programas parados, dados pendentes e cache
    Start-Sleep -Milliseconds 600
    $depois = (Get-SosMem).free
    return [math]::Max([int64]0, [int64]($depois - $antes))
}
$gb = { param($b) ([math]::Round([double]$b / 1GB, 1)).ToString('0.0') }
$ini = Get-SosMem
Write-Host ('Memoria livre agora: ' + (& $gb $ini.available) + ' GB.')
# compressão de memória do Windows ligada (o SOS PC tem um ajuste que desliga; para a VM ela ajuda)
try { if (-not (Get-MMAgent).MemoryCompression) { Enable-MMAgent -MemoryCompression; Write-Host 'Compressao de memoria do Windows religada.' } } catch {}
$pausados = @()
if ($Servicos -eq '1') {
    foreach ($n in $SOS_SVCS) {
        try { $sv = Get-Service -Name $n -EA Stop; if ($sv.Status -eq 'Running') { Stop-Service -Name $n -Force -EA Stop; $pausados += $n; Write-Host ('Servico pausado enquanto a VM estiver ligada: ' + $n) } } catch {}
    }
}
Write-Host 'Limpando a memoria do Windows (cache e programas parados)...'
$g = Clear-SosMem
Write-Host ('Liberado: ' + (& $gb $g) + ' GB.')
if ($Fechar) {
    foreach ($n in ($Fechar -split '\|' | Where-Object { $_ })) {
        if ($skip -contains $n.ToLower()) { continue }
        $ps = @(Get-Process -Name $n -EA SilentlyContinue)
        if (-not $ps.Count) { continue }
        Write-Host ('Fechando ' + $n + '...')
        foreach ($p in $ps) { try { [void]$p.CloseMainWindow() } catch {} }
        for ($i = 0; $i -lt 8 -and @(Get-Process -Name $n -EA SilentlyContinue).Count; $i++) { Start-Sleep -Milliseconds 700 }
        Get-Process -Name $n -EA SilentlyContinue | Stop-Process -Force -EA SilentlyContinue
    }
    Start-Sleep -Seconds 1
    $g2 = Clear-SosMem
}
$fim = Get-SosMem
Write-Host ('Memoria livre agora: ' + (& $gb $fim.available) + ' GB (antes: ' + (& $gb $ini.available) + ' GB).')
@{ pausados = @($pausados) } | ConvertTo-Json | Set-Content -Path $ResultFile -Encoding UTF8
# ligar com a memória que couber
if ($VMName -and $Caber -eq '1') {
    $vm = Get-VM -Name $VMName
    $cabe = [math]::Floor(([double]$fim.available - 0.7GB) / 1GB)
    if ($vm.State -eq 'Off' -and -not $vm.DynamicMemoryEnabled -and $cabe -lt [math]::Round($vm.MemoryStartup / 1GB)) {
        $RamGB = [math]::Max(3, [int]$cabe)
        Write-Host ('Cabem ' + $cabe + ' GB livres: a VM vai ligar com ' + $RamGB + ' GB.')
    }
}
if ($VMName -and [int]$RamGB -gt 0) {
    $vm = Get-VM -Name $VMName
    if ($vm.State -eq 'Off' -and [int64]$vm.MemoryStartup -ne ([int64]$RamGB * 1GB)) {
        Set-VMMemory -VMName $VMName -StartupBytes ([int64]$RamGB * 1GB)
        Write-Host ('A VM vai ligar com ' + $RamGB + ' GB de memoria (da para mudar em Processador e memoria).')
    }
}
if ($VMName -and $Ligar -eq '1') {
    $ligou = $false
    for ($t = 1; $t -le 3 -and -not $ligou; $t++) {
        try { Start-VM -Name $VMName -EA Stop; $ligou = $true; Write-Host 'VM ligada.' }
        catch {
            $msg = $_.Exception.Message
            if ($msg -notmatch '8007000E|mem') { throw }
            if ($t -lt 3) { Write-Host ('Ainda faltou memoria (tentativa ' + $t + '). Limpando de novo...'); [void](Clear-SosMem); Start-Sleep -Seconds 2 }
        }
    }
    if (-not $ligou) { Write-Host '##SEM_MEMORIA'; throw ('Ainda falta memoria livre para ligar a VM. Marque mais programas para fechar ou ligue com menos memoria.') }
}
