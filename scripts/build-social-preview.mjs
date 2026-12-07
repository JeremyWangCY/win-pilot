#!/usr/bin/env node
// Render docs/readme/social-preview.svg to docs/readme/social-preview.png (1280×640).
//
// GitHub Settings → Social preview takes one 1280×640 PNG (it also accepts other sizes,
// but crops to ~1.91:1 for link unfurls). The hero is 1200×340 — a 3.5:1 strip that would
// lose its top and bottom to the crop — so this source is a purpose-built 2:1 canvas
// rather than a resized hero.
//
// Usage: node scripts/build-social-preview.mjs [--chrome <path>]

import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const WIDTH = 1280
const HEIGHT = 640
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const svgPath = join(root, 'docs', 'readme', 'social-preview.svg')
const outPath = join(root, 'docs', 'readme', 'social-preview.png')

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean)

const flagIndex = process.argv.indexOf('--chrome')
const chrome = flagIndex > -1 ? process.argv[flagIndex + 1] : CHROME_CANDIDATES.find(p => existsSync(p))
if (!chrome) {
  console.error('No Chrome/Edge found. Pass --chrome <path> or set CHROME_PATH.')
  process.exit(1)
}
if (!existsSync(svgPath)) {
  console.error(`Missing source: ${svgPath}`)
  process.exit(1)
}

const svg = readFileSync(svgPath, 'utf8')
const html = `<!doctype html><meta charset="utf-8">
<style>html,body{margin:0;padding:0;overflow:hidden;background:#FBFAF7}
svg{display:block;width:${WIDTH}px;height:${HEIGHT}px}</style>
${svg}`

const work = mkdtempSync(join(tmpdir(), 'win-pilot-social-'))
const htmlPath = join(work, 'preview.html')
writeFileSync(htmlPath, html, 'utf8')

try {
  execFileSync(chrome, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--default-background-color=00000000',
    `--window-size=${WIDTH},${HEIGHT}`,
    `--screenshot=${outPath}`,
    `file:///${htmlPath.replace(/\\/g, '/')}`,
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
} catch (error) {
  console.error('Render failed:', error.stderr?.toString() || error.message)
  process.exit(1)
} finally {
  rmSync(work, { recursive: true, force: true })
}

// Verify the PNG header rather than trusting the exit code.
const png = readFileSync(outPath)
const isPng = png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
const width = png.readUInt32BE(16)
const height = png.readUInt32BE(20)
if (!isPng || width !== WIDTH || height !== HEIGHT) {
  console.error(`Unexpected output: png=${isPng} ${width}x${height} (wanted ${WIDTH}x${HEIGHT})`)
  process.exit(1)
}
console.log(`${outPath} — ${width}x${height}, ${(png.length / 1024).toFixed(1)} KB`)
