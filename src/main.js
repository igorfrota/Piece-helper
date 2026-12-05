// Piece Helper — processo principal (Electron). Troca de contas + máquina virtual com placa de vídeo.
const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, dialog, shell, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const U = require('./core/util');
const { Steam } = require('./core/steam');
const { SnapshotPlatform, BattleNet } = require('./core/platforms');
const VM = require('./vm/vm');
const Doctor = require('./vm/doctor');
const Discord = require('./core/discord');
const Updater = require('./core/updater');
const Admin = require('./core/admin');

app.setAppUserModelId('guild.piece.helper');
if (!app.requestSingleInstanceLock()) {
  // já tem um Piece Helper aberto (ex.: na bandeja): este só avisa o outro e fecha.
  // Antes, apaga a marca de "abrindo" que o loader deixou; sem isso, a próxima abertura achava que esta
  // versão tinha travado ao abrir e voltava para a versão antiga (e pedia para atualizar de novo).
  try { if (global.__pieceBoot) global.__pieceBoot.ok(); } catch { /* */ }
  app.quit();
}

const ASSETS = path.join(__dirname, '..', 'assets');
const DATA = app.getPath('userData');
const SETTINGS_FILE = path.join(DATA, 'settings.json');
VM.init(DATA, app.isPackaged ? path.dirname(process.execPath) : null);

// primeira vez: traz apelidos, cores e backups do antigo Piece Account Switcher
(function migrateFromSwitcher() {
  try {
    const old = path.join(app.getPath('appData'), 'Piece Account Switcher');
    if (fs.existsSync(SETTINGS_FILE) || !fs.existsSync(path.join(old, 'settings.json'))) return;
    fs.mkdirSync(DATA, { recursive: true });
    for (const f of ['settings.json', 'backups', 'accounts']) {
      const src = path.join(old, f);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(DATA, f), { recursive: true });
    }
  } catch { /* segue sem migrar */ }
})();

const DEFAULT_SETTINGS = {
  steamOffline: false,
  launchGameDefault: false,
  closeToTray: true,
  startMinimized: false,
  startWithWindows: true,
  alwaysAdmin: true,
  discordPresence: true,
  autoUpdate: true,
  enabled: { steam: true, riot: false, ubisoft: false, battlenet: false },
  paths: {},
  active: {},
  meta: {},
};

let settingsCache = null;
function settings() {
  if (!settingsCache) {
    const s = U.readJSON(SETTINGS_FILE, {});
    settingsCache = { ...DEFAULT_SETTINGS, ...s, enabled: { ...DEFAULT_SETTINGS.enabled, ...(s.enabled || {}) } };
  }
  return settingsCache;
}
function saveSettings(patch) {
  settingsCache = { ...settings(), ...patch };
  U.writeJSON(SETTINGS_FILE, settingsCache);
  return settingsCache;
}

const store = {
  dataDir: DATA,
  backupDir: path.join(DATA, 'backups'),
  settings,
  setActive(pid, id) {
    const active = { ...(settings().active || {}) };
    active[pid] = id;
    saveSettings({ active });
  },
};

const platforms = {
  steam: new Steam(store),
  riot: new SnapshotPlatform('riot', store),
  ubisoft: new SnapshotPlatform('ubisoft', store),
  battlenet: new BattleNet(store),
};

let win = null;
let tray = null;
let quitting = false;
let busy = false;

async function guarded(fn) {
  if (busy) throw new Error('Aguarde: já existe uma troca em andamento.');
  busy = true;
  Discord.set('Trocando de conta…');
  try { return await fn(); } finally { busy = false; Discord.idle(); }
}

// "Iniciar com o Windows": registra/remove o Piece Helper na inicialização (abre escondido na bandeja)
// Com "Sempre abrir como administrador", quem inicia com o Windows é a tarefa agendada (abre como administrador
// sem perguntar); a entrada normal de inicialização fica desligada para não abrir duas vezes.
async function applyStartup() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const s = settings();
  let porTarefa = false;
  if (Admin.isAdmin()) porTarefa = (await Admin.sync({ exe: process.execPath, always: s.alwaysAdmin !== false, startWithWindows: !!s.startWithWindows })) && s.alwaysAdmin !== false;
  else if (s.alwaysAdmin !== false && s.adminTasks) return; // as tarefas já cuidam disso
  if (Admin.isAdmin()) saveSettings({ adminTasks: porTarefa });
  try { app.setLoginItemSettings({ openAtLogin: !!s.startWithWindows && !porTarefa, path: process.execPath, args: ['--hidden'] }); } catch { /* */ }
}

