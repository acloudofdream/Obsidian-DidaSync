import {
    DidaApi,
    DidaSyncNotesSettings,
    IssueAction,
    LocalFileInfo,
    Mapping,
    NoteRecord,
    RemoteNote,
    ResolveResult,
    SyncIssue,
    SyncStore,
    SyncSummary,
    VaultAdapter
} from "./types";
import {
    buildConflictStem,
    dirnameOf,
    frontmatterString,
    hashBody,
    joinPath,
    managedFrontmatter,
    normalizeBody,
    normalizeFolderPath,
    parseMarkdown,
    renderMarkdown,
    sanitizeNoteStem,
    stemOfPath,
    stripRepeatedTitleHeading
} from "./noteFormat";

function errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message || error.name;
    return String(error ?? "未知错误");
}

function emptySummary(): SyncSummary {
    return {
        mappings: 0,
        pulled: 0,
        pushed: 0,
        createdLocal: 0,
        createdRemote: 0,
        deletedLocal: 0,
        deletedRemote: 0,
        renamed: 0,
        warnings: 0,
        conflicts: 0,
        errors: 0,
        durationMs: 0
    };
}

interface LocalEntry {
    path: string;
    stem: string;
    mtime: number;
    frontmatter: Record<string, string>;
    frontmatterLines: string[];
    rawBody: string;
    didaId: string;
    healedId: boolean;
    removed: boolean;
}

interface Plan {
    kind: "existing" | "local-new" | "remote-new";
    mapping: Mapping;
    remote?: RemoteNote;
    local?: LocalEntry;
    record?: NoteRecord;
    didaId?: string;
    localPath?: string;
    originalLocalPath?: string;
    originalLocalStem?: string;
    targetDir: string;
    hadLegacyHeading: boolean;
    content: string;
    titleSource: "remote" | "local";
    preferredStem: string;
    assignedStem: string;
    targetPath: string;
    finalRemoteTitle: string;
    pushBody: boolean;
    pullBody: boolean;
    recordMissing: boolean;
    failed: boolean;
    tempPath?: string;
}

interface MappingContext {
    mapping: Mapping;
    settings: DidaSyncNotesSettings;
    api: DidaApi;
    recordsById: Map<string, NoteRecord>;
    activeIssueIds: Set<string>;
    activeWarningKeys: Set<string>;
    summary: SyncSummary;
    nowMs: number;
    nowIso: string;
}

interface ContentState {
    conflict: boolean;
    pushBody: boolean;
    pullBody: boolean;
    finalBody: string;
}

interface ExistingPlanResult {
    plan?: Plan;
    conflictFields?: Array<"title" | "content">;
    localContent?: string;
}

interface MappingResult {
    summary: SyncSummary;
    activeIssueIds: Set<string>;
    activeWarningKeys: Set<string>;
}

interface SyncOptions {
    onProgress?: () => void | Promise<void>;
}

export class DidaNotesSyncer {
    constructor(
        private vault: VaultAdapter,
        private store: SyncStore,
        private now: () => Date = () => new Date()
    ) {}

    async syncAll(api: DidaApi, options: SyncOptions = {}): Promise<SyncSummary> {
        const settings = this.store.settings;
        const started = Date.now();
        if (!settings.apiToken.trim()) {
            throw new Error("请先在设置中填写滴答清单 API 口令");
        }
        if (!settings.mappings.length) {
            throw new Error("还没有配置 Obsidian 文件夹与滴答笔记清单的对应关系");
        }

        const projects = await api.listProjects();
        settings.remoteProjects = projects
            .filter((project) => project.kind === "NOTE")
            .map((project) => ({
                id: project.id,
                name: project.name,
                kind: project.kind,
                viewMode: project.viewMode
            }));

        const summary = emptySummary();
        summary.mappings = settings.mappings.length;
        const activeWarningKeys = new Set<string>();
        const successfulMappingIds = new Set<string>();
        const nowMs = this.now().getTime();

        for (const mapping of settings.mappings) {
            try {
                const result = await this.syncMapping(mapping, api, activeWarningKeys);
                this.addSummary(summary, result.summary);
                successfulMappingIds.add(mapping.id);
                this.removeInactiveNonWarningIssues(mapping.id, result.activeIssueIds);
            } catch (error) {
                const issue: SyncIssue = {
                    id: `mapping:${mapping.id}`,
                    mappingId: mapping.id,
                    kind: "mapping-error",
                    severity: "error",
                    message: `同步失败：${errorMessage(error)}`,
                    createdAt: nowMs,
                    updatedAt: nowMs
                };
                this.upsertIssue(issue);
            }
            await this.store.save();
            await options.onProgress?.();
        }

        settings.ignoredWarnings = settings.ignoredWarnings.filter((key) => {
            const mappingId = key.split("|")[1] || "";
            if (!successfulMappingIds.has(mappingId)) return true;
            return activeWarningKeys.has(key);
        });

        summary.warnings = settings.issues.filter((issue) => issue.kind === "filename-warning").length;
        summary.conflicts = settings.issues.filter((issue) =>
            issue.kind === "conflict" || issue.kind === "duplicate-id" || issue.kind === "orphan-id"
        ).length;
        summary.errors = settings.issues.filter((issue) => issue.severity === "error").length;
        summary.durationMs = Date.now() - started;
        await this.store.save();
        return summary;
    }

    private addSummary(target: SyncSummary, source: SyncSummary): void {
        target.pulled += source.pulled;
        target.pushed += source.pushed;
        target.createdLocal += source.createdLocal;
        target.createdRemote += source.createdRemote;
        target.deletedLocal += source.deletedLocal;
        target.deletedRemote += source.deletedRemote;
        target.renamed += source.renamed;
    }

