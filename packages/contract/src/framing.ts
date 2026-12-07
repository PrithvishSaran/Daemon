/** Newline-delimited JSON frames over a byte stream. */

export const MAX_FRAME_BYTES = 1024 * 1024

export function encodeFrame(message: unknown): string {
  return `${JSON.stringify(message)}\n`
}

/** Splits incoming chunks into parsed frames; throws on an oversized or malformed frame. */
export class FrameDecoder {
  private buffer = ''

  push(chunk: string): unknown[] {
    this.buffer += chunk
    const frames: unknown[] = []
    let newline = this.buffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      if (line.length > 0) frames.push(JSON.parse(line))
      newline = this.buffer.indexOf('\n')
    }
    if (this.buffer.length > MAX_FRAME_BYTES) throw new Error('frame too large')
    return frames
  }
}
