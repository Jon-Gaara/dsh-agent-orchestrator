// Read DSH package.json version out of the installed app.asar (read-only probe).
import { openSync, readSync, closeSync } from 'node:fs'

const path = 'E:/Program Files/deepseek-harness/resources/app.asar'
const fd = openSync(path, 'r')
const head = Buffer.alloc(16)
readSync(fd, head, 0, 16, 0)
const headerPickleSize = head.readUInt32LE(4)
const headerStringSize = head.readUInt32LE(12)
console.log('headerPickleSize', headerPickleSize, 'headerStringSize', headerStringSize)

const hdr = Buffer.alloc(headerStringSize)
readSync(fd, hdr, 0, headerStringSize, 16)
const json = JSON.parse(hdr.toString('utf8'))
const base = 8 + headerPickleSize
const node = json.files.dsh.files['package.json']
const buf = Buffer.alloc(node.size)
readSync(fd, buf, 0, node.size, base + Number(node.offset))
const text = buf.toString('utf8')
console.log('name =', (text.match(/"name"\s*:\s*"([^"]+)"/) || [])[1])
console.log('version =', (text.match(/"version"\s*:\s*"([^"]+)"/) || [])[1])
const eng = text.match(/"engines"[\s\S]{0,160}/)
console.log('engines =', eng ? eng[0].replace(/\s+/g, ' ') : 'none')
closeSync(fd)
