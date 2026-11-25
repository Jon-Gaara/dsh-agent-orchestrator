import fs from 'fs';

const [,, asarPath, search, outFile] = process.argv;
if (!asarPath) { console.error('Usage: node asar-list.mjs <asar-path> [search-substring] [out-file]'); process.exit(1); }

const fd = fs.openSync(asarPath, 'r');
const head = Buffer.alloc(16);
fs.readSync(fd, head, 0, 16, 0);
const jsonLen = head.readUInt32LE(12); // actual JSON string length (offset 12)
const jsonBuf = Buffer.alloc(jsonLen);
fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
fs.closeSync(fd);

const headerObj = JSON.parse(jsonBuf.toString('utf8'));

const hits = [];
function walk(node, prefix = '') {
  if (!node.files) return;
  for (const [name, child] of Object.entries(node.files)) {
    const p = prefix ? `${prefix}/${name}` : name;
    if (child.files) {
      walk(child, p);
    } else {
      if (!search || p.includes(search)) {
        hits.push({ p, size: child.size, offset: child.offset });
      }
    }
  }
}
walk(headerObj);
const lines = hits.map(h => `${h.p}\t${h.size}\t${h.offset}`);
const text = `${hits.length} hits\n${lines.join('\n')}`;
if (outFile) {
  fs.writeFileSync(outFile, text);
  console.log(`Wrote ${hits.length} hits to ${outFile}`);
} else {
  console.log(text);
}