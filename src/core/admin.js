// "Sempre abrir como administrador": o Hyper-V só funciona com administrador, então o Piece Helper
// passa a abrir sempre assim, sem a pessoa precisar clicar em nada.
//  - Na primeira vez o Windows pergunta (UAC) uma única vez; com o app já como administrador, ele cria
//    duas tarefas agendadas com "privilégios mais altos": uma para abrir (sob demanda) e uma para iniciar
//    com o Windows. Tarefas assim abrem como administrador sem perguntar de novo.
//  - Quando o app é aberto pelo atalho normal (sem administrador), ele só dispara a tarefa e fecha.
//  - Steam e outros programas que o app abre continuam abrindo como usuário comum (sem administrador).
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';
const TASK_OPEN = 'Piece Helper';
const TASK_LOGIN = 'Piece Helper - iniciar com o Windows';
let admin = false;

const run = (cmd, args, timeout = 30000) => new Promise((resolve) => {
  execFile(cmd, args, { windowsHide: true, encoding: 'utf8', timeout }, (err, stdout) => resolve({ ok: !err, out: stdout || '' }));
});
const ps = (script, timeout) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], timeout);
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";

async function check() {
  if (!IS_WIN) return false;
  admin = (await run('net', ['session'], 10000)).ok;
  return admin;
}

// abre a cópia como administrador pela tarefa (sem perguntar). true = abriu
async function runTask() {
  if (!IS_WIN) return false;
  const r = await run('schtasks.exe', ['/Run', '/TN', TASK_OPEN], 15000);
  return r.ok && !/ERRO|ERROR/i.test(r.out);
}
// pede administrador ao Windows (UAC). true = a pessoa aceitou
async function runAs(exe, args = []) {
  const list = args.map(q).join(',');
  const r = await ps(`Start-Process -FilePath ${q(exe)}${list ? ' -ArgumentList ' + list : ''} -WorkingDirectory ${q(path.dirname(exe))} -Verb RunAs`, 120000);
  return r.ok;
}

// com administrador: cria/atualiza as tarefas (ou apaga, se a opção estiver desligada)
async function sync({ exe, always, startWithWindows }) {
  if (!IS_WIN || !admin || !/PieceHelper\.exe$/i.test(exe || '')) return false;
  const del = (n) => `Unregister-ScheduledTask -TaskName ${q(n)} -Confirm:$false -EA SilentlyContinue`;
  const script = always ? `$u = $env:USERDOMAIN + '\\' + $env:USERNAME
$p = New-ScheduledTaskPrincipal -UserId $u -RunLevel Highest -LogonType Interactive
$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances Parallel -Priority 4
$a = New-ScheduledTaskAction -Execute ${q(exe)} -WorkingDirectory ${q(path.dirname(exe))}
Register-ScheduledTask -TaskName ${q(TASK_OPEN)} -Action $a -Principal $p -Settings $s -Force | Out-Null
${startWithWindows ? `$a2 = New-ScheduledTaskAction -Execute ${q(exe)} -Argument '--hidden' -WorkingDirectory ${q(path.dirname(exe))}
$t = New-ScheduledTaskTrigger -AtLogOn -User $u
$t.Delay = 'PT5S'
Register-ScheduledTask -TaskName ${q(TASK_LOGIN)} -Action $a2 -Trigger $t -Principal $p -Settings $s -Force | Out-Null` : del(TASK_LOGIN)}
'ok'` : `${del(TASK_OPEN)}\n${del(TASK_LOGIN)}\n'ok'`;
  const r = await ps(script, 60000);
  return r.ok && /ok/.test(r.out);
}

// abre um programa como usuário comum, mesmo com o Piece Helper como administrador
// (cria um atalho temporário e pede ao Explorer, que roda sem administrador, para abrir)
function launchUser(exe, args, cwd) {
  const lnk = path.join(os.tmpdir(), `piece-abrir-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.lnk`);
  const argStr = (args || []).map((a) => (/[\s"]/.test(a) ? '"' + String(a).replace(/"/g, '\\"') + '"' : String(a))).join(' ');
  const script = `$l = (New-Object -ComObject WScript.Shell).CreateShortcut(${q(lnk)})
$l.TargetPath = ${q(exe)}; $l.Arguments = ${q(argStr)}; $l.WorkingDirectory = ${q(cwd || path.dirname(exe))}; $l.Save()
Start-Process -FilePath "$env:WINDIR\\explorer.exe" -ArgumentList ('"' + ${q(lnk)} + '"')
'ok'`;
  ps(script, 20000).then((r) => {
    setTimeout(() => { try { fs.unlinkSync(lnk); } catch { /* */ } }, 20000);
    if (!r.ok || !/ok/.test(r.out)) { // não deu: abre direto
      try { const c = spawn(exe, args || [], { cwd: cwd || path.dirname(exe), detached: true, stdio: 'ignore' }); c.on('error', () => {}); c.unref(); } catch { /* */ }
    }
  });
}

module.exports = { check, runTask, runAs, sync, launchUser, isAdmin: () => admin, TASK_OPEN, TASK_LOGIN };
