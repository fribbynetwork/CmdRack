// SPDX-License-Identifier: GPL-3.0-or-later
// In release niente finestra della console accanto all'app
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod aggiorna;
mod finestra;
mod flatpak;
mod ssh;
mod sync;
mod vault;

use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use vault::{Opened, Vault};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(unix)]
use std::os::unix::process::CommandExt;

/// Il processo non apre nessuna finestra della console
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
const SISTEMA: &str = "windows";
#[cfg(target_os = "macos")]
const SISTEMA: &str = "macos";
#[cfg(all(unix, not(target_os = "macos")))]
const SISTEMA: &str = "linux";

/// Un comando locale in esecuzione: il numero del processo (per fermarlo) e l'ingresso (per le risposte)
struct Esecuzione {
    pid: u32,
    stdin: Option<ChildStdin>,
    /// Solo nel Flatpak: il file con il numero del processo sul computer (`pid` è quello di flatpak-spawn)
    file_pid: Option<PathBuf>,
}

#[derive(Default)]
struct Stato {
    attive: Arc<Mutex<HashMap<String, Esecuzione>>>,
    ssh: ssh::Sessioni,
    /// L'archivio aperto: finché è `None` il programma è bloccato e non esegue niente
    vault: Arc<Mutex<Option<Vault>>>,
}

#[derive(Serialize, Clone)]
pub struct Uscita {
    pub id: String,
    /// «out», «err» oppure «sys» (messaggio del programma: l'interfaccia lo traduce)
    pub flusso: &'static str,
    pub testo: String,
}

#[derive(Serialize, Clone)]
pub struct Fine {
    pub id: String,
    pub codice: Option<i32>,
    pub durata_ms: u64,
}

/// Gli errori verso l'interfaccia sono codici: «codice» oppure «codice|argomento|argomento».
/// L'interfaccia li traduce nella lingua scelta.
pub fn errore(codice: &str, argomenti: &[&str]) -> String {
    let mut s = codice.to_string();
    for a in argomenti {
        s.push('|');
        s.push_str(a);
    }
    s
}

/// Senza archivio aperto non si avvia niente
fn sbloccato(stato: &Stato) -> Result<(), String> {
    if stato.vault.lock().unwrap().is_some() {
        Ok(())
    } else {
        Err(errore("bloccato", &[]))
    }
}

// ---------------------------------------------------------------- dove stanno i dati

/// Cartella che contiene il programma. Per un AppImage è quella del file .AppImage (l'eseguibile vero
/// sta in un disco temporaneo), per un'app di macOS quella che contiene il .app.
fn cartella_eseguibile() -> PathBuf {
    if let Ok(p) = std::env::var("APPIMAGE") {
        if let Some(d) = Path::new(&p).parent() {
            return d.to_path_buf();
        }
    }
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("."));
    for avi in exe.ancestors() {
        if avi.extension().map(|e| e == "app").unwrap_or(false) {
            if let Some(d) = avi.parent() {
                return d.to_path_buf();
            }
        }
    }
    exe.parent().map(|d| d.to_path_buf()).unwrap_or_else(|| PathBuf::from("."))
}

/// Su Windows il programma è sempre portatile (tutto accanto all'eseguibile). Su Linux e macOS lo è se
/// accanto al programma c'è un file vuoto chiamato «portable»; altrimenti i dati vanno nelle cartelle standard.
fn modo_portatile() -> bool {
    cfg!(windows) || cartella_eseguibile().join("portable").exists()
}

/// Cartella dei dati del programma
fn cartella_dati_app() -> PathBuf {
    if let Ok(p) = std::env::var("CMDRACK_DATA_DIR") {
        return PathBuf::from(p);
    }
    if modo_portatile() {
        return cartella_eseguibile();
    }
    let casa = std::env::var("HOME").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("."));
    if cfg!(target_os = "macos") {
        casa.join("Library").join("Application Support").join("CmdRack")
    } else {
        std::env::var("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| casa.join(".local").join("share"))
            .join("cmdrack")
    }
}

