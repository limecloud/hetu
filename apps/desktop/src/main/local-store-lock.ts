import {chmod, lstat} from "node:fs/promises";
import {DatabaseSync} from "node:sqlite";
import {setTimeout as delay} from "node:timers/promises";

/** 宿主退出时由系统释放 SQLite 文件锁，业务数据仍保存在各自的存储。 */
export async function withLocalStoreLock<T>(file: string, run: () => Promise<T>,
  unsafeFile = "本机事务锁不是受管普通文件。"): Promise<T> {
  const metadata = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (metadata && (!metadata.isFile() || metadata.nlink !== 1))
    throw Error(unsafeFile);
  const database = new DatabaseSync(file);
  try {
    if (!metadata && process.platform !== "win32") await chmod(file, 0o600);
    const deadline = performance.now() + 10_000;
    for (;;) {
      try {
        database.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if ((error as {errcode?: number}).errcode !== 5 || performance.now() >= deadline) throw error;
        await delay(25);
      }
    }
    return await run();
  } finally {
    database.close();
  }
}
