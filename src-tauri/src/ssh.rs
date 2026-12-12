// SPDX-License-Identifier: GPL-3.0-or-later
//! Collegamenti SSH: terminale interattivo e comandi salvati eseguiti su una macchina.
//!
//! Tutto passa da un canale con terminale (PTY): così `sudo`, `apt` e simili si comportano come in una
//! finestra SSH normale. L'uscita arriva alla finestra con gli stessi eventi dei comandi locali
//! («uscita» e «fine»).

use crate::{errore, estrai_utf8, Fine, Uscita};
use russh::client::{self, AuthResult, Handler};
use russh::keys::{decode_secret_key, HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, Disconnect};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

/// Cosa si può chiedere a una sessione già aperta
pub enum Cmd {
    Dati(Vec<u8>),
    /// Un comando rapido; con `sudo` si risponde da solo alla password di sudo (se la macchina lo permette)
    Rapido { dati: Vec<u8>, sudo: bool },
    Dim(u32, u32),
    Chiudi,
}

pub type Sessioni = Arc<Mutex<HashMap<String, UnboundedSender<Cmd>>>>;

fn porta_predefinita() -> u16 {
    22
}

/// I dati di una macchina, come li manda l'interfaccia (dall'archivio cifrato)
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Macchina {
    pub host: String,
    #[serde(default = "porta_predefinita")]
    pub porta: u16,
    pub utente: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub chiave: Option<String>,
    #[serde(default)]
    pub passphrase: Option<String>,
    #[serde(default)]
    pub impronta: Option<String>,
    #[serde(default)]
    pub sudo_automatico: bool,
}

/// Controlla l'impronta della macchina: accetta solo quella già salvata
pub(crate) struct Gestore {
    atteso: Option<String>,
    /// (impronta vista, accettata)
    visto: Arc<Mutex<Option<(String, bool)>>>,
}

impl Handler for Gestore {
    type Error = russh::Error;

    async fn check_server_key(&mut self, chiave: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let impronta = match chiave {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.fingerprint(HashAlg::Sha256).to_string(),
            PublicKeyOrCertificate::Certificate(c) => c.public_key().fingerprint(HashAlg::Sha256).to_string(),
        };
        let ok = self.atteso.as_deref() == Some(impronta.as_str());
        *self.visto.lock().unwrap() = Some((impronta, ok));
        Ok(ok)
    }
}

/// Costruisce il comando da mandare alla macchina: lo script viaggia in base64 dentro `bash -lc`,
/// così non servono virgolette e l'ingresso del terminale resta libero per le risposte.
pub(crate) fn comando_remoto(script: &str, cartella: &str) -> String {
    use base64::Engine;
    let mut s = String::new();
    let c = cartella.trim();
    if !c.is_empty() {
        let quotata = if let Some(resto) = c.strip_prefix("~/") {
            format!("~/'{}'", resto.replace('\'', "'\\''"))
        } else {
            format!("'{}'", c.replace('\'', "'\\''"))
        };
        s.push_str(&format!("cd -- {quotata} || exit 1\n"));
    }
    s.push_str(&script.replace("\r\n", "\n"));
    let b64 = base64::engine::general_purpose::STANDARD.encode(s);
    format!("bash -lc \"$(printf %s '{b64}' | base64 -d)\"")
}

fn emetti(app: &AppHandle, id: &str, resto: &mut Vec<u8>, nuovi: &[u8]) -> String {
    resto.extend_from_slice(nuovi);
    let testo = estrai_utf8(resto);
    if !testo.is_empty() {
        let _ = app.emit("uscita", Uscita { id: id.to_string(), flusso: "out", testo: testo.clone() });
    }
    testo
}

/// Apre il collegamento e fa l'accesso (chiave e poi password). Gli errori di impronta sono
/// «NUOVA_IMPRONTA:<impronta>» (mai vista) e «IMPRONTA_CAMBIATA:<impronta>».
pub(crate) async fn connetti(m: &Macchina) -> Result<client::Handle<Gestore>, String> {
    let atteso = m.impronta.clone().filter(|s| !s.is_empty());
    let visto = Arc::new(Mutex::new(None));
    let gestore = Gestore { atteso: atteso.clone(), visto: visto.clone() };
    let config = Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 4,
        ..Default::default()
    });

    let esito = tokio::time::timeout(
        Duration::from_secs(15),
        client::connect(config, (m.host.as_str(), m.porta), gestore),
    )
    .await;
    let mut h = match esito {
        Err(_) => return Err(errore("ssh_timeout", &[&m.host, &m.porta.to_string()])),
        Ok(Err(e)) => {
            let visto = visto.lock().unwrap().clone();
            if let Some((impronta, false)) = visto {
                return Err(if atteso.is_none() {
                    format!("NUOVA_IMPRONTA:{impronta}")
                } else {
                    format!("IMPRONTA_CAMBIATA:{impronta}")
                });
            }
            return Err(errore("ssh_connessione", &[&m.host, &m.porta.to_string(), &e.to_string()]));
        }
        Ok(Ok(h)) => h,
    };

    // Accesso: prima la chiave (se c'è), poi la password
    let mut entrato = false;
    if let Some(pem) = m.chiave.as_deref().filter(|s| !s.trim().is_empty()) {
        let passphrase = m.passphrase.as_deref().filter(|s| !s.is_empty());
        let chiave = decode_secret_key(pem, passphrase)
            .map_err(|e| errore("ssh_chiave_non_valida", &[&e.to_string()]))?;
        let hash = h.best_supported_rsa_hash().await.map_err(|e| e.to_string())?.flatten();
        let r = h
            .authenticate_publickey(m.utente.as_str(), PrivateKeyWithHashAlg::new(Arc::new(chiave), hash))
            .await
            .map_err(|e| e.to_string())?;
        entrato = matches!(r, AuthResult::Success);
    }
    if !entrato {
        if let Some(pw) = m.password.as_deref().filter(|s| !s.is_empty()) {
            let r = h
                .authenticate_password(m.utente.as_str(), pw)
                .await
                .map_err(|e| e.to_string())?;
            entrato = matches!(r, AuthResult::Success);
        }
    }
    if !entrato {
        let _ = h.disconnect(Disconnect::ByApplication, "", "it").await;
        return Err(errore("ssh_accesso_rifiutato", &[&m.utente, &m.host]));
    }
    Ok(h)
}

