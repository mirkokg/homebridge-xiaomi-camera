// Port of go2rtc pkg/tutk/session16.go and session25.go
import { AsyncQueue, ClosedError } from '../util/queue.ts'

/** Where a session sends its (not yet transcoded) datagrams. */
export interface PacketWriter {
  write(b: Buffer): void
}

// Results of sessionRead / handleMsg (go2rtc conn.go constants).
export const msgUnknown = 0
export const msgError = 1
export const msgPing = 2
export const msgUnknownPing = 3
export const msgClientStart = 4
export const msgClientStart2 = 5
export const msgClientStartAck2 = 6
export const msgCommand = 7
export const msgCommandAck = 8
export const msgCounters = 9
export const msgMediaChunk = 10
export const msgMediaFrame = 11
export const msgMediaReorder = 12
export const msgMediaLost = 13
export const msgCh5 = 14
export const msgUnknown0007 = 15 // time sync without data?
export const msgUnknown0008 = 16 // time sync with data?
export const msgUnknown0010 = 17
export const msgUnknown0013 = 18
export const msgUnknown0900 = 19
export const msgUnknown0a08 = 20
export const msgUnknownCh1c = 21
export const msgDafang0012 = 22

export const magic = Buffer.from([0x04, 0x02, 0x19]) // include version 0x19
export const sdkVersion = Buffer.from([0x06, 0x00, 0x03, 0x03]) // 3.3.0.6

const msgHdrSize = 28
const cmdHdrSize = 24
const cmdHdrSize25 = 28

const u16 = (x: number) => x & 0xffff
const nowMs32 = () => Date.now() % 0x100000000

function bytes(...b: number[]) {
  return Buffer.from(b)
}

export interface Session {
  close(err?: Error): void
  clientStart(i: number, username: string, password: string): Buffer
  sendIOCtrl(ctrlType: number, ctrlData: Buffer): Buffer
  /** Undefined when the session version cannot send media. */
  sendFrameData(frameInfo: Buffer, frameData: Buffer): Buffer | undefined
  /** Raw IOCTRL payloads: uint32 LE ctrlType + data. */
  readonly rawCmd: AsyncQueue<Buffer>
  /** [frameInfo, frameData] */
  readonly rawPkt: AsyncQueue<[Buffer, Buffer]>
  sessionRead(chId: number, buf: Buffer): number
  sessionWrite(chId: number, buf: Buffer): void
}

export class Session16 implements Session {
  conn: PacketWriter
  sid16: Buffer

  readonly rawCmd = new AsyncQueue<Buffer>(10)
  readonly rawPkt = new AsyncQueue<[Buffer, Buffer]>(100)

  seqSendCh0 = 0
  seqSendCh1 = 0
  seqSendCmd1 = 0
  seqSendAud = 0

  waitFSeq = 0
  waitCSeq = 0
  waitSize = 0
  /** Assembled chunks (kept as a list to avoid quadratic copies). */
  waitData: Buffer[] = []
  waitLen = 0

  constructor(conn: PacketWriter, sid8: Buffer) {
    const sid16 = Buffer.alloc(16)
    sid8.copy(sid16, 8)
    sid8.copy(sid16, 0, 0, 2)
    sid16[4] = 0x0c
    this.conn = conn
    this.sid16 = sid16
  }

  close(err: Error = new ClosedError('tutk: session closed')) {
    this.rawCmd.close(err)
    this.rawPkt.close(err)
  }

  msg(size: number): Buffer {
    const b = Buffer.alloc(size)
    magic.copy(b)
    b[3] = 0x0a // connected stage
    b.writeUInt16LE(u16(size - 16), 4)
    bytes(0x07, 0x04, 0x21).copy(b, 8) // client request
    this.sid16.copy(b, 12)
    return b
  }

  protected resetWait() {
    this.waitData = []
    this.waitLen = 0
  }

  protected appendWait(b: Buffer) {
    if (!b.length) return
    this.waitData.push(Buffer.from(b))
    this.waitLen += b.length
  }