    private async syncMapping(
        mapping: Mapping,
        api: DidaApi,
        activeWarningKeys: Set<string>
    ): Promise<MappingResult> {
        const settings = this.store.settings;
        const nowMs = this.now().getTime();
        const nowIso = new Date(nowMs).toISOString();
        const summary = emptySummary();
        const activeIssueIds = new Set<string>();
        const failMapping = (message: string): MappingResult => {
            const issue: SyncIssue = {
                id: `mapping:${mapping.id}`,
                mappingId: mapping.id,
                kind: "mapping-error",
                severity: "error",
                message: `同步失败：${message}`,
                createdAt: nowMs,
                updatedAt: nowMs
            };
            this.upsertIssue(issue);
            activeIssueIds.add(issue.id);
            summary.errors = 1;
            return { summary, activeIssueIds, activeWarningKeys };
        };

        if (!mapping.folder || !mapping.projectId) {
            return failMapping("对应关系缺少 Obsidian 文件夹或滴答笔记清单");
        }
        if (!this.vault.folderExists(mapping.folder)) {
            return failMapping(`Obsidian 文件夹不存在：${mapping.folder}`);
        }
        const project = settings.remoteProjects.find(
            (item) => item.id === mapping.projectId && item.kind === "NOTE"
        );
        if (!project) {
            return failMapping(`滴答笔记清单不存在：${mapping.projectId}`);
        }

        const remoteNotes = await api.listNotes(mapping.projectId);
        const remoteById = new Map<string, RemoteNote>();
        for (const note of remoteNotes) {
            if (note.id && !remoteById.has(note.id)) remoteById.set(note.id, note);
        }

        const mappingRecords = settings.records.filter((record) => record.mappingId === mapping.id);
        const recordsById = new Map(mappingRecords.map((record) => [record.didaId, record] as const));
        const { entries, remainingPaths } = await this.scanLocalFiles(mapping, mappingRecords);
        const handledIds = new Set<string>();

        // 1. Resolve deletions. Remote deletion -> trash local copy (silent);
        //    local deletion of a tracked note -> delete the remote note.
        for (const record of mappingRecords) {
            const locals = entries.filter((entry) => !entry.removed && entry.didaId === record.didaId);
            const remote = remoteById.get(record.didaId);
            if (!remote) {
                let failed = false;
                for (const entry of locals) {
                    try {
                        await this.vault.trash(entry.path);
                        entry.removed = true;
                        remainingPaths.delete(entry.path);
                        summary.deletedLocal++;
                    } catch (error) {
                        failed = true;
                        activeIssueIds.add(this.addSyncError(
                            mapping,
                            record.didaId,
                            entry.path,
                            `删除本地文件失败：${errorMessage(error)}`,
                            nowMs
                        ));
                    }
                }
                if (!failed) {
                    recordsById.delete(record.didaId);
                    this.removeWarningsForNote(mapping.id, record.didaId);
                }
                handledIds.add(record.didaId);
                continue;
            }
            if (locals.length === 0) {
                try {
                    await api.deleteNote(mapping.projectId, record.didaId);
                    summary.deletedRemote++;
                    recordsById.delete(record.didaId);
                    this.removeWarningsForNote(mapping.id, record.didaId);
                } catch (error) {
                    activeIssueIds.add(this.addSyncError(
                        mapping,
                        record.didaId,
                        undefined,
                        `删除云端笔记失败：${errorMessage(error)}`,
                        nowMs
                    ));
                }
                handledIds.add(record.didaId);
            }
        }

        const activeEntries = entries.filter((entry) => !entry.removed);
        const idMap = new Map<string, LocalEntry[]>();
        for (const entry of activeEntries) {
            if (!entry.didaId) continue;
            const list = idMap.get(entry.didaId) || [];
            list.push(entry);
            idMap.set(entry.didaId, list);
        }
        const skippedEntries = new Set<LocalEntry>();

        // 2. Duplicate didaNoteId groups are anomalies. An unresolved group
        //    blocks both its local files and its remote note.
        for (const [id, group] of idMap) {
            if (group.length <= 1) continue;
            if (handledIds.has(id)) {
                group.forEach((entry) => skippedEntries.add(entry));
                continue;
            }
            const remote = remoteById.get(id);
            const issueId = remote
                ? this.addDuplicateIssue(mapping, remote, group, recordsById.get(id), nowMs)
                : this.addOrphanIssue(mapping, id, group, nowMs);
            activeIssueIds.add(issueId);
            group.forEach((entry) => skippedEntries.add(entry));
        }

        // 3. A local file carrying an id that is not in this cloud list is an
        //    orphan anomaly unless we already handled it as a remote deletion.
        for (const [id, group] of idMap) {
            if (group.length !== 1 || skippedEntries.has(group[0]) || handledIds.has(id)) continue;
            if (!remoteById.has(id)) {
                const issueId = this.addOrphanIssue(mapping, id, group, nowMs);
                activeIssueIds.add(issueId);
                skippedEntries.add(group[0]);
            }
        }

        const plans: Plan[] = [];

        // 4. Remote notes: match by didaNoteId, otherwise they become new local files.
        for (const remote of remoteNotes) {
            if (handledIds.has(remote.id)) continue;
            const group = (idMap.get(remote.id) || []).filter((entry) => !skippedEntries.has(entry));
            if (group.length > 1) continue;
            if (group.length === 1) {
                const result = this.buildExistingPlan(mapping, remote, group[0], recordsById.get(remote.id));
                if (result.conflictFields && result.conflictFields.length) {
                    const issueId = this.addConflictIssue(
                        mapping,
                        remote,
                        group[0],
                        result.conflictFields,
                        result.localContent || "",
                        nowMs
                    );
                    activeIssueIds.add(issueId);
                    continue;
                }
                if (result.plan) plans.push(result.plan);
            } else {
                plans.push(this.buildRemoteNewPlan(mapping, remote));
            }
        }

        // 5. Local Markdown without a didaNoteId becomes a new remote note.
        for (const entry of activeEntries) {
            if (entry.didaId || skippedEntries.has(entry)) continue;
            plans.push(this.buildLocalNewPlan(mapping, entry));
        }

        const plannedLocalPaths = new Set(plans.map((plan) => plan.localPath).filter(Boolean) as string[]);
        const blockedPaths = activeEntries
            .filter((entry) => !plannedLocalPaths.has(entry.path))
            .map((entry) => entry.path);
        this.allocateNames(plans, blockedPaths);

        summary.renamed += await this.applyLocalRenames(plans, remainingPaths, mapping, activeIssueIds, nowMs);

        const context: MappingContext = {
            mapping,
            settings,
            api,
            recordsById,
            activeIssueIds,
            activeWarningKeys,
            summary,
            nowMs,
            nowIso
        };

        for (const plan of plans) {
            if (plan.failed) continue;
            if (plan.kind === "existing") {
                await this.applyExistingPlan(context, plan);
            } else if (plan.kind === "local-new") {
                await this.applyLocalNewPlan(context, plan);
            } else {
                await this.applyRemoteNewPlan(context, plan);
            }
        }

        // Warnings are generated for successfully synced notes. They are kept
        // until the user clicks "忽略"; a warning on a skipped/failed item is
        // not meaningful yet.
        for (const plan of plans) {
            if (plan.failed) continue;
            this.addPlanWarning(context, plan);
        }
        this.refreshWarningPaths(settings, mapping.id, plans);

        settings.records = settings.records
            .filter((record) => record.mappingId !== mapping.id)
            .concat(Array.from(recordsById.values()));
        return { summary, activeIssueIds, activeWarningKeys };
    }

