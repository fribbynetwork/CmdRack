// SPDX-License-Identifier: GPL-3.0-or-later
//! Comandi locali quando CmdRack gira da un pacchetto Flatpak.
//!
//! Dentro la sandbox ci sono solo i programmi del runtime. Per eseguire gli script sul computer si passa da
//! `flatpak-spawn --host`, che chiede a flatpak di avviarli fuori: serve il permesso
//! `--talk-name=org.freedesktop.Flatpak`. Se l'utente lo toglie, SSH e sincronizzazione funzionano lo stesso.
//!
//! Il processo sul computer è a capo di una sessione tutta sua (lo fa flatpak con `setsid`), quindi il suo numero è
//! anche quello del gruppo. Lo script di avvio lo scrive in un file accanto a quello del comando: serve a «Ferma»,
//! perché chiudere `flatpak-spawn` manderebbe soltanto un SIGINT, che i processi in background ignorano.
//!
//! Niente `#[cfg(target_os)]`: così questo codice si compila e si prova su ogni sistema.

use crate::errore;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

const SPAWN: &str = "flatpak-spawn";

/// Scrive il proprio numero nel file indicato e diventa il comando vero
const AVVIO: &str = r#"printf '%s\n' "$$" > "$1" || exit 1; shift; exec "$@""#;
/// La cartella di lavoro e il programma ci sono sul computer?
const CONTROLLO: &str = r#"[ -d "$1" ] || exit 43; command -v "$2" >/dev/null 2>&1 || exit 44"#;
const ELENCO: &str = r#"for s in "$@"; do command -v "$s" >/dev/null 2>&1 && printf '%s\n' "$s"; done; exit 0"#;
/// `kill` della shell, con `-s`: `kill -KILL -- -N` in dash non funziona
const CHIUSURA: &str = r#"kill -s KILL -- "-$1""#;

/// Vero dentro un pacchetto Flatpak (il file c'è solo lì)
pub fn attivo() -> bool {
    cfg!(target_os = "linux") && Path::new("/.flatpak-info").exists()
}

fn sh(testo: &str) -> Vec<OsString> {
    ["sh", "-c", testo, "sh"].iter().map(OsString::from).collect()
}

/// Un piccolo script di servizio sul computer. La cartella è sempre indicata: senza, flatpak userebbe quella
/// della sandbox, che sul computer può non esserci
fn servizio(testo: &str, argomenti: &[&OsStr]) -> Command {
    let mut c = Command::new(SPAWN);
    c.args(["--host", "--directory=/"]).args(sh(testo)).args(argomenti).stdin(Stdio::null());
    c
}

/// Gli argomenti di `flatpak-spawn` per eseguire uno script sul computer
fn argomenti(cwd: &Path, file_pid: &Path, exe: &str, args: &[&str], script: &Path) -> Vec<OsString> {
    let mut cartella = OsString::from("--directory=");
    cartella.push(cwd);
    let mut v: Vec<OsString> = vec!["--host".into(), "--watch-bus".into(), cartella];
    v.extend(sh(AVVIO));
    v.push(file_pid.into());
    v.push(exe.into());
    v.extend(args.iter().map(OsString::from));
    v.push(script.into());
    v
}

/// Il comando che esegue lo script sul computer
pub fn comando(cwd: &Path, file_pid: &Path, exe: &str, args: &[&str], script: &Path) -> Command {
    let mut c = Command::new(SPAWN);
    c.args(argomenti(cwd, file_pid, exe, args, script));
    c
}

/// Prima di avviare: cartella e programma si cercano sul computer, non nella sandbox
pub fn controlla(cwd: &Path, exe: &str) -> Result<(), String> {
    let uscita = servizio(CONTROLLO, &[cwd.as_os_str(), OsStr::new(exe)])
        .output()
        .map_err(|e| errore("host_negato", &[&e.to_string()]))?;
    esito_controllo(uscita.status.code(), &String::from_utf8_lossy(&uscita.stderr), cwd, exe)
}

fn esito_controllo(codice: Option<i32>, stderr: &str, cwd: &Path, exe: &str) -> Result<(), String> {
    match codice {
        Some(0) => Ok(()),
        Some(43) => Err(errore("cartella_mancante", &[&cwd.display().to_string()])),
        Some(44) => Err(errore("shell_mancante", &[exe])),
        _ => Err(errore("host_negato", &[stderr.trim()])),
    }
}

