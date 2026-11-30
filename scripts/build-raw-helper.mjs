// Builds native/shotdrop-raw (RAWmakase's pure-Rust decoders, for Nikon High Efficiency NEFs LibRaw can't read) and
// copies shotdrop-raw.exe + licences into resources/bin/win-x64, next to dcraw_emu.exe, which electron-builder ships.
// Needs a Rust toolchain (rustup, x86_64-pc-windows-gnu works without Visual Studio).
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const CRATE = join(ROOT, 'native', 'shotdrop-raw')
const OUT = join(ROOT, 'resources', 'bin', 'win-x64')
const cargo = process.env.CARGO ?? join(homedir(), '.cargo', 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo')

execFileSync(cargo, ['build', '--release', '--locked'], { cwd: CRATE, stdio: 'inherit' })
mkdirSync(OUT, { recursive: true })
copyFileSync(join(CRATE, 'target', 'release', 'shotdrop-raw.exe'), join(OUT, 'shotdrop-raw.exe'))
copyFileSync(join(CRATE, 'LICENSE-rawmakase.txt'), join(OUT, 'LICENSE-rawmakase.txt'))
console.log('ok      shotdrop-raw.exe')
