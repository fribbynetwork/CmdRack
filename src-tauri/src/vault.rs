// SPDX-License-Identifier: GPL-3.0-or-later
//! Archivio cifrato di CmdRack (stesso schema di YourRP).
//!
//! Struttura del file (nessuna parte in chiaro, tutto sembra rumore casuale):
//!
//! ```text
//! [ sale 32 byte ][ slot A 60 byte ][ slot B 60 byte ][ corpo ]
//! ```
//!
//! - Dalla password (o dal PIN) si ricava con Argon2id e il sale una chiave (KEK).
//! - Lo slot A contiene la chiave dei dati (DEK), cifrata con la KEK della password.
//! - Lo slot B contiene un contrassegno cifrato con la KEK del PIN di emergenza;
//!   se il PIN non è impostato sono byte casuali, indistinguibili da uno slot vero.
//! - Il corpo contiene il JSON dei dati cifrato con la DEK, più un riempimento:
//!   il file cresce a blocchi di 1 MiB e non si riduce mai, così dalla dimensione
//!   non si capisce quanti dati ci sono né se sono stati cancellati.
//!
//! A ogni tentativo si calcola una sola chiave e si provano sempre entrambi gli
//! slot: password giusta e PIN di emergenza impiegano lo stesso tempo.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use rand::rngs::OsRng;
use rand::RngCore;
use std::fs;
use std::io::Write;
use std::path::Path;
use zeroize::Zeroizing;

const SALT_LEN: usize = 32;
const NONCE_LEN: usize = 12;
const KEY_LEN: usize = 32;
const TAG_LEN: usize = 16;
const SLOT_LEN: usize = NONCE_LEN + KEY_LEN + TAG_LEN;
const HEADER_LEN: usize = SALT_LEN + 2 * SLOT_LEN;
const BODY_MIN: usize = NONCE_LEN + 8 + TAG_LEN;
const BLOCK: usize = 1024 * 1024;

// Le stringhe «comandipowershell» restano: fanno parte della cifratura, cambiarle renderebbe illeggibili gli archivi già creati
const AAD_SLOT_A: &[u8] = b"comandipowershell/v1/slot-a";
const AAD_SLOT_B: &[u8] = b"comandipowershell/v1/slot-b";
const AAD_BODY: &[u8] = b"comandipowershell/v1/body";
const DURESS_MARK: [u8; KEY_LEN] = [0x5a; KEY_LEN];

/// Argon2id: 64 MiB di memoria, 3 passaggi (circa mezzo secondo per tentativo)
const ARGON_MEM_KIB: u32 = 64 * 1024;
const ARGON_PASSES: u32 = 3;

type Key = Zeroizing<[u8; KEY_LEN]>;

#[derive(Debug, PartialEq)]
pub enum VaultError {
    WrongPassword,
    SameAsPassword,
    Corrupted,
    Io(String),
}

impl VaultError {
    pub fn code(&self) -> String {
        match self {
            VaultError::WrongPassword => "wrong_password".into(),
            VaultError::SameAsPassword => "same_as_password".into(),
            VaultError::Corrupted => "corrupted".into(),
            VaultError::Io(e) => format!("io: {e}"),
        }
    }
}

impl From<std::io::Error> for VaultError {
    fn from(e: std::io::Error) -> Self {
        VaultError::Io(e.to_string())
    }
}

pub struct Vault {
    salt: [u8; SALT_LEN],
    kek: Key,
    dek: Key,
    slot_a: [u8; SLOT_LEN],
    slot_b: [u8; SLOT_LEN],
}

pub enum Opened {
    Normal(Vault, String),
    /// È stato usato il PIN di emergenza: i dati sono già stati cancellati
    Duress(Vault),
}

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    OsRng.fill_bytes(&mut b);
    b
}

pub fn derive_key(secret: &str, salt: &[u8]) -> Key {
    let params = Params::new(ARGON_MEM_KIB, ARGON_PASSES, 1, Some(KEY_LEN)).expect("parametri Argon2");
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(secret.as_bytes(), salt, out.as_mut())
        .expect("Argon2");
    out
}

fn seal(key: &[u8], aad: &[u8], plain: &[u8]) -> Vec<u8> {
    let cipher = Aes256Gcm::new_from_slice(key).expect("chiave");
    let nonce: [u8; NONCE_LEN] = random();
    let mut out = nonce.to_vec();
    out.extend(
        cipher
            .encrypt(Nonce::from_slice(&nonce), Payload { msg: plain, aad })
            .expect("cifratura"),
    );
    out
}

fn open(key: &[u8], aad: &[u8], data: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    if data.len() < NONCE_LEN + TAG_LEN {
        return None;
    }
    let cipher = Aes256Gcm::new_from_slice(key).ok()?;
    cipher
        .decrypt(Nonce::from_slice(&data[..NONCE_LEN]), Payload { msg: &data[NONCE_LEN..], aad })
        .ok()
        .map(Zeroizing::new)
}

fn to_slot(v: Vec<u8>) -> [u8; SLOT_LEN] {
    v.try_into().expect("dimensione dello slot")
}

fn duress_slot(pin: Option<&str>, salt: &[u8], kek: &Key) -> Result<[u8; SLOT_LEN], VaultError> {
    match pin.filter(|p| !p.is_empty()) {
        Some(p) => {
            let k = derive_key(p, salt);
            if *k == **kek {
                return Err(VaultError::SameAsPassword);
            }
            Ok(to_slot(seal(k.as_ref(), AAD_SLOT_B, &DURESS_MARK)))
        }
        None => Ok(random()),
    }
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), VaultError> {
    let tmp = path.with_extension("dat.tmp");
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

/// Sovrascrive il file al suo posto con byte casuali (per quanto il disco lo permette)
fn shred(path: &Path) -> Result<(), VaultError> {
    let len = fs::metadata(path)?.len() as usize;
    let mut f = fs::OpenOptions::new().write(true).open(path)?;
    let mut chunk = vec![0u8; 64 * 1024];
    let mut left = len;
    while left > 0 {
        let n = left.min(chunk.len());
        OsRng.fill_bytes(&mut chunk[..n]);
        f.write_all(&chunk[..n])?;
        left -= n;
    }
    f.sync_all()?;
    Ok(())
}

impl Vault {
    pub fn create(password: &str, duress_pin: Option<&str>) -> Result<Vault, VaultError> {
        let salt = random::<SALT_LEN>();
        let kek = derive_key(password, &salt);
        let slot_b = duress_slot(duress_pin, &salt, &kek)?;
        Ok(Vault::with_new_dek(salt, kek, slot_b))
    }

    fn with_new_dek(salt: [u8; SALT_LEN], kek: Key, slot_b: [u8; SLOT_LEN]) -> Vault {
        let dek: Key = Zeroizing::new(random());
        let slot_a = to_slot(seal(kek.as_ref(), AAD_SLOT_A, dek.as_ref()));
        Vault { salt, kek, dek, slot_a, slot_b }
    }

    pub fn open_file(path: &Path, password: &str) -> Result<Opened, VaultError> {
        let data = fs::read(path)?;
        if data.len() < HEADER_LEN + BODY_MIN {
            return Err(VaultError::Corrupted);
        }
        let salt: [u8; SALT_LEN] = data[..SALT_LEN].try_into().unwrap();
        let slot_a: [u8; SLOT_LEN] = data[SALT_LEN..SALT_LEN + SLOT_LEN].try_into().unwrap();
        let slot_b: [u8; SLOT_LEN] = data[SALT_LEN + SLOT_LEN..HEADER_LEN].try_into().unwrap();

        let kek = derive_key(password, &salt);
        // Sempre entrambi i tentativi, nello stesso ordine
        let dek = open(kek.as_ref(), AAD_SLOT_A, &slot_a);
        let duress = open(kek.as_ref(), AAD_SLOT_B, &slot_b).is_some();

        if duress {
            // Nuovo archivio vuoto con il PIN come password, stessa dimensione del vecchio
            let size = data.len();
            drop(data);
            let fresh = Vault::with_new_dek(salt, kek, random());
            let bytes = fresh.build(b"{}", size);
            shred(path)?;
            write_atomic(path, &bytes)?;
            return Ok(Opened::Duress(fresh));
        }

        let dek_bytes = dek.ok_or(VaultError::WrongPassword)?;
        let dek: Key = Zeroizing::new(dek_bytes.as_slice().try_into().map_err(|_| VaultError::Corrupted)?);
        let plain = open(dek.as_ref(), AAD_BODY, &data[HEADER_LEN..]).ok_or(VaultError::Corrupted)?;
        if plain.len() < 8 {
            return Err(VaultError::Corrupted);
        }
        let len = u64::from_le_bytes(plain[..8].try_into().unwrap()) as usize;
        if 8 + len > plain.len() {
            return Err(VaultError::Corrupted);
        }
        let json = String::from_utf8(plain[8..8 + len].to_vec()).map_err(|_| VaultError::Corrupted)?;
        Ok(Opened::Normal(Vault { salt, kek, dek, slot_a, slot_b }, json))
    }

    /// Prepara il contenuto del file: almeno `min_size` byte, arrotondato a blocchi di 1 MiB
    fn build(&self, json: &[u8], min_size: usize) -> Vec<u8> {
        let needed = HEADER_LEN + BODY_MIN + json.len();
        let target = needed.max(min_size).div_ceil(BLOCK) * BLOCK;
        let pad = target - needed;
        let mut plain = Zeroizing::new(Vec::with_capacity(8 + json.len() + pad));
        plain.extend_from_slice(&(json.len() as u64).to_le_bytes());
        plain.extend_from_slice(json);
        plain.resize(8 + json.len() + pad, 0);
        let body = seal(self.dek.as_ref(), AAD_BODY, &plain);
        let mut out = Vec::with_capacity(target);
        out.extend_from_slice(&self.salt);
        out.extend_from_slice(&self.slot_a);
        out.extend_from_slice(&self.slot_b);
        out.extend(body);
        debug_assert_eq!(out.len(), target);
        out
    }

    pub fn save(&self, path: &Path, json: &str) -> Result<(), VaultError> {
        let current = fs::metadata(path).map(|m| m.len() as usize).unwrap_or(0);
        write_atomic(path, &self.build(json.as_bytes(), current))
    }

    pub fn check_password(&self, password: &str) -> bool {
        *derive_key(password, &self.salt) == *self.kek
    }

    /// Imposta, cambia o toglie (None o "") il PIN di emergenza
    pub fn set_duress(&mut self, pin: Option<&str>) -> Result<(), VaultError> {
        self.slot_b = duress_slot(pin, &self.salt, &self.kek)?;
        Ok(())
    }

    /// Nuova password: nuovo sale, nuova chiave dei dati; il PIN va ripassato
    pub fn change_password(&mut self, password: &str, duress_pin: Option<&str>) -> Result<(), VaultError> {
        let salt = random::<SALT_LEN>();
        let kek = derive_key(password, &salt);
        let slot_b = duress_slot(duress_pin, &salt, &kek)?;
        *self = Vault::with_new_dek(salt, kek, slot_b);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> std::path::PathBuf {
        // Nella cartella target, non in %TEMP%: se una prova fallisce non resta niente in giro
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("target");
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join(format!("cmdrack-test-{name}.dat"));
        let _ = fs::remove_file(&p);
        p
    }

    fn opened_json(r: Result<Opened, VaultError>) -> String {
        match r {
            Ok(Opened::Normal(_, j)) => j,
            Ok(Opened::Duress(_)) => "DURESS".into(),
            Err(e) => format!("ERR {}", e.code()),
        }
    }

    #[test]
    fn crea_salva_apri_e_pin() {
        let p = tmp("base");
        let v = Vault::create("segreta", Some("1234")).unwrap();
        v.save(&p, r#"{"a":1}"#).unwrap();
        assert_eq!(fs::metadata(&p).unwrap().len() as usize, BLOCK);
        assert_eq!(opened_json(Vault::open_file(&p, "segreta")), r#"{"a":1}"#);
        assert_eq!(opened_json(Vault::open_file(&p, "sbagliata")), "ERR wrong_password");

        // Il file cresce a blocchi e non si riduce
        let grande = format!(r#"{{"x":"{}"}}"#, "z".repeat(BLOCK + 10));
        v.save(&p, &grande).unwrap();
        assert_eq!(fs::metadata(&p).unwrap().len() as usize, 2 * BLOCK);
        v.save(&p, "{}").unwrap();
        assert_eq!(fs::metadata(&p).unwrap().len() as usize, 2 * BLOCK);

        // PIN di emergenza: dati cancellati, stessa dimensione, il PIN apre l'archivio vuoto
        assert_eq!(opened_json(Vault::open_file(&p, "1234")), "DURESS");
        assert_eq!(fs::metadata(&p).unwrap().len() as usize, 2 * BLOCK);
        assert_eq!(opened_json(Vault::open_file(&p, "segreta")), "ERR wrong_password");
        assert_eq!(opened_json(Vault::open_file(&p, "1234")), "{}");
        let _ = fs::remove_file(&p);
    }

    #[test]
    fn senza_password() {
        let p = tmp("vuota");
        let mut v = Vault::create("", None).unwrap();
        v.save(&p, r#"{"c":1}"#).unwrap();
        assert_eq!(opened_json(Vault::open_file(&p, "")), r#"{"c":1}"#);
        assert_eq!(opened_json(Vault::open_file(&p, "qualcosa")), "ERR wrong_password");
        v.change_password("adesso", None).unwrap();
        v.save(&p, r#"{"c":2}"#).unwrap();
        assert_eq!(opened_json(Vault::open_file(&p, "")), "ERR wrong_password");
        assert_eq!(opened_json(Vault::open_file(&p, "adesso")), r#"{"c":2}"#);
        let _ = fs::remove_file(&p);
    }

    #[test]
    fn cambio_password_e_pin() {
        let p = tmp("cambio");
        let mut v = Vault::create("vecchia", None).unwrap();
        v.save(&p, r#"{"b":2}"#).unwrap();
        assert!(v.check_password("vecchia"));
        assert_eq!(v.set_duress(Some("vecchia")), Err(VaultError::SameAsPassword));
        v.change_password("nuova", Some("9999")).unwrap();
        v.save(&p, r#"{"b":3}"#).unwrap();
        assert_eq!(opened_json(Vault::open_file(&p, "vecchia")), "ERR wrong_password");
        assert_eq!(opened_json(Vault::open_file(&p, "nuova")), r#"{"b":3}"#);
        v.set_duress(None).unwrap();
        v.save(&p, r#"{"b":4}"#).unwrap();
        assert_eq!(opened_json(Vault::open_file(&p, "9999")), "ERR wrong_password");
        let _ = fs::remove_file(&p);
    }
}
