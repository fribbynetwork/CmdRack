// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

// Built-in quick-command packs. A machine enables the packs it needs (Machine → Quick commands).
// Names are {it, en}; a plain string is used for all languages. The other languages are in js/lingue/ (NOMI_COMANDI,
// by English name). {{name}} asks for a value before sending.
// `conferma: true` asks for confirmation (commands that restart, delete or change a lot).

const PACCHETTI = (() => {
const c = (nome, testo, conferma = false) => ({ nome, testo, conferma });
const n = (it, en) => ({ it, en });

return [
  {
    id: 'generale',
    nome: n('Generale (Linux)', 'General (Linux)'),
    comandi: [
      c(n('Informazioni sul sistema', 'System information'), 'uname -a; cat /etc/os-release'),
      c('uptime', 'uptime'),
      c(n('Spazio sul disco', 'Disk space'), 'df -h'),
      c(n('Memoria', 'Memory'), 'free -h'),
      c(n('Processi (top)', 'Processes (top)'), 'top'),
      c(n('Porte in ascolto', 'Listening ports'), 'sudo ss -tulpn'),
      c(n('Indirizzi IP', 'IP addresses'), 'ip -br a'),
      c(n('Servizi in errore', 'Failed services'), 'systemctl --failed'),
      c(n('Stato di un servizio', 'Service status'), 'systemctl status {{service}} --no-pager'),
      c(n('Riavvia un servizio', 'Restart a service'), 'sudo systemctl restart {{service}}', true),
      c(n('Log di un servizio', 'Service log'), 'journalctl -u {{service}} -n 100 --no-pager'),
      c(n('Errori dall\'avvio', 'Errors since boot'), 'journalctl -p err -b --no-pager | tail -n 50'),
      c(n('Ultimi accessi', 'Last logins'), 'last -n 20'),
      c(n('Cartelle più grandi qui', 'Biggest folders here'), 'sudo du -h --max-depth=1 . | sort -h | tail -n 15'),
      c(n('Riavvia la macchina', 'Reboot the machine'), 'sudo reboot', true),
      c(n('Spegni la macchina', 'Power off the machine'), 'sudo poweroff', true),
    ],
  },
  {
    id: 'debian',
    nome: 'Debian / Ubuntu / Mint',
    comandi: [
      c(n('Aggiorna tutto', 'Update and upgrade'), 'sudo apt update && sudo apt upgrade'),
      c(n('Aggiornamento completo', 'Full upgrade'), 'sudo apt update && sudo apt full-upgrade', true),
      c(n('Pacchetti aggiornabili', 'Upgradable packages'), 'apt list --upgradable'),
      c(n('Installa un pacchetto', 'Install a package'), 'sudo apt install {{package}}'),
      c(n('Cerca un pacchetto', 'Search a package'), 'apt search {{term}}'),
      c(n('Rimuovi pacchetti inutili', 'Remove unused packages'), 'sudo apt autoremove', true),
      c(n('Pulisci la cache', 'Clean the cache'), 'sudo apt clean'),
      c(n('Serve un riavvio?', 'Is a reboot needed?'), '[ -f /var/run/reboot-required ] && cat /var/run/reboot-required || echo "No reboot needed"'),
    ],
  },
  {
    id: 'arch',
    nome: 'Arch / Manjaro / EndeavourOS',
    comandi: [
      c(n('Aggiorna tutto', 'Update and upgrade'), 'sudo pacman -Syu'),
      c(n('Pacchetti aggiornabili', 'Upgradable packages'), 'pacman -Qu'),
      c(n('Installa un pacchetto', 'Install a package'), 'sudo pacman -S {{package}}'),
      c(n('Cerca un pacchetto', 'Search a package'), 'pacman -Ss {{term}}'),
      c(n('Rimuovi i pacchetti orfani', 'Remove orphaned packages'), 'sudo pacman -Rns $(pacman -Qdtq)', true),
      c(n('Pulisci la cache', 'Clean the cache'), 'sudo pacman -Sc'),
    ],
  },
  {
    id: 'fedora',
    nome: 'Fedora / RHEL / Alma / Rocky',
    comandi: [
      c(n('Aggiorna tutto', 'Update and upgrade'), 'sudo dnf upgrade --refresh'),
      c(n('Pacchetti aggiornabili', 'Upgradable packages'), 'dnf check-update'),
      c(n('Installa un pacchetto', 'Install a package'), 'sudo dnf install {{package}}'),
      c(n('Cerca un pacchetto', 'Search a package'), 'dnf search {{term}}'),
      c(n('Rimuovi pacchetti inutili', 'Remove unused packages'), 'sudo dnf autoremove', true),
      c(n('Pulisci la cache', 'Clean the cache'), 'sudo dnf clean all'),
      c(n('Serve un riavvio?', 'Is a reboot needed?'), 'needs-restarting -r'),
    ],
  },
  {
    id: 'suse',
    nome: 'openSUSE / SLES',
    comandi: [
      c(n('Aggiorna tutto', 'Update and upgrade'), 'sudo zypper refresh && sudo zypper update'),
      c(n('Pacchetti aggiornabili', 'Upgradable packages'), 'zypper list-updates'),
      c(n('Installa un pacchetto', 'Install a package'), 'sudo zypper install {{package}}'),
      c(n('Cerca un pacchetto', 'Search a package'), 'zypper search {{term}}'),
      c(n('Pulisci la cache', 'Clean the cache'), 'sudo zypper clean --all'),
    ],
  },
  {
    id: 'alpine',
    nome: 'Alpine',
    comandi: [
      c(n('Aggiorna tutto', 'Update and upgrade'), 'sudo apk update && sudo apk upgrade'),
      c(n('Pacchetti aggiornabili', 'Upgradable packages'), 'apk list -u'),
      c(n('Installa un pacchetto', 'Install a package'), 'sudo apk add {{package}}'),
      c(n('Cerca un pacchetto', 'Search a package'), 'apk search {{term}}'),
      c(n('Pulisci la cache', 'Clean the cache'), 'sudo apk cache clean'),
    ],
  },
  {
    id: 'macos',
    nome: 'macOS',
    comandi: [
      c(n('Versione del sistema', 'System version'), 'sw_vers'),
      c(n('Aggiorna Homebrew e i pacchetti', 'Update Homebrew and packages'), 'brew update && brew upgrade'),
      c(n('Pacchetti Homebrew aggiornabili', 'Outdated Homebrew packages'), 'brew outdated'),
      c(n('Installa un pacchetto (Homebrew)', 'Install a package (Homebrew)'), 'brew install {{package}}'),
      c(n('Cerca un pacchetto (Homebrew)', 'Search a package (Homebrew)'), 'brew search {{term}}'),
      c(n('Pulisci Homebrew', 'Clean up Homebrew'), 'brew cleanup'),
      c(n('Aggiornamenti di macOS disponibili', 'Available macOS updates'), 'softwareupdate -l'),
      c(n('Installa gli aggiornamenti di macOS', 'Install macOS updates'), 'sudo softwareupdate -ia', true),
      c(n('Spazio sul disco', 'Disk space'), 'df -h'),
      c(n('Dischi e volumi', 'Disks and volumes'), 'diskutil list'),
      c(n('Processi (top)', 'Processes (top)'), 'top -o cpu'),
      c(n('Porte in ascolto', 'Listening ports'), 'sudo lsof -iTCP -sTCP:LISTEN -n -P'),
      c(n('Indirizzi IP', 'IP addresses'), 'ifconfig | grep "inet "'),
      c(n('Batteria', 'Battery'), 'pmset -g batt'),
      c('uptime', 'uptime'),
      c(n('Riavvia il Mac', 'Restart the Mac'), 'sudo shutdown -r now', true),
    ],
  },
  {
    id: 'windows',
    nome: n('Windows (PowerShell)', 'Windows (PowerShell)'),
    comandi: [
      c(n('Informazioni sul sistema', 'System information'), 'Get-ComputerInfo | Select-Object CsName, OsName, OsVersion, OsLastBootUpTime'),
      c(n('Aggiornamenti dei programmi (winget)', 'Program updates (winget)'), 'winget upgrade'),
      c(n('Aggiorna tutti i programmi (winget)', 'Upgrade all programs (winget)'), 'winget upgrade --all', true),
      c(n('Installa un programma (winget)', 'Install a program (winget)'), 'winget install {{package}}'),
      c(n('Cerca un programma (winget)', 'Search a program (winget)'), 'winget search {{term}}'),
      c(n('Spazio sui dischi', 'Disk space'), 'Get-PSDrive -PSProvider FileSystem'),
      c(n('Processi più pesanti', 'Heaviest processes'), 'Get-Process | Sort-Object CPU -Descending | Select-Object -First 10 Name, CPU, WorkingSet'),
      c(n('Servizi in esecuzione', 'Running services'), 'Get-Service | Where-Object Status -eq Running'),
      c(n('Stato di un servizio', 'Service status'), 'Get-Service {{service}}'),
      c(n('Riavvia un servizio', 'Restart a service'), 'Restart-Service {{service}}', true),
      c(n('Indirizzi IP', 'IP addresses'), 'Get-NetIPAddress -AddressFamily IPv4 | Select-Object InterfaceAlias, IPAddress'),
      c(n('Prova una porta', 'Test a port'), 'Test-NetConnection {{host}} -Port {{port}}'),
      c(n('Ultimi errori di sistema', 'Latest system errors'), "Get-WinEvent -FilterHashtable @{LogName='System'; Level=2} -MaxEvents 20 | Format-List TimeCreated, Message"),
      c(n('Ultimi aggiornamenti installati', 'Latest installed updates'), 'Get-HotFix | Sort-Object InstalledOn -Descending | Select-Object -First 10'),
      c(n('Controlla i file di sistema', 'Check system files'), 'sfc /scannow', true),
      c(n('Riavvia il computer', 'Restart the computer'), 'Restart-Computer', true),
    ],
  },
  {
    id: 'docker',
    nome: 'Docker',
    comandi: [
      c(n('Contenitori', 'Containers'), 'docker ps -a'),
      c(n('Stato di Compose', 'Compose status'), 'docker compose ps'),
      c(n('Aggiorna e riavvia (Compose)', 'Pull and restart (Compose)'), 'docker compose pull && docker compose up -d'),
      c(n('Log di un contenitore', 'Container log'), 'docker logs --tail 100 -f {{container}}'),
      c(n('Uso delle risorse', 'Resource usage'), 'docker stats --no-stream'),
      c(n('Spazio usato da Docker', 'Space used by Docker'), 'docker system df'),
      c(n('Immagini', 'Images'), 'docker images'),
      c(n('Pulisci il non usato', 'Prune unused data'), 'docker system prune', true),
    ],
  },
  {
    id: 'proxmox',
    nome: 'Proxmox VE',
    comandi: [
      c(n('Versione', 'Version'), 'pveversion'),
      c(n('Macchine virtuali', 'Virtual machines'), 'qm list'),
      c(n('Contenitori LXC', 'LXC containers'), 'pct list'),
      c(n('Archiviazione', 'Storage'), 'pvesm status'),
      c(n('Stato del cluster', 'Cluster status'), 'pvecm status'),
    ],
  },
];
})();