    private async scanLocalFiles(
        mapping: Mapping,
        records: NoteRecord[]
    ): Promise<{ entries: LocalEntry[]; remainingPaths: Set<string> }> {
        const infos: LocalFileInfo[] = await this.vault.listMarkdownFiles(mapping.folder);
        const recordByPath = new Map(records.map((record) => [record.path, record] as const));
        const entries: LocalEntry[] = [];
        for (const info of infos) {
            let raw: string;
            try {
                raw = await this.vault.read(info.path);
            } catch (error) {
                throw new Error(`无法读取本地文件 ${info.path}：${errorMessage(error)}`);
            }
            const parsed = parseMarkdown(raw);
            let didaId = frontmatterString(parsed.frontmatter, "didaNoteId").trim();
            let healedId = false;
            if (!didaId) {
                const record = recordByPath.get(info.path);
                if (record) {
                    didaId = record.didaId;
                    healedId = true;
                }
            }
            entries.push({
                path: info.path,
                stem: info.stem,
                mtime: info.mtime,
                frontmatter: parsed.frontmatter,
                frontmatterLines: parsed.frontmatterLines,
                rawBody: normalizeBody(parsed.body),
                didaId,
                healedId,
                removed: false
            });
        }
        return {
            entries,
            remainingPaths: new Set(entries.map((entry) => entry.path))
        };
    }

    private buildExistingPlan(
        mapping: Mapping,
        remote: RemoteNote,
        local: LocalEntry,
        record?: NoteRecord
    ): ExistingPlanResult {
        const candidates = [remote.title, local.stem, record?.title]
            .map((value) => String(value ?? "").trim())
            .filter(Boolean);
        const stripped = stripRepeatedTitleHeading(local.rawBody, candidates);
        const hadHeading = !!stripped.heading;
        const effectiveBody = stripped.body;
        const contentState = this.resolveContentChange(remote, local, record, effectiveBody, hadHeading);
        const titleState = this.resolveTitleChange(remote, local, record);

        const fields: Array<"title" | "content"> = [];
        if (titleState.conflict) fields.push("title");
        if (contentState.conflict) fields.push("content");
        if (fields.length) {
            return {
                conflictFields: fields,
                localContent: effectiveBody
            };
        }

        const titleSource: "remote" | "local" = titleState.pushTitle ? "local" : "remote";
        const desiredTitle = titleSource === "local" ? local.stem : remote.title;
        return {
            plan: {
                kind: "existing",
                mapping,
                remote,
                local,
                record,
                didaId: remote.id,
                localPath: local.path,
                originalLocalPath: local.path,
                originalLocalStem: local.stem,
                targetDir: dirnameOf(local.path),
                hadLegacyHeading: hadHeading,
                content: contentState.finalBody,
                titleSource,
                preferredStem: sanitizeNoteStem(desiredTitle),
                assignedStem: "",
                targetPath: "",
                finalRemoteTitle: remote.title,
                pushBody: contentState.pushBody,
                pullBody: contentState.pullBody,
                recordMissing: !record,
                failed: false
            }
        };
    }

    private buildRemoteNewPlan(mapping: Mapping, remote: RemoteNote): Plan {
        return {
            kind: "remote-new",
            mapping,
            remote,
            didaId: remote.id,
            targetDir: normalizeFolderPath(mapping.folder),
            hadLegacyHeading: false,
            content: normalizeBody(remote.content),
            titleSource: "remote",
            preferredStem: sanitizeNoteStem(remote.title),
            assignedStem: "",
            targetPath: "",
            finalRemoteTitle: remote.title,
            pushBody: false,
            pullBody: false,
            recordMissing: true,
            failed: false
        };
    }

    private buildLocalNewPlan(mapping: Mapping, local: LocalEntry): Plan {
        return {
            kind: "local-new",
            mapping,
            local,
            localPath: local.path,
            originalLocalPath: local.path,
            originalLocalStem: local.stem,
            targetDir: dirnameOf(local.path),
            hadLegacyHeading: false,
            content: normalizeBody(local.rawBody),
            titleSource: "local",
            preferredStem: sanitizeNoteStem(local.stem),
            assignedStem: "",
            targetPath: "",
            finalRemoteTitle: "",
            pushBody: true,
            pullBody: false,
            recordMissing: true,
            failed: false
        };
    }

