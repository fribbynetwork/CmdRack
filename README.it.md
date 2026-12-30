# CmdRack

**Un armadio per le tue macchine e i tuoi comandi.** CmdRack è un piccolo programma per il desktop che tiene in un solo
posto le macchine SSH e i comandi che sei stanco di riscrivere, protetti da una password.

*[Read in English](README.md)*

- **Macchine SSH** con un terminale vero (xterm.js) in schede. Salvi indirizzo, porta, utente, password e/o chiave privata.
- **Comandi rapidi**: bottoni sopra il terminale che scrivono un comando al posto tuo (`sudo apt update && sudo apt upgrade`,
  `systemctl status {{servizio}}`…). Aggiungi i tuoi, oppure attivi per macchina i **pacchetti inclusi**: Linux generale,
  Debian/Ubuntu, Arch, Fedora/RHEL, openSUSE, Alpine, macOS, Windows (PowerShell), Docker, Proxmox. Il programma può
  riconoscere il sistema di una macchina e spuntare i pacchetti giusti.
- **Comandi salvati** da eseguire su questo computer (PowerShell, Bash, Zsh, sh) o su una macchina via SSH, con uscita
  in tempo reale, tasto Ferma, risposte alle domande (`Read-Host`, `sudo`…), cartella di lavoro per ogni comando e
  cronologia.
- **Sincronizza una cartella con una macchina** sullo stesso collegamento SSH: CmdRack confronta i file di una cartella
  locale con quelli sulla macchina (SHA-256), mostra cosa cambia, chiede conferma e manda solo i file nuovi o cambiati
  in un `tar.gz` che `tar` scompatta sulla macchina. Niente SFTP e niente programmi in più sul tuo computer: serve solo
  che la macchina abbia `tar`, `find` e `sha256sum` (qualsiasi Linux). Facoltativi: cancellare i file tolti in locale,
  modelli da escludere e uno script bash da eseguire sulla macchina dopo l'invio (se vuoi anche quando non c'è niente da
  inviare, per gli script che si possono ripetere senza danni). Uguale da Windows, Linux e macOS.
- **Sequenze**: un comando che esegue altri comandi salvati uno dopo l'altro nella stessa scheda (per esempio un passo
  PowerShell locale che prepara i file e poi la sincronizzazione di una cartella con una macchina). Un passo parte solo
  se il precedente è finito senza errori, a meno che su di lui sia spuntato «Vai avanti anche se fallisce». Una sequenza
  può contenerne altre. Ferma e risposte alle domande valgono per il passo in corso.
- **Importa comandi** da un file JSON (Impostazioni): comandi, sincronizzazioni di cartelle e sequenze, con le macchine
  da scegliere tra le tue. All'importazione non parte niente. Formato: [docs/commands-file.md](docs/commands-file.md)
  (in inglese).
- **Archivio cifrato**: comandi, macchine, password, chiavi e cronologia stanno in un file (AES-256-GCM, chiave ricavata dalla
  password con Argon2id). Finché non è aperto non si esegue e non ci si collega a niente (nemmeno per gli aggiornamenti). PIN di emergenza facoltativo
  che cancella tutto. Blocco manuale e automatico. La password è facoltativa: se tutto il disco è già cifrato puoi
  scegliere «Continua senza password» (o toglierla più avanti dalle Impostazioni) e il programma si apre subito.
- **Portatile**: su Windows non scrive niente fuori dalla cartella del programma. Tema chiaro, scuro o automatico;
  italiano, inglese, spagnolo, francese, tedesco e olandese. La barra a sinistra si allarga trascinandone il bordo (doppio clic: larghezza di serie).
- **Gruppi**: i gruppi di comandi e di macchine si riordinano e alcuni possono restare chiusi finché non li clicchi,
  dal menu ⋮ accanto al nome del gruppo.

## Colori delle schede

Il pallino di ogni scheda dice cosa sta facendo:

| Pallino | Significato |
| --- | --- |
| verde | connesso, fermo |
| ambra lampeggiante | scambio di dati |
| ambra fisso | un comando è in esecuzione senza uscita |
| arancio-rosso pulsante | in attesa di un tuo input (password, domanda, pager…) |
| grigio lampeggiante | collegamento in corso |
| rosso | disconnesso |
| ✔ / ✖ / ■ | comando finito senza errori / con errore / fermato |

Una scheda in grassetto con il bordo ambra in alto ha un'uscita nuova che non hai ancora visto.

## Sicurezza

- Password e chiavi sono cifrate sul disco. Con l'archivio aperto stanno in memoria e vanno solo alla macchina a cui
  appartengono. Non finiscono mai in chiaro su disco.
- Alla prima connessione a una macchina il programma mostra l'impronta e chiede se fidarsi. Se poi cambia, avvisa e non
  continua senza il tuo consenso.