// Abriu sem administrador e a opção está ligada: abre a cópia como administrador e fecha esta.
// true = outra cópia (como administrador) está abrindo
async function hopToAdmin() {
  if (process.platform !== 'win32') return false;
  const adm = await Admin.check();
  if (adm || !app.isPackaged || settings().alwaysAdmin === false) return false;
  const args = process.argv.slice(1);
  const auto = args.includes('--hidden'); // aberto pelo Windows ao ligar: nunca mostra a pergunta do UAC
  app.releaseSingleInstanceLock(); // a cópia nova precisa conseguir abrir
  if (await Admin.runTask()) return true;
  if (!auto && await Admin.runAs(process.execPath, args)) return true;
  // não deu (a pessoa recusou): segue sem administrador, como antes
  if (!app.requestSingleInstanceLock()) return true;
  return false;
}

function getPlatform(pid) {
  const p = platforms[pid];
  if (!p) throw new Error('Plataforma desconhecida.');
  return p;
}

async function listWithMeta(pid) {
  const p = getPlatform(pid);
  const list = await p.list();
  const meta = settings().meta?.[pid] || {};
  return list.map((a) => ({ ...a, meta: meta[a.id] || {} }));
}

// ---------- Janela ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1100,
    height: 700,
    minWidth: 880,
    minHeight: 560,
    frame: false,
    backgroundColor: '#0b1220',
    icon: path.join(ASSETS, 'icon.png'),
    show: false,
    title: 'Piece Helper',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.once('ready-to-show', () => {
    const cont = process.argv.includes('--continuar');
    const hidden = !cont && (process.argv.includes('--hidden') || settings().startMinimized);
    if (!hidden) win.show();
    // voltou de um reinício pedido pelo "Verificar e corrigir": abre a máquina virtual e examina de novo
    if (cont) { Doctor.clearContinue(); setTimeout(() => win.webContents.send('app:continue', {}), 800); }
    try { if (global.__pieceBoot) global.__pieceBoot.ok(); } catch { /* a versão abriu: está boa */ }
    // a versão que está rodando abriu bem: tira ela (e as anteriores) da lista de "ruins", se estiver lá
    try {
      const b = global.__pieceBoot;
      if (b && b.versionsDir) {
        const ofs = require('original-fs'), f = path.join(b.versionsDir, 'ruins.json');
        const bad = JSON.parse(ofs.readFileSync(f, 'utf8'));
        const limpo = bad.filter((v) => v !== app.getVersion());
        if (limpo.length !== bad.length) ofs.writeFileSync(f, JSON.stringify(limpo));
      }
    } catch { /* sem lista */ }
    if (process.argv.includes('--atualizado')) setTimeout(() => win.webContents.send('update:done', { version: app.getVersion() }), 700);
  });
  win.on('close', (e) => {
    if (!quitting && settings().closeToTray) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('maximize', () => win.webContents.send('win:state', { maximized: true }));
  win.on('unmaximize', () => win.webContents.send('win:state', { maximized: false }));
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// ---------- Bandeja ----------
async function rebuildTray() {
  if (!tray) return;
  const items = [{ label: 'Piece Helper', enabled: false }, { type: 'separator' }];
  try {
    if (settings().enabled.steam) {
      const accs = await listWithMeta('steam');
      accs.sort((a, b) => (b.meta.fav ? 1 : 0) - (a.meta.fav ? 1 : 0));
      const sub = accs.slice(0, 15).map((a) => ({
        label: `${a.meta.fav ? '★ ' : ''}${a.meta.nick || a.display}${a.current ? '  (atual)' : ''}`,
        submenu: [
          { label: 'Trocar', click: () => trayswitch('steam', a.id, false) },
          { label: 'Trocar e abrir o Grand Chase', click: () => trayswitch('steam', a.id, true) },
        ],
      }));
      items.push({ label: 'Steam', submenu: sub.length ? sub : [{ label: 'Nenhuma conta', enabled: false }] });
    }
  } catch { /* ignora */ }
  items.push({ type: 'separator' }, { label: 'Abrir', click: showWindow }, { label: 'Sair', click: () => { quitting = true; app.quit(); } });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

async function trayswitch(pid, id, launchGame) {
  try {
    await guarded(() => getPlatform(pid).switchTo(id, { launchGame }));
    touchMeta(pid, id);
    win?.webContents.send('accounts:changed', pid);
    rebuildTray();
  } catch (e) {
    dialog.showErrorBox('Piece Helper', e.message);
  }
}

function touchMeta(pid, id) {
  const meta = JSON.parse(JSON.stringify(settings().meta || {}));
  meta[pid] = meta[pid] || {};
  meta[pid][id] = { ...(meta[pid][id] || {}), lastUsed: Date.now() };
  saveSettings({ meta });
}

// ---------- IPC ----------
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try { return { ok: true, data: await fn(...args) }; } catch (e) { return { ok: false, error: e.message || String(e) }; }
  });
}

