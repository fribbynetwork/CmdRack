# CmdRack

**A rack for your machines and your commands.** CmdRack is a small desktop app that keeps your SSH machines and the
commands you are tired of retyping in one place, protected by a password.

*[Leggi in italiano](README.it.md)*

- **SSH machines** with a real terminal (xterm.js) in tabs. Save address, port, user, password and/or private key.
- **Quick commands**: buttons above the terminal that type a command for you (`sudo apt update && sudo apt upgrade`,
  `systemctl status {{service}}`…). Add your own, or enable **built-in packs** per machine: General Linux, Debian/Ubuntu,
  Arch, Fedora/RHEL, openSUSE, Alpine, macOS, Windows (PowerShell), Docker, Proxmox. The app can detect the system of a
  machine and tick the right packs.
- **Saved commands** that run on this computer (PowerShell, Bash, Zsh, sh) or on a machine over SSH, with live output,
  a Stop button, answers to prompts (`Read-Host`, `sudo`…), a working folder for each command and a history.
- **Sync a folder to a machine** over the same SSH connection: CmdRack compares the files of a local folder with the
  ones on the machine (SHA-256), shows what changes, asks for confirmation and sends only new or changed files as a
  `tar.gz` that `tar` unpacks on the machine. No SFTP and no extra software on your computer: only the machine needs
  `tar`, `find` and `sha256sum` (any Linux). Optional: delete the files removed locally, exclude patterns, and a bash
  script to run on the machine afterwards (optionally even when there is nothing to send, for scripts that are safe to
  repeat). Works the same from Windows, Linux and macOS.
- **Sequences**: a command that runs other saved commands one after another in the same tab (for example a local
  PowerShell step that prepares files, then a folder sync to a machine). A step starts only if the previous one finished
  without errors, unless “Keep going even if it fails” is ticked on it. Sequences can contain other sequences. Stop and
  answers to prompts work on the step that is running.
- **Import commands** from a JSON file (Settings): commands, folder syncs and sequences, with the machines to be
  chosen among yours. Nothing runs at import. Format: [docs/commands-file.md](docs/commands-file.md).
- **Encrypted vault**: commands, machines, passwords, keys and history live in one file (AES-256-GCM, key derived from
  your password with Argon2id). Nothing runs and nothing connects until the vault is open (not even the update check). Optional emergency PIN that
  wipes everything. Manual and automatic lock. The password is optional: if the whole disk is already encrypted you can
  choose “Continue without a password” (or remove it later in Settings) and the program opens straight away.
- **Portable**: on Windows nothing is written outside the program folder. Light, dark and automatic theme; Italian,
  English, Spanish, French, German and Dutch. The side panel can be resized by dragging its edge (double-click: default width).
- **Groups**: the groups of commands and machines can be reordered and some can stay closed until clicked, from the
  ⋮ menu beside each group name.

## Tab colors

The dot in each tab shows what it is doing:

| Dot | Meaning |
| --- | --- |
| green | connected, idle |
| amber, blinking | data is flowing |
| amber, steady | a command is running without output |
| orange-red, pulsing | waiting for your input (password, question, pager…) |
| gray, blinking | connecting |
| red | disconnected |
| ✔ / ✖ / ■ | command finished without errors / with an error / stopped |

A tab in bold with an amber top edge has new output you have not seen.

## Security notes

- Passwords and keys are encrypted at rest. While the vault is open they are in memory, and they are sent only to the
  machine they belong to. They are never written to disk in clear.
- The first time you connect to a machine, CmdRack shows its fingerprint and asks if you trust it. If it changes later,
  it warns you and does not continue without your consent.
- “Also use the password for sudo” lets CmdRack type the saved password when `sudo` asks for it (saved commands, and quick
  commands containing `sudo`, for one minute after sending). It is off by default. Think about what that means on a
  shared computer.
- Without a password the data file is not protected by CmdRack: anyone who can read it can open it, saved SSH passwords
  and keys included. Lock and emergency PIN are off in that mode. Use it only when the disk is encrypted and the
  computer is yours.
- The emergency PIN is typed instead of the password: it erases the vault and opens an empty one. The vault file grows in
  1 MiB steps and never shrinks, so its size reveals nothing.
- This is hobby-grade software: the code has not been audited.

## Update check