    private resolveContentChange(
        remote: RemoteNote,
        local: LocalEntry,
        record: NoteRecord | undefined,
        effectiveBody: string,
        hadHeading: boolean
    ): ContentState {
        const localHash = hashBody(effectiveBody);
        const rawLocalHash = hashBody(local.rawBody);
        const remoteBody = normalizeBody(remote.content);
        const remoteHash = hashBody(remoteBody);
        const frontmatterHash = frontmatterString(local.frontmatter, "didaLastSyncedContentHash");
        const frontmatterEtag = frontmatterString(local.frontmatter, "didaEtag");
        const frontmatterModified = frontmatterString(local.frontmatter, "didaModifiedTime");

        const finish = (pushBody: boolean, pullBody: boolean, conflict: boolean): ContentState => ({
            conflict,
            pushBody,
            pullBody,
            finalBody: pullBody ? remoteBody : effectiveBody
        });

        if (record) {
            const baseline = record.contentHash;
            const localChanged = localHash !== baseline;
            const remoteChanged = remoteHash !== baseline;
            if (localChanged && remoteChanged && localHash !== remoteHash) {
                return finish(false, false, true);
            }
            if (localChanged && !remoteChanged) return finish(true, false, false);
            if (!localChanged && remoteChanged) return finish(false, true, false);
            return finish(false, false, false);
        }

        if (hadHeading) {
            if (frontmatterHash && (frontmatterHash === rawLocalHash || frontmatterHash === localHash)) {
                // The frontmatter hash matches the legacy heading-inclusive
                // body (or the stripped body). Treat the effective body as the
                // last synced content and check only for remote edits.
                if (remoteHash !== localHash) return finish(false, true, false);
                return finish(false, false, false);
            }
            if (frontmatterHash) {
                // The local legacy body was edited after the last old sync.
                // Compare the old etag to tell whether the remote also moved.
                const remoteChanged = frontmatterEtag
                    ? frontmatterEtag !== remote.etag
                    : !!frontmatterModified && frontmatterModified !== remote.modifiedTime;
                if (remoteChanged && localHash !== remoteHash) return finish(false, false, true);
                if (localHash !== remoteHash) return finish(true, false, false);
                return finish(false, false, false);
            }
            if (localHash === remoteHash) return finish(false, false, false);
            return finish(false, false, true);
        }

        let baseline = frontmatterHash;
        if (!baseline) {
            if (localHash !== remoteHash) return finish(false, false, true);
            baseline = localHash;
        }
        const localChanged = localHash !== baseline;
        const remoteChanged = remoteHash !== baseline;
        if (localChanged && remoteChanged && localHash !== remoteHash) {
            return finish(false, false, true);
        }
        if (localChanged && !remoteChanged) return finish(true, false, false);
        if (!localChanged && remoteChanged) return finish(false, true, false);
        return finish(false, false, false);
    }

    private resolveTitleChange(
        remote: RemoteNote,
        local: LocalEntry,
        record?: NoteRecord
    ): { pushTitle: boolean; conflict: boolean } {
        if (!record) return { pushTitle: false, conflict: false };
        const localChanged = local.stem !== record.stem;
        const remoteChanged = remote.title !== record.title;
        if (localChanged && remoteChanged) {
            return { pushTitle: false, conflict: local.stem !== remote.title };
        }
        return { pushTitle: localChanged, conflict: false };
    }

    private allocateNames(plans: Plan[], blockedPaths: string[]): void {
        const blockedByDir = new Map<string, Set<string>>();
        for (const path of blockedPaths) {
            const dir = dirnameOf(path);
            const set = blockedByDir.get(dir) || new Set<string>();
            set.add(stemOfPath(path).toLowerCase());
            blockedByDir.set(dir, set);
        }

        const usedByDir = new Map<string, Set<string>>();
        const ordered = plans.slice().sort((a, b) => {
            const classA = a.kind === "existing" ? 0 : (a.kind === "remote-new" ? 1 : 2);
            const classB = b.kind === "existing" ? 0 : (b.kind === "remote-new" ? 1 : 2);
            if (classA !== classB) return classA - classB;
            const currentMatchA = a.localPath
                && a.localPath.toLowerCase() === joinPath(a.targetDir, a.preferredStem).toLowerCase() ? 0 : 1;
            const currentMatchB = b.localPath
                && b.localPath.toLowerCase() === joinPath(b.targetDir, b.preferredStem).toLowerCase() ? 0 : 1;
            if (currentMatchA !== currentMatchB) return currentMatchA - currentMatchB;
            const createdA = a.remote?.createdTime || "";
            const createdB = b.remote?.createdTime || "";
            if (createdA !== createdB) return createdA.localeCompare(createdB);
            const idA = a.remote?.id || a.localPath || "";
            const idB = b.remote?.id || b.localPath || "";
            return idA.localeCompare(idB);
        });

        for (const plan of ordered) {
            let used = usedByDir.get(plan.targetDir);
            if (!used) {
                used = new Set<string>(blockedByDir.get(plan.targetDir) || []);
                usedByDir.set(plan.targetDir, used);
            }
            let index = 0;
            let candidate = plan.preferredStem;
            while (used.has(candidate.toLowerCase())) {
                index++;
                candidate = buildConflictStem(plan.preferredStem, index);
            }
            used.add(candidate.toLowerCase());
            plan.assignedStem = candidate;
            plan.targetPath = joinPath(plan.targetDir, candidate);
            if (plan.kind === "local-new" || plan.titleSource === "local") {
                plan.finalRemoteTitle = candidate;
            }
        }
    }