// Ícone real do launcher instalado no PC (lido do próprio .exe)
const iconCache = {};
async function exeIcon(exe) {
  if (!exe || !fs.existsSync(exe)) return null;
  if (iconCache[exe] !== undefined) return iconCache[exe];
  try {
    const img = await app.getFileIcon(exe, { size: 'large' });
    iconCache[exe] = img.isEmpty() ? null : img.toDataURL();
  } catch { iconCache[exe] = null; }
  return iconCache[exe];
}

handle('app:info', async () => {
  const out = [];
  for (const [id, p] of Object.entries(platforms)) {
    let st = { installed: false };
    try { st = await p.status(); } catch { /* */ }
    const exe = id === 'steam' ? (st.path ? path.join(st.path, 'steam.exe') : null) : st.path;
    const icon = st.installed ? await exeIcon(exe) : null;
    out.push({ id, name: p.name, kind: p.kind, tip: p.tip || null, enabled: !!settings().enabled[id], icon, ...st });
  }
  return { version: app.getVersion(), platforms: out, dataDir: DATA };
});

handle('acc:list', (pid) => listWithMeta(pid));
handle('steam:presence', (id) => platforms.steam.presence(id));
handle('acc:switch', async (pid, id, opts) => {
  const r = await guarded(() => getPlatform(pid).switchTo(id, opts || {}));
  touchMeta(pid, id);
  rebuildTray();
  return r;
});
handle('acc:add', async (pid) => { await guarded(() => getPlatform(pid).addNew()); rebuildTray(); });
handle('acc:save', async (pid, name, id) => {
  const p = getPlatform(pid);
  if (!p.saveCurrent) throw new Error('Esta plataforma não usa "salvar conta".');
  const r = await guarded(() => p.saveCurrent(name, id));
  return r;
});
handle('acc:forget', async (pid, id) => {
  await guarded(() => getPlatform(pid).forget(id));
  const meta = JSON.parse(JSON.stringify(settings().meta || {}));
  if (meta[pid]) delete meta[pid][id];
  saveSettings({ meta });
  rebuildTray();
});
handle('acc:close', async (pid) => guarded(() => getPlatform(pid).close()));
handle('acc:start', async (pid, opts) => {
  const p = getPlatform(pid);
  if (pid === 'steam') return p.start(opts?.launchGame ? ['-applaunch', '985810'] : []);
  return U.launch(p.exePath());
});

handle('meta:set', (pid, id, patch) => {
  const meta = JSON.parse(JSON.stringify(settings().meta || {}));
  meta[pid] = meta[pid] || {};
  meta[pid][id] = { ...(meta[pid][id] || {}), ...patch };
  saveSettings({ meta });
  rebuildTray();
  return meta[pid][id];
});

handle('settings:get', () => settings());
handle('settings:set', (patch) => {
  const s = saveSettings(patch);
  if ('startWithWindows' in patch || 'alwaysAdmin' in patch) applyStartup();
  if ('discordPresence' in patch) Discord.setEnabled(!!patch.discordPresence);
  rebuildTray();
  return s;
});

