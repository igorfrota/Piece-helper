# Modo VM (ideias do SOS PC): deixa o PC folgado enquanto a VM está ligada e desfaz tudo depois.
# $Acao = ligar | desligar | limpar ; $Plano (1/0) ; $Prioridade (1/0) ; $Fundo (1/0)
# desligar usa: $PlanoAntes (GUID) ; $Baixados (nomes separados por |)
$ErrorActionPreference = 'Stop'
if ($Acao -eq 'limpar') {
    Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class SosMem2 {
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
    foreach ($c in 3, 4) { try { [void][SosMem2]::Cmd($c) } catch {} }   # só cache e dados pendentes: não mexe nos programas
    '{"ok":true}'
    return
}
$keep = @('system','idle','registry','smss','csrss','wininit','services','lsass','winlogon','svchost','dwm','explorer','audiodg',
  'vmmem','vmwp','vmcompute','vmms','vmconnect','piecehelper','memory compression','secure system','fontdrvhost','ctfmon','sihost',
  'obs64','obs32','discord')  # Discord fica normal para não picotar a voz
if ($Acao -eq 'ligar') {
    $res = [ordered]@{ planoAntes = ''; baixados = @() }
    if ($Plano -eq '1') {
        try {
            $atual = (powercfg /getactivescheme) -replace '.*:\s*([0-9a-fA-F-]{36}).*', '$1'
            $res.planoAntes = $atual.Trim()
            $alto = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c'
            $lista = (powercfg /list) -join "`n"
            if ($lista -notmatch $alto) { [void](powercfg -duplicatescheme $alto $alto) }
            [void](powercfg /setactive $alto)
            Write-Host 'Plano de energia: Alto desempenho (volta ao normal quando a VM desligar).'
        } catch { Write-Host ('Plano de energia nao mudou: ' + $_.Exception.Message) }
    }
    if ($Prioridade -eq '1') {
        foreach ($p in @(Get-Process -Name vmmem, vmwp -EA SilentlyContinue)) { try { $p.PriorityClass = 'AboveNormal' } catch {} }
        Write-Host 'VM com prioridade acima do normal.'
    }
    if ($Fundo -eq '1') {
        $pesados = Get-Process | Where-Object { $_.SessionId -ne 0 -and $keep -notcontains $_.ProcessName.ToLower() -and $_.WorkingSet64 -gt 250MB }
        $nomes = @()
        foreach ($p in $pesados) { try { if ($p.PriorityClass -eq 'Normal') { $p.PriorityClass = 'BelowNormal'; $nomes += $p.ProcessName } } catch {} }
        $res.baixados = @($nomes | Select-Object -Unique)
        if ($res.baixados.Count) { Write-Host ('Programas pesados em segundo plano com prioridade baixa (continuam abertos): ' + ($res.baixados -join ', ')) }
    }
    $res | ConvertTo-Json -Compress | Set-Content -Path $ResultFile -Encoding UTF8
    'Modo VM ligado.'
    return
}
if ($Acao -eq 'desligar') {
    if ($PlanoAntes) { try { [void](powercfg /setactive $PlanoAntes); Write-Host 'Plano de energia voltou ao de antes.' } catch {} }
    foreach ($n in ($Baixados -split '\|' | Where-Object { $_ })) {
        foreach ($p in @(Get-Process -Name $n -EA SilentlyContinue)) { try { if ($p.PriorityClass -eq 'BelowNormal') { $p.PriorityClass = 'Normal' } } catch {} }
    }
    'Modo VM desligado.'
}
