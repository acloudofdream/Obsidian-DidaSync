import { App, ButtonComponent, PluginSettingTab, Setting, setIcon } from "obsidian";
import type DidaSyncNotesPlugin from "./main";
import { Mapping, RemoteProject, SyncIssue } from "./types";
import { stemOfPath } from "./noteFormat";

export class DidaSyncNotesSettingTab extends PluginSettingTab {
    private expanded = new Set<string>();
    private renameErrors = new Map<string, string>();
    private unsubscribe?: () => void;

    constructor(app: App, private plugin: DidaSyncNotesPlugin) {
        super(app, plugin);
    }

    hide(): void {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
    }

    display(): void {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.addClass("dsn-settings");
        this.unsubscribe?.();
        this.unsubscribe = this.plugin.onChange(() => {
            if (this.containerEl.isConnected) this.display();
        });

        this.renderHeader(containerEl);
        this.renderStatus(containerEl);
        this.renderToken(containerEl);
        this.renderMappings(containerEl);
    }

    private renderHeader(container: HTMLElement): void {
        const header = container.createDiv({ cls: "dsn-header" });
        const title = header.createDiv({ cls: "dsn-header-text" });
        title.createEl("h2", { cls: "dsn-title", text: "DidaSync Notes" });
        title.createDiv({
            cls: "dsn-subtitle",
            text: "只做一件事：在 Obsidian 与滴答「笔记清单」之间双向同步 Markdown。"
        });
        const syncButton = header.createEl("button", {
            cls: "mod-cta dsn-sync-btn",
            text: this.plugin.isSyncing() ? "同步中…" : "立即同步"
        });
        syncButton.disabled = this.plugin.isBusy();
        syncButton.onclick = () => {
            void this.plugin.syncNow();
        };
    }

    private renderStatus(container: HTMLElement): void {
        const status = this.plugin.status;
        if (!status.message) return;
        const el = container.createDiv({ cls: `dsn-status dsn-status-${status.tone}` });
        const icon = el.createSpan({ cls: "dsn-status-icon" });
        const iconName = status.phase === "syncing"
            ? "loader"
            : status.tone === "error"
                ? "x-circle"
                : status.tone === "warning"
                    ? "alert-triangle"
                    : status.tone === "success"
                        ? "check-circle"
                        : "info";
        setIcon(icon, iconName);
        el.createSpan({ cls: "dsn-status-text", text: status.message });
    }

    private renderToken(container: HTMLElement): void {
        const card = container.createDiv({ cls: "dsn-card" });
        card.createEl("h3", { cls: "dsn-card-title", text: "滴答清单 API 口令" });
        card.createDiv({
            cls: "dsn-card-desc",
            text: "口令只保存在本机插件数据中，不会写入笔记或提交到仓库。不使用 OAuth。"
        });
        let input: HTMLInputElement | undefined;
        let showButton: ButtonComponent | undefined;
        new Setting(card)
            .setName("API 口令")
            .setDesc("在滴答开放平台创建的应用口令，需要读取和写入笔记的权限。")
            .addText((text) => {
                input = text.inputEl;
                text.inputEl.type = "password";
                text.inputEl.placeholder = "dp_...";
                text.inputEl.autocomplete = "off";
                text.inputEl.spellcheck = false;
                text.inputEl.addClass("dsn-token-input");
                text.setValue(this.plugin.settings.apiToken);
                text.onChange(async (value) => {
                    this.plugin.settings.apiToken = value.trim();
                    await this.plugin.saveSettings();
                });
            })
            .addButton((button) => {
                showButton = button;
                button.setButtonText("显示");
                button.onClick(() => {
                    if (!input || !showButton) return;
                    const showing = input.type === "text";
                    input.type = showing ? "password" : "text";
                    showButton.setButtonText(showing ? "显示" : "隐藏");
                });
            })
            .addButton((button) => {
                button.setButtonText("刷新清单");
                button.setDisabled(this.plugin.isBusy());
                button.onClick(async () => {
                    button.setDisabled(true);
                    await this.plugin.refreshProjects();
                });
            });
    }