handle('dialog:pickExe', async (title) => {
  const r = await dialog.showOpenDialog(win, { title: title || 'Escolha o executável', properties: ['openFile'], filters: [{ name: 'Programas', extensions: ['exe'] }] });
  return r.canceled ? null : r.filePaths[0];
});
handle('dialog:pickFolder', async (title) => {
  const r = await dialog.showOpenDialog(win, { title: title || 'Escolha a pasta', properties: ['openDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
handle('shell:openPath', (p) => shell.openPath(p));

// ---------- Máquina virtual ----------
async function steamPath() { try { return await platforms.steam.steamPath(); } catch { return null; } }
handle('vm:status', () => VM.status());
handle('vm:live', () => VM.live());
handle('vm:statusCached', () => VM.statusCached());
handle('vm:gpuSetup', (name, gpuId) => VM.gpuSetup(name, gpuId));
handle('vm:gpuUpdate', (name) => VM.gpuUpdate(name));
handle('vm:gpuRemove', (name) => VM.gpuRemove(name));
handle('vm:tune', (name, cpus, ram) => VM.tune(name, cpus, ram));
handle('vm:tuneUndo', (name) => VM.tuneUndo(name));
handle('vm:power', (name, on) => VM.power(name, on));
handle('vm:memInfo', (name) => VM.memInfo(name));
handle('vm:memPrepare', (name, o) => VM.memPrepare(name, o));
handle('vm:modoOn', (o) => VM.modoOn(o));
handle('vm:modoOff', () => VM.modoOff());
handle('vm:modoPref', (p) => (p ? VM.setModoPref(p) : VM.modoPref()));
handle('vm:open', (name, edit) => VM.openWindow(name, !!edit));
handle('vm:manager', () => VM.openManager());
handle('vm:installHelper', (name) => VM.installHelper(name));
handle('vm:hypervEnable', () => VM.hypervEnable());
handle('vm:isoInfo', async () => VM.isoInfo(await steamPath()));
handle('vm:drives', () => VM.drives());
handle('vm:pickIso', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Escolha a ISO do Windows', properties: ['openFile'], filters: [{ name: 'Imagem do Windows', extensions: ['iso'] }] });
  return r.canceled ? null : r.filePaths[0];
});
handle('vm:create', async (opts) => {
  const sp = await steamPath();
  const err = await VM.precheck(opts || {}, sp);
  if (err) throw new Error(err);
  return VM.create(opts, sp);
});
handle('vm:reboot', () => { require('child_process').spawn('shutdown', ['/r', '/t', '10', '/c', 'Piece Helper: reiniciando em 10 segundos'], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); });
handle('vm:diagnose', async () => Doctor.diagnose(await steamPath()));
handle('vm:fix', async (action, arg) => Doctor.fix(String(action), arg == null ? null : String(arg), await steamPath()));
handle('vm:fixAll', async (items) => Doctor.fixAll(items, await steamPath()));
handle('vm:repair', async (name) => Doctor.fix('vmRepair', name, await steamPath()));
handle('vm:gameSync', async (name) => Doctor.fix('vmGame', name, await steamPath()));
handle('vm:recreate', async (name) => Doctor.recreate(name, await steamPath()));
handle('vm:remove', (name) => Doctor.removeVm(name));
handle('vm:report', async () => Doctor.report(app.getPath('desktop'), app.getVersion(), await steamPath()));
handle('shell:showItem', (p) => { if (p && fs.existsSync(p)) shell.showItemInFolder(p); });
handle('shell:openUrl', (u) => { if (/^(https:\/\/|ms-windows-store:|ms-settings:)/i.test(String(u))) return shell.openExternal(String(u)); throw new Error('Endereço não permitido.'); });
handle('job:poll', (id, since) => VM.pollJob(id, since || 0));
handle('job:cancel', (id) => VM.cancelJob(id));

// abre o Piece Helper de novo como administrador (o Hyper-V exige)
handle('app:elevate', async () => {
  const args = app.isPackaged ? process.argv.slice(1) : [app.getAppPath(), ...process.argv.slice(2)];
  const list = args.filter((a) => a !== '--hidden').map((a) => "'" + a.replace(/'/g, "''") + "'").join(',');
  // já tem a tarefa "abrir como administrador": abre sem perguntar
  app.releaseSingleInstanceLock();
  if (!(app.isPackaged && await Admin.runTask())) {
    const cmd = `Start-Process -FilePath '${process.execPath.replace(/'/g, "''")}'${list ? ' -ArgumentList ' + list : ''} -Verb RunAs`;
    const r = await U.run('powershell.exe', ['-NoProfile', '-Command', cmd]);
    if (r.code !== 0) { app.requestSingleInstanceLock(); throw new Error('O Windows não deu permissão de administrador.'); }
  }
  quitting = true;
  setTimeout(() => app.quit(), 200);
  return true;
});

// ---------- Atualização automática ----------
let avisado = '';
async function procurarAtualizacao(manual) {
  if (!manual && settings().autoUpdate === false) return null;
  const r = await Updater.check();
  if (r.update && r.update.version !== avisado) {
    avisado = r.update.version;
    win?.webContents.send('update:available', r.update);
    if (!manual && win && !win.isVisible() && Notification.isSupported()) {
      const n = new Notification({ title: `Piece Helper ${r.update.version} disponível`, body: 'Clique para ver as novidades e atualizar.', icon: path.join(ASSETS, 'icon.png') });
      n.on('click', () => { showWindow(); win?.webContents.send('update:available', r.update); });
      n.show();
    }
  }
  return r;
}
handle('update:check', () => procurarAtualizacao(true));
handle('update:state', () => Updater.state());
handle('update:download', () => Updater.download((p) => win?.webContents.send('update:progress', p)));
handle('update:install', () => {
  // reinicia já na versão nova; fecha de verdade (nada de bandeja)
  quitting = true;
  setTimeout(() => Updater.restart(() => {
    try { Discord.stop(); } catch { /* */ }
    try { if (tray) tray.destroy(); } catch { /* */ }
  }), 350);
  return true;
});
handle('update:page', () => Updater.openPage());

ipcMain.on('win:min', () => win?.minimize());
ipcMain.on('win:max', () => (win?.isMaximized() ? win.unmaximize() : win?.maximize()));
ipcMain.on('win:close', () => win?.close());

// ---------- Ciclo de vida ----------
app.on('second-instance', (_e, argv) => { showWindow(); if ((argv || []).includes('--continuar')) { Doctor.clearContinue(); win?.webContents.send('app:continue', {}); } });
app.on('before-quit', () => { quitting = true; Discord.stop(); });
app.whenReady().then(async () => {
  if (await hopToAdmin()) {
    // a versão abriu bem (só passou a vez para a cópia como administrador): tira a marca de "abrindo"
    try { if (global.__pieceBoot) global.__pieceBoot.ok(); } catch { /* */ }
    quitting = true; app.quit(); return;
  }
  // 1.1: passa a iniciar com o Windows por padrão (uma vez; quem desligar depois continua desligado)
  if (!settings().startupDefault11) saveSettings({ startWithWindows: true, startupDefault11: true });
  applyStartup().catch(() => {});
  Discord.setEnabled(settings().discordPresence !== false);
  createWindow();
  // procura versão nova 10 s depois de abrir e a cada 6 horas
  if (app.isPackaged) {
    setTimeout(() => { try { Updater.cleanup(); } catch { /* */ } }, 8000);
    // serviços do Windows pausados para a VM: religa se nenhuma VM estiver ligada
    setTimeout(() => { VM.memRestore(false).catch(() => {}); }, 20000);
    setTimeout(() => { try { VM.modoInit(); } catch { /* */ } }, 15000);
    setTimeout(() => procurarAtualizacao(false).catch(() => {}), 10000);
    setInterval(() => procurarAtualizacao(false).catch(() => {}), 6 * 3600 * 1000);
  }
  tray = new Tray(nativeImage.createFromPath(path.join(ASSETS, 'tray.png')));
  tray.setToolTip('Piece Helper');
  tray.on('click', showWindow);
  rebuildTray();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
