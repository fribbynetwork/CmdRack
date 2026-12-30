// SPDX-License-Identifier: GPL-3.0-or-later
//! La finestra si riapre com'era: massimizzata o no, stesse misure, stesso posto (lo stesso file in tutti i programmi).
//!
//! Lo stato sta in `finestra.json`, accanto agli altri dati del programma: solo numeri, in chiaro, perché serve prima
//! di aprire un eventuale archivio cifrato. Il plugin ufficiale di Tauri scrive nelle cartelle di sistema, quindi
//! il programma non sarebbe più portatile.
//!
//! Da massimizzata o ridotta a icona le misure «normali» non si toccano: riducendola torna com'era prima.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{PhysicalPosition, PhysicalSize, Runtime, WebviewWindow, WebviewWindowBuilder, WindowEvent};

/// Si salva quando la finestra è ferma da questo tempo (e alla chiusura): mentre si trascina arrivano decine di eventi
const ATTESA: Duration = Duration::from_millis(400);
/// Sotto queste misure il file è rovinato
const MINIMO: u32 = 200;
/// Quanta barra del titolo deve stare dentro uno schermo per poter riprendere la finestra con il mouse
const PRESA: i32 = 120;

/// Misure e posizione in pixel veri, quando la finestra non è massimizzata
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Stato {
    x: i32,
    y: i32,
    larghezza: u32,
    altezza: u32,
    massimizzata: bool,
}

/// La parte di uno schermo libera dalla barra delle applicazioni
#[derive(Clone, Copy, Debug)]
struct Schermo {
    x: i32,
    y: i32,
    larghezza: u32,
    altezza: u32,
}

fn leggi(file: &Path) -> Option<Stato> {
    let s: Stato = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    (s.larghezza >= MINIMO && s.altezza >= MINIMO).then_some(s)
}

/// Un errore (cartella in sola lettura, disco pieno) non ferma il programma: la prossima volta si apre come al solito
fn scrivi(file: &Path, s: &Stato) {
    let Ok(json) = serde_json::to_string(s) else { return };
    if let Some(d) = file.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let tmp = file.with_extension("json.tmp");
    if std::fs::write(&tmp, json).is_ok() {
        let _ = std::fs::rename(&tmp, file);
    }
}

/// Lo schermo su cui la barra del titolo si vede abbastanza da poterla prendere
fn schermo_di(s: &Stato, schermi: &[Schermo]) -> Option<Schermo> {
    schermi.iter().copied().find(|m| {
        let sinistra = i64::from(s.x.max(m.x));
        let destra = (i64::from(s.x) + i64::from(s.larghezza)).min(i64::from(m.x) + i64::from(m.larghezza));
        let (y, cima) = (i64::from(s.y), i64::from(m.y));
        // 10 pixel di margine: su Windows una finestra attaccata in alto può risultare poco sopra lo schermo
        destra - sinistra >= i64::from(PRESA) && y >= cima - 10 && y <= cima + i64::from(m.altezza) - 40
    })
}

/// Le misure normali di una finestra massimizzata. Trascinandola in fretta su un altro schermo non si fa in tempo a
/// vederla «normale» lì: se il suo centro è rimasto altrove si porta al centro dello schermo dove sta adesso
fn massimizzata_su(prima: &Stato, schermo: Option<Schermo>) -> Stato {
    let mut s = Stato { massimizzata: true, ..prima.clone() };
    let Some(m) = schermo else { return s };
    let (cx, cy) = (i64::from(s.x) + i64::from(s.larghezza / 2), i64::from(s.y) + i64::from(s.altezza / 2));
    let dentro = cx >= i64::from(m.x)
        && cx < i64::from(m.x) + i64::from(m.larghezza)
        && cy >= i64::from(m.y)
        && cy < i64::from(m.y) + i64::from(m.altezza);
    if !dentro {
        s.larghezza = s.larghezza.min(m.larghezza);
        s.altezza = s.altezza.min(m.altezza);
        s.x = m.x + ((m.larghezza - s.larghezza) / 2) as i32;
        s.y = m.y + ((m.altezza - s.altezza) / 2) as i32;
    }
    s
}

