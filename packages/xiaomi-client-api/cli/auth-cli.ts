#!/usr/bin/env node
// Interactive Xiaomi account login. Prints and saves userId + passToken.
// The password is only sent to account.xiaomi.com and never stored.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { LoginError, REGIONS, XiaomiCloud } from '../cloud.ts'
import { consoleLogger, flag, saveToken, tokenFile } from './common.ts'

/* eslint-disable no-console */
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
let muted = false
const origWrite = (rl as any)._writeToOutput?.bind(rl)
;(rl as any)._writeToOutput = (s: string) => {
  if (!muted || s.includes('\n')) origWrite?.(muted ? '\n' : s)
}

function ask(q: string, hidden = false) {
  return new Promise<string>((resolve) => {
    rl.question(q, (a) => {
      muted = false
      resolve(a.trim())
    })
    muted = hidden
  })
}

async function main() {
  const cloud = new XiaomiCloud(undefined, consoleLogger(flag('debug')))
  const username = await ask('Xiaomi account (email / phone / ID): ')
  const password = await ask('Password (hidden): ', true)

  let step: () => Promise<void> = () => cloud.login(username, password)
  for (;;) {
    try {
      await step()
      break
    } catch (e) {
      if (!(e instanceof LoginError)) throw e
      if (e.captcha) {
        const file = join(tmpdir(), `xiaomi-captcha-${Date.now()}.jpg`)
        writeFileSync(file, e.captcha)
        console.log(`Captcha saved to ${file}`)
        if (process.platform === 'darwin') spawn('open', [file], { stdio: 'ignore', detached: true })
        const code = await ask('Captcha text: ')
        step = () => cloud.loginWithCaptcha(code)
      } else {
        const where = e.verifyPhone || e.verifyEmail || 'your phone/email'
        const code = await ask(`Verification code sent to ${where}: `)
        step = () => cloud.loginWithVerify(code)
      }
    }
  }

  const { userId, passToken } = cloud.userToken()
  console.log('\nLogin OK. Looking for cameras in all regions...')
  let region = 'cn'
  let best = -1
  for (const r of REGIONS) {
    try {
      const devices = await cloud.getDevices(r)
      const cams = devices.filter((d) => /\.(camera|cateye|feeder)\./.test(d.model))
      console.log(`  ${r}: ${devices.length} devices, ${cams.length} cameras`)
      if (cams.length > best) {
        best = cams.length
        region = r
      }
    } catch (e: any) {
      console.log(`  ${r}: ${e.message}`)
    }
  }

  saveToken({ userId, passToken, region })
  console.log(`\nSaved to ${tokenFile} (keep it private).`)
  console.log('\nHomebridge config:')
  console.log(JSON.stringify({ userId, passToken, region }, null, 2))
}

main()
  .catch((e) => {
    console.error('Login failed:', e.message)
    process.exitCode = 1
  })
  .finally(() => rl.close())