    private async applyLocalRenames(
        plans: Plan[],
        remainingPaths: Set<string>,
        mapping: Mapping,
        activeIssueIds: Set<string>,
        nowMs: number
    ): Promise<number> {
        const moves = plans.filter((plan) => plan.localPath && plan.localPath !== plan.targetPath);
        if (!moves.length) return 0;
        const currentLower = new Set(Array.from(remainingPaths).map((path) => path.toLowerCase()));
        const pending = moves.slice();
        let renamed = 0;
        let sequence = 0;

        while (pending.length) {
            let progressed = false;
            for (let i = 0; i < pending.length; i++) {
                const plan = pending[i];
                const from = plan.localPath as string;
                const to = plan.targetPath;
                const fromLower = from.toLowerCase();
                const toLower = to.toLowerCase();
                const occupiedByOther = currentLower.has(toLower) && toLower !== fromLower;
                if (occupiedByOther) continue;
                try {
                    await this.vault.rename(from, to);
                    currentLower.delete(fromLower);
                    currentLower.add(toLower);
                    remainingPaths.delete(from);
                    remainingPaths.add(to);
                    plan.localPath = to;
                    renamed++;
                    pending.splice(i, 1);
                    i--;
                    progressed = true;
                } catch (error) {
                    plan.failed = true;
                    activeIssueIds.add(this.addSyncError(
                        mapping,
                        plan.remote?.id,
                        from,
                        `重命名本地文件失败：${errorMessage(error)}`,
                        nowMs
                    ));
                    pending.splice(i, 1);
                    i--;
                }
            }
            if (!progressed && pending.length) {
                const plan = pending.shift() as Plan;
                const from = plan.localPath as string;
                const temp = this.makeTempPath(dirnameOf(from), sequence++);
                try {
                    await this.vault.rename(from, temp);
                    currentLower.delete(from.toLowerCase());
                    currentLower.add(temp.toLowerCase());
                    remainingPaths.delete(from);
                    remainingPaths.add(temp);
                    plan.tempPath = temp;
                    plan.localPath = temp;
                } catch (error) {
                    plan.failed = true;
                    activeIssueIds.add(this.addSyncError(
                        mapping,
                        plan.remote?.id,
                        from,
                        `重命名本地文件失败：${errorMessage(error)}`,
                        nowMs
                    ));
                }
            }
        }

        for (const plan of plans) {
            if (!plan.tempPath || plan.failed) continue;
            const from = plan.tempPath;
            const to = plan.targetPath;
            try {
                await this.vault.rename(from, to);
                plan.localPath = to;
                plan.tempPath = undefined;
                renamed++;
            } catch (error) {
                plan.failed = true;
                activeIssueIds.add(this.addSyncError(
                    mapping,
                    plan.remote?.id,
                    from,
                    `重命名本地文件失败：${errorMessage(error)}`,
                    nowMs
                ));
            }
        }
        return renamed;
    }

    private makeTempPath(dir: string, sequence: number): string {
        for (let attempt = 0; attempt < 50; attempt++) {
            const stem = `__didasync-tmp-${Date.now()}-${sequence}-${Math.random().toString(36).slice(2, 7)}`;
            const path = joinPath(dir, stem);
            if (!this.vault.exists(path)) return path;
        }
        throw new Error("无法生成临时文件名");
    }

    private async applyExistingPlan(context: MappingContext, plan: Plan): Promise<void> {
        const remote = plan.remote as RemoteNote;
        const local = plan.local as LocalEntry;
        const record = plan.record;
        const finalTitle = plan.finalRemoteTitle;
        const remoteNeedsUpdate = plan.pushBody
            || (plan.titleSource === "local" && finalTitle !== remote.title);

        let remoteAfter = remote;
        if (remoteNeedsUpdate) {
            try {
                remoteAfter = await context.api.updateNote(remote, finalTitle, plan.content);
                context.summary.pushed++;
            } catch (error) {
                plan.failed = true;
                context.activeIssueIds.add(this.addSyncError(
                    context.mapping,
                    remote.id,
                    plan.localPath,
                    `推送笔记失败：${errorMessage(error)}`,
                    context.nowMs
                ));
                return;
            }
        }

        const contentHash = hashBody(plan.content);
        const etag = remoteAfter.etag || remote.etag || "";
        const modifiedTime = remoteAfter.modifiedTime || remote.modifiedTime || "";
        const newRecordBase: NoteRecord = {
            mappingId: context.mapping.id,
            didaId: remote.id,
            projectId: context.mapping.projectId,
            folder: context.mapping.folder,
            path: plan.localPath as string,
            title: finalTitle,
            stem: plan.assignedStem,
            contentHash,
            etag,
            remoteModifiedTime: modifiedTime,
            lastSyncedAt: record?.lastSyncedAt || context.nowIso
        };
        const changed = !record || this.recordChanged(record, newRecordBase);
        if (changed) newRecordBase.lastSyncedAt = context.nowIso;

        const frontmatterMismatch = this.frontmatterMismatch(local, newRecordBase);
        const needsWrite = changed
            || frontmatterMismatch
            || plan.hadLegacyHeading
            || plan.pushBody
            || plan.pullBody
            || local.healedId;

        if (needsWrite) {
            const markdown = renderMarkdown(
                managedFrontmatter({
                    didaId: remote.id,
                    etag: newRecordBase.etag,
                    modifiedTime: newRecordBase.remoteModifiedTime,
                    contentHash: newRecordBase.contentHash,
                    lastSyncedAt: newRecordBase.lastSyncedAt
                }),
                plan.content,
                local.frontmatterLines
            );
            try {
                await this.vault.write(plan.localPath as string, markdown);
            } catch (error) {
                plan.failed = true;
                context.activeIssueIds.add(this.addSyncError(
                    context.mapping,
                    remote.id,
                    plan.localPath,
                    `写入本地文件失败：${errorMessage(error)}`,
                    context.nowMs
                ));
                return;
            }
        }

        context.recordsById.set(remote.id, newRecordBase);
        if (plan.pullBody || (record && record.title !== remote.title)) {
            context.summary.pulled++;
        }
    }

