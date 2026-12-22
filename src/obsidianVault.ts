import { App, TFile, TFolder } from "obsidian";
import { LocalFileInfo, VaultAdapter } from "./types";
import { isPathUnderFolder, normalizeFolderPath } from "./noteFormat";

export class ObsidianVaultAdapter implements VaultAdapter {
    constructor(private app: App) {}

    private fileAt(path: string): TFile {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) {
            throw new Error(`找不到本地文件：${path}`);
        }
        return file;
    }

    async listMarkdownFiles(folder: string): Promise<LocalFileInfo[]> {
        const parent = normalizeFolderPath(folder);
        if (!parent) {
            throw new Error("同步目录不能是仓库根目录");
        }
        return this.app.vault.getMarkdownFiles()
            .filter((file) => isPathUnderFolder(file.path, parent))
            .map((file) => ({
                path: file.path,
                stem: file.basename,
                mtime: file.stat?.mtime ?? 0
            }));
    }

    async read(path: string): Promise<string> {
        return this.app.vault.cachedRead(this.fileAt(path));
    }

    async write(path: string, content: string): Promise<void> {
        await this.app.vault.modify(this.fileAt(path), content);
    }

    async create(path: string, content: string): Promise<void> {
        await this.app.vault.create(path, content);
    }

    async trash(path: string): Promise<void> {
        await this.app.fileManager.trashFile(this.fileAt(path));
    }

    async rename(oldPath: string, newPath: string): Promise<void> {
        await this.app.fileManager.renameFile(this.fileAt(oldPath), newPath);
    }

    exists(path: string): boolean {
        return this.app.vault.getAbstractFileByPath(path) !== null;
    }

    folderExists(folder: string): boolean {
        const normalized = normalizeFolderPath(folder);
        if (!normalized) return false;
        return this.app.vault.getAbstractFileByPath(normalized) instanceof TFolder;
    }
}
