// SPDX-License-Identifier: GPL-3.0-or-later
//! «Sincronizza cartella»: manda a una macchina i file nuovi o cambiati di una cartella locale.
//!
//! Tutto passa dal collegamento SSH, senza SFTP e senza programmi sul computer di partenza:
//! 1. si leggono i file locali e se ne calcola l'impronta (SHA-256);
//! 2. sulla macchina si legge l'impronta dei file già presenti (`sha256sum`);
//! 3. si mostra cosa cambia e, secondo il modo scelto, si chiede conferma;
//! 4. i file da inviare viaggiano in un archivio `tar.gz` letto da `tar` sulla macchina;
//! 5. facoltativamente si cancellano i file tolti e si esegue uno script (in bash) sulla macchina.
//!
//! Conta solo il sistema della macchina di arrivo (Linux, con `tar`, `find` e `sha256sum`).

use crate::ssh::{self, Cmd, Gestore, Macchina, Sessioni};
use crate::{errore, estrai_utf8, flatpak, Fine, Uscita};
use flate2::{write::GzEncoder, Compression};
use russh::client::Handle;
use russh::{ChannelMsg, Disconnect};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;
use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc::{channel, unbounded_channel, UnboundedReceiver};

/// Separatore degli argomenti nei messaggi per l'interfaccia (i nomi dei file possono contenere «|»)
const SEP: char = '\u{1f}';
const MAX_RIGHE_ELENCO: usize = 300;