    private renderMappings(container: HTMLElement): void {
        const section = container.createDiv({ cls: "dsn-card" });
        const header = section.createDiv({ cls: "dsn-section-header" });
        const title = header.createDiv({ cls: "dsn-section-title" });
        title.createEl("h3", { cls: "dsn-card-title", text: "同步对应" });
        title.createDiv({
            cls: "dsn-card-desc",
            text: "一个 Obsidian 文件夹 ↔ 一个滴答笔记清单；可添加多对。同步会递归处理文件夹里的所有 Markdown。"
        });
        const addButton = header.createEl("button", {
            cls: "dsn-add-btn",
            text: "新增对应"
        });
        addButton.disabled = this.plugin.isBusy();
        addButton.onclick = () => {
            void this.plugin.addMapping();
        };

        const mappings = this.plugin.settings.mappings;
        if (!mappings.length) {
            section.createDiv({
                cls: "dsn-empty",
                text: "还没有对应关系。填写口令并刷新清单后，点“新增对应”开始同步。"
            });
            return;
        }
        const list = section.createDiv({ cls: "dsn-mapping-list" });
        for (const mapping of mappings) {
            this.renderMapping(list, mapping);
        }
        section.createDiv({
            cls: "dsn-footnote",
            text: "更改或删除对应关系只影响绑定，不会删除任何笔记。"
        });
    }

    private renderMapping(list: HTMLElement, mapping: Mapping): void {
        const issues = this.plugin.settings.issues
            .filter((issue) => issue.mappingId === mapping.id)
            .sort((a, b) => {
                if (a.severity !== b.severity) return a.severity === "error" ? -1 : 1;
                return b.updatedAt - a.updatedAt;
            });
        const card = list.createDiv({ cls: "dsn-mapping-card" });
        const row = card.createDiv({ cls: "dsn-mapping-row" });

        const folderGroup = row.createDiv({ cls: "dsn-mapping-field" });
        folderGroup.createEl("label", { cls: "dsn-field-label", text: "Obsidian 文件夹" });
        const folderSelect = folderGroup.createEl("select", { cls: "dropdown dsn-select" });
        const usedFolders = new Set(
            this.plugin.settings.mappings
                .filter((item) => item.id !== mapping.id)
                .map((item) => item.folder.toLowerCase())
        );
        const folders = this.plugin.getVaultFolders();
        if (!folders.includes(mapping.folder)) {
            this.addOption(folderSelect, mapping.folder, `⚠ ${mapping.folder}（不存在）`, false);
        }
        for (const folder of folders) {
            this.addOption(
                folderSelect,
                folder,
                folder,
                usedFolders.has(folder.toLowerCase())
            );
        }
        folderSelect.value = mapping.folder;
        folderSelect.disabled = this.plugin.isBusy();
        folderSelect.onchange = async () => {
            const result = await this.plugin.updateMapping(mapping.id, { folder: folderSelect.value });
            if (!result.ok) folderSelect.value = mapping.folder;
        };

        row.createDiv({ cls: "dsn-mapping-arrow", text: "⇄" });

        const projectGroup = row.createDiv({ cls: "dsn-mapping-field" });
        projectGroup.createEl("label", { cls: "dsn-field-label", text: "滴答笔记清单" });
        const projectSelect = projectGroup.createEl("select", { cls: "dropdown dsn-select" });
        const usedProjects = new Set(
            this.plugin.settings.mappings
                .filter((item) => item.id !== mapping.id)
                .map((item) => item.projectId)
        );
        const projects = this.plugin.settings.remoteProjects;
        const currentProject = projects.find((project) => project.id === mapping.projectId);
        if (!currentProject && mapping.projectId) {
            this.addOption(
                projectSelect,
                mapping.projectId,
                `⚠ 未知清单（${mapping.projectId}）`,
                false
            );
        }
        for (const project of projects) {
            this.addOption(
                projectSelect,
                project.id,
                project.name,
                usedProjects.has(project.id)
            );
        }
        if (!projects.length) {
            this.addOption(projectSelect, "", "先填写口令并刷新清单", true);
        }
        projectSelect.value = mapping.projectId;
        projectSelect.disabled = this.plugin.isBusy();
        projectSelect.onchange = async () => {
            const result = await this.plugin.updateMapping(mapping.id, { projectId: projectSelect.value });
            if (!result.ok) projectSelect.value = mapping.projectId;
        };

        const actions = row.createDiv({ cls: "dsn-mapping-actions" });
        if (issues.length) {
            const issueButton = actions.createEl("button", {
                cls: "dsn-issues-btn",
                title: "查看同步问题"
            });
            issueButton.createSpan({ text: `问题 ${issues.length}` });
            issueButton.createSpan({
                cls: "dsn-chevron",
                text: this.expanded.has(mapping.id) ? "▾" : "▸"
            });
            issueButton.onclick = () => {
                if (this.expanded.has(mapping.id)) this.expanded.delete(mapping.id);
                else this.expanded.add(mapping.id);
                this.display();
            };
        }
        const removeButton = actions.createEl("button", {
            cls: "clickable-icon dsn-remove-btn",
            attr: { "aria-label": "删除对应关系" }
        });
        setIcon(removeButton, "trash-2");
        removeButton.disabled = this.plugin.isBusy();
        removeButton.onclick = () => {
            void this.plugin.removeMapping(mapping.id);
        };

        if (issues.length && this.expanded.has(mapping.id)) {
            this.renderIssuePanel(card, issues);
        }
    }

