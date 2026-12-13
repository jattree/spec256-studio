# Spec256 Studio

[![Support JonOverDoesIt on Ko-fi](https://img.shields.io/badge/Support%20JonOverDoesIt-Ko--fi-FF5E5B?logo=kofi&logoColor=white)](https://ko-fi.com/jonoverdoesit)

An experimental, browser-based editor for inspecting and painting ZX Spectrum
Spec256 colour-shadow files.

Spec256 Studio can load a Spectrum snapshot and its matching `.GFX`, run the
snapshot in a small JavaScript emulator, inspect graphics in memory, paint
individual shadow pixels, and export the edited `.GFX`.

> [!IMPORTANT]
> This project does **not** include a ZX Spectrum ROM, game snapshots, Spec256
> packs, arcade ROMs, or other copyrighted game data. Supply files you are
> legally entitled to use.

## Features

- Loads 48K and 128K `.SNA` snapshots and common `.Z80` snapshots
- Loads and exports 393,216-byte RAM `.GFX` files
- Loads 131,072-byte `ROM0.GFX` shadow files
- Runs snapshots with keyboard and beeper support
- Screen and raw-memory views with 1x–16x zoom
- Pencil, fill, picker, undo, and redo tools
- Adjustable tile dimensions, address, columns, zigzag rows, and mask/data pairs
- Imports and exports 256-entry JSON palettes
- Seeds a new `.GFX` from the snapshot's monochrome bitmap data

## Run it

No build or package installation is required. Clone the repository and serve
the directory with any static HTTP server:

```sh
git clone https://github.com/jon263/spec256-studio.git
cd spec256-studio
python3 -m http.server 8080
```

Open <http://localhost:8080>, then load:

1. A legally obtained 16 KiB ZX Spectrum ROM.
2. A matching `.SNA` or `.Z80` snapshot.
3. The conversion's `.GFX`, or choose **Seed GFX** to start a new one.

The files stay in your browser. The application has no backend and uploads
nothing.

## Editing workflow

Use **Screen** to paint pixels as the game draws them. Use **Memory** to find
and edit sprite or tile banks before they reach the screen. Adjust the address,
tile dimensions, and column count until a bank aligns; **Zigzag** and **Pairs**
handle two common storage layouts.

**Only paint where the original has ink** prevents a brush stroke from changing
zero bits in the underlying monochrome byte. Export regularly and keep the
original `.GFX` under a different name.

## File model

A RAM `.GFX` contains eight colour indices for every byte from `$4000` through
`$FFFF`:

```text
GFX[(address - $4000) * 8 + bit] = palette index
```

Bits are stored least-significant bit first. The editor currently treats
indices `1`–`254` as explicit palette colours, `0` as black when no backdrop is
present, and `255` as a fallback to the Spectrum attribute image when no
backdrop is present.

The `.GFX` format does not carry its palette. The built-in palette is an
approximation intended to make editing possible; load the palette used by your
target for colour-accurate work. Palette files are JSON containing either a
256-element array or `{ "palette": [...] }`, with each entry expressed as
`[red, green, blue]`.

## Current limitations

- The Z80 emulator and colour-shadow propagation rules are independent,
  experimental reconstructions. They are useful editing aids, not a claim of
  cycle-perfect or hardware-perfect Spec256 emulation.
- No backdrop (`.B00`–`.B03`) or `.CFG` loader is exposed in the UI yet.
- 128K ROM selection is incomplete; the editor currently accepts one 16 KiB
  ROM through the UI.
- AY sound is not implemented.
- Browser output should always be confirmed on the intended Spec256 hardware.

## Development

The project is deliberately dependency-free: plain HTML, CSS, and JavaScript.

```sh
node --check z80.js
node --check machine.js
```

Contributions are welcome, especially reproducible tests against real Spec256
hardware and legally redistributable format documentation. Please do not open
pull requests containing commercial ROMs, snapshots, or game asset packs.

## License

The source code is available under the [MIT License](LICENSE). This license
does not grant rights to any ROM, game, artwork, or other third-party data used
with the editor.