  clientStart(i: number, username: string, password: string): Buffer {
    const size = 566 + 32
    const msg = this.msg(size)

    // 0    00000b0000000000000000000000000022020000fcfc7284
    // 24   4d697373000000000000000000000000...
    // 281  636c69656e7400000000000000000000...
    // 538  0100000004000000fb071f000000000000000000000003000000000001000000
    const cmd = msg.subarray(msgHdrSize)
    bytes(0x00, 0x00, 0x0b, 0x00).copy(cmd)
    cmd.writeUInt16LE(size - 52, 16)
    if (i === 0) {
      cmd[18] = 1
    } else {
      cmd[1] = 0x20
    }
    cmd.writeUInt32LE(nowMs32(), 20)

    // important values for some cameras (not for df3)
    const data = cmd.subarray(cmdHdrSize)
    data.write(username, 0, 257, 'utf8')
    data.write(password, 257, data.length - 257, 'utf8')

    // 0100000004000000fb071f000000000000000000000003000000000001000000
    const cfg = data.subarray(257 + 257)
    // cfg[0] = 1 // 0 - simple proto, 1 - complex proto with "0Cxx" commands
    cfg[4] = 4
    bytes(0xfb, 0x07, 0x1f, 0x00).copy(cfg, 8)
    cfg[22] = 3
    return msg
  }

  sendIOCtrl(ctrlType: number, ctrlData: Buffer): Buffer {
    const dataSize = 4 + ctrlData.length
    const msg = this.msg(msgHdrSize + cmdHdrSize + dataSize)

    const cmd = msg.subarray(msgHdrSize)
    bytes(0x00, 0x70, 0x0b, 0x00).copy(cmd)

    this.seqSendCmd1 = u16(this.seqSendCmd1 + 1) // start from 1, important!
    cmd.writeUInt16LE(this.seqSendCmd1, 4)

    cmd.writeUInt16LE(u16(dataSize), 16)
    cmd.writeUInt32LE(nowMs32(), 20)

    const data = cmd.subarray(cmdHdrSize)
    data.writeUInt32LE(ctrlType >>> 0, 0)
    ctrlData.copy(data, 4)
    return msg
  }

  sendFrameData(frameInfo: Buffer, frameData: Buffer): Buffer | undefined {
    // -> 01030b001d0000008802000000002800b0020bf501000000 ... 4f4455412000000088020000030400001d000000000000000bf51f7a9b0100000000000000000000
    const n = frameData.length
    const dataSize = n + 8 + 32
    const msg = this.msg(msgHdrSize + cmdHdrSize + dataSize)

    // 0   01030b00  command + version
    // 4   1d000000  seq
    // 8   8802      media size (648)
    // 10  00000000
    // 14  2800      tail (pkt header) size?
    // 16  b002      size (648 + 8 + 32)
    // 18  0bf5      random msg id (unixms)
    // 20  01000000  fixed
    const cmd = msg.subarray(msgHdrSize)
    bytes(0x01, 0x03, 0x0b, 0x00).copy(cmd)
    cmd.writeUInt16LE(this.seqSendAud, 4)
    this.seqSendAud = u16(this.seqSendAud + 1)
    cmd.writeUInt16LE(u16(n), 8)
    cmd[14] = 0x28 // important!
    cmd.writeUInt16LE(u16(dataSize), 16)
    cmd.writeUInt16LE(Date.now() & 0xffff, 18)
    cmd[20] = 1

    const data = cmd.subarray(cmdHdrSize)
    frameData.copy(data)
    Buffer.from('ODUA\x20\x00\x00\x00', 'latin1').copy(data, n)
    frameInfo.copy(data, n + 8, 0, Math.min(frameInfo.length, 32))
    return msg
  }