    private async applyRemoteNewPlan(context: MappingContext, plan: Plan): Promise<void> {
        const remote = plan.remote as RemoteNote;
        const contentHash = hashBody(plan.content);
        const markdown = renderMarkdown(
            managedFrontmatter({
                didaId: remote.id,
                etag: remote.etag || "",
                modifiedTime: remote.modifiedTime || "",
                contentHash,
                lastSyncedAt: context.nowIso
            }),
            plan.content
        );
        try {
            await this.vault.create(plan.targetPath, markdown);
        } catch (error) {
            plan.failed = true;
            context.activeIssueIds.add(this.addSyncError(
                context.mapping,
                remote.id,
                plan.targetPath,
                `创建本地文件失败：${errorMessage(error)}`,
                context.nowMs
            ));
            return;
        }
        plan.localPath = plan.targetPath;
        context.recordsById.set(remote.id, {
            mappingId: context.mapping.id,
            didaId: remote.id,
            projectId: context.mapping.projectId,
            folder: context.mapping.folder,
            path: plan.targetPath,
            title: remote.title,
            stem: plan.assignedStem,
            contentHash,
            etag: remote.etag || "",
            remoteModifiedTime: remote.modifiedTime || "",
            lastSyncedAt: context.nowIso
        });
        context.summary.createdLocal++;
        context.summary.pulled++;
    }

    private async applyLocalNewPlan(context: MappingContext, plan: Plan): Promise<void> {
        const local = plan.local as LocalEntry;
        let created: RemoteNote;
        try {
            created = await context.api.createNote(
                context.mapping.projectId,
                plan.finalRemoteTitle,
                plan.content
            );
        } catch (error) {
            plan.failed = true;
            context.activeIssueIds.add(this.addSyncError(
                context.mapping,
                undefined,
                plan.localPath,
                `创建云端笔记失败：${errorMessage(error)}`,
                context.nowMs
            ));
            return;
        }
        plan.didaId = created.id;
        const contentHash = hashBody(plan.content);
        const record: NoteRecord = {
            mappingId: context.mapping.id,
            didaId: created.id,
            projectId: context.mapping.projectId,
            folder: context.mapping.folder,
            path: plan.localPath as string,
            title: plan.finalRemoteTitle,
            stem: plan.assignedStem,
            contentHash,
            etag: created.etag || "",
            remoteModifiedTime: created.modifiedTime || "",
            lastSyncedAt: context.nowIso
        };
        const markdown = renderMarkdown(
            managedFrontmatter({
                didaId: created.id,
                etag: record.etag,
                modifiedTime: record.remoteModifiedTime,
                contentHash,
                lastSyncedAt: context.nowIso
            }),
            plan.content,
            local.frontmatterLines
        );
        try {
            await this.vault.write(plan.localPath as string, markdown);
        } catch (error) {
            context.activeIssueIds.add(this.addSyncError(
                context.mapping,
                created.id,
                plan.localPath,
                `写入本地文件失败：${errorMessage(error)}`,
                context.nowMs
            ));
        }
        context.recordsById.set(created.id, record);
        context.summary.createdRemote++;
        context.summary.pushed++;
    }

    private recordChanged(record: NoteRecord, next: NoteRecord): boolean {
        return record.path !== next.path
            || record.title !== next.title
            || record.stem !== next.stem
            || record.contentHash !== next.contentHash
            || record.etag !== next.etag
            || record.remoteModifiedTime !== next.remoteModifiedTime
            || record.projectId !== next.projectId
            || record.folder !== next.folder;
    }

    private frontmatterMismatch(local: LocalEntry, record: NoteRecord): boolean {
        return frontmatterString(local.frontmatter, "didaNoteId") !== record.didaId
            || frontmatterString(local.frontmatter, "didaNoteKind") !== "NOTE"
            || frontmatterString(local.frontmatter, "didaNoteSyncStatus") !== "synced"
            || frontmatterString(local.frontmatter, "didaEtag") !== record.etag
            || frontmatterString(local.frontmatter, "didaModifiedTime") !== record.remoteModifiedTime
            || frontmatterString(local.frontmatter, "didaLastSyncedContentHash") !== record.contentHash;
    }

    private addPlanWarning(context: MappingContext, plan: Plan): void {
        const didaId = plan.didaId;
        if (!didaId) return;
        const rawTitle = plan.kind === "local-new" || plan.titleSource === "local"
            ? (plan.originalLocalStem || "")
            : (plan.remote?.title || "");
        const sanitized = sanitizeNoteStem(rawTitle);
        const codes: string[] = [];
        if (!rawTitle.trim()) {
            codes.push("empty");
        } else if (sanitized !== rawTitle) {
            codes.push("invalid");
        }
        if (plan.assignedStem !== sanitized) {
            codes.push("conflict");
        }
        if (!codes.length) return;

        const key = `warning|${context.mapping.id}|${didaId}|${codes.join(",")}|${plan.assignedStem}`;
        context.activeWarningKeys.add(key);
        if (context.settings.ignoredWarnings.includes(key)) return;

        const labels: Record<string, string> = {
            empty: "标题为空",
            invalid: "标题含有不能用于文件名的字符",
            conflict: "文件名与已有文件冲突"
        };
        const message = `文件名已自动处理：${codes.map((code) => labels[code] || code).join("、")}`;
        const defaultHandling = plan.kind === "local-new" || plan.titleSource === "local"
            ? `程序默认：将本地文件重命名为 ${plan.assignedStem}.md，并把该文件名作为滴答标题。`
            : `程序默认：保留滴答标题，本地文件名为 ${plan.assignedStem}.md。`;
        const issueId = `warning:${context.mapping.id}:${didaId}`;
        const existing = context.settings.issues.find((issue) => issue.id === issueId);
        this.upsertIssue({
            id: issueId,
            mappingId: context.mapping.id,
            kind: "filename-warning",
            severity: "warning",
            didaId,
            path: plan.localPath || plan.targetPath,
            localPaths: plan.localPath ? [plan.localPath] : undefined,
            localTitle: plan.originalLocalStem || plan.assignedStem,
            remoteTitle: plan.remote?.title,
            message,
            defaultHandling,
            reason: codes.join(","),
            warningKey: key,
            createdAt: existing?.createdAt || context.nowMs,
            updatedAt: context.nowMs
        });
    }