/// File provvisori degli script in esecuzione (si cancellano a fine esecuzione e a ogni avvio)
fn cartella_lavoro() -> PathBuf {
    cartella_dati_app().join("lavoro")
}

/// L'archivio cifrato. Per le prove si può indicare un altro file con la variabile CMDRACK_DATA.
/// Un archivio con il nome di una versione precedente (archivio.dat) viene rinominato.
fn percorso_archivio() -> PathBuf {
    if let Ok(p) = std::env::var("CMDRACK_DATA") {
        return PathBuf::from(p);
    }
    let dir = cartella_dati_app();
    let nuovo = dir.join("cmdrack.dat");
    let vecchio = dir.join("archivio.dat");
    if !nuovo.exists() && vecchio.exists() {
        let _ = std::fs::rename(&vecchio, &nuovo);
    }
    nuovo
}

fn home_utente() -> PathBuf {
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var(var).map(PathBuf::from).unwrap_or_else(|_| cartella_eseguibile())
}

/// Il programma si trova nel PATH? (su Windows si provano anche le estensioni di PATHEXT)
fn trova_nel_path(nome: &str) -> bool {
    let Some(path) = std::env::var_os("PATH") else { return false };
    let estensioni: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or(".EXE;.CMD;.BAT".into())
            .split(';')
            .map(|s| s.to_lowercase())
            .collect()
    } else {
        vec![String::new()]
    };
    std::env::split_paths(&path).any(|d| {
        estensioni.iter().any(|e| {
            let f = d.join(format!("{nome}{e}"));
            f.is_file()
        })
    })
}

/// Informazioni per l'interfaccia: sistema operativo e programmi con cui si possono eseguire i comandi locali
#[tauri::command(async)]
fn sistema(app: AppHandle) -> serde_json::Value {
    let candidati: &[&str] = if cfg!(windows) {
        &["powershell", "pwsh"]
    } else {
        &["bash", "zsh", "sh", "pwsh"]
    };
    let shell: Vec<String> = if flatpak::attivo() {
        // Quelle del computer, non quelle della sandbox. Se non si può chiedere restano le due che ci sono quasi
        // sempre: chi prova a usarle legge quale permesso manca
        flatpak::presenti(candidati)
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| vec!["bash".into(), "sh".into()])
    } else {
        candidati
            .iter()
            .filter(|s| **s == "powershell" || trova_nel_path(s))
            .map(|s| s.to_string())
            .collect()
    };
    serde_json::json!({
        "versione": app.package_info().version.to_string(),
        "sistema": SISTEMA,
        "shell": shell,
        "portatile": modo_portatile(),
        "flatpak": flatpak::attivo(),
        "cartella": cartella_dati_app().to_string_lossy(),
    })
}

// ---------------------------------------------------------------- aggiornamenti

const PROGRAMMA: aggiorna::Programma = aggiorna::Programma {
    nome: "cmdrack",
    agente: "CmdRack",
    variabile: "CMDRACK_CHECKLAST",
    repo: "fribbynetwork/CmdRack",
};

/// Controllo degli aggiornamenti: l'ultima versione su daticloud.it e se è più nuova di questa
#[tauri::command(async)]
fn aggiornamento_controlla(app: AppHandle) -> Result<serde_json::Value, String> {
    let attuale = app.package_info().version.to_string();
    let ultima = aggiorna::ultima_versione(&PROGRAMMA, &attuale)?;
    Ok(serde_json::json!({
        "attuale": attuale,
        "nuova": aggiorna::piu_nuova(&ultima, &attuale),
        "ultima": ultima,
    }))
}

/// Apre uno degli indirizzi del programma (pagina su daticloud.it, licenza, codice, fribbynetwork.net)
#[tauri::command]
fn apri_sito(chiave: String, lingua: String) -> Result<(), String> {
    let indirizzo = aggiorna::sito(&PROGRAMMA, &chiave, &lingua).ok_or_else(|| "sito".to_string())?;
    aggiorna::apri_pagina(&indirizzo)
}

// ---------------------------------------------------------------- archivio cifrato