  sessionRead(chId: number, cmd: Buffer): number {
    // Both channels use a fixed-size command header.
    if (cmd.length < cmdHdrSize) {
      if (chId === 0) return msgMediaLost
      return msgUnknown
    }

    if (chId !== 0) return this.handleCh1(cmd)

    // 0  01030800  command + version
    // 4  00000000  frame seq
    // 8  ac880100  total size
    // 12 6200      chunk seq
    // 14 2000      tail (pkt header) size
    // 16 cc00      size
    // 18 0000
    // 20 01000000  fixed

    switch (cmd[0]) {
      case 0x01: {
        let packet: [Buffer, Buffer]

        switch (cmd[1]) {
          case 0x03: {
            const frameSeq = cmd.readUInt16LE(4)
            const chunkSeq = cmd.readUInt16LE(12)
            const payloadSize = cmd.readUInt32LE(8)
            const hdrSize = cmd.readUInt16LE(14)

            if (chunkSeq === 0) {
              this.waitFSeq = frameSeq
              this.waitCSeq = 0
              this.resetWait()
              this.waitSize = payloadSize + hdrSize
            } else if (frameSeq !== this.waitFSeq || chunkSeq !== this.waitCSeq) {
              this.waitCSeq = 0
              return msgMediaLost
            }

            this.appendWait(cmd.subarray(24))
            if (this.waitLen < this.waitSize) {
              this.waitCSeq = u16(this.waitCSeq + 1)
              return msgMediaChunk
            }

            this.waitCSeq = 0

            // Every fragment repeats the frame layout. A malformed fragment may
            // declare sizes inconsistent with the first fragment or the assembled
            // buffer. Validate the total size before splitting the frame data.
            const size = payloadSize + hdrSize
            if (size !== this.waitSize || size !== this.waitLen) {
              this.resetWait()
              return msgMediaLost
            }

            const all = Buffer.concat(this.waitData, this.waitLen)
            packet = [all.subarray(payloadSize), all.subarray(0, payloadSize)]
            break
          }

          case 0x04: {
            const data = cmd.subarray(24)
            const hdrSize = cmd.readUInt16LE(14)
            if (hdrSize > data.length) return msgMediaLost
            packet = [Buffer.from(data.subarray(0, hdrSize)), Buffer.from(data.subarray(hdrSize))]
            break
          }

          default:
            return msgUnknown
        }

        if (!this.rawPkt.push(packet)) return msgError
        return msgMediaFrame
      }

      case 0x00:
        switch (cmd[1]) {
          case 0x70:
            // RecvIOCtrl expects at least a uint32 control type.
            if (cmd.length < cmdHdrSize + 4) return msgUnknown

            this.sessionWrite(0, this.msgAck0070(cmd))
            this.rawCmd.push(Buffer.from(cmd.subarray(24)))
            return msgCommand
          case 0x12:
            this.sessionWrite(0, this.msgAck0012(cmd))
            return msgDafang0012
          case 0x71:
            return msgCommandAck
        }
    }

    return msgUnknown
  }

  msgAck0070(msg28: Buffer): Buffer {
    // <- 00700800010000000000000000000000340000007625a02f ...
    // -> 00710800010000000000000000000000000000007625a02f
    const msg = this.msg(msgHdrSize + cmdHdrSize)
    const cmd = msg.subarray(msgHdrSize)
    bytes(0x00, 0x71).copy(cmd)
    msg28.copy(cmd, 2, 2, 6) // same version and seq
    msg28.copy(cmd, 20, 20, 24) // same msg random
    return msg
  }

  msgAck0012(msg28: Buffer): Buffer {
    // <- 001208000000000000000000000000000c00000000000000 020000000100000001000000
    // -> 00130b000000000000000000000000001400000000000000 0200000001000000010000000000000000000000
    const dataSize = 20
    const msg = this.msg(msgHdrSize + cmdHdrSize + dataSize)
    const cmd = msg.subarray(msgHdrSize)
    bytes(0x00, 0x13, 0x0b, 0x00).copy(cmd)
    cmd[16] = dataSize
    msg28.copy(cmd.subarray(cmdHdrSize), 0, cmdHdrSize)
    return msg
  }

  handleCh1(cmd: Buffer): number {
    // Channel 1 used for two-way audio. It's important:
    // - answer on 0000 command with exact config response (can't set simple proto)
    // - send 0012 command at start
    // - respond on every 0008 command for smooth playback
    if (cmd.length < 2) return msgUnknown
    const cid = (cmd[0] << 8) | cmd[1]
    switch (cid) {
      case 0x0000: // client start
        // msgAck0000 copies the last 32 bytes of the command payload.
        if (cmd.length < cmdHdrSize + 32) return msgUnknown
        this.sessionWrite(1, this.msgAck0000(cmd))
        this.sessionWrite(1, this.msg0012())
        return msgClientStart
      case 0x0007: // time sync without data
        this.sessionWrite(1, this.msgAck0007(cmd))
        return msgUnknown0007
      case 0x0008: // time sync with data
        this.sessionWrite(1, this.msgAck0008(cmd))
        return msgUnknown0008
      case 0x0013: // ack for 0012
        return msgUnknown0013
    }
    return msgUnknown
  }

