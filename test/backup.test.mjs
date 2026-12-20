/** backup.ts 单测：digests 子目录（briefs/topics/index.json）与 companions 全量进包、恢复落位。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { runBackupZip, stageRestore, applyPendingRestore } = await import('../lib/backup.js')
const { zipEntries } = await import('../lib/core/zip.js')

test('backup: 快报子目录与伴随插件数据全量打包并可恢复', async () => {
  const src = mkdtempSync(join(tmpdir(), 'rnd-bak-src-'))
  const dst = mkdtempSync(join(tmpdir(), 'rnd-bak-dst-'))
  const out = mkdtempSync(join(tmpdir(), 'rnd-bak-out-'))
  try {
    mkdirSync(join(src, 'digests', 'briefs'), { recursive: true })
    mkdirSync(join(src, 'digests', 'topics'), { recursive: true })
    mkdirSync(join(src, 'companions', 'news-kuaixun'), { recursive: true })
    writeFileSync(join(src, 'prefs.json'), '{}')
    writeFileSync(join(src, 'digests', '2026-11-17-hourly.md'), '# hourly')
    writeFileSync(join(src, 'digests', 'briefs', '2026-11-17-kx-flash.md'), '# kx')
    writeFileSync(join(src, 'digests', 'topics', 't1.md'), '# topic')
    writeFileSync(join(src, 'digests', 'index.json'), '[]')
    writeFileSync(join(src, 'companions', 'news-kuaixun', 'kuaixun.db'), 'dbbytes')
    writeFileSync(join(src, 'companions', 'news-kuaixun', 'alerts.json'), '[]')
    // 假库桩：stageRestore 有 SQLite 完整性预检（魔数+探页，防坏档顶掉好库）——桩必须是真库
    const store = {
      dbFileSize: () => 1,
      snapshot: (f) => { const d = new DatabaseSync(f); d.exec('CREATE TABLE probe(t)'); d.close() },
    }
    const zip = await runBackupZip(src, store, out)
    const st = await stageRestore(dst, zip)
    assert.ok(st.files >= 6)
    assert.equal(applyPendingRestore(dst), true)
    assert.equal(readFileSync(join(dst, 'digests', 'briefs', '2026-11-17-kx-flash.md'), 'utf8'), '# kx')
    assert.equal(readFileSync(join(dst, 'digests', 'topics', 't1.md'), 'utf8'), '# topic')
    assert.equal(readFileSync(join(dst, 'digests', 'index.json'), 'utf8'), '[]')
    assert.equal(readFileSync(join(dst, 'companions', 'news-kuaixun', 'kuaixun.db'), 'utf8'), 'dbbytes')
    assert.equal(readFileSync(join(dst, 'companions', 'news-kuaixun', 'alerts.json'), 'utf8'), '[]')
    const restoredDb = join(dst, 'store.db')
    assert.ok(existsSync(restoredDb))
    const chk = new DatabaseSync(restoredDb, { readOnly: true })
    assert.ok(chk.prepare("SELECT name FROM sqlite_master WHERE name='probe'").get(), '恢复的 store.db 可开可查')
    chk.close()
  } finally {
    rmSync(src, { recursive: true, force: true })
    rmSync(dst, { recursive: true, force: true })
    rmSync(out, { recursive: true, force: true })
  }
})

test('backup: 坏 store.db（非 SQLite/截断）在 stageRestore 被拒且不留 pending', async () => {
  const dst = mkdtempSync(join(tmpdir(), 'rnd-bak-bad-'))
  const out = mkdtempSync(join(tmpdir(), 'rnd-bak-badout-'))
  try {
    // 手工造包：store.db 是垃圾字节（过不了魔数+探页双重门）
    const zipPath = join(out, 'bad.zip')
    writeFileSync(zipPath, zipEntries([{ name: 'store.db', data: Buffer.from('not a sqlite file at all') }]))
    await assert.rejects(() => stageRestore(dst, zipPath), /SQLite/)
    assert.equal(existsSync(join(dst, '.restore-pending')), false, '坏档不留 pending——下次启动不会误恢复')
    // applyPendingRestore 对残留坏档同样拒（纵深防御：pending 被手工放入坏档的场景）
    mkdirSync(join(dst, '.restore-pending'), { recursive: true })
    writeFileSync(join(dst, '.restore-pending', 'store.db'), Buffer.alloc(100))
    assert.equal(applyPendingRestore(dst), false)
    assert.equal(existsSync(join(dst, 'store.db')), false, '坏档不换进正式位置')
  } finally {
    rmSync(dst, { recursive: true, force: true })
    rmSync(out, { recursive: true, force: true })
  }
})