fn libera(m: &tauri::Monitor) -> Schermo {
    let a = m.work_area();
    Schermo { x: a.position.x, y: a.position.y, larghezza: a.size.width, altezza: a.size.height }
}

/// Rimette la finestra (ancora nascosta) com'era. Senza uno schermo adatto va al centro, mai fuori vista
fn rimetti<R: Runtime>(finestra: &WebviewWindow<R>, s: &Stato) {
    let schermi: Vec<Schermo> = finestra.available_monitors().unwrap_or_default().iter().map(libera).collect();
    let trovato = schermo_di(s, &schermi);
    // Prima la posizione: spostandosi su uno schermo con un ingrandimento diverso Windows cambia le misure
    if trovato.is_some() {
        let _ = finestra.set_position(PhysicalPosition::new(s.x, s.y));
    }
    if let Some(m) = trovato.or_else(|| finestra.current_monitor().ok().flatten().map(|m| libera(&m))) {
        let _ = finestra.set_size(PhysicalSize::new(s.larghezza.min(m.larghezza), s.altezza.min(m.altezza)));
    }
    if trovato.is_none() {
        let _ = finestra.center();
    }
    if s.massimizzata {
        let _ = finestra.maximize();
    }
}

/// Lo stato di adesso. None quando non c'è niente da ricordare (ridotta a icona, schermo intero, finestra già chiusa)
fn guarda<R: Runtime>(finestra: &WebviewWindow<R>, prima: Option<&Stato>) -> Option<Stato> {
    if finestra.is_minimized().ok()? || finestra.is_fullscreen().ok()? {
        return None;
    }
    if finestra.is_maximized().ok()? {
        let schermo = finestra.current_monitor().ok().flatten().map(|m| libera(&m));
        return prima.map(|p| massimizzata_su(p, schermo));
    }
    let (p, m) = (finestra.outer_position().ok()?, finestra.inner_size().ok()?);
    (m.width >= MINIMO && m.height >= MINIMO).then_some(Stato {
        x: p.x,
        y: p.y,
        larghezza: m.width,
        altezza: m.height,
        massimizzata: false,
    })
}