  msgAck0000(msg28: Buffer): Buffer {
    // <- 000008000000000000000000000000001a0200004f47c714 ... 00000000000000000100000004000000fb071f00000000000000000000000300
    // -> 00140b00000000000000000000000000200000004f47c714     00000000000000000100000004000000fb071f00000000000000000000000300
    const cmdDataSize = 32
    const msg = this.msg(msgHdrSize + cmdHdrSize + cmdDataSize)
    const cmd = msg.subarray(msgHdrSize)
    bytes(0x00, 0x14, 0x0b, 0x00).copy(cmd)
    cmd[16] = cmdDataSize
    msg28.copy(cmd, 20, 20, 24) // request id (random)
    // Important to answer with same data.
    msg28.copy(cmd, cmdHdrSize, msg28.length - 32)
    return msg
  }

  msg0012(): Buffer {
    // -> 00120b000000000000000000000000000c00000000000000020000000100000001000000
    const dataSize = 12
    const msg = this.msg(msgHdrSize + cmdHdrSize + dataSize)
    const cmd = msg.subarray(msgHdrSize)
    bytes(0x00, 0x12, 0x0b, 0x00).copy(cmd)
    cmd[16] = dataSize
    const data = cmd.subarray(cmdHdrSize)
    data[0] = 2
    data[4] = 1
    data[9] = 1
    return msg
  }

  msgAck0007(_msg28: Buffer): Buffer {
    // <- 000708000000000000000000000000000c00000001000000000000001c551f7a00000000
    // -> 010a0b00000000000000000000000000000000000100000000000000
    const msg = this.msg(msgHdrSize + 28)
    const cmd = msg.subarray(msgHdrSize)
    bytes(0x01, 0x0a, 0x0b, 0x00).copy(cmd)
    cmd[20] = 1
    return msg
  }

  msgAck0008(msg28: Buffer): Buffer {
    // <- 000808000000000000000000000000000000f9f0010000000200000050f31f7a
    // -> 01090b0000000000000000000000000000000000010000000200000050f31f7a
    const msg = this.msg(msgHdrSize + 28)
    const cmd = msg.subarray(msgHdrSize)
    bytes(0x01, 0x09, 0x0b, 0x00).copy(cmd)
    msg28.copy(cmd, 20, 20, Math.min(msg28.length, 28))
    return msg
  }

  sessionWrite(chId: number, buf: Buffer) {
    switch (chId) {
      case 0:
        buf.writeUInt16LE(this.seqSendCh0, 6)
        this.seqSendCh0 = u16(this.seqSendCh0 + 1)
        break
      case 1:
        buf.writeUInt16LE(this.seqSendCh1, 6)
        this.seqSendCh1 = u16(this.seqSendCh1 + 1)
        buf[14] = 1 // channel
        break
    }
    this.conn.write(buf)
  }
}

export class Session25 extends Session16 {
  rb = new ReorderBuffer(5)

  seqSendCmd2 = 0
  seqSendCnt = 0

  seqRecvPkt0 = 0
  seqRecvPkt1 = 0
  seqRecvCmd2 = 0

  sendIOCtrl(ctrlType: number, ctrlData: Buffer): Buffer {
    const size = msgHdrSize + cmdHdrSize25 + 4 + ctrlData.length
    const msg = this.msg(size)

    // 0  0070      command
    // 2  0b00      version
    // 4  1000      seq
    // 6  0076      ???
    const cmd = msg.subarray(msgHdrSize)
    bytes(0x00, 0x70, 0x0b, 0x00).copy(cmd)
    cmd.writeUInt16LE(this.seqSendCmd1, 4)
    this.seqSendCmd1 = u16(this.seqSendCmd1 + 1)

    // 8  0070      command (second time)
    // 10 0300      seq
    // 12 0100      chunks count
    // 14 0000      chunk seq (starts from 0)
    // 16 5500      size
    // 18 0000      random msg id (always 0)
    // 20 03000000  seq (second time)
    // 24 00000000
    // 28 01010000  ctrlType
    cmd[9] = 0x70
    cmd[12] = 1
    cmd.writeUInt16LE(u16(size - 52), 16)

    cmd.writeUInt16LE(this.seqSendCmd2, 10)
    cmd.writeUInt16LE(this.seqSendCmd2, 20)
    this.seqSendCmd2 = u16(this.seqSendCmd2 + 1)

    const data = cmd.subarray(28)
    data.writeUInt32LE(ctrlType >>> 0, 0)
    ctrlData.copy(data, 4)
    return msg
  }

