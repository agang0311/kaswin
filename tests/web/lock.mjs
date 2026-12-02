// 钱包独占锁。同一钱包的重叠任务可能选中同一资金输入；同一节点可拒绝冲突方，
// 不同节点可能分别接收，仍须按所选链接受情况对账。
// 2026-11-14 的 rolling-web 早期失败就是这样产生的：两次套件重叠运行约 16 分钟，共用创建者钱包。
// 每个浏览器 profile 的页面只知道自己占用了哪些输入，看不到另一个 profile 的，所以只能在进程层面互斥。
// 2026-11-15：网页与 CLI 运行器已共享使用；锁只约束采用该锁的进程。
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const UNREADABLE_STALE_MS = 2000;

/** 取得钱包 `name` 的独占锁；已被存活的进程持有则抛错。返回 release()，进程退出/收到信号时也会自动释放。
 *  使用临时文件写入并 fsync 后原子 linkSync 建锁，消除 open('wx') 与 writeSync 之间的 0 字节空文件竞态，
 *  同时与既有 `.wallet-${name}.lock` JSON 格式 100% 兼容。 */
export function acquireWalletLock(dir, name, what) {
  fs.mkdirSync(dir, {recursive: true});
  const file = path.join(dir, `.wallet-${name}.lock`);
  const payload = {pid: process.pid, what, since: new Date().toISOString()};
  const body = JSON.stringify(payload);
  for (let attempt = 0; attempt < 3; attempt++) {
    const tmp = path.join(dir, `.wallet-${name}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeSync(fd, body);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.linkSync(tmp, file);
      const release = () => {
        try {
          const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (cur.pid === process.pid && cur.since === payload.since) fs.unlinkSync(file);
        } catch { /* already gone */ }
      };
      process.on('exit', release);
      for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { release(); process.exit(130); });
      return release;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let holder = null;
      let freshUnreadable = false;
      try {
        holder = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        try {
          const st = fs.statSync(file);
          if (Date.now() - st.mtimeMs < UNREADABLE_STALE_MS) freshUnreadable = true;
        } catch { /* vanished concurrently */ }
      }
      if (holder && alive(holder.pid)) {
        throw new Error(`钱包 ${name} 正被另一个运行占用（pid ${holder.pid}，${holder.what}，自 ${holder.since}）。` +
          '同一钱包的并发运行会选中同一个资金 UTXO，互相双花；请等它结束，或确认它已死后删除 ' + file);
      }
      if (freshUnreadable) {
        throw new Error(`钱包 ${name} 的锁文件正在由另一进程写入（${file}），请稍后重试。`);
      }
      try { fs.unlinkSync(file); } catch { /* raced with another cleaner: retry */ }
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* already unlinked or never created */ }
    }
  }
  throw new Error(`无法取得钱包锁 ${file}`);
}