#[tauri::command]
fn vault_esiste() -> bool {
    percorso_archivio().exists()
}

#[tauri::command(async)]
fn vault_crea(stato: State<Stato>, password: String, pin: Option<String>, json: String) -> Result<(), String> {
    let percorso = percorso_archivio();
    if percorso.exists() {
        return Err("exists".into());
    }
    // La password può essere vuota: l'utente può scegliere di non averne (disco già cifrato, computer suo).
    // L'archivio ha lo stesso formato, ma senza password il programma non protegge niente.
    if let Some(d) = percorso.parent() {
        std::fs::create_dir_all(d).map_err(|e| format!("io: {e}"))?;
    }
    let v = Vault::create(&password, pin.as_deref()).map_err(|e| e.code())?;
    v.save(&percorso, &json).map_err(|e| e.code())?;
    *stato.vault.lock().unwrap() = Some(v);
    Ok(())
}

/// Restituisce il JSON dei dati. Con il PIN di emergenza restituisce "{}" come un archivio nuovo.
#[tauri::command(async)]
fn vault_apri(stato: State<Stato>, password: String) -> Result<String, String> {
    match Vault::open_file(&percorso_archivio(), &password).map_err(|e| e.code())? {
        Opened::Normal(v, json) => {
            *stato.vault.lock().unwrap() = Some(v);
            Ok(json)
        }
        Opened::Duress(v) => {
            *stato.vault.lock().unwrap() = Some(v);
            Ok("{}".into())
        }
    }
}

#[tauri::command(async)]
fn vault_salva(stato: State<Stato>, json: String) -> Result<(), String> {
    let guard = stato.vault.lock().unwrap();
    let v = guard.as_ref().ok_or("locked")?;
    v.save(&percorso_archivio(), &json).map_err(|e| e.code())
}

#[tauri::command]
fn vault_blocca(stato: State<Stato>) {
    // La chiave viene azzerata in memoria (Zeroizing) quando il Vault viene distrutto
    *stato.vault.lock().unwrap() = None;
}

#[tauri::command(async)]
fn vault_verifica(stato: State<Stato>, password: String) -> Result<bool, String> {
    Ok(stato.vault.lock().unwrap().as_ref().ok_or("locked")?.check_password(&password))
}

#[tauri::command(async)]
fn vault_cambia_password(stato: State<Stato>, password: String, pin: Option<String>, json: String) -> Result<(), String> {
    let mut guard = stato.vault.lock().unwrap();
    let v = guard.as_mut().ok_or("locked")?;
    v.change_password(&password, pin.as_deref()).map_err(|e| e.code())?;
    v.save(&percorso_archivio(), &json).map_err(|e| e.code())
}

#[tauri::command(async)]
fn vault_imposta_pin(stato: State<Stato>, pin: Option<String>, json: String) -> Result<(), String> {
    let mut guard = stato.vault.lock().unwrap();
    let v = guard.as_mut().ok_or("locked")?;
    v.set_duress(pin.as_deref()).map_err(|e| e.code())?;
    v.save(&percorso_archivio(), &json).map_err(|e| e.code())
}

#[tauri::command]
fn vault_info() -> serde_json::Value {
    let p = percorso_archivio();
    let dimensione = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
    serde_json::json!({ "percorso": p.to_string_lossy(), "dimensione": dimensione })
}

/// Copia il file cifrato dove sceglie l'utente (resta cifrato con la stessa password)
#[tauri::command(async)]
fn vault_backup(app: AppHandle, stato: State<Stato>) -> Result<Option<String>, String> {
    sbloccato(&stato)?;
    let Some(dest) = app
        .dialog()
        .file()
        .set_file_name("cmdrack-backup.dat")
        .add_filter("CmdRack", &["dat"])
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let dest = dest.into_path().map_err(|e| e.to_string())?;
    // Si legge e si riscrive: copiare anche i permessi può non riuscire sui file scelti da un Flatpak
    let contenuto = std::fs::read(percorso_archivio()).map_err(|e| e.to_string())?;
    std::fs::write(&dest, contenuto).map_err(|e| e.to_string())?;
    Ok(Some(dest.to_string_lossy().into_owned()))
}