/// Crea la finestra com'era l'ultima volta e da lì in poi la tiene d'occhio. `cartella` è quella dei dati del
/// programma. Misure e centratura già scritte in `costruttore` valgono per la prima apertura.
pub fn apri<R: Runtime, M: tauri::Manager<R>>(
    costruttore: WebviewWindowBuilder<'_, R, M>,
    cartella: PathBuf,
) -> tauri::Result<WebviewWindow<R>> {
    let file = cartella.join("finestra.json");
    // Nascosta finché non è al suo posto: altrimenti si vedrebbe saltare
    let finestra = costruttore.visible(false).build()?;
    let salvato = leggi(&file);
    // Le misure normali di partenza: servono se la prima cosa che si fa è massimizzarla
    let stato = Arc::new(Mutex::new(salvato.clone().or_else(|| guarda(&finestra, None))));
    if let Some(s) = &salvato {
        rimetti(&finestra, s);
    }
    finestra.show()?;
    let _ = finestra.set_focus();

    let salva = {
        let (finestra, stato) = (finestra.clone(), stato.clone());
        move || {
            let prima = stato.lock().unwrap().clone();
            if let Some(adesso) = guarda(&finestra, prima.as_ref()) {
                if prima.as_ref() != Some(&adesso) {
                    *stato.lock().unwrap() = Some(adesso.clone());
                    scrivi(&file, &adesso);
                }
            }
        }
    };

    let (manda, ricevi) = channel::<()>();
    let salva_ferma = salva.clone();
    std::thread::spawn(move || {
        while ricevi.recv().is_ok() {
            loop {
                match ricevi.recv_timeout(ATTESA) {
                    Ok(()) => continue,
                    Err(RecvTimeoutError::Timeout) => break salva_ferma(),
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
        }
    });
    finestra.on_window_event(move |evento| match evento {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            let _ = manda.send(());
        }
        WindowEvent::CloseRequested { .. } => salva(),
        _ => {}
    });
    Ok(finestra)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stato(x: i32, y: i32) -> Stato {
        Stato { x, y, larghezza: 1100, altezza: 780, massimizzata: false }
    }

    #[test]
    fn schermi() {
        let due = [
            Schermo { x: 0, y: 0, larghezza: 1920, altezza: 1040 },
            Schermo { x: 1920, y: 0, larghezza: 1600, altezza: 860 },
        ];
        assert_eq!(schermo_di(&stato(100, 100), &due).unwrap().x, 0);
        assert_eq!(schermo_di(&stato(2000, 50), &due).unwrap().x, 1920);
        // Attaccata al bordo in alto e mezza fuori a sinistra: si prende ancora
        assert!(schermo_di(&stato(-7, -1), &due).is_some());
        assert!(schermo_di(&stato(-900, 100), &due).is_some());
        // Secondo schermo staccato, quasi tutta fuori, barra del titolo sotto o sopra lo schermo
        assert!(schermo_di(&stato(2000, 50), &due[..1]).is_none());
        assert!(schermo_di(&stato(-1050, 100), &due).is_none());
        assert!(schermo_di(&stato(100, 1030), &due[..1]).is_none());
        assert!(schermo_di(&stato(100, -400), &due).is_none());
        // Windows dà -32000 alle finestre ridotte a icona
        assert!(schermo_di(&stato(-32000, -32000), &due).is_none());
        assert!(schermo_di(&stato(i32::MAX, i32::MIN), &due).is_none());
        assert!(schermo_di(&stato(0, 0), &[]).is_none());
    }

    #[test]
    fn massimizzata() {
        let primo = Schermo { x: 0, y: 0, larghezza: 1920, altezza: 1040 };
        let terzo = Schermo { x: 1920, y: 0, larghezza: 1000, altezza: 860 };
        // Stesso schermo: le misure normali restano
        assert_eq!(massimizzata_su(&stato(100, 100), Some(primo)), Stato { massimizzata: true, ..stato(100, 100) });
        assert_eq!(massimizzata_su(&stato(100, 100), None), Stato { massimizzata: true, ..stato(100, 100) });
        // Portata su un altro schermo, più stretto: al centro di quello, senza uscirne
        let s = massimizzata_su(&stato(100, 100), Some(terzo));
        assert_eq!((s.x, s.y, s.larghezza, s.altezza, s.massimizzata), (1920, 40, 1000, 780, true));
        assert_eq!(schermo_di(&s, &[primo, terzo]).unwrap().x, 1920);
    }

    #[test]
    fn file() {
        let cartella = std::env::temp_dir().join(format!("prova-finestra-{}", std::process::id()));
        let f = cartella.join("dentro").join("finestra.json");
        assert!(leggi(&f).is_none());
        let s = Stato { massimizzata: true, ..stato(-5, 1080) };
        scrivi(&f, &s);
        assert_eq!(leggi(&f), Some(s));
        assert!(!f.with_extension("json.tmp").exists());
        for rovinato in ["", "{", "{}", r#"{"x":1,"y":1,"larghezza":0,"altezza":0,"massimizzata":false}"#, r#"{"x":1,"y":1,"larghezza":-4,"altezza":500,"massimizzata":false}"#] {
            std::fs::write(&f, rovinato).unwrap();
            assert!(leggi(&f).is_none(), "{rovinato}");
        }
        std::fs::remove_dir_all(&cartella).unwrap();
    }
}
