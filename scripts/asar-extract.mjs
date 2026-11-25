import fs from 'fs';

const [,, asarPath, targetPath, outPath] = process.argv;
if (!asarPath || !targetPath) { console.error('Usage: node asar-extract.mjs <asar-path> <target-file-path> [out-file]'); process.exit(1); }

const fd = fs.openSync(asarPath, 'r');
const head = Buffer.alloc(16);
fs.readSync(fd, head, 0, 16, 0);
const jsonLen = head.readUInt32LE(12);
const jsonBuf = Buffer.alloc(jsonLen);
fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
fs.closeSync(fd);

const headerObj = JSON.parse(jsonBuf.toString('utf8'));

function findFile(node, parts, idx = 0) {
  if (!node.files || idx >= parts.length) return null;
  for (const [name, child] of Object.entries(node.files)) {
    if (name !== parts[idx]) continue;
    if (idx === parts.length - 1) {
      return (!child.files && child.offset !== undefined) ? child : null;
    }
    const found = findFile(child, parts, idx + 1);
    if (found) return found;
  }
  return null;
}

const parts = targetPath.split('/');
const info = findFile(headerObj, parts);
if (!info) {
  console.error(`Not found: ${targetPath}`);
  process.exit(1);
}

// Header region: 16-byte prefix + JSON header string. Offsets in the JSON
// are relative to the start of the data section (after the header).
const dataStart = 16 + jsonLen;
const absOffset = dataStart + parseInt(info.offset);
const buf = Buffer.alloc(info.size);
const f2 = fs.openSync(asarPath, 'r');
fs.readSync(f2, buf, 0, info.size, absOffset);
fs.closeSync(f2);

if (outPath) {
  fs.writeFileSync(outPath, buf);
  console.log(`Extracted ${targetPath} (${info.size} bytes) -> ${outPath}`);
} else {
  process.stdout.write(buf);
}