Once a day, only after the vault is opened, CmdRack asks `https://www.daticloud.it/checklast/cmdrack` for the number
of the latest version: a small text file that contains only the number. No data is sent: the server sees the IP
address and, in the User-Agent, the program's name and version, as with any request to a website. If there is a newer
version a window offers **Download** (it opens the program's page on daticloud.it, an address written in the program
and never taken from the answer), **Later** or **Skip this version**. To update, put the new program in place of the
old one: the vault is kept. The check can be turned off in Settings, where there is also **Check now**.

## Linux: AppImage, .deb or Flatpak

The Flatpak works on every distribution that has `flatpak` (Linux Mint already does) and can be installed in two ways.
In both cases the GNOME runtime comes from Flathub the first time.

- **From the daticloud.it repository**, signed: new versions arrive with the updates of your other programs or with
  `flatpak update`.

  ```bash
  flatpak install https://flatpak.daticloud.it/cmdrack.flatpakref
  ```

- **From the `.flatpak` file** on the releases page: open it with your software manager or with the command below. It
  does not update by itself: for a new version, download and open the new file.

  ```bash
  flatpak install ./CmdRack_0.1.3_x86_64.flatpak
  ```

**This Flatpak is not isolated from the computer.** To run the commands saved for “this computer” it has the
`org.freedesktop.Flatpak` permission: it can start any program with your rights, outside the sandbox, as the AppImage
and the `.deb` do. It also sees your files, for the folders to sync. If you only use SSH machines and folder sync you
can take away the permission to run commands; the rest keeps working:

```bash
flatpak override --user --no-talk-name=org.freedesktop.Flatpak net.fribbynetwork.cmdrack
```

To give it back, use the same command with `--talk-name` instead of `--no-talk-name`. In both cases close CmdRack and
open it again.

Some folders are not visible to the package and folder sync takes this into account:

- `/tmp` and the system folders are its own, separate from those of the computer: CmdRack says so and stops;
- a folder in `/var`, such as `/var/www`, needs one more permission:
  `flatpak override --user --filesystem=/var/www net.fribbynetwork.cmdrack`;
- `~/.var/app` and `~/.local/share/flatpak` stay hidden: when you sync your home, CmdRack tells you, does not send them
  and does not delete them on the machine.

To move from the AppImage or the `.deb` to the Flatpak, with the program closed and before creating a new vault, copy
your `cmdrack.dat`:

```bash
mkdir -p ~/.var/app/net.fribbynetwork.cmdrack/data/cmdrack
cp -n ~/.local/share/cmdrack/cmdrack.dat ~/.var/app/net.fribbynetwork.cmdrack/data/cmdrack/
```

## Where the data is

| System | Data |
| --- | --- |
| Windows | next to the program (`cmdrack.dat`, `finestra.json`, `EBWebView\`, `lavoro\`) |
| Linux, macOS | `~/.local/share/cmdrack` and `~/Library/Application Support/CmdRack`; or next to the program if an empty file named `portable` sits beside it (for an AppImage: beside the `.AppImage`) |
| Flatpak | `~/.var/app/net.fribbynetwork.cmdrack/data/cmdrack` |

Everything lives in `cmdrack.dat` (the vault). `lavoro` holds the scripts being run and is emptied at every start.

`finestra.json` remembers the window: size, position and whether it was maximized. Delete it and the program opens with
its initial size again. On Linux with Wayland the system decides the position.

## Platforms

| System | Status |
| --- | --- |
| Windows 10/11 | developed and tested |
| Linux | built by the GitHub workflow, not yet tested by the author |
| macOS | built by the GitHub workflow, not yet tested by the author |

On Linux and macOS the local commands run with Bash, Zsh or sh (and PowerShell 7 if installed); on Windows with Windows
PowerShell or PowerShell 7. A saved command can be limited to one operating system, so one vault can carry scripts
for each system. Scripts for a machine run in `bash` there: for a Windows machine use the quick commands (the *Windows*
pack) and the terminal.

## Build

You need [Rust](https://rustup.rs), Node.js and, on Windows, the Visual Studio Build Tools with the C++ workload. On
Linux also the Tauri dependencies (`libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `librsvg2-dev`, `patchelf`, `libssl-dev`).

```bash
npm install
npm run build      # portable executable in src-tauri/target/release
npm run bundle     # installers (AppImage and deb, dmg, …)
```

Tests of the vault: `cd src-tauri && cargo test`. After editing only files under `src/`, touch
`src-tauri/src/main.rs` so they are embedded again.

## License

© 2026 [fribbynetwork](https://www.fribbynetwork.net/). GPL-3.0-or-later: see [LICENSE](LICENSE). xterm.js is MIT (see `src/vendor`). Rust dependencies are MIT or Apache-2.0.