    private refreshWarningPaths(settings: DidaSyncNotesSettings, mappingId: string, plans: Plan[]): void {
        for (const issue of settings.issues) {
            if (issue.mappingId !== mappingId || issue.kind !== "filename-warning" || !issue.didaId) continue;
            const plan = plans.find((item) => item.didaId === issue.didaId);
            if (!plan) continue;
            if (plan.localPath) issue.path = plan.localPath;
            issue.localTitle = plan.assignedStem || issue.localTitle;
        }
    }

    private addConflictIssue(
        mapping: Mapping,
        remote: RemoteNote,
        local: LocalEntry,
        fields: Array<"title" | "content">,
        localContent: string,
        nowMs: number
    ): string {
        const labels = fields.map((field) => field === "title" ? "标题" : "正文");
        const id = `conflict:${mapping.id}:${remote.id}`;
        this.upsertIssue({
            id,
            mappingId: mapping.id,
            kind: "conflict",
            severity: "error",
            didaId: remote.id,
            path: local.path,
            localPaths: [local.path],
            localTitle: local.stem,
            remoteTitle: remote.title,
            message: `${labels.join("和")}冲突：本地和云端自上次同步后都修改了这一部分。`,
            conflictFields: fields,
            localContent,
            remoteContent: normalizeBody(remote.content),
            localModifiedTime: new Date(local.mtime).toISOString(),
            remoteModifiedTime: remote.modifiedTime,
            createdAt: nowMs,
            updatedAt: nowMs
        });
        return id;
    }

    private addDuplicateIssue(
        mapping: Mapping,
        remote: RemoteNote,
        entries: LocalEntry[],
        record: NoteRecord | undefined,
        nowMs: number
    ): string {
        const paths = entries.map((entry) => entry.path).sort();
        const primaryPath = record && paths.includes(record.path) ? record.path : paths[0];
        const primary = entries.find((entry) => entry.path === primaryPath) || entries[0];
        const id = `duplicate:${mapping.id}:${remote.id}`;
        this.upsertIssue({
            id,
            mappingId: mapping.id,
            kind: "duplicate-id",
            severity: "error",
            didaId: remote.id,
            path: primaryPath,
            localPaths: paths,
            localTitle: stemOfPath(primaryPath),
            remoteTitle: remote.title,
            message: `有 ${paths.length} 个本地文件使用了同一个 didaNoteId（${remote.id}），本次已跳过。`,
            localContent: primary ? primary.rawBody : "",
            remoteContent: normalizeBody(remote.content),
            localModifiedTime: primary ? new Date(primary.mtime).toISOString() : undefined,
            remoteModifiedTime: remote.modifiedTime,
            createdAt: nowMs,
            updatedAt: nowMs
        });
        return id;
    }

    private addOrphanIssue(
        mapping: Mapping,
        didaId: string,
        entries: LocalEntry[],
        nowMs: number
    ): string {
        const paths = entries.map((entry) => entry.path).sort();
        const primaryPath = paths[0];
        const primary = entries.find((entry) => entry.path === primaryPath) || entries[0];
        const id = `orphan:${mapping.id}:${didaId}`;
        this.upsertIssue({
            id,
            mappingId: mapping.id,
            kind: "orphan-id",
            severity: "error",
            didaId,
            path: primaryPath,
            localPaths: paths,
            localTitle: stemOfPath(primaryPath),
            message: "本地文件的 didaNoteId 在当前滴答笔记清单中找不到对应笔记。",
            localContent: primary ? primary.rawBody : "",
            localModifiedTime: primary ? new Date(primary.mtime).toISOString() : undefined,
            createdAt: nowMs,
            updatedAt: nowMs
        });
        return id;
    }

    private addSyncError(
        mapping: Mapping,
        didaId: string | undefined,
        path: string | undefined,
        message: string,
        nowMs: number
    ): string {
        const id = `error:${mapping.id}:${didaId || path || "mapping"}`;
        this.upsertIssue({
            id,
            mappingId: mapping.id,
            kind: "sync-error",
            severity: "error",
            didaId,
            path,
            message,
            createdAt: nowMs,
            updatedAt: nowMs
        });
        return id;
    }

    private removeWarningsForNote(mappingId: string, didaId: string): void {
        const settings = this.store.settings;
        settings.issues = settings.issues.filter((issue) => !(
            issue.mappingId === mappingId
            && issue.kind === "filename-warning"
            && issue.didaId === didaId
        ));
    }

    private upsertIssue(issue: SyncIssue): void {
        const settings = this.store.settings;
        const index = settings.issues.findIndex((item) => item.id === issue.id);
        if (index === -1) {
            settings.issues.push(issue);
        } else {
            issue.createdAt = settings.issues[index].createdAt;
            settings.issues[index] = issue;
        }
    }

    private removeInactiveNonWarningIssues(mappingId: string, activeIssueIds: Set<string>): void {
        const settings = this.store.settings;
        settings.issues = settings.issues.filter((issue) => {
            if (issue.mappingId !== mappingId) return true;
            if (issue.kind === "filename-warning") return true;
            return activeIssueIds.has(issue.id);
        });
    }

    async ignoreWarning(issueId: string): Promise<void> {
        const settings = this.store.settings;
        const issue = settings.issues.find((item) => item.id === issueId);
        if (!issue || issue.kind !== "filename-warning") return;
        if (issue.warningKey && !settings.ignoredWarnings.includes(issue.warningKey)) {
            settings.ignoredWarnings.push(issue.warningKey);
        }
        settings.issues = settings.issues.filter((item) => item.id !== issueId);
        await this.store.save();
    }