- «Usa la password anche per sudo» fa scrivere al programma la password salvata quando `sudo` la chiede (comandi salvati e
  comandi rapidi che contengono `sudo`, per un minuto dopo l'invio). È spento di serie. Pensa a cosa significa su un
  computer condiviso.
- Senza password il file dei dati non è protetto da CmdRack: chiunque possa leggerlo può aprirlo, comprese le password e
  le chiavi SSH salvate. In quella modalità blocco e PIN di emergenza sono spenti. Usala solo se il disco è cifrato e il
  computer è tuo.
- Il PIN di emergenza si scrive al posto della password: cancella l'archivio e ne apre uno vuoto. Il file cresce a
  blocchi di 1 MiB e non si riduce mai, quindi la dimensione non dice niente.
- È software da hobby: il codice non è stato sottoposto a verifiche esterne.

## Controllo degli aggiornamenti

Una volta al giorno, solo dopo l'apertura dell'archivio, CmdRack chiede a `https://www.daticloud.it/checklast/cmdrack`
il numero dell'ultima versione: un piccolo file di testo che contiene solo il numero. Non invia dati: il server vede
l'indirizzo IP e, nello User-Agent, nome e versione del programma, come per ogni richiesta a un sito. Se c'è una
versione nuova una finestra propone **Scarica** (apre la pagina del programma su daticloud.it, un indirizzo scritto
nel programma e mai preso dalla risposta), **Più tardi** o **Salta questa versione**. Per aggiornare si mette il nuovo
programma al posto del vecchio: l'archivio resta. Il controllo si spegne nelle Impostazioni, dove c'è anche
**Controlla ora**.

## Linux: AppImage, .deb o Flatpak

Il Flatpak funziona su tutte le distribuzioni con `flatpak` (su Linux Mint c'è già) e si può installare in due modi.
In tutti e due i casi il runtime GNOME arriva da Flathub la prima volta.

- **Dall'archivio di daticloud.it**, firmato: le versioni nuove arrivano con gli aggiornamenti degli altri programmi o
  con `flatpak update`.

  ```bash
  flatpak install https://flatpak.daticloud.it/cmdrack.flatpakref
  ```

- **Dal file `.flatpak`** della pagina delle release: si apre con il gestore dei programmi oppure con il comando qui
  sotto. Non si aggiorna da solo: per una versione nuova si scarica e si apre il file nuovo.

  ```bash
  flatpak install ./CmdRack_0.1.3_x86_64.flatpak
  ```

**Questo Flatpak non è isolato dal computer.** Per eseguire i comandi salvati «su questo computer» ha il permesso
`org.freedesktop.Flatpak`: può avviare qualsiasi programma con i tuoi permessi, fuori dalla sandbox, come fanno
l'AppImage e il `.deb`. Vede anche i tuoi file, per le cartelle da sincronizzare. Se usi solo le macchine SSH e la
sincronizzazione puoi togliergli il permesso di eseguire comandi; il resto continua a funzionare:

```bash
flatpak override --user --no-talk-name=org.freedesktop.Flatpak net.fribbynetwork.cmdrack
```

Per ridarglielo si usa lo stesso comando con `--talk-name` al posto di `--no-talk-name`. In tutti e due i casi CmdRack
va chiuso e riaperto.

Alcune cartelle il pacchetto non le vede e la sincronizzazione ne tiene conto:

- `/tmp` e le cartelle di sistema sono le sue, separate da quelle del computer: CmdRack lo dice e si ferma;
- per una cartella in `/var`, come `/var/www`, serve un permesso in più:
  `flatpak override --user --filesystem=/var/www net.fribbynetwork.cmdrack`;
- `~/.var/app` e `~/.local/share/flatpak` restano nascoste: sincronizzando la home CmdRack avvisa, non le invia e non le
  cancella dalla macchina.

Per passare dall'AppImage o dal `.deb` al Flatpak, a programma chiuso e prima di creare un archivio nuovo, copia il tuo
`cmdrack.dat`:

```bash
mkdir -p ~/.var/app/net.fribbynetwork.cmdrack/data/cmdrack
cp -n ~/.local/share/cmdrack/cmdrack.dat ~/.var/app/net.fribbynetwork.cmdrack/data/cmdrack/
```

## Dove stanno i dati

| Sistema | Dati |
| --- | --- |
| Windows | accanto al programma (`cmdrack.dat`, `finestra.json`, `EBWebView\`, `lavoro\`) |
| Linux, macOS | `~/.local/share/cmdrack` e `~/Library/Application Support/CmdRack`; oppure accanto al programma se vicino c'è un file vuoto chiamato `portable` (per un AppImage: accanto al file `.AppImage`) |
| Flatpak | `~/.var/app/net.fribbynetwork.cmdrack/data/cmdrack` |

Tutto sta in `cmdrack.dat` (l'archivio). `lavoro` contiene gli script in esecuzione e si svuota a ogni avvio.

`finestra.json` ricorda com'era la finestra: misure, posizione e se era massimizzata. Cancellandolo, il programma si
riapre con le misure di partenza. Su Linux con Wayland la posizione la decide il sistema.

## Sistemi

| Sistema | Stato |
| --- | --- |
| Windows 10/11 | sviluppato e provato |
| Linux | compilato dal flusso di GitHub, non ancora provato dall'autore |
| macOS | compilato dal flusso di GitHub, non ancora provato dall'autore |

Su Linux e macOS i comandi locali partono con Bash, Zsh o sh (e PowerShell 7 se installato); su Windows con Windows
PowerShell o PowerShell 7. Un comando salvato può valere per un solo sistema operativo: così uno stesso archivio porta
gli script di ogni sistema. Quelli per una macchina girano in `bash` lì: per una macchina Windows servono i comandi
rapidi (pacchetto *Windows*) e il terminale.

## Compilare

Servono [Rust](https://rustup.rs), Node.js e, su Windows, Visual Studio Build Tools con il carico C++. Su Linux anche le
dipendenze di Tauri (`libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `librsvg2-dev`, `patchelf`, `libssl-dev`).

```bash
npm install
npm run build      # eseguibile portatile in src-tauri/target/release
npm run bundle     # installatori (AppImage e deb, dmg, …)
```

Prove dell'archivio: `cd src-tauri && cargo test`. Dopo modifiche ai soli file di `src/` si fa `touch
src-tauri/src/main.rs` per rincorporarli.

## Licenza

© 2026 [fribbynetwork](https://www.fribbynetwork.net/). GPL-3.0-or-later: vedi [LICENSE](LICENSE). xterm.js è MIT (vedi `src/vendor`). Le dipendenze Rust sono MIT o Apache-2.0.