/// Quali di questi programmi ci sono sul computer. `None` se non si può chiedere (permesso tolto)
pub fn presenti(candidati: &[&str]) -> Option<Vec<String>> {
    let nomi: Vec<&OsStr> = candidati.iter().map(OsStr::new).collect();
    let uscita = servizio(ELENCO, &nomi).stderr(Stdio::null()).output().ok()?;
    if !uscita.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&uscita.stdout).lines().map(str::to_string).collect())
}

/// Il numero scritto dallo script di avvio. Zero e uno mai: «kill -1» colpirebbe tutti i processi dell'utente
fn numero(testo: &str) -> Option<u32> {
    // Senza l'a capo finale il file è ancora a metà
    testo.strip_suffix('\n')?.trim().parse().ok().filter(|n| *n > 1)
}

/// Chiude sul computer lo script e tutto quello che ha avviato. Falso se non ci riesce: a chi chiama resta da
/// chiudere `flatpak-spawn`
pub fn ferma(file_pid: &Path) -> bool {
    // Premuto subito dopo l'avvio il numero può non esserci ancora
    for _ in 0..20 {
        if let Some(n) = std::fs::read_to_string(file_pid).ok().and_then(|t| numero(&t)) {
            return servizio(CHIUSURA, &[OsStr::new(&n.to_string())])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

/// Vero per le cartelle che la sandbox ha di suo al posto di quelle del computer, anche con il permesso su tutti i
/// file. Sincronizzarle sarebbe un guaio: sembrano vuote e con «elimina» si cancellerebbero i file sulla macchina
pub fn cartella_interna(p: &Path) -> bool {
    const INTERNE: &[&str] = &[
        "/app", "/bin", "/boot", "/dev", "/efi", "/etc", "/lib", "/lib32", "/lib64", "/proc", "/root", "/sbin", "/sys", "/tmp",
        "/usr", "/var/cache", "/var/config", "/var/data", "/var/lib", "/var/tmp",
    ];
    // Anche dopo aver seguito i collegamenti: una cartella della home può puntare a /tmp
    let vero: PathBuf = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    p == Path::new("/") || INTERNE.iter().any(|i| p.starts_with(i) || vero.starts_with(i))
}

/// Cartelle della home che flatpak nasconde comunque: i dati degli altri Flatpak e i Flatpak installati
const NASCOSTE: &[&str] = &[".var/app", ".local/share/flatpak"];

/// Le cartelle nascoste che stanno sotto quella da sincronizzare, come percorsi da escludere: non si inviano e
/// soprattutto non si cancellano dalla macchina. `Err` se la cartella scelta è una di quelle o la contiene
/// direttamente: un modello senza «/» escluderebbe ogni cartella con quel nome
fn nascoste(cartella: &Path, casa: &Path) -> Result<Vec<String>, ()> {
    let mut v = Vec::new();
    for n in NASCOSTE {
        if let Ok(rel) = casa.join(n).strip_prefix(cartella) {
            let parti: Vec<_> = rel.components().map(|c| c.as_os_str().to_string_lossy()).collect();
            if parti.len() < 2 {
                return Err(());
            }
            v.push(parti.join("/"));
        }
    }
    Ok(v)
}

/// Una cartella che manca nella sandbox ma sul computer può esserci: il permesso su tutti i file non comprende
/// `/var`, `/run` e le cartelle nascoste
fn forse_nascosta(p: &Path, casa: &Path) -> bool {
    p.starts_with("/var") || p.starts_with("/run") || NASCOSTE.iter().any(|n| p.starts_with(casa.join(n)))
}

/// La cartella locale di una sincronizzazione si può leggere davvero? Restituisce i percorsi da escludere in più
pub fn controlla_sincronizzazione(cartella: &Path, casa: &Path) -> Result<Vec<String>, String> {
    let errore = || errore("sync_locale_flatpak", &[&cartella.display().to_string()]);
    if cartella_interna(cartella) || (!cartella.is_dir() && forse_nascosta(cartella, casa)) {
        return Err(errore());
    }
    let vero = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    nascoste(&vero(cartella), &vero(casa)).map_err(|_| errore())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argomenti_del_comando() {
        let v = argomenti(Path::new("/home/io/con spazi"), Path::new("/d/a.pid"), "pwsh", &["-NoLogo", "-File"], Path::new("/d/a.ps1"));
        let v: Vec<&str> = v.iter().map(|s| s.to_str().unwrap()).collect();
        assert_eq!(
            v,
            [
                "--host", "--watch-bus", "--directory=/home/io/con spazi", "sh", "-c", AVVIO, "sh", "/d/a.pid", "pwsh",
                "-NoLogo", "-File", "/d/a.ps1"
            ]
        );
    }

    #[test]
    fn numeri_del_processo() {
        assert_eq!(numero("4321\n"), Some(4321));
        for no in ["", "43", "\n", "0\n", "1\n", "-5\n", "abc\n"] {
            assert_eq!(numero(no), None, "{no:?}");
        }
    }

    #[test]
    fn esiti_del_controllo() {
        let c = |codice| esito_controllo(codice, "Portal call failed\n", Path::new("/x"), "zsh");
        assert!(c(Some(0)).is_ok());
        assert_eq!(c(Some(43)).unwrap_err(), "cartella_mancante|/x");
        assert_eq!(c(Some(44)).unwrap_err(), "shell_mancante|zsh");
        assert_eq!(c(Some(1)).unwrap_err(), "host_negato|Portal call failed");
        assert_eq!(c(None).unwrap_err(), "host_negato|Portal call failed");
    }

    #[test]
    fn cartelle_della_sandbox() {
        for si in ["/", "/tmp", "/tmp/sito", "/etc/nginx", "/usr/share", "/var/tmp/x"] {
            assert!(cartella_interna(Path::new(si)), "{si}");
        }
        for no in ["/home/io/sito", "/media/io/disco", "/mnt/dati", "/srv/www", "/tmpx", "/var/home/io"] {
            assert!(!cartella_interna(Path::new(no)), "{no}");
        }
    }

    #[test]
    fn cartelle_nascoste_da_flatpak() {
        let n = |c: &str| nascoste(Path::new(c), Path::new("/home/io"));
        assert_eq!(n("/home/io").unwrap(), [".var/app", ".local/share/flatpak"]);
        assert_eq!(n("/home").unwrap(), ["io/.var/app", "io/.local/share/flatpak"]);
        assert_eq!(n("/home/io/.local").unwrap(), ["share/flatpak"]);
        for c in ["/home/io/sito", "/home/altro", "/media/disco", "/home/io/.var/app/net.fribbynetwork.cmdrack/data"] {
            assert!(n(c).unwrap().is_empty(), "{c}");
        }
        for c in ["/home/io/.var", "/home/io/.var/app", "/home/io/.local/share", "/home/io/.local/share/flatpak"] {
            assert!(n(c).is_err(), "{c}");
        }
    }

    #[test]
    fn cartelle_che_mancano_nella_sandbox() {
        let casa = Path::new("/home/io");
        for c in ["/var/non-esiste/html", "/run/non-esiste", "/home/io/.var/app/org.altro/data", "/tmp/sito"] {
            assert!(controlla_sincronizzazione(Path::new(c), casa).unwrap_err().starts_with("sync_locale_flatpak|"), "{c}");
        }
        // Questa non esiste e basta: lo dice il controllo normale
        assert!(controlla_sincronizzazione(Path::new("/home/io/non-esiste"), casa).is_ok());
    }

    /// Gli script veri, con sh: il numero si scrive prima di partire, gli argomenti arrivano interi, «kill» chiude il
    /// gruppo compreso un processo che ignora SIGINT
    #[cfg(target_os = "linux")]
    #[test]
    fn script_di_avvio_e_chiusura() {
        use std::os::unix::process::{CommandExt, ExitStatusExt};
        let dir = std::env::temp_dir().join(format!("cmdrack-flatpak-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (pid, script, figlio_vivo) = (dir.join("a b.pid"), dir.join("a b.sh"), dir.join("figlio"));
        std::fs::write(&script, format!("(trap '' INT; sleep 60) &\necho $! > '{}'\nwait\n", figlio_vivo.display())).unwrap();
        let mut c = Command::new("sh");
        c.args(&argomenti(&dir, &pid, "bash", &[], &script)[4..]).process_group(0);
        let mut p = c.spawn().unwrap();
        let mut n = None;
        for _ in 0..100 {
            n = std::fs::read_to_string(&pid).ok().and_then(|t| numero(&t));
            if n.is_some() && std::fs::read_to_string(&figlio_vivo).map(|t| t.ends_with('\n')).unwrap_or(false) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(n, Some(p.id()));
        assert!(Command::new("sh").args(["-c", CHIUSURA, "sh", &p.id().to_string()]).status().unwrap().success());
        assert_eq!(p.wait().unwrap().signal(), Some(9));
        std::thread::sleep(Duration::from_millis(200));
        let figlio = std::fs::read_to_string(&figlio_vivo).unwrap();
        // Sparito, oppure zombie in attesa che qualcuno lo raccolga
        let stato = std::fs::read_to_string(format!("/proc/{}/stat", figlio.trim())).unwrap_or_default();
        assert!(stato.is_empty() || stato.contains(") Z "), "{stato}");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