/// Apre il collegamento. Con `script` esegue quel comando e termina; senza apre una shell interattiva.
pub async fn avvia(
    app: AppHandle,
    sessioni: Sessioni,
    id: String,
    m: Macchina,
    script: Option<String>,
    cartella: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let h = connetti(&m).await?;

    let mut canale = h.channel_open_session().await.map_err(|e| errore("ssh_canale", &[&e.to_string()]))?;
    canale
        .request_pty(false, "xterm-256color", cols.max(20), rows.max(5), 0, 0, &[])
        .await
        .map_err(|e| errore("ssh_pty", &[&e.to_string()]))?;
    match &script {
        None => canale.request_shell(true).await,
        Some(s) => canale.exec(true, comando_remoto(s, &cartella)).await,
    }
    .map_err(|e| errore("ssh_avvio", &[&e.to_string()]))?;

    let (tx, mut rx) = unbounded_channel::<Cmd>();
    sessioni.lock().unwrap().insert(id.clone(), tx);

    // Con «sudo automatico» acceso per la macchina: nei comandi salvati sempre, nel terminale solo per un
    // minuto dopo un comando rapido che lo chiede
    let permesso_sudo = m.sudo_automatico;
    let automatico = script.is_some() && permesso_sudo;
    let password = m.password.clone().unwrap_or_default();
    tauri::async_runtime::spawn(async move {
        let inizio = Instant::now();
        let mut resto: Vec<u8> = Vec::new();
        let mut coda = String::new();
        let mut tentativi_sudo = 0;
        let mut sudo_fino: Option<Instant> = None;
        let mut codice: Option<i32> = None;

        loop {
            tokio::select! {
                msg = canale.wait() => match msg {
                    Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                        let testo = emetti(&app, &id, &mut resto, &data);
                        let finestra_aperta = sudo_fino.map(|t| Instant::now() < t).unwrap_or(false);
                        if (automatico || finestra_aperta) && !password.is_empty() {
                            coda.push_str(&testo);
                            if coda.len() > 400 {
                                let taglio = coda.char_indices().rev().nth(300).map(|(i, _)| i).unwrap_or(0);
                                coda = coda[taglio..].to_string();
                            }
                            // «[sudo] password per utente: » (o la versione nella lingua della macchina)
                            if coda.contains("[sudo]") && coda.trim_end().ends_with(':') && tentativi_sudo < 3 {
                                tentativi_sudo += 1;
                                coda.clear();
                                let _ = canale.data_bytes(format!("{password}\r").into_bytes()).await;
                            }
                        }
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => codice = Some(exit_status as i32),
                    Some(ChannelMsg::Failure) => {
                        let _ = app.emit("uscita", Uscita {
                            id: id.clone(), flusso: "err",
                            testo: "\r\nLa macchina ha rifiutato di avviare il comando.\r\n".into(),
                        });
                        break;
                    }
                    Some(ChannelMsg::Close) | None => break,
                    _ => {}
                },
                cmd = rx.recv() => match cmd {
                    Some(Cmd::Dati(b)) => { let _ = canale.data_bytes(b).await; }
                    Some(Cmd::Rapido { dati, sudo }) => {
                        if sudo && permesso_sudo {
                            sudo_fino = Some(Instant::now() + Duration::from_secs(60));
                            tentativi_sudo = 0;
                            coda.clear();
                        }
                        let _ = canale.data_bytes(dati).await;
                    }
                    Some(Cmd::Dim(c, r)) => { let _ = canale.window_change(c, r, 0, 0).await; }
                    Some(Cmd::Chiudi) | None => { let _ = canale.close().await; break; }
                },
            }
        }

        if !resto.is_empty() {
            let testo = String::from_utf8_lossy(&resto).into_owned();
            let _ = app.emit("uscita", Uscita { id: id.clone(), flusso: "out", testo });
        }
        sessioni.lock().unwrap().remove(&id);
        let _ = h.disconnect(Disconnect::ByApplication, "", "it").await;
        let _ = app.emit(
            "fine",
            Fine { id, codice, durata_ms: inizio.elapsed().as_millis() as u64 },
        );
    });

    Ok(())
}