/// Legge un file di testo scelto dall'utente (per caricare una chiave privata)
#[tauri::command(async)]
fn leggi_testo_file(stato: State<Stato>, percorso: String) -> Result<String, String> {
    sbloccato(&stato)?;
    let m = std::fs::metadata(&percorso).map_err(|e| errore("lettura_file", &[&e.to_string()]))?;
    if m.len() > 256 * 1024 {
        return Err(errore("file_troppo_grande", &[]));
    }
    std::fs::read_to_string(&percorso).map_err(|e| errore("lettura_file", &[&e.to_string()]))
}

// ---------------------------------------------------------------- uscita dei processi

/// Prende da `v` tutto il testo UTF-8 completo e lascia in `v` solo un eventuale carattere spezzato
pub fn estrai_utf8(v: &mut Vec<u8>) -> String {
    let mut fuori = String::new();
    loop {
        match std::str::from_utf8(v) {
            Ok(s) => {
                fuori.push_str(s);
                v.clear();
                break;
            }
            Err(e) => {
                let ok = e.valid_up_to();
                fuori.push_str(std::str::from_utf8(&v[..ok]).unwrap_or(""));
                match e.error_len() {
                    Some(l) => {
                        fuori.push('\u{FFFD}');
                        v.drain(..ok + l);
                    }
                    None => {
                        v.drain(..ok);
                        break;
                    }
                }
            }
        }
    }
    fuori
}

/// Legge l'uscita del processo a pezzi (non a righe: le domande come «Conferma? » non vanno a capo)
fn leggi_flusso(
    app: AppHandle,
    id: String,
    flusso: &'static str,
    mut sorgente: impl Read,
    vivi: Arc<AtomicUsize>,
) {
    let mut buf = [0u8; 8192];
    let mut resto: Vec<u8> = Vec::new();
    loop {
        match sorgente.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                resto.extend_from_slice(&buf[..n]);
                let testo = estrai_utf8(&mut resto);
                if !testo.is_empty() {
                    let _ = app.emit("uscita", Uscita { id: id.clone(), flusso, testo });
                }
            }
        }
    }
    if !resto.is_empty() {
        let testo = String::from_utf8_lossy(&resto).into_owned();
        let _ = app.emit("uscita", Uscita { id: id.clone(), flusso, testo });
    }
    vivi.fetch_sub(1, Ordering::SeqCst);
}

fn nome_sicuro(id: &str) -> String {
    id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect()
}

// ---------------------------------------------------------------- comandi locali

/// Con che programma si lancia lo script: nome dell'eseguibile, argomenti prima del file, estensione e tipo
struct Interprete {
    exe: &'static str,
    args: Vec<&'static str>,
    estensione: &'static str,
    powershell: bool,
}

