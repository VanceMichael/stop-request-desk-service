import { readFile } from 'node:fs/promises'

const records = JSON.parse(await readFile(new URL('../samples/records.json', import.meta.url), 'utf8'))
const table = process.argv[2]
if (table && !Object.hasOwn(records, table)) {
  process.stderr.write('找不到这组资料。\n')
  process.exitCode = 1
} else {
  process.stdout.write(JSON.stringify(table ? records[table] : records, null, 2) + '\n')
}