  sendFrameData(_frameInfo: Buffer, _frameData: Buffer): Buffer | undefined {
    return undefined
  }

  sessionRead(chId: number, cmd: Buffer): number {
    if (chId !== 0) return this.handleCh1(cmd)
    if (cmd.length < 2) return msgUnknown

    switch (cmd[0]) {
      case 0x03:
      case 0x05:
      case 0x07: {
        let res = msgUnknown
        let next: Buffer | undefined = cmd
        for (let i = 0; next; i++) {
          res = this.handleChunk(next, i === 0)
          next = this.rb.pop()
        }
        return res
      }

      case 0x00:
        if (cmd.length < 4) return msgUnknown
        this.sessionWrite(0, this.msgAckCounters())
        this.seqRecvCmd2 = cmd.readUInt16LE(2)

        switch (cmd[1]) {
          case 0x10:
            return msgUnknown0010 // unknown
          case 0x21:
            return msgClientStartAck2
          case 0x70:
            if (cmd.length < cmdHdrSize25 + 4) return msgUnknown
            this.rawCmd.push(Buffer.from(cmd.subarray(28)))
            return msgCommand // cmd from camera
          case 0x71:
            return msgCommandAck
        }
        break

      case 0x09: {
        // off  sample
        // 0    09000b00  cmd1
        // 4    0d000000  seqCmd1
        // 12   0000      seqRecvCmd2
        if (cmd.length < 14) return msgUnknown
        const seq = cmd.readUInt16LE(12)
        if (this.seqSendCmd1 > seq) return msgCommandAck
        return msgCounters
      }

      case 0x0a:
        // seq sample
        // 0   0a080b00
        // 4   03000000
        // 8   e2043200
        // 12  01000000
        if (cmd.length < 10) return msgUnknown
        this.sessionWrite(0, this.msgAck0A08(cmd))
        return msgUnknown0a08
    }

    return msgUnknown
  }

  handleChunk(cmd: Buffer, checkSeq: boolean): number {
    let cmd2: Buffer

    const flags = cmd[1]
    if ((flags & 0b1000) === 0) {
      // off sample
      // 0   0700      command
      // 2   0b00      version
      // 4   2700      seq
      // 6   0000      ???
      // 8   0700      command (second time)
      // 10  1400      seq
      // 12  1300      chunks count per this frame
      // 14  1100      chunk seq, starts from 0 (0x20 for last chunk)
      // 16  0004      frame data size
      // 18  0000      random msg id (always 0)
      // 20  02000000  previous frame seq, starts from 0
      // 24  03000000  current frame seq, starts from 1
      cmd2 = cmd.subarray(8)
    } else {
      // off sample
      // 0   070d0b00
      // 4   30000000
      // 8   5c965500  ???
      // 12  ffff0000  ???
      // 16  0701      fixed command
      // 18  190001002000a802000006000000070000000
      cmd2 = cmd.subarray(16)
    }
    if (cmd2.length < 20) return msgMediaLost

    const seq = cmd2.readUInt16LE(2)

    if (checkSeq) {
      if (this.rb.check(seq)) {
        this.rb.next()
      } else {
        this.rb.push(seq, cmd)
        return msgMediaReorder
      }
    }

    // Check if this is first chunk for frame.
    // Handle protocol bug "0x20 chunk seq for last chunk" and sometimes
    // "0x20 chunk seq for first chunk if only one chunk".
    if (cmd2.readUInt16LE(6) === 0 || cmd2.readUInt16LE(4) === 1) {
      this.resetWait()
      this.waitCSeq = seq
    } else if (seq !== this.waitCSeq) {
      return msgMediaLost
    }

    this.appendWait(cmd2.subarray(20))

    if ((flags & 0b0001) === 0) {
      this.waitCSeq = u16(this.waitCSeq + 1)
      return msgMediaChunk
    }

    this.seqRecvPkt1 = seq
    this.sessionWrite(0, this.msgAckCounters())

    if (this.waitLen < 32) {
      this.resetWait()
      return msgMediaLost
    }
    const all = Buffer.concat(this.waitData, this.waitLen)
    const n = all.length - 32
    this.resetWait()

    if (!this.rawPkt.push([all.subarray(n), all.subarray(0, n)])) return msgError
    return msgMediaFrame
  }