/** Nomi nelle altre lingue: NOMI_COMANDI.fr['Disk space']. Li riempiono i file di js/lingue/ */
const NOMI_COMANDI = {};

/** Nome (o testo) nella lingua scelta: una stringa vale per tutte le lingue */
function nelLinguaggio(x) {
  return typeof x === 'string' ? x : (x[lingua] ?? NOMI_COMANDI[lingua]?.[x.en] ?? x.en);
}

/** Sistema, distribuzione e programmi rilevati sulla macchina → pacchetti da attivare.
    `uscita` è il testo dello script di rilevamento (UNAME=…, ID=…, LIKE=…, DOCKER=1, PVE=1).
    Su Windows lo script (bash) non parte: l'errore «non riconosciuto» di cmd o PowerShell lo tradisce. */
function pacchettiDaRilevamento(uscita) {
  const val = (k) => ((uscita.match(new RegExp('^' + k + '=(.*)$', 'm')) || [])[1] || '').replace(/["'\r]/g, '').toLowerCase();
  const extra = [];
  if (/^DOCKER=1/m.test(uscita)) extra.push('docker');
  if (/^PVE=1/m.test(uscita)) extra.push('proxmox');
  const segni = extra.map((x) => (x === 'docker' ? 'Docker' : 'Proxmox'));

  if (/^UNAME=darwin/im.test(uscita)) return { pacchetti: ['macos', ...extra.filter((x) => x === 'docker')], nome: ['macOS', ...segni.filter((x) => x === 'Docker')].join(' + ') };
  if (!/^(UNAME|ID|LIKE)=/m.test(uscita) && /(not recognized|non è riconosciut|The term|is not recognized)/i.test(uscita)) {
    return { pacchetti: ['windows'], nome: 'Windows' };
  }
  const id = val('ID') + ' ' + val('LIKE');
  const trovati = ['generale'];
  let nome = '';
  const ha = (...p) => p.some((x) => id.split(/\s+/).includes(x));
  if (ha('debian', 'ubuntu', 'linuxmint', 'raspbian', 'pop')) { trovati.push('debian'); nome = 'Debian/Ubuntu'; }
  else if (ha('arch', 'manjaro', 'endeavouros')) { trovati.push('arch'); nome = 'Arch'; }
  else if (ha('fedora', 'rhel', 'centos', 'rocky', 'almalinux')) { trovati.push('fedora'); nome = 'Fedora/RHEL'; }
  else if (ha('suse', 'opensuse', 'opensuse-leap', 'sles')) { trovati.push('suse'); nome = 'openSUSE'; }
  else if (ha('alpine')) { trovati.push('alpine'); nome = 'Alpine'; }
  trovati.push(...extra);
  nome = [nome || (val('ID') || '?'), ...segni].join(' + ');
  return { pacchetti: trovati, nome };
}

/** Script che la macchina esegue per farsi riconoscere */
const SCRIPT_RILEVAMENTO = 'echo "UNAME=$(uname -s 2>/dev/null)"; . /etc/os-release 2>/dev/null; echo "ID=$ID"; echo "LIKE=$ID_LIKE"; command -v docker >/dev/null 2>&1 && echo DOCKER=1; command -v pveversion >/dev/null 2>&1 && echo PVE=1; true';

/** Etichette dei segnaposto usati nei pacchetti (gli altri si mostrano com'è scritto il nome) */
const ETICHETTE_SEGNAPOSTO = {
  service: { it: 'Servizio', en: 'Service' },
  package: { it: 'Pacchetto', en: 'Package' },
  term: { it: 'Termine da cercare', en: 'Search term' },
  container: { it: 'Contenitore', en: 'Container' },
  host: { it: 'Indirizzo o nome', en: 'Address or name' },
  port: { it: 'Porta', en: 'Port' },
};