fn scegli_interprete(shell: &str) -> Result<Interprete, String> {
    match shell {
        "powershell" if cfg!(windows) => Ok(Interprete {
            exe: "powershell.exe",
            args: vec!["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File"],
            estensione: "ps1",
            powershell: true,
        }),
        "pwsh" => Ok(Interprete {
            exe: if cfg!(windows) { "pwsh.exe" } else { "pwsh" },
            args: if cfg!(windows) {
                vec!["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]
            } else {
                vec!["-NoLogo", "-NoProfile", "-File"]
            },
            estensione: "ps1",
            powershell: true,
        }),
        "bash" => Ok(Interprete { exe: "bash", args: vec![], estensione: "sh", powershell: false }),
        "zsh" => Ok(Interprete { exe: "zsh", args: vec![], estensione: "sh", powershell: false }),
        "sh" => Ok(Interprete { exe: "sh", args: vec![], estensione: "sh", powershell: false }),
        altro => Err(errore("shell_non_supportata", &[altro])),
    }
}

/// Esegue uno script e manda alla finestra l'uscita man mano (eventi «uscita» e «fine»)
#[tauri::command(async)]
fn esegui(
    app: AppHandle,
    stato: State<Stato>,
    id: String,
    script: String,
    cartella: String,
    shell: String,
) -> Result<(), String> {
    sbloccato(&stato)?;
    let interprete = scegli_interprete(&shell)?;

    let cwd = if cartella.trim().is_empty() { home_utente() } else { PathBuf::from(cartella.trim()) };
    let fuori = flatpak::attivo();
    if fuori {
        flatpak::controlla(&cwd, interprete.exe)?;
    } else if !cwd.is_dir() {
        return Err(errore("cartella_mancante", &[&cwd.display().to_string()]));
    }

    // Lo script va in un file provvisorio (così l'ingresso resta libero per le risposte)
    // che si cancella a fine esecuzione. Sta accanto ai dati del programma, mai nelle cartelle di sistema.
    let dir_tmp = cartella_lavoro();
    std::fs::create_dir_all(&dir_tmp).map_err(|e| errore("cartella_provvisoria", &[&e.to_string()]))?;
    let file = dir_tmp.join(format!("{}.{}", nome_sicuro(&id), interprete.estensione));
    let contenuto: Vec<u8> = if interprete.powershell {
        // UTF-8 con BOM: PowerShell 5.1 legge bene le lettere accentate. Il preambolo sta sulla prima riga,
        // insieme allo script: i numeri di riga negli errori restano giusti. Read-Host con l'uscita rediretta
        // non mostra la domanda: lo sostituiamo con uno che la scrive sull'uscita.
        let preambolo = "try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}; $OutputEncoding = New-Object System.Text.UTF8Encoding($false); $ProgressPreference = 'SilentlyContinue'; function Read-Host { param([Parameter(Position=0)][string]$Prompt, [switch]$AsSecureString, [switch]$MaskInput) if ($Prompt) { [Console]::Out.Write($Prompt + ': ') }; [Console]::Out.Flush(); $riga = [Console]::In.ReadLine(); if ($AsSecureString -and $null -ne $riga) { ConvertTo-SecureString -String $riga -AsPlainText -Force } else { $riga } }; ";
        let mut v: Vec<u8> = vec![0xEF, 0xBB, 0xBF];
        v.extend_from_slice(preambolo.as_bytes());
        v.extend_from_slice(script.as_bytes());
        v
    } else {
        script.replace("\r\n", "\n").into_bytes()
    };
    std::fs::write(&file, contenuto).map_err(|e| errore("script_non_preparato", &[&e.to_string()]))?;

    let file_pid = fuori.then(|| file.with_extension("pid"));
    let mut cmd = if let Some(fp) = &file_pid {
        let _ = std::fs::remove_file(fp);
        flatpak::comando(&cwd, fp, interprete.exe, &interprete.args, &file)
    } else {
        let mut c = Command::new(interprete.exe);
        c.args(&interprete.args).arg(&file).current_dir(&cwd);
        c
    };
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    // Un gruppo di processi a sé: così «Ferma» chiude anche quello che lo script ha avviato
    #[cfg(unix)]
    cmd.process_group(0);

    let mut figlio = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = std::fs::remove_file(&file);
            return Err(if e.kind() == std::io::ErrorKind::NotFound {
                errore("shell_mancante", &[interprete.exe])
            } else {
                errore("avvio_fallito", &[interprete.exe, &e.to_string()])
            });
        }
    };

    let pid = figlio.id();
    let stdin = figlio.stdin.take();
    let out = figlio.stdout.take().ok_or("stdout")?;
    let err = figlio.stderr.take().ok_or("stderr")?;
    stato.attive.lock().unwrap().insert(id.clone(), Esecuzione { pid, stdin, file_pid: file_pid.clone() });

    let vivi = Arc::new(AtomicUsize::new(2));
    {
        let (a, i, v) = (app.clone(), id.clone(), vivi.clone());
        std::thread::spawn(move || leggi_flusso(a, i, "out", out, v));
        let (a, i, v) = (app.clone(), id.clone(), vivi.clone());
        std::thread::spawn(move || leggi_flusso(a, i, "err", err, v));
    }

    let attive = stato.attive.clone();
    std::thread::spawn(move || {
        let inizio = Instant::now();
        let esito = figlio.wait();
        // Un processo lasciato in background può tenere aperti i canali: dopo 2 secondi non si aspetta oltre
        let limite = Instant::now() + Duration::from_secs(2);
        while vivi.load(Ordering::SeqCst) > 0 && Instant::now() < limite {
            std::thread::sleep(Duration::from_millis(20));
        }
        attive.lock().unwrap().remove(&id);
        let _ = std::fs::remove_file(&file);
        if let Some(fp) = &file_pid {
            let _ = std::fs::remove_file(fp);
        }
        let codice = esito.ok().and_then(|s| s.code());
        let _ = app.emit(
            "fine",
            Fine { id, codice, durata_ms: inizio.elapsed().as_millis() as u64 },
        );
    });

    Ok(())
}