fn modo_conferma() -> String {
    "conferma".into()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Opzioni {
    pub locale: String,
    pub remota: String,
    #[serde(default)]
    pub elimina: bool,
    #[serde(default)]
    pub escludi: Vec<String>,
    /// «anteprima» (solo le differenze), «conferma» (le mostra e chiede) o «subito»
    #[serde(default = "modo_conferma")]
    pub modo: String,
    /// Script (bash) da eseguire sulla macchina dopo l'invio, nella cartella di destinazione
    #[serde(default)]
    pub dopo: String,
    /// Esegue lo script anche quando non c'è niente da inviare o da cancellare
    #[serde(default)]
    pub dopo_sempre: bool,
}

/// Un messaggio per l'interfaccia, che lo traduce: «codice» e argomenti
fn msg(app: &AppHandle, id: &str, codice: &str, argomenti: &[&str]) {
    let mut testo = codice.to_string();
    for a in argomenti {
        testo.push(SEP);
        testo.push_str(a);
    }
    let _ = app.emit("uscita", Uscita { id: id.to_string(), flusso: "sys", testo });
}

fn dimensione(byte: u64) -> String {
    let b = byte as f64;
    if b >= 1048576.0 {
        format!("{:.1} MB", b / 1048576.0)
    } else if b >= 1024.0 {
        format!("{:.0} KB", b / 1024.0)
    } else {
        format!("{byte} B")
    }
}

/// Un percorso della macchina, pronto per la shell (con «~/» che si espande)
fn percorso_remoto(c: &str) -> String {
    let c = c.trim();
    if c == "~" {
        "~".into()
    } else if let Some(resto) = c.strip_prefix("~/") {
        format!("~/'{}'", resto.replace('\'', "'\\''"))
    } else {
        format!("'{}'", c.replace('\'', "'\\''"))
    }
}

// ---------------------------------------------------------------- file locali

struct Locale {
    rel: String,
    path: PathBuf,
    size: u64,
    hash: String,
    mtime: u64,
}

/// Confronto con «*» e «?» (niente altro)
fn glob(modello: &str, testo: &str) -> bool {
    fn rec(p: &[char], s: &[char]) -> bool {
        match p.first() {
            None => s.is_empty(),
            Some('*') => (0..=s.len()).any(|i| rec(&p[1..], &s[i..])),
            Some('?') => !s.is_empty() && rec(&p[1..], &s[1..]),
            Some(c) => s.first() == Some(c) && rec(&p[1..], &s[1..]),
        }
    }
    let p: Vec<char> = modello.chars().collect();
    let s: Vec<char> = testo.chars().collect();
    rec(&p, &s)
}

/// Un percorso è escluso se corrisponde a uno dei modelli: senza «/» vale per il nome di qualunque file o cartella
/// (`*.log`, `.git`), con «/» vale per il percorso intero o per quello che sta sotto (`cache/tmp`).
fn escluso(rel: &str, modelli: &[String]) -> bool {
    for m in modelli {
        let m = m.trim();
        if m.is_empty() || m.starts_with('#') {
            continue;
        }
        let m = m.trim_end_matches('/');
        if m.contains('/') {
            if glob(m, rel) || rel.starts_with(&format!("{m}/")) {
                return true;
            }
        } else if rel.split('/').any(|parte| glob(m, parte)) {
            return true;
        }
    }
    false
}

fn visita(cartella: &Path, base: &Path, escludi: &[String], fuori: &mut Vec<Locale>) -> std::io::Result<()> {
    for voce in std::fs::read_dir(cartella)? {
        let voce = voce?;
        let tipo = voce.file_type()?;
        let path = voce.path();
        let rel = path
            .strip_prefix(base)
            .map(|r| r.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/"))
            .unwrap_or_default();
        if rel.is_empty() || escluso(&rel, escludi) || tipo.is_symlink() {
            continue;
        }
        if tipo.is_dir() {
            visita(&path, base, escludi, fuori)?;
        } else if tipo.is_file() {
            let meta = voce.metadata()?;
            let mut f = std::fs::File::open(&path)?;
            let mut sha = Sha256::new();
            let mut buf = [0u8; 65536];
            loop {
                let n = f.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                sha.update(&buf[..n]);
            }
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            fuori.push(Locale { rel, path, size: meta.len(), hash: format!("{:x}", sha.finalize()), mtime });
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- sulla macchina

/// «impronta  ./percorso» per riga (l'output di `sha256sum`); i nomi con caratteri speciali (riga che comincia con «\»)
/// si saltano: non si inviano e non si cancellano
fn leggi_impronte(testo: &str) -> HashMap<String, String> {
    let mut mappa = HashMap::new();
    for riga in testo.lines() {
        if riga.len() < 67 || riga.starts_with('\\') || !riga.is_char_boundary(64) {
            continue;
        }
        let (hash, resto) = riga.split_at(64);
        let percorso = resto.trim_start_matches([' ', '*']);
        let percorso = percorso.strip_prefix("./").unwrap_or(percorso);
        mappa.insert(percorso.to_string(), hash.to_string());
    }
    mappa
}

/// Esegue un comando sulla macchina (senza terminale). Con `uscita` l'output va alla finestra man mano,
/// altrimenti lo si raccoglie. Restituisce l'output e il codice di uscita.
async fn esegui_remoto(
    h: &Handle<Gestore>,
    comando: String,
    uscita: Option<(&AppHandle, &str)>,
) -> Result<(Vec<u8>, i32), String> {
    let mut canale = h.channel_open_session().await.map_err(|e| errore("ssh_canale", &[&e.to_string()]))?;
    canale.exec(true, comando).await.map_err(|e| errore("ssh_avvio", &[&e.to_string()]))?;
    let (mut raccolto, mut resto_out, mut resto_err) = (Vec::new(), Vec::new(), Vec::new());
    let mut codice = 0i32;
    while let Some(m) = canale.wait().await {
        match m {
            ChannelMsg::Data { data } => match uscita {
                Some((app, id)) => {
                    resto_out.extend_from_slice(&data);
                    let testo = estrai_utf8(&mut resto_out);
                    if !testo.is_empty() {
                        let _ = app.emit("uscita", Uscita { id: id.to_string(), flusso: "out", testo });
                    }
                }
                None => raccolto.extend_from_slice(&data),
            },
            ChannelMsg::ExtendedData { data, .. } => {
                if let Some((app, id)) = uscita {
                    resto_err.extend_from_slice(&data);
                    let testo = estrai_utf8(&mut resto_err);
                    if !testo.is_empty() {
                        let _ = app.emit("uscita", Uscita { id: id.to_string(), flusso: "err", testo });
                    }
                }
            }
            ChannelMsg::ExitStatus { exit_status } => codice = exit_status as i32,
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    Ok((raccolto, codice))
}

/// Scrive a pezzi su un canale: serve a costruire l'archivio mentre parte
struct Scrittore {
    tx: tokio::sync::mpsc::Sender<Vec<u8>>,
    buf: Vec<u8>,
}

impl Write for Scrittore {
    fn write(&mut self, dati: &[u8]) -> std::io::Result<usize> {
        self.buf.extend_from_slice(dati);
        if self.buf.len() >= 65536 {
            let pieno = std::mem::take(&mut self.buf);
            self.tx
                .blocking_send(pieno)
                .map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "collegamento chiuso"))?;
        }
        Ok(dati.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Scrittore {
    fn finisci(mut self) -> std::io::Result<()> {
        if !self.buf.is_empty() {
            let resto = std::mem::take(&mut self.buf);
            self.tx
                .blocking_send(resto)
                .map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "collegamento chiuso"))?;
        }
        Ok(())
    }
}

/// Manda i file come archivio `tar.gz` a un `tar` che gira sulla macchina
async fn invia(h: &Handle<Gestore>, remota: &str, file: Vec<(PathBuf, String, u64)>) -> Result<(), String> {
    let mut canale = h.channel_open_session().await.map_err(|e| errore("ssh_canale", &[&e.to_string()]))?;
    let d = percorso_remoto(remota);
    canale
        .exec(true, format!("mkdir -p -- {d} && tar xzf - --no-same-owner -C {d}"))
        .await
        .map_err(|e| errore("ssh_avvio", &[&e.to_string()]))?;

    let (tx, mut rx) = channel::<Vec<u8>>(8);
    let lavoro = tokio::task::spawn_blocking(move || -> Result<(), String> {
        let gz = GzEncoder::new(Scrittore { tx, buf: Vec::with_capacity(70000) }, Compression::new(6));
        let mut tar = tar::Builder::new(gz);
        for (path, rel, mtime) in file {
            let lettura = |e: std::io::Error| errore("sync_lettura", &[&rel, &e.to_string()]);
            let mut f = std::fs::File::open(&path).map_err(lettura)?;
            let dimensione = f.metadata().map_err(lettura)?.len();
            let mut intestazione = tar::Header::new_gnu();
            intestazione.set_size(dimensione);
            intestazione.set_mode(if rel.ends_with(".sh") { 0o755 } else { 0o644 });
            intestazione.set_mtime(mtime);
            intestazione.set_entry_type(tar::EntryType::Regular);
            tar.append_data(&mut intestazione, &rel, &mut f).map_err(lettura)?;
        }
        let gz = tar.into_inner().map_err(|e| errore("sync_invio", &[&e.to_string()]))?;
        let scrittore = gz.finish().map_err(|e| errore("sync_invio", &[&e.to_string()]))?;
        scrittore.finisci().map_err(|e| errore("sync_invio", &[&e.to_string()]))
    });

    let mut errore_invio: Option<String> = None;
    while let Some(pezzo) = rx.recv().await {
        if let Err(e) = canale.data_bytes(pezzo).await {
            errore_invio = Some(errore("sync_invio", &[&e.to_string()]));
            break;
        }
    }
    drop(rx);
    let costruzione = lavoro.await.map_err(|e| e.to_string())?;
    if errore_invio.is_none() {
        let _ = canale.eof().await;
    }

    let (mut codice, mut stderr) = (None, Vec::new());
    while let Some(m) = canale.wait().await {
        match m {
            ChannelMsg::ExitStatus { exit_status } => codice = Some(exit_status),
            ChannelMsg::ExtendedData { data, .. } => stderr.extend_from_slice(&data),
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    if let Some(c) = codice {
        if c != 0 {
            return Err(errore("sync_tar", &[&c.to_string(), String::from_utf8_lossy(&stderr).trim()]));
        }
    }
    if let Some(e) = errore_invio {
        return Err(e);
    }
    costruzione
}

// ---------------------------------------------------------------- il lavoro

async fn lavora(
    app: &AppHandle,
    id: &str,
    h: &Handle<Gestore>,
    opz: &Opzioni,
    risposte: &mut UnboundedReceiver<String>,
) -> Result<(), String> {
    let locale = PathBuf::from(opz.locale.trim());
    let mut escludi = opz.escludi.clone();
    if flatpak::attivo() {
        let nascoste = flatpak::controlla_sincronizzazione(&locale, &crate::home_utente())?;
        if !nascoste.is_empty() {
            msg(app, id, "sync_nascoste", &[&nascoste.join(", ")]);
        }
        escludi.extend(nascoste);
    }
    if !locale.is_dir() {
        return Err(errore("sync_locale_mancante", &[&opz.locale]));
    }
    let remota = opz.remota.trim().to_string();
    if remota.is_empty() || remota == "/" {
        return Err(errore("sync_remota_non_valida", &[]));
    }

    // 1. file locali
    msg(app, id, "sync_scan", &[&opz.locale]);
    let (modelli, base) = (escludi.clone(), locale.clone());
    let locali: Vec<Locale> = tokio::task::spawn_blocking(move || {
        let mut v = Vec::new();
        visita(&base, &base, &modelli, &mut v).map(|_| v)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| errore("sync_lettura_cartella", &[&e.to_string()]))?;
    let totale: u64 = locali.iter().map(|f| f.size).sum();
    msg(app, id, "sync_locali", &[&locali.len().to_string(), &dimensione(totale)]);

    // 2. file sulla macchina
    let script = format!("cd -- {} 2>/dev/null || exit 0\nfind . -type f -print0 | xargs -0 -r sha256sum\n", percorso_remoto(&remota));
    let (uscita, codice) = esegui_remoto(h, ssh::comando_remoto(&script, ""), None).await?;
    if codice != 0 {
        return Err(errore("sync_impronte", &[&codice.to_string()]));
    }
    let remoti = leggi_impronte(&String::from_utf8_lossy(&uscita));

    // 3. differenze
    let (mut nuovi, mut cambiati, mut uguali) = (Vec::new(), Vec::new(), 0usize);
    for f in &locali {
        match remoti.get(&f.rel) {
            None => nuovi.push(f),
            Some(hash) if *hash == f.hash => uguali += 1,
            Some(_) => cambiati.push(f),
        }
    }
    let nomi_locali: HashSet<&str> = locali.iter().map(|f| f.rel.as_str()).collect();
    let mut da_cancellare: Vec<&String> = if opz.elimina {
        remoti.keys().filter(|r| !nomi_locali.contains(r.as_str()) && !escluso(r, &escludi)).collect()
    } else {
        Vec::new()
    };
    da_cancellare.sort();
    let da_inviare = nuovi.len() + cambiati.len();
    let byte_da_inviare: u64 = nuovi.iter().chain(cambiati.iter()).map(|f| f.size).sum();

    let mut righe = 0usize;
    let mut elenca = |segno: &str, nome: &str, dettaglio: &str| {
        righe += 1;
        if righe <= MAX_RIGHE_ELENCO {
            msg(app, id, "sync_riga", &[segno, nome, dettaglio]);
        } else if righe == MAX_RIGHE_ELENCO + 1 {
            msg(app, id, "sync_altri", &[]);
        }
    };
    for f in &nuovi {
        elenca("+", &f.rel, &dimensione(f.size));
    }
    for f in &cambiati {
        elenca("~", &f.rel, &dimensione(f.size));
    }
    for r in &da_cancellare {
        elenca("-", r, "");
    }
    msg(
        app,
        id,
        "sync_riepilogo",
        &[
            &da_inviare.to_string(),
            &dimensione(byte_da_inviare),
            &da_cancellare.len().to_string(),
            &uguali.to_string(),
        ],
    );

    if da_inviare == 0 && da_cancellare.is_empty() {
        // Niente da inviare: lo script finale si esegue lo stesso solo se l'utente l'ha voluto
        // (utile quando lo script è ripetibile, per esempio uno scambio rimasto a metà)
        if opz.dopo_sempre && !opz.dopo.trim().is_empty() && opz.modo != "anteprima" {
            msg(app, id, "sync_niente_script", &[]);
        } else {
            msg(app, id, "sync_niente", &[]);
            return Ok(());
        }
    }
    if opz.modo == "anteprima" {
        msg(app, id, "sync_anteprima", &[]);
        return Ok(());
    }
    if opz.modo == "conferma" {
        msg(app, id, "sync_chiedi", &[]);
        if !conferma(&risposte.recv().await.unwrap_or_default()) {
            msg(app, id, "sync_annullato", &[]);
            return Ok(());
        }
    }

    // 4. invio
    if da_inviare > 0 {
        msg(app, id, "sync_invio", &[&da_inviare.to_string()]);
        let file: Vec<(PathBuf, String, u64)> =
            nuovi.iter().chain(cambiati.iter()).map(|f| (f.path.clone(), f.rel.clone(), f.mtime)).collect();
        invia(h, &remota, file).await?;
        msg(app, id, "sync_inviati", &[&da_inviare.to_string()]);
    }

    // 5. file tolti
    if !da_cancellare.is_empty() {
        let mut s = format!("cd -- {} || exit 1\nwhile IFS= read -r f; do rm -f -- \"$f\"; done <<'__ELENCO__'\n", percorso_remoto(&remota));
        for r in &da_cancellare {
            s.push_str(r);
            s.push('\n');
        }
        s.push_str("__ELENCO__\nfind . -mindepth 1 -type d -empty -delete\n");
        let (_, codice) = esegui_remoto(h, ssh::comando_remoto(&s, ""), None).await?;
        if codice != 0 {
            return Err(errore("sync_cancella", &[&codice.to_string()]));
        }
        msg(app, id, "sync_cancellati", &[&da_cancellare.len().to_string()]);
    }

    // 6. script sulla macchina
    if !opz.dopo.trim().is_empty() {
        msg(app, id, "sync_dopo", &[]);
        let (_, codice) = esegui_remoto(h, ssh::comando_remoto(&opz.dopo, &remota), Some((app, id))).await?;
        if codice != 0 {
            return Err(errore("sync_dopo_fallito", &[&codice.to_string()]));
        }
    }
    msg(app, id, "sync_finito", &[]);
    Ok(())
}

/// Avvia la sincronizzazione. Gli errori del collegamento (impronta, accesso) tornano subito;
/// il resto passa per gli eventi «uscita» e «fine».
pub async fn avvia(app: AppHandle, sessioni: Sessioni, id: String, m: Macchina, opz: Opzioni) -> Result<(), String> {
    let h = ssh::connetti(&m).await?;
    let (tx, mut rx) = unbounded_channel::<Cmd>();
    sessioni.lock().unwrap().insert(id.clone(), tx);

    tauri::async_runtime::spawn(async move {
        let inizio = Instant::now();
        let (rtx, mut rrx) = unbounded_channel::<String>();
        let (a, i) = (app.clone(), id.clone());
        let mut lavoro = tauri::async_runtime::spawn(async move {
            let r = lavora(&a, &i, &h, &opz, &mut rrx).await;
            let _ = h.disconnect(Disconnect::ByApplication, "", "it").await;
            r
        });

        let mut riga = String::new();
        let esito: Option<Result<(), String>> = loop {
            tokio::select! {
                r = &mut lavoro => break Some(r.unwrap_or_else(|e| Err(e.to_string()))),
                cmd = rx.recv() => match cmd {
                    // Le risposte (come «s» alla domanda) arrivano a righe
                    Some(Cmd::Dati(b)) | Some(Cmd::Rapido { dati: b, .. }) => {
                        riga.push_str(&String::from_utf8_lossy(&b));
                        while let Some(p) = riga.find(['\r', '\n']) {
                            let r: String = riga.drain(..=p).collect();
                            let r = r.trim().to_string();
                            if !r.is_empty() {
                                let _ = rtx.send(r);
                            }
                        }
                    }
                    Some(Cmd::Chiudi) | None => { lavoro.abort(); break None; }
                    _ => {}
                }
            }
        };

        let codice = match esito {
            Some(Ok(())) => 0,
            Some(Err(e)) => {
                msg(&app, &id, "sync_errore", &[&e]);
                1
            }
            None => {
                msg(&app, &id, "sync_interrotto", &[]);
                1
            }
        };
        sessioni.lock().unwrap().remove(&id);
        let _ = app.emit("fine", Fine { id, codice: Some(codice), durata_ms: inizio.elapsed().as_millis() as u64 });
    });
    Ok(())
}

/// «Sì» in una delle lingue del programma (`sys.sync_chiedi` dice quale lettera scrivere). Tutto il resto è no
fn conferma(risposta: &str) -> bool {
    ["s", "si", "sì", "sí", "y", "yes", "o", "oui", "j", "ja"].contains(&risposta.trim().to_lowercase().as_str())
}

#[cfg(test)]
mod tests {
    use super::{conferma, escluso};

    /// I percorsi aggiunti dal Flatpak valgono per quella cartella e basta
    #[test]
    fn esclusione_delle_cartelle_nascoste() {
        let m = [".var/app".to_string(), ".local/share/flatpak".to_string()];
        for si in [".var/app", ".var/app/org.altro/data/x", ".local/share/flatpak/repo/config"] {
            assert!(escluso(si, &m), "{si}");
        }
        for no in ["app/x", "sito/app/index.php", ".var/altro", ".local/share/flatpak-mio/x", "b/.var/app/x"] {
            assert!(!escluso(no, &m), "{no}");
        }
    }

    #[test]
    fn risposte_alla_conferma() {
        for si in ["s", " S\r\n", "Sì", "y", "yes", "o", "OUI", "j", "Ja"] {
            assert!(conferma(si), "{si}");
        }
        for no in ["", " ", "n", "no", "non", "nein", "nee", "sss", "0"] {
            assert!(!conferma(no), "{no}");
        }
    }
}
