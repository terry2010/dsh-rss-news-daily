/**
 * 备份/恢复：单文件 zip 打包 store.db + digests/ + prefs.json。
 * 恢复不热替换（sqlite 连接开着）——解压到 .restore-pending/，下次启动开库前覆盖写回。
 */
import { cpSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { zipEntries, unzipEntries } from './core/zip.js';
import { isSqliteFile } from './core/sqlite-store.js';
export const backupDirOf = (d) => join(d.replace(/^~(?=$|\/)/, homedir()));
const BACKUP_PREFIX = 'rss-backup-';
/** 超过此大小的库不再打 zip：readFileSync 整库→内存 zip→deflate 既撞 Buffer 上限（~4GB）
    又是纯同步 CPU+内存双杀。大库改走 WAL checkpoint + 旁车 .db 文件拷贝。 */
const BACKUP_ZIP_MAX_DB = 512 * 1024 ** 2; // 512MB
/** digests/companions 逐文件上限：伴随插件 sqlite 无界增长时整读进内存 zip = OOM 崩宿主。
    超限文件跳过+告警（备份仍产出其余部分），主库自身走 snapshot/旁车路径不受此限。 */
const BACKUP_FILE_MAX = 64 * 1024 ** 2;
const BACKUP_MEM_TOTAL_MAX = 384 * 1024 ** 2; // walk 阶段条目总内存上限
/** 打包数据目录：小库 → zip 内嵌 store.db；大库 → zip 只装元数据 + 旁车 rss-backup-<stamp>.db。
    按 keep 删最旧（zip 与其旁车一起清）。返回 zip 路径。 */
export async function runBackupZip(dataDir, store, destDir, keep = 7, log) {
    await mkdir(destDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
    const zipPath = join(destDir, `${BACKUP_PREFIX}${stamp}.zip`);
    const entries = [];
    const dbSize = store.dbFileSize?.() ?? 0;
    if (dbSize > 0 && dbSize <= BACKUP_ZIP_MAX_DB) {
        const tmpDb = join(destDir, `.rss-backup-${process.pid}-${Date.now()}.db`);
        store.snapshot?.(tmpDb); // 小库：VACUUM INTO 快照 + quick_check 预检
        if (existsSync(tmpDb)) {
            entries.push({ name: 'store.db', data: readFileSync(tmpDb) });
            await rm(tmpDb, { force: true }).catch(() => { });
        }
    }
    else if (dbSize > BACKUP_ZIP_MAX_DB && store.checkpointWal && store.dbPath) {
        // 大库：checkpoint(TRUNCATE) 把 WAL 并入主文件→主文件即一致快照点；
        // 异步文件拷贝走线程池 IO——不堵事件循环、不碰 Buffer 上限、不做 deflate CPU
        store.checkpointWal();
        await cp(store.dbPath, join(destDir, `${BACKUP_PREFIX}${stamp}.db`));
    }
    const prefsFile = join(dataDir, 'prefs.json');
    if (existsSync(prefsFile))
        entries.push({ name: 'prefs.json', data: readFileSync(prefsFile) });
    // walk 阶段条目统一过大小闸：单文件 64MB / 合计 384MB，超限跳过记 skipped
    let memBytes = 0;
    const skipped = [];
    const pushEntry = async (name, p) => {
        const st = await stat(p).catch(() => null);
        if (!st?.isFile())
            return;
        if (st.size > BACKUP_FILE_MAX || memBytes + st.size > BACKUP_MEM_TOTAL_MAX) {
            skipped.push(name);
            return;
        }
        memBytes += st.size;
        entries.push({ name, data: await readFile(p) });
    };
    // digests 递归打包：顶层日报/时段快报 .md + briefs/（自定义与注册类型快报）+ topics/（专题报告）+ index.json
    const ddir = join(dataDir, 'digests');
    if (existsSync(ddir)) {
        const walkMd = async (dir, prefix) => {
            for (const e of await readdir(dir, { withFileTypes: true })) {
                const p = join(dir, e.name);
                if (e.isDirectory())
                    await walkMd(p, `${prefix}${e.name}/`);
                else if (e.isFile())
                    await pushEntry(`digests/${prefix}${e.name}`, p);
            }
        };
        await walkMd(ddir, '');
    }
    // 伴随插件独立数据（companions/<provider>/…：独立 sqlite/alerts.json 等）——
    // 递归打包；journal_mode=DELETE 的单文件库无 WAL 伴生，整文件拷贝即一致快照
    const compDir = join(dataDir, 'companions');
    if (existsSync(compDir)) {
        const walk = async (dir, prefix) => {
            for (const e of await readdir(dir, { withFileTypes: true })) {
                const p = join(dir, e.name);
                if (e.isDirectory())
                    await walk(p, `${prefix}${e.name}/`);
                else if (e.isFile())
                    await pushEntry(`companions/${prefix}${e.name}`, p);
            }
        };
        await walk(compDir, '');
    }
    if (skipped.length)
        log?.warn(`backup skipped ${skipped.length} file(s) over size cap: ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? '…' : ''}`);
    writeFileSync(zipPath, zipEntries(entries));
    const zips = (await readdir(destDir)).filter((n) => n.startsWith(BACKUP_PREFIX) && n.endsWith('.zip')).sort();
    for (const old of zips.slice(0, Math.max(0, zips.length - Math.max(1, keep)))) {
        await rm(join(destDir, old), { force: true }).catch(() => { });
        await rm(join(destDir, old.replace(/\.zip$/, '.db')), { force: true }).catch(() => { }); // 连旁车一起清
    }
    return zipPath;
}
/** 解 zip 到 <dataDir>/.restore-pending/（整体覆盖留到下次启动前执行）。
    大库备份的 store.db 在旁车同名 .db 文件——一并搬进 pending。 */
export async function stageRestore(dataDir, zipPath) {
    const zf = backupDirOf(zipPath);
    // 压缩包体量先验：解压总量本就封顶 2GiB，包体超过它必被 unzip 拒——先拦下省得整包读进内存
    const zipSize = await stat(zf).then((s) => s.size, () => 0);
    if (zipSize > 2 * 1024 ** 3)
        throw new Error('备份包超过 2GiB——不是本插件的备份或已损坏');
    const entries = unzipEntries(readFileSync(zf));
    const sidecar = zf.replace(/\.zip$/i, '.db');
    const dbInZip = entries.find((e) => e.name === 'store.db');
    if (!dbInZip && !existsSync(sidecar))
        throw new Error('备份里没有 store.db（zip 或旁车 .db 都没有），不是本插件的备份包');
    const pending = join(dataDir, '.restore-pending');
    await rm(pending, { recursive: true, force: true });
    for (const e of entries) {
        // 防路径穿越：.. 片段/绝对路径/尾斜杠/反斜杠（Windows 分隔符）/盘符（C:）一律跳过
        if (e.name.includes('..') || e.name.startsWith('/') || e.name.endsWith('/') || e.name.includes('\\') || /^[a-zA-Z]:/.test(e.name))
            continue;
        const dest = join(pending, e.name);
        await mkdir(dirname(dest), { recursive: true });
        writeFileSync(dest, e.data);
    }
    if (!dbInZip)
        await cp(sidecar, join(pending, 'store.db'));
    // 魔数预检：坏档（截断/非 db）在动现有库之前就拒——否则 boot/热恢复都会把好库换成坏档再隔离清空；
    // pending 一并清掉，免得坏档留盘让每次启动都告警
    if (!isSqliteFile(join(pending, 'store.db'))) {
        await rm(pending, { recursive: true, force: true }).catch(() => { });
        throw new Error('备份包里的 store.db 不是有效的 SQLite 数据库——备份已损坏');
    }
    return { files: entries.length + (dbInZip ? 0 : 1) };
}
/** 启动时（开库前，同步）应用 pending 恢复：store.db/prefs.json 覆盖、digests 整体替换。 */
export function applyPendingRestore(dataDir, log) {
    const pending = join(dataDir, '.restore-pending');
    if (!existsSync(pending))
        return false;
    try {
        const pdb = join(pending, 'store.db');
        if (existsSync(pdb)) {
            // 魔数预检：pending 里的坏档不换——现有库原样保留，pending 留盘待人工处置（每次启动告警一次）
            if (!isSqliteFile(pdb)) {
                log?.warn('pending store.db failed sqlite check — keeping existing db, pending left for inspection');
                return false;
            }
            // 连带 WAL/SHM 清掉，避免旧日志混进恢复的库
            for (const ext of ['', '-wal', '-shm'])
                rmSync(join(dataDir, `store.db${ext}`), { force: true });
            // rename 同分区 O(1) 原子换名——copyFileSync 在 GB 级旁车库上是同步分钟级冻结
            renameSync(pdb, join(dataDir, 'store.db'));
        }
        const pp = join(pending, 'prefs.json');
        if (existsSync(pp))
            renameSync(pp, join(dataDir, 'prefs.json'));
        const pd = join(pending, 'digests');
        if (existsSync(pd)) {
            rmSync(join(dataDir, 'digests'), { recursive: true, force: true });
            cpSync(pd, join(dataDir, 'digests'), { recursive: true });
        }
        const pc = join(pending, 'companions');
        if (existsSync(pc)) {
            rmSync(join(dataDir, 'companions'), { recursive: true, force: true });
            cpSync(pc, join(dataDir, 'companions'), { recursive: true });
        }
        rmSync(pending, { recursive: true, force: true });
        log?.info('restore applied from pending stage');
        return true;
    }
    catch (e) {
        log?.warn(`restore apply failed: ${e}`);
        return false;
    }
}
//# sourceMappingURL=backup.js.map