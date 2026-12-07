import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = path.join(root, 'native', 'helper-rs', 'Cargo.toml')
// MinGW ld.exe cannot open object files under non-ASCII paths (e.g. Chinese folder names),
// so build into an ASCII temp target dir when CARGO_TARGET_DIR is not explicitly set.
const targetDir = process.env.CARGO_TARGET_DIR || path.join(os.tmpdir(), 'win-pilot-helper-rs-target')
const built = path.join(targetDir, 'release', 'win-pilot-helper.exe')
const destDir = path.join(root, 'lib', 'native-helper')
const dest = path.join(destDir, 'win-pilot-helper.exe')

execFileSync('cargo', ['build', '--release', '--manifest-path', manifest], {
  cwd: root,
  env: { ...process.env, CARGO_TARGET_DIR: targetDir },
  stdio: 'inherit',
  windowsHide: true,
})

fs.mkdirSync(destDir, { recursive: true })
fs.copyFileSync(built, dest)
const sizeKb = Math.round(fs.statSync(dest).size / 1024)
console.log(`Built ${path.relative(root, dest)} (${sizeKb} KB)`)
