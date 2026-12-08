import path from "node:path";
import {withLocalStoreLock} from "../local-store-lock.ts";

/** SQLite 持有系统文件锁，宿主退出后由系统释放。附件事实仍保存在原上传记录。 */
export function withAttachmentStoreLock<T>(root: string, run: () => Promise<T>): Promise<T> {
  return withLocalStoreLock(path.join(root, "activity-lock.sqlite"), run, "附件存储锁不是受管普通文件。");
}
