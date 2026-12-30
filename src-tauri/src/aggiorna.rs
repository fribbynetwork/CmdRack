// SPDX-License-Identifier: GPL-3.0-or-later
//! Controllo degli aggiornamenti (lo stesso file in CmdRack e in Simple Robocopy).
//!
//! Chiede a daticloud.it il numero dell'ultima versione: un file di testo fisso,
//! `https://www.daticloud.it/checklast/<nome>`, che contiene solo il numero (per esempio `0.2.0`).
//! Non manda dati: solo la richiesta, con nome e versione del programma nello User-Agent.
//! La pagina da cui scaricare è scritta qui e non viene mai presa dalla risposta: chi riuscisse a
//! cambiare il file sul server potrebbe al massimo far comparire l'avviso, non mandare altrove.

use std::process::Command;
use std::time::Duration;

/// Il programma che chiede.
pub struct Programma {
    /// Nome del file su daticloud.it e indirizzo della sua pagina: `cmdrack`, `simple-robocopy`.
    pub nome: &'static str,
    /// Nome nello User-Agent: `CmdRack`, `SimpleRobocopy`.
    pub agente: &'static str,
    /// Variabile d'ambiente che, se c'è, sostituisce l'indirizzo del controllo (per le prove).
    pub variabile: &'static str,
    /// Repository su GitHub: `fribbynetwork/CmdRack`.
    pub repo: &'static str,
}

/// Indirizzo del file con la versione.
fn indirizzo(p: &Programma) -> String {
    std::env::var(p.variabile)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| format!("https://www.daticloud.it/checklast/{}", p.nome))
}

/// La pagina del programma su daticloud.it, nella lingua dell'interfaccia (inglese se il sito non ce l'ha).
pub fn pagina(p: &Programma, lingua: &str) -> String {
    let sito = match lingua {
        "it" => "www",
        "es" | "fr" | "de" | "nl" => lingua,
        _ => "en",
    };
    format!("https://{sito}.daticloud.it/{}/", p.nome)
}

/// Gli indirizzi che l'interfaccia può aprire, per nome: la finestra non ne passa mai uno suo.
/// `pagina` (download su daticloud.it), `licenza`, `codice` (GitHub), `network` (fribbynetwork.net).
pub fn sito(p: &Programma, chiave: &str, lingua: &str) -> Option<String> {
    match chiave {
        "pagina" => Some(pagina(p, lingua)),
        "licenza" => Some(format!("https://github.com/{}/blob/main/LICENSE", p.repo)),
        "codice" => Some(format!("https://github.com/{}", p.repo)),
        "network" => Some("https://www.fribbynetwork.net/".into()),
        _ => None,
    }
}

/// I numeri di una versione («0.2.0», anche con una «v» davanti): da 1 a 4 numeri separati da punti.
fn numeri(versione: &str) -> Option<Vec<u32>> {
    let v = versione.trim().trim_start_matches(['v', 'V']);
    let parti: Vec<&str> = v.split('.').collect();
    if parti.is_empty() || parti.len() > 4 {
        return None;
    }
    parti
        .iter()
        .map(|n| {
            if n.is_empty() || n.len() > 5 || !n.bytes().all(|b| b.is_ascii_digit()) {
                None
            } else {
                n.parse().ok()
            }
        })
        .collect()
}

/// Vero se `ultima` è più alta di `attuale` (0.10.0 > 0.9.0; 0.2 = 0.2.0).
pub fn piu_nuova(ultima: &str, attuale: &str) -> bool {
    let (Some(mut a), Some(mut b)) = (numeri(ultima), numeri(attuale)) else {
        return false;
    };
    let n = a.len().max(b.len());
    a.resize(n, 0);
    b.resize(n, 0);
    a > b
}

/// Il numero dell'ultima versione. Errori: `agg|rete|<dettaglio>`, `agg|http|<codice>`, `agg|formato`.
pub fn ultima_versione(p: &Programma, attuale: &str) -> Result<String, String> {
    // TLS con ring; se è già impostato (seconda chiamata) va bene così. Rustls lo segna come superato
    // perché ring non ha gli algoritmi post-quantistici: per leggere un numero pubblico non servono.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let agente: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(15)))
        .user_agent(format!("{}/{}", p.agente, attuale))
        .build()
        .into();
    let mut risposta = agente.get(&indirizzo(p)).call().map_err(|e| match e {
        ureq::Error::StatusCode(codice) => format!("agg|http|{codice}"),
        altro => format!("agg|rete|{altro}"),
    })?;
    let testo = risposta
        .body_mut()
        .with_config()
        .limit(256)
        .read_to_string()
        .map_err(|_| "agg|formato".to_string())?;
    let v = testo.trim().trim_start_matches(['v', 'V']);
    if numeri(v).is_some() {
        Ok(v.to_string())
    } else {
        Err("agg|formato".into())
    }
}

/// Apre la pagina nel browser predefinito.
pub fn apri_pagina(indirizzo: &str) -> Result<(), String> {
    #[cfg(windows)]
    let mut comando = Command::new("explorer");
    #[cfg(target_os = "macos")]
    let mut comando = Command::new("open");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut comando = Command::new("xdg-open");
    comando.arg(indirizzo).spawn().map(|_| ()).map_err(|e| format!("avvio|{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confronto_delle_versioni() {
        assert!(piu_nuova("0.2.0", "0.1.0"));
        assert!(piu_nuova("0.10.0", "0.9.9"));
        assert!(piu_nuova("1.0", "0.99.99"));
        assert!(piu_nuova("v0.1.1", "0.1.0"));
        assert!(!piu_nuova("0.1.0", "0.1.0"));
        assert!(!piu_nuova("0.1", "0.1.0"));
        assert!(!piu_nuova("0.0.9", "0.1.0"));
        assert!(!piu_nuova("0.3 beta", "0.1.0"));
        assert!(!piu_nuova("", "0.1.0"));
        assert!(!piu_nuova("<html>", "0.1.0"));
        assert!(!piu_nuova("1.2.3.4.5", "0.1.0"));
    }

    #[test]
    fn pagine() {
        let p = Programma { nome: "cmdrack", agente: "CmdRack", variabile: "X", repo: "fribbynetwork/CmdRack" };
        assert_eq!(pagina(&p, "it"), "https://www.daticloud.it/cmdrack/");
        assert_eq!(pagina(&p, "en"), "https://en.daticloud.it/cmdrack/");
        assert_eq!(pagina(&p, "de"), "https://de.daticloud.it/cmdrack/");
        assert_eq!(pagina(&p, "altro.example/"), "https://en.daticloud.it/cmdrack/");
        assert_eq!(sito(&p, "licenza", "it").unwrap(), "https://github.com/fribbynetwork/CmdRack/blob/main/LICENSE");
        assert_eq!(sito(&p, "network", "en").unwrap(), "https://www.fribbynetwork.net/");
        assert!(sito(&p, "https://altro.example", "it").is_none());
    }
}