    async renameWarningFile(issueId: string, input: string): Promise<{ ok: boolean; message: string }> {
        const settings = this.store.settings;
        const issue = settings.issues.find((item) => item.id === issueId);
        if (!issue || issue.kind !== "filename-warning") {
            return { ok: false, message: "警告已不存在，请刷新设置页。" };
        }
        if (!issue.path) return { ok: false, message: "警告里没有文件路径。" };
        let raw = input.trim().replace(/\.md$/i, "");
        if (!raw.trim()) raw = "";
        const newStem = sanitizeNoteStem(raw);
        const dir = dirnameOf(issue.path);
        const target = joinPath(dir, newStem);
        if (target === issue.path) {
            return { ok: true, message: "文件名未变化。" };
        }
        if (this.vault.exists(target)
            && target.toLowerCase() !== issue.path.toLowerCase()) {
            return { ok: false, message: `目标文件名已存在：${newStem}.md` };
        }
        try {
            await this.vault.rename(issue.path, target);
        } catch (error) {
            return { ok: false, message: `重命名失败：${errorMessage(error)}` };
        }
        const oldPath = issue.path;
        issue.path = target;
        issue.localTitle = newStem;
        issue.updatedAt = this.now().getTime();
        issue.defaultHandling = "已手动重命名；点击“忽略”可清除此警告。";
        for (const record of settings.records) {
            if (record.mappingId === issue.mappingId && record.path === oldPath) {
                record.path = target;
            }
        }
        await this.store.save();
        return { ok: true, message: `已重命名为 ${newStem}.md` };
    }

    async resolveIssue(
        issueId: string,
        action: IssueAction,
        api: DidaApi
    ): Promise<ResolveResult> {
        const settings = this.store.settings;
        const issue = settings.issues.find((item) => item.id === issueId);
        if (!issue) throw new Error("问题已不存在，请刷新设置页。");
        const mapping = settings.mappings.find((item) => item.id === issue.mappingId);
        if (!mapping) throw new Error("这条对应关系已不存在。");
        if (!issue.didaId) throw new Error("问题缺少滴答笔记 id，无法处理。");

        if (action === "delete-local") {
            let remoteExists = false;
            if (issue.kind === "orphan-id") {
                remoteExists = false;
            } else {
                const notes = await api.listNotes(mapping.projectId);
                remoteExists = notes.some((note) => note.id === issue.didaId);
                if (!remoteExists) {
                    throw new Error("云端笔记已不存在，请重新同步后再处理。");
                }
            }
            const localEntries = await this.findLocalEntries(mapping, issue.didaId);
            for (const entry of localEntries) {
                await this.vault.trash(entry.path);
            }
            settings.records = settings.records.filter((record) =>
                !(record.mappingId === mapping.id && record.didaId === issue.didaId)
            );
            settings.issues = settings.issues.filter((item) => item.id !== issue.id);
            await this.store.save();
            return {
                message: remoteExists
                    ? "已删除本地版本，正在从云端重新拉取…"
                    : "已删除本地文件。",
                needsSync: remoteExists
            };
        }

        // delete-cloud: discard cloud changes and overwrite cloud with local.
        const localEntries = await this.findLocalEntries(mapping, issue.didaId);
        if (!localEntries.length) {
            throw new Error("找不到对应的本地文件，无法用本地版本覆盖云端。");
        }
        const primaryPath = issue.path && localEntries.some((entry) => entry.path === issue.path)
            ? issue.path
            : (localEntries[0].path);
        const primary = localEntries.find((entry) => entry.path === primaryPath) || localEntries[0];
        const stripped = stripRepeatedTitleHeading(primary.rawBody, [
            primary.stem,
            issue.remoteTitle || ""
        ]);
        const body = stripped.body;
        const title = primary.stem;
        const notes = await api.listNotes(mapping.projectId);
        const remote = notes.find((note) => note.id === issue.didaId);
        let remoteAfter: RemoteNote;
        if (remote) {
            remoteAfter = await api.updateNote(remote, title, body);
        } else {
            remoteAfter = await api.createNote(mapping.projectId, title, body);
        }
        const contentHash = hashBody(body);
        const nowIso = this.now().toISOString();
        const targetPath = primary.path;
        const markdown = renderMarkdown(
            managedFrontmatter({
                didaId: remoteAfter.id,
                etag: remoteAfter.etag || "",
                modifiedTime: remoteAfter.modifiedTime || "",
                contentHash,
                lastSyncedAt: nowIso
            }),
            body,
            primary.frontmatterLines
        );
        await this.vault.write(targetPath, markdown);
        for (const entry of localEntries) {
            if (entry.path === targetPath) continue;
            await this.vault.trash(entry.path);
        }
        const existingRecord = settings.records.find((record) =>
            record.mappingId === mapping.id && record.didaId === issue.didaId
        );
        const newRecord: NoteRecord = {
            mappingId: mapping.id,
            didaId: remoteAfter.id,
            projectId: mapping.projectId,
            folder: mapping.folder,
            path: targetPath,
            title,
            stem: stemOfPath(targetPath),
            contentHash,
            etag: remoteAfter.etag || "",
            remoteModifiedTime: remoteAfter.modifiedTime || "",
            lastSyncedAt: nowIso
        };
        settings.records = settings.records.filter((record) =>
            !(record.mappingId === mapping.id && (record.didaId === issue.didaId || record.didaId === remoteAfter.id))
        );
        settings.records.push(newRecord);
        settings.issues = settings.issues.filter((item) => item.id !== issue.id);
        if (existingRecord && existingRecord.didaId !== remoteAfter.id) {
            // Old id is gone if the remote note had to be recreated.
        }
        await this.store.save();
        return { message: "已用本地版本覆盖云端。" };
    }

    private async findLocalEntries(mapping: Mapping, didaId: string): Promise<LocalEntry[]> {
        const records = this.store.settings.records.filter((record) =>
            record.mappingId === mapping.id && record.didaId === didaId
        );
        const { entries } = await this.scanLocalFiles(mapping, records);
        return entries.filter((entry) => entry.didaId === didaId);
    }
}
