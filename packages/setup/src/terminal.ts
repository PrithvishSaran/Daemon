import { stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import type { SetupUi } from './session.ts'

/** What the setup sections need from a person. A test supplies a scripted one. */
export interface Prompter extends SetupUi {
  say(text: string): void
  ask(question: string): Promise<string>
  /** Typed without echo; the answer is never printed or logged. */
  secret(question: string): Promise<string>
  choose<T extends string>(question: string, options: ReadonlyArray<{ value: T, label: string }>): Promise<T>
  confirm(question: string, defaultYes?: boolean): Promise<boolean>
}

/** The real terminal. */
export class Terminal implements Prompter {
  private muted = false
  private readonly rl = createInterface({
    input: stdin,
    output: new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        if (!this.muted) stdout.write(chunk)
        done()
      },
    }),
    terminal: true,
  })

  say(text: string): void {
    stdout.write(`${text}\n`)
  }

  async ask(question: string): Promise<string> {
    return (await this.rl.question(question)).trim()
  }

  async secret(question: string): Promise<string> {
    stdout.write(question)
    this.muted = true
    try {
      return (await this.rl.question('')).trim()
    } finally {
      this.muted = false
      stdout.write('\n')
    }
  }

  async choose<T extends string>(question: string, options: ReadonlyArray<{ value: T, label: string }>): Promise<T> {
    this.say(question)
    options.forEach((o, i) => this.say(`  ${i + 1}) ${o.label}`))
    for (;;) {
      const picked = options[Number(await this.ask('> ')) - 1]
      if (picked) return picked.value
      this.say(`Type a number from 1 to ${options.length}.`)
    }
  }

  async confirm(question: string, defaultYes = true): Promise<boolean> {
    const answer = (await this.ask(`${question} ${defaultYes ? '[Y/n]' : '[y/N]'} `)).toLowerCase()
    return answer === '' ? defaultYes : answer.startsWith('y')
  }

  notice(message: string, url?: string, code?: string): void {
    this.say(message)
    if (url) this.say(`  Open: ${url}`)
    if (code) this.say(`  Code: ${code}`)
  }

  /** A sign-in flow's question. An empty answer declines it. */
  async prompt(kind: 'text' | 'secret' | 'select', message: string, options?: ReadonlyArray<{ value: string, label: string }>): Promise<string | null> {
    if (kind === 'select' && options) return this.choose(message, options)
    const answer = kind === 'secret' ? await this.secret(`${message} `) : await this.ask(`${message} `)
    return answer === '' ? null : answer
  }

  close(): void {
    this.rl.close()
  }
}
