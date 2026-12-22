import { Plugin, TFolder, normalizePath } from "obsidian";
import {
    createDefaultSettings,
    DidaSyncNotesSettings,
    IssueAction,
    LastRun,
    RuntimeStatus,
    SyncStore
} from "./types";
import { DidaApiClient } from "./api";
import { ObsidianVaultAdapter } from "./obsidianVault";
import { DidaNotesSyncer } from "./sync";
import { DidaSyncNotesSettingTab } from "./settings";
import { normalizeFolderPath } from "./noteFormat";

function errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message || error.name;
    return String(error ?? "未知错误");
}

function makeId(prefix: string): string {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export default class DidaSyncNotesPlugin extends Plugin {
    settings: DidaSyncNotesSettings = createDefaultSettings();
    status: RuntimeStatus = { phase: "idle", message: "", tone: "neutral" };
    private syncer!: DidaNotesSyncer;
    private syncing = false;
    private resolving = false;
    private refreshing = false;
    private listeners = new Set<() => void>();

    async onload(): Promise<void> {
        await this.loadSettings();
        const plugin = this;
        const vault = new ObsidianVaultAdapter(this.app);
        const store: SyncStore = {
            get settings() {
                return plugin.settings;
            },
            save: async () => {
                await plugin.saveSettings();
            }
        };
        this.syncer = new DidaNotesSyncer(vault, store);
        this.status = {
            phase: "idle",
            message: this.settings.lastRun?.message || "",
            tone: this.settings.lastRun?.tone || "neutral"
        };

        this.addCommand({
            id: "sync-dida-notes",
            name: "同步滴答笔记",
            callback: () => {
                void this.syncNow();
            }
        });
        this.addSettingTab(new DidaSyncNotesSettingTab(this.app, this));
    }

    async loadSettings(): Promise<void> {
        const data = await this.loadData();
        const settings = Object.assign(createDefaultSettings(), data || {});
        settings.mappings = Array.isArray(settings.mappings) ? settings.mappings : [];
        settings.remoteProjects = Array.isArray(settings.remoteProjects) ? settings.remoteProjects : [];
        settings.records = Array.isArray(settings.records) ? settings.records : [];
        settings.issues = Array.isArray(settings.issues) ? settings.issues : [];
        settings.ignoredWarnings = Array.isArray(settings.ignoredWarnings) ? settings.ignoredWarnings : [];
        settings.apiToken = typeof settings.apiToken === "string" ? settings.apiToken : "";
        this.settings = settings;
    }

    async saveSettings(): Promise<void> {
        await this.saveData(this.settings);
    }

    isBusy(): boolean {
        return this.syncing || this.resolving || this.refreshing;
    }

    isSyncing(): boolean {
        return this.syncing;
    }

    onChange(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private notify(): void {
        for (const listener of Array.from(this.listeners)) {
            try {
                listener();
            } catch (error) {
                console.error("DidaSync Notes listener error", error);
            }
        }
    }

    private async persistLastRun(message: string, tone: LastRun["tone"]): Promise<void> {
        this.settings.lastRun = {
            message,
            tone,
            finishedAt: new Date().toISOString()
        };
        this.status = { phase: "idle", message, tone };
        await this.saveSettings();
    }

    private async setError(message: string): Promise<void> {
        await this.persistLastRun(message, "error");
        this.notify();
    }

    private formatSummary(summary: Awaited<ReturnType<DidaNotesSyncer["syncAll"]>>): string {
        const parts: string[] = [];
        if (summary.pulled) parts.push(`拉取 ${summary.pulled}`);
        if (summary.pushed) parts.push(`推送 ${summary.pushed}`);
        if (summary.deletedLocal) parts.push(`删除本地 ${summary.deletedLocal}`);
        if (summary.deletedRemote) parts.push(`删除云端 ${summary.deletedRemote}`);
        const problems = summary.warnings + summary.conflicts + summary.errors;
        let message = parts.length
            ? `同步完成：${parts.join("，")}`
            : "同步完成：已是最新";
        if (problems) message += `；待处理问题 ${problems} 个`;
        return message;
    }

    async syncNow(): Promise<void> {
        if (this.isBusy()) return;
        this.syncing = true;
        this.status = { phase: "syncing", message: "正在同步滴答笔记…", tone: "neutral" };
        this.notify();
        try {
            const api = new DidaApiClient(this.settings.apiToken);
            const summary = await this.syncer.syncAll(api, {
                onProgress: () => {
                    this.notify();
                }
            });
            const message = this.formatSummary(summary);
            const tone: LastRun["tone"] = (
                summary.errors > 0 || summary.conflicts > 0 || summary.warnings > 0
            ) ? "warning" : "success";
            await this.persistLastRun(message, tone);
        } catch (error) {
            await this.persistLastRun(`同步失败：${errorMessage(error)}`, "error");
        } finally {
            this.syncing = false;
            this.notify();
        }
    }

    async refreshProjects(): Promise<void> {
        if (this.isBusy()) return;
        const token = this.settings.apiToken.trim();
        if (!token) {
            await this.setError("请先填写滴答清单 API 口令");
            return;
        }
        this.refreshing = true;
        this.status = { phase: "syncing", message: "正在读取滴答笔记清单…", tone: "neutral" };
        this.notify();
        try {
            const api = new DidaApiClient(token);
            const projects = await api.listProjects();
            this.settings.remoteProjects = projects
                .filter((project) => project.kind === "NOTE")
                .map((project) => ({
                    id: project.id,
                    name: project.name,
                    kind: project.kind,
                    viewMode: project.viewMode
                }));
            await this.persistLastRun(
                `已读取 ${this.settings.remoteProjects.length} 个滴答笔记清单`,
                "success"
            );
        } catch (error) {
            await this.persistLastRun(`读取清单失败：${errorMessage(error)}`, "error");
        } finally {
            this.refreshing = false;
            this.notify();
        }
    }

    getVaultFolders(): string[] {
        return this.app.vault.getAllLoadedFiles()
            .filter((file): file is TFolder => (
                file instanceof TFolder
                && !!file.path
                && file.path !== "/"
                && file.path !== "."
            ))
            .map((folder) => folder.path)
            .sort((a, b) => a.localeCompare(b));
    }

    private async ensureProjectsLoaded(): Promise<void> {
        if (this.settings.remoteProjects.length) return;
        const token = this.settings.apiToken.trim();
        if (!token) return;
        try {
            const api = new DidaApiClient(token);
            const projects = await api.listProjects();
            this.settings.remoteProjects = projects
                .filter((project) => project.kind === "NOTE")
                .map((project) => ({
                    id: project.id,
                    name: project.name,
                    kind: project.kind,
                    viewMode: project.viewMode
                }));
            await this.saveSettings();
        } catch (_error) {
            // The visible refresh action reports the error in the status bar.
        }
    }

    async addMapping(): Promise<void> {
        if (this.isBusy()) return;
        await this.ensureProjectsLoaded();
        const usedFolders = new Set(this.settings.mappings.map((mapping) => mapping.folder.toLowerCase()));
        const folder = this.getVaultFolders().find((candidate) =>
            !usedFolders.has(candidate.toLowerCase())
        );
        const project = this.settings.remoteProjects.find((candidate) =>
            !this.settings.mappings.some((mapping) => mapping.projectId === candidate.id)
        );
        if (!folder || !project) {
            await this.setError(
                this.settings.remoteProjects.length
                    ? "没有可用的 Obsidian 文件夹或滴答笔记清单"
                    : "没有可用的滴答笔记清单，请先填写口令并刷新清单"
            );
            return;
        }
        this.settings.mappings.push({
            id: makeId("map"),
            folder: normalizePath(folder),
            projectId: project.id
        });
        await this.saveSettings();
        this.notify();
    }

    private dropMappingState(mappingId: string): void {
        this.settings.records = this.settings.records.filter((record) => record.mappingId !== mappingId);
        this.settings.issues = this.settings.issues.filter((issue) => issue.mappingId !== mappingId);
        this.settings.ignoredWarnings = this.settings.ignoredWarnings.filter((key) =>
            !key.startsWith(`warning|${mappingId}|`)
        );
    }

    async updateMapping(
        id: string,
        patch: { folder?: string; projectId?: string }
    ): Promise<{ ok: boolean; message?: string }> {
        const mapping = this.settings.mappings.find((item) => item.id === id);
        if (!mapping) return { ok: false, message: "对应关系已不存在" };
        if (this.isBusy()) return { ok: false, message: "正在同步，请稍后再试" };
        const nextFolder = patch.folder !== undefined
            ? normalizeFolderPath(patch.folder)
            : mapping.folder;
        const nextProjectId = patch.projectId !== undefined
            ? patch.projectId
            : mapping.projectId;
        if (!nextFolder || !nextProjectId) {
            const message = "文件夹和滴答笔记清单都必须选择";
            await this.setError(message);
            return { ok: false, message };
        }
        const duplicateFolder = this.settings.mappings.some((item) =>
            item.id !== id && item.folder.toLowerCase() === nextFolder.toLowerCase()
        );
        if (duplicateFolder) {
            const message = "这个 Obsidian 文件夹已经被另一条对应关系使用";
            await this.setError(message);
            return { ok: false, message };
        }
        const duplicateProject = this.settings.mappings.some((item) =>
            item.id !== id && item.projectId === nextProjectId
        );
        if (duplicateProject) {
            const message = "这个滴答笔记清单已经被另一条对应关系使用";
            await this.setError(message);
            return { ok: false, message };
        }
        if (mapping.folder === nextFolder && mapping.projectId === nextProjectId) {
            return { ok: true };
        }
        mapping.folder = nextFolder;
        mapping.projectId = nextProjectId;
        // Changing the binding must never turn old paired files into deletions.
        this.dropMappingState(id);
        await this.saveSettings();
        this.notify();
        return { ok: true };
    }

    async removeMapping(id: string): Promise<void> {
        if (this.isBusy()) return;
        this.settings.mappings = this.settings.mappings.filter((mapping) => mapping.id !== id);
        this.dropMappingState(id);
        await this.saveSettings();
        this.notify();
    }

    async ignoreIssue(issueId: string): Promise<void> {
        if (this.isBusy()) return;
        await this.syncer.ignoreWarning(issueId);
        this.notify();
    }

    async renameWarning(issueId: string, input: string): Promise<{ ok: boolean; message: string }> {
        if (this.isBusy()) return { ok: false, message: "正在同步，请稍后再试" };
        const result = await this.syncer.renameWarningFile(issueId, input);
        if (result.ok) this.notify();
        return result;
    }

    async resolveIssue(issueId: string, action: IssueAction): Promise<void> {
        if (this.isBusy()) return;
        this.resolving = true;
        this.status = {
            phase: "syncing",
            message: action === "delete-local" ? "正在删除本地版本…" : "正在用本地版本覆盖云端…",
            tone: "neutral"
        };
        this.notify();
        let needsSync = false;
        try {
            const api = new DidaApiClient(this.settings.apiToken);
            const result = await this.syncer.resolveIssue(issueId, action, api);
            needsSync = !!result.needsSync;
            if (!needsSync) {
                await this.persistLastRun(result.message, "success");
            }
        } catch (error) {
            await this.persistLastRun(`处理失败：${errorMessage(error)}`, "error");
        } finally {
            this.resolving = false;
        }
        if (needsSync) {
            await this.syncNow();
        } else {
            this.notify();
        }
    }
}