/// Manda una riga di risposta al comando (per Read-Host, sudo e simili), locale o su una macchina
#[tauri::command(async)]
fn rispondi(stato: State<Stato>, id: String, testo: String) -> Result<(), String> {
    sbloccato(&stato)?;
    if let Some(tx) = stato.ssh.lock().unwrap().get(&id) {
        return tx
            .send(ssh::Cmd::Dati(format!("{testo}\r").into_bytes()))
            .map_err(|_| errore("collegamento_chiuso", &[]));
    }
    let mut attive = stato.attive.lock().unwrap();
    let e = attive.get_mut(&id).ok_or_else(|| errore("non_in_esecuzione", &[]))?;
    let stdin = e.stdin.as_mut().ok_or_else(|| errore("niente_risposte", &[]))?;
    let fine_riga = if cfg!(windows) { "\r\n" } else { "\n" };
    stdin
        .write_all(format!("{testo}{fine_riga}").as_bytes())
        .and_then(|_| stdin.flush())
        .map_err(|e| errore("risposta_fallita", &[&e.to_string()]))
}

/// Chiude il processo e tutti quelli che ha avviato
fn uccidi(pid: u32) {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null());
        cmd.creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.status();
    }
    #[cfg(unix)]
    {
        // Il processo guida un gruppo tutto suo: un segnale al gruppo intero (numero negativo)
        let _ = Command::new("kill")
            .args(["-KILL", "--", &format!("-{pid}")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// Come `uccidi`, ma nel Flatpak chiude prima il processo vero, che sta fuori dalla sandbox
fn uccidi_esecuzione(pid: u32, file_pid: Option<PathBuf>) {
    if let Some(fp) = file_pid {
        if flatpak::ferma(&fp) {
            return;
        }
    }
    uccidi(pid);
}

/// Ferma un comando locale, o chiude il collegamento a una macchina
#[tauri::command(async)]
fn ferma(stato: State<Stato>, id: String) -> Result<(), String> {
    if let Some(tx) = stato.ssh.lock().unwrap().get(&id) {
        let _ = tx.send(ssh::Cmd::Chiudi);
        return Ok(());
    }
    let trovata = stato.attive.lock().unwrap().get(&id).map(|e| (e.pid, e.file_pid.clone()));
    match trovata {
        Some((pid, file_pid)) => {
            uccidi_esecuzione(pid, file_pid);
            Ok(())
        }
        None => Err(errore("non_in_esecuzione", &[])),
    }
}

// ---------------------------------------------------------------- SSH

/// Apre un collegamento: con `script` esegue il comando sulla macchina, senza apre un terminale
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn ssh_avvia(
    app: AppHandle,
    stato: State<'_, Stato>,
    id: String,
    macchina: ssh::Macchina,
    script: Option<String>,
    cartella: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    sbloccato(&stato)?;
    ssh::avvia(app, stato.ssh.clone(), id, macchina, script, cartella, cols, rows).await
}

/// Sincronizza una cartella locale con una cartella della macchina (solo i file nuovi o cambiati)
#[tauri::command]
async fn ssh_sincronizza(
    app: AppHandle,
    stato: State<'_, Stato>,
    id: String,
    macchina: ssh::Macchina,
    opzioni: sync::Opzioni,
) -> Result<(), String> {
    sbloccato(&stato)?;
    sync::avvia(app, stato.ssh.clone(), id, macchina, opzioni).await
}

/// Tasti premuti nel terminale
#[tauri::command]
fn ssh_scrivi(stato: State<Stato>, id: String, testo: String) -> Result<(), String> {
    sbloccato(&stato)?;
    match stato.ssh.lock().unwrap().get(&id) {
        Some(tx) => tx
            .send(ssh::Cmd::Dati(testo.into_bytes()))
            .map_err(|_| errore("collegamento_chiuso", &[])),
        None => Err(errore("collegamento_chiuso", &[])),
    }
}

/// Un comando rapido scritto nel terminale. Con `sudo` il programma risponde da solo alla richiesta di
/// password di sudo (solo se la macchina lo permette e solo per un minuto).
#[tauri::command]
fn ssh_rapido(stato: State<Stato>, id: String, testo: String, sudo: bool) -> Result<(), String> {
    sbloccato(&stato)?;
    match stato.ssh.lock().unwrap().get(&id) {
        Some(tx) => tx
            .send(ssh::Cmd::Rapido { dati: testo.into_bytes(), sudo })
            .map_err(|_| errore("collegamento_chiuso", &[])),
        None => Err(errore("collegamento_chiuso", &[])),
    }
}

#[tauri::command]
fn ssh_dimensioni(stato: State<Stato>, id: String, cols: u32, rows: u32) {
    if let Some(tx) = stato.ssh.lock().unwrap().get(&id) {
        let _ = tx.send(ssh::Cmd::Dim(cols.max(2), rows.max(2)));
    }
}

fn ferma_tutto(stato: &Stato) {
    for tx in stato.ssh.lock().unwrap().values() {
        let _ = tx.send(ssh::Cmd::Chiudi);
    }
    let attive: Vec<(u32, Option<PathBuf>)> =
        stato.attive.lock().unwrap().values().map(|e| (e.pid, e.file_pid.clone())).collect();
    for (pid, file_pid) in attive {
        uccidi_esecuzione(pid, file_pid);
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Stato::default())
        .setup(|app| {
            // Resti di esecuzioni interrotte (il programma chiuso a forza)
            let _ = std::fs::remove_dir_all(cartella_lavoro());
            // La finestra si crea qui e non nella configurazione per poter scegliere dove il motore web
            // tiene i suoi file (cache, componenti): in modo portatile accanto al programma
            let mut finestra = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                .title("CmdRack")
                .inner_size(1400.0, 860.0)
                .min_inner_size(960.0, 560.0)
                .center()
                .focused(true);
            #[cfg(any(windows, target_os = "linux"))]
            if modo_portatile() {
                finestra = finestra.data_directory(cartella_dati_app().join(if cfg!(windows) { "" } else { "webview" }));
            }
            // Su Linux il motore web non fa leggere e scrivere gli appunti se non glielo si permette
            #[cfg(target_os = "linux")]
            {
                finestra = finestra.enable_clipboard_access();
            }
            finestra::apri(finestra, cartella_dati_app())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            sistema,
            vault_esiste,
            vault_crea,
            vault_apri,
            vault_salva,
            vault_blocca,
            vault_verifica,
            vault_cambia_password,
            vault_imposta_pin,
            vault_info,
            vault_backup,
            leggi_testo_file,
            esegui,
            rispondi,
            ferma,
            ssh_avvia,
            ssh_sincronizza,
            ssh_scrivi,
            ssh_rapido,
            ssh_dimensioni,
            aggiornamento_controlla,
            apri_sito
        ])
        .on_window_event(|finestra, evento| {
            // Chiudendo la finestra si fermano anche i comandi e i collegamenti ancora aperti
            if let WindowEvent::Destroyed = evento {
                let stato = finestra.app_handle().state::<Stato>();
                ferma_tutto(&stato);
            }
        })
        .run(tauri::generate_context!())
        .expect("errore nell'avvio di CmdRack");
}