  msgAckCounters(): Buffer {
    const msg = this.msg(msgHdrSize + cmdHdrSize)

    // off  sample
    // 0    09000b00  cmd1
    // 4    2700      seqCmd1
    // 6    0000
    // 8    1300      seqRecvPkt0
    // 10   2600      seqRecvPkt1
    // 12   0400      seqRecvCmd2
    // 14   00000000
    // 18   1400      seqSendCnt
    // 20   d91a      random
    // 22   0000
    const cmd = msg.subarray(msgHdrSize)
    bytes(0x09, 0x00, 0x0b, 0x00).copy(cmd)

    cmd.writeUInt16LE(this.seqSendCmd1, 4)
    this.seqSendCmd1 = u16(this.seqSendCmd1 + 1)

    // seqRecvPkt0 stores previous value of seqRecvPkt1
    // don't understand why this needs
    cmd.writeUInt16LE(this.seqRecvPkt0, 8)
    this.seqRecvPkt0 = this.seqRecvPkt1
    cmd.writeUInt16LE(this.seqRecvPkt1, 10)
    cmd.writeUInt16LE(this.seqRecvCmd2, 12)

    cmd.writeUInt16LE(this.seqSendCnt, 18)
    this.seqSendCnt = u16(this.seqSendCnt + 1)
    cmd.writeUInt16LE(Date.now() & 0xffff, 20)
    return msg
  }

  handleCh1(cmd: Buffer): number {
    if (cmd.length < 2) return msgUnknown
    const cid = (cmd[0] << 8) | cmd[1]
    switch (cid) {
      case 0x0000: // client start
        return msgClientStart
      case 0x0007: // time sync without data
        this.sessionWrite(1, this.msgAck0007(cmd))
        return msgUnknown0007
      case 0x0020: // client start2
        if (cmd.length < 24) return msgUnknown
        this.sessionWrite(1, this.msgAck0020(cmd))
        return msgClientStart2
      case 0x0900:
        return msgUnknown0900
      case 0x0a08:
        return msgUnknown0a08
    }
    return msgUnknown
  }

  msgAck0020(msg28: Buffer): Buffer {
    const cmdDataSize = 36
    const msg = this.msg(msgHdrSize + cmdHdrSize25 + cmdDataSize)

    const cmd = msg.subarray(msgHdrSize)
    bytes(0x00, 0x21, 0x0b, 0x00).copy(cmd)
    cmd[16] = cmdDataSize
    msg28.copy(cmd, 20, 20, 24) // request id (random)

    // 0  00000000
    // 4  00010001
    // 8  01000000
    // 12 04000000
    // 16 fb071f00
    // 20 00000000
    // 24 00000000
    // 28 00000300
    // 32 01000000
    const data = cmd.subarray(cmdHdrSize25)
    data[5] = 1
    data[7] = 1
    data[8] = 1
    data[12] = 4
    bytes(0xfb, 0x07, 0x1f, 0x00).copy(data, 16)
    data[30] = 3
    data[32] = 1
    return msg
  }

  msgAck0A08(msg28: Buffer): Buffer {
    // <- 0a080b005b0000000b51590002000000
    // -> 0b000b00000001000b5103000300000000000000
    const msg = this.msg(msgHdrSize + 20)
    const cmd = msg.subarray(msgHdrSize)
    bytes(0x0b, 0x00, 0x0b, 0x00).copy(cmd)
    msg28.copy(cmd, 8, 8, 10)
    return msg
  }
}

/** ReorderBuffer used for UDP incoming data. Because the order of the packets may be mixed up. */
export class ReorderBuffer {
  buf = new Map<number, Buffer>()
  seq = 0
  size: number

  constructor(size: number) {
    this.size = size
  }

  /** True if this is the seq we are waiting for. */
  check(seq: number) {
    return seq === this.seq
  }

  next() {
    this.seq = u16(this.seq + 1)
  }

  /** How many free slots are in the buffer. */
  available() {
    return this.size - this.buf.size
  }

  /** Push new item to buffer. Important! There is no buffer full check here. */
  push(seq: number, data: Buffer) {
    this.buf.set(seq, Buffer.from(data))
  }

  /** Pops the next item in order; drops missing items when the buffer is full. */
  pop(): Buffer | undefined {
    for (;;) {
      const data = this.buf.get(this.seq)
      if (data) {
        this.buf.delete(this.seq)
        this.next()
        return data
      }
      if (this.available() > 0) return undefined
      this.next() // drop item
    }
  }
}