    private addOption(
        select: HTMLSelectElement,
        value: string,
        label: string,
        disabled: boolean
    ): void {
        const option = select.createEl("option", { text: label });
        option.value = value;
        option.disabled = disabled;
    }

    private renderIssuePanel(card: HTMLElement, issues: SyncIssue[]): void {
        const panel = card.createDiv({ cls: "dsn-issue-panel" });
        const actionable = issues.some((issue) =>
            issue.kind === "conflict" || issue.kind === "duplicate-id" || issue.kind === "orphan-id"
        );
        if (actionable) {
            panel.createDiv({
                cls: "dsn-issue-hint",
                text: "删除本地 = 放弃本地改动，用云端版本覆盖；删除云端 = 放弃云端改动，用本地版本覆盖。"
            });
        }
        for (const issue of issues) {
            if (issue.kind === "filename-warning") this.renderWarning(panel, issue);
            else this.renderError(panel, issue);
        }
    }

    private renderWarning(panel: HTMLElement, issue: SyncIssue): void {
        const el = panel.createDiv({ cls: "dsn-issue dsn-issue-warning" });
        const head = el.createDiv({ cls: "dsn-issue-head" });
        head.createSpan({ cls: "dsn-badge dsn-badge-warning", text: "警告" });
        head.createSpan({ cls: "dsn-issue-message", text: issue.message });
        if (issue.defaultHandling) {
            el.createDiv({ cls: "dsn-issue-default", text: issue.defaultHandling });
        }
        if (issue.path) {
            el.createDiv({ cls: "dsn-issue-path", text: `文件：${issue.path}` });
        }
        const controls = el.createDiv({ cls: "dsn-warning-controls" });
        const input = controls.createEl("input", {
            type: "text",
            cls: "dsn-rename-input",
            placeholder: "新的文件名（不含 .md）"
        });
        input.value = stemOfPath(issue.path || "");
        const renameButton = controls.createEl("button", { cls: "dsn-btn", text: "重命名" });
        const ignoreButton = controls.createEl("button", {
            cls: "dsn-btn dsn-btn-quiet",
            text: "忽略"
        });
        const errorEl = el.createDiv({ cls: "dsn-inline-error" });
        errorEl.textContent = this.renameErrors.get(issue.id) || "";
        const doRename = async () => {
            renameButton.disabled = true;
            const result = await this.plugin.renameWarning(issue.id, input.value);
            if (!result.ok) {
                this.renameErrors.set(issue.id, result.message);
                errorEl.textContent = result.message;
                renameButton.disabled = false;
            } else {
                this.renameErrors.delete(issue.id);
            }
        };
        renameButton.onclick = () => {
            void doRename();
        };
        input.addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
                event.preventDefault();
                void doRename();
            }
        });
        ignoreButton.onclick = () => {
            ignoreButton.disabled = true;
            void this.plugin.ignoreIssue(issue.id);
        };
    }

    private renderError(panel: HTMLElement, issue: SyncIssue): void {
        const el = panel.createDiv({ cls: "dsn-issue dsn-issue-error" });
        const head = el.createDiv({ cls: "dsn-issue-head" });
        head.createSpan({
            cls: "dsn-badge dsn-badge-error",
            text: issue.kind === "conflict" ? "冲突" : "异常"
        });
        head.createSpan({ cls: "dsn-issue-message", text: issue.message });

        if (issue.localContent !== undefined || issue.remoteContent !== undefined) {
            const compare = el.createDiv({ cls: "dsn-compare" });
            this.renderCompareCard(
                compare,
                "本地",
                issue.localTitle || (issue.path ? stemOfPath(issue.path) : "本地"),
                issue.localModifiedTime,
                issue.localContent,
                issue.path
            );
            this.renderCompareCard(
                compare,
                "云端",
                issue.remoteTitle === "" ? "（空标题）" : (issue.remoteTitle || "（无）"),
                issue.remoteModifiedTime,
                issue.remoteContent,
                undefined
            );
        } else if (issue.path) {
            el.createDiv({ cls: "dsn-issue-path", text: `文件：${issue.path}` });
        }

        if (issue.localPaths && issue.localPaths.length > 1) {
            el.createDiv({
                cls: "dsn-issue-path",
                text: `涉及本地文件：${issue.localPaths.join("、")}`
            });
        }

        const actions = el.createDiv({ cls: "dsn-issue-actions" });
        if (issue.kind === "conflict" || issue.kind === "duplicate-id" || issue.kind === "orphan-id") {
            const deleteLocal = actions.createEl("button", {
                cls: "dsn-btn dsn-btn-danger",
                text: "删除本地"
            });
            deleteLocal.disabled = this.plugin.isBusy();
            deleteLocal.onclick = () => {
                void this.plugin.resolveIssue(issue.id, "delete-local");
            };
        }
        if (issue.kind === "conflict" || issue.kind === "duplicate-id") {
            const deleteCloud = actions.createEl("button", {
                cls: "dsn-btn dsn-btn-danger",
                text: "删除云端"
            });
            deleteCloud.disabled = this.plugin.isBusy();
            deleteCloud.onclick = () => {
                void this.plugin.resolveIssue(issue.id, "delete-cloud");
            };
        }
        if (issue.kind === "sync-error") {
            actions.createSpan({
                cls: "dsn-issue-note",
                text: "下次同步会自动重试。"
            });
        }
        if (issue.kind === "mapping-error") {
            actions.createSpan({
                cls: "dsn-issue-note",
                text: "请检查目录和清单是否仍然存在。"
            });
        }
    }

    private renderCompareCard(
        container: HTMLElement,
        side: string,
        title: string,
        modifiedTime: string | undefined,
        content: string | undefined,
        path: string | undefined
    ): void {
        const card = container.createDiv({ cls: "dsn-compare-card" });
        const head = card.createDiv({ cls: "dsn-compare-head" });
        head.createSpan({ cls: "dsn-compare-side", text: side });
        head.createSpan({ cls: "dsn-compare-title", text: title });
        if (modifiedTime) {
            card.createDiv({ cls: "dsn-compare-meta", text: `修改时间：${modifiedTime}` });
        }
        if (path) {
            card.createDiv({ cls: "dsn-compare-meta", text: `文件：${path}` });
        }
        const pre = card.createEl("pre", { cls: "dsn-compare-content" });
        pre.textContent = content === undefined ? "（无正文信息）" : (content || "（空正文）");
    }
}
