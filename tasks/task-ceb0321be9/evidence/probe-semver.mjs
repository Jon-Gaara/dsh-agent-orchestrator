// 只读探针：核对 engines.dsh 的 semver 区间是否覆盖本机 DSH 版本（0.2.3-alpha.2）。
import { createRequire } from 'node:module'
const require = createRequire('E:/AIWork/Deepseek/SuperAgent/node_modules/.pnpm/semver@7.8.6/node_modules/')
const semver = require('semver')
const range = '^0.2.1-alpha.2'
for (const v of ['0.2.1-alpha.2', '0.2.1', '0.2.2-rc.3', '0.2.2', '0.2.3-alpha.2', '0.2.3']) {
  console.log(
    v.padEnd(16),
    'default=', semver.satisfies(v, range),
    'includePrerelease=', semver.satisfies(v, range, { includePrerelease: true }),
  )
}
