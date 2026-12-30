#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Prova, dentro il pacchetto Flatpak, che i comandi girino sul computer come fa src-tauri/src/flatpak.rs:
#   flatpak run --command=sh net.fribbynetwork.cmdrack "$PWD/flatpak/prova-host.sh"
# Gli script fra virgolette sono gli stessi di quel file (AVVIO e CHIUSURA): cambiandoli lì si cambiano anche qui.
set -u
D="$XDG_DATA_HOME/prova-host"
rm -rf "${D:?}"
mkdir -p "$D"
trap 'rm -rf "${D:?}"' EXIT
no() { echo "NO: $1"; exit 1; }

avvia() { # script
    flatpak-spawn --host --watch-bus "--directory=$D" sh -c \
        'printf '\''%s\n'\'' "$$" > "$1" || exit 1; shift; exec "$@"' sh "$D/pid" bash "$1"
}

flatpak-spawn --host --directory=/ true || no "il permesso per eseguire comandi sul computer non funziona"

printf 'read -r r\necho "$r $PWD"\n[ -e /.flatpak-info ] && exit 9\nexit 7\n' > "$D/uno.sh"
uscita="$(echo ciao | avvia "$D/uno.sh")"
codice=$?
[ "$codice" = 7 ] || no "codice di uscita $codice invece di 7 (9 = lo script è rimasto nella sandbox)"
[ "$uscita" = "ciao $D" ] || no "risposta o cartella di lavoro sbagliate: $uscita"
rm -f "$D/pid"

# «Ferma»: deve chiudere anche un processo in background che ignora SIGINT
printf '(trap "" INT; exec sleep 300) &\necho $! > figlio\nwait\n' > "$D/due.sh"
avvia "$D/due.sh" &
n=0
until [ -s "$D/pid" ] && [ -s "$D/figlio" ]; do
    n=$((n + 1))
    [ "$n" -lt 100 ] || no "lo script non parte"
    sleep 0.1
done
sleep 0.2
figlio="$(cat "$D/figlio")"
flatpak-spawn --host --directory=/ kill -0 "$figlio" || no "il processo in background non c'è"
flatpak-spawn --host --directory=/ sh -c 'kill -s KILL -- "-$1"' sh "$(cat "$D/pid")" || no "la chiusura non riesce"
wait
sleep 1
# Un processo già chiuso ma non ancora raccolto (zombie) va bene
stato="$(flatpak-spawn --host --directory=/ ps -o stat= -p "$figlio" || true)"
case "$stato" in ''|Z*) ;; *) no "dopo la chiusura il processo in background è ancora vivo ($stato)" ;; esac
echo "ok: comandi sul computer, risposte, codice di uscita e chiusura"
