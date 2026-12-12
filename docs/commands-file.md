# Commands file (Settings → Import commands from a file)

A JSON file with commands and sequences that CmdRack adds to your vault. Nothing runs at import: the commands run
only when you click them, so **read the scripts before importing a file you did not write**.

```json
{
  "cmdrack": 1,
  "descrizione": "Shown at the top of the import window.",
  "macchine": [
    { "chiave": "web", "nome": "Web server", "descrizione": "Shown next to the machine picker." }
  ],
  "comandi": [
    { "nome": "Update", "gruppo": "Servers", "tipo": "comando", "macchina": "web", "script": "sudo apt update" },
    { "nome": "Build", "gruppo": "Local", "tipo": "comando", "shell": "powershell", "os": "windows", "script": "npm run build" },
    { "nome": "Upload", "gruppo": "Local", "tipo": "sync", "macchina": "web",
      "cartella": "C:\\work\\site", "remota": "public_html", "modo": "conferma",
      "elimina": false, "escludi": ".git", "dopoSempre": false, "script": "echo done" },
    { "nome": "Build and upload", "gruppo": "Local", "tipo": "sequenza",
      "passi": [ { "comando": "Build" }, { "comando": "Upload", "continua": false } ] }
  ]
}
```

- `cmdrack` must be `1`. At most 300 commands.
- `macchine`: the machines the commands need, by a key of your choice. Machines are never created by an import
  (they hold passwords): CmdRack asks you to pick one of yours for each key.
- `tipo`: `comando` (a script, on this computer or on the machine in `macchina`), `sync` (folder to machine, see the
  README) or `sequenza` (other commands, by `nome`, one after another; they can be sequences too).
- Fields: `nome`, `gruppo`, `descrizione`, `script`, `shell` (`powershell`, `pwsh`, `bash`, `zsh`, `sh`), `os`
  (`windows`, `linux`, `macos`: show the command only there), `conferma` (ask before running), and for `sync`:
  `cartella` (local), `remota`, `modo` (`conferma`, `anteprima`, `subito`), `elimina`, `escludi` (one pattern per
  line), `dopoSempre` (run the script even when nothing is sent).
- A command with the same `nome` and `gruppo` as one you already have is skipped.
