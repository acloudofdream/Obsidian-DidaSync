export interface Mapping {
    id: string;
    folder: string;
    projectId: string;
}

export interface RemoteProject {
    id: string;
    name: string;
    kind?: string;
    viewMode?: string;
}

export interface RemoteNote {
    id: string;
    projectId: string;
    title: string;
    content: string;
    etag: string;
    modifiedTime: string;
    createdTime: string;
}

export interface LocalFileInfo {
    path: string;
    stem: string;
    mtime: number;
}

export interface DidaApi {
    listProjects(): Promise<RemoteProject[]>;
    listNotes(projectId: string): Promise<RemoteNote[]>;
    createNote(projectId: string, title: string, content: string): Promise<RemoteNote>;
    updateNote(note: RemoteNote, title: string, content: string): Promise<RemoteNote>;
    deleteNote(projectId: string, noteId: string): Promise<void>;
}

export interface VaultAdapter {
    listMarkdownFiles(folder: string): Promise<LocalFileInfo[]>;
    read(path: string): Promise<string>;
    write(path: string, content: string): Promise<void>;
    create(path: string, content: string): Promise<void>;
    trash(path: string): Promise<void>;
    rename(oldPath: string, newPath: string): Promise<void>;
    exists(path: string): boolean;
    folderExists(folder: string): boolean;
}

/**
 * State persisted in the plugin's own data.json. This is not a replacement
 * for the `dida*` frontmatter written to notes; it is the last known synced
 * baseline used to tell which side changed.
 */
export interface NoteRecord {
    mappingId: string;
    didaId: string;
    projectId: string;
    folder: string;
    path: string;
    title: string;
    stem: string;
    contentHash: string;
    etag: string;
    remoteModifiedTime: string;
    lastSyncedAt: string;
}

export type IssueKind =
    | "filename-warning"
    | "conflict"
    | "duplicate-id"
    | "orphan-id"
    | "mapping-error"
    | "sync-error";

export interface SyncIssue {
    id: string;
    mappingId: string;
    kind: IssueKind;
    severity: "warning" | "error";
    didaId?: string;
    path?: string;
    localPaths?: string[];
    localTitle?: string;
    remoteTitle?: string;
    message: string;
    defaultHandling?: string;
    reason?: string;
    warningKey?: string;
    conflictFields?: Array<"title" | "content">;
    localModifiedTime?: string;
    remoteModifiedTime?: string;
    localContent?: string;
    remoteContent?: string;
    createdAt: number;
    updatedAt: number;
}

export type IssueAction = "delete-local" | "delete-cloud";

export interface LastRun {
    message: string;
    tone: "success" | "warning" | "error";
    finishedAt: string;
}

export interface DidaSyncNotesSettings {
    apiToken: string;
    mappings: Mapping[];
    remoteProjects: RemoteProject[];
    records: NoteRecord[];
    issues: SyncIssue[];
    ignoredWarnings: string[];
    lastRun: LastRun | null;
}

export function createDefaultSettings(): DidaSyncNotesSettings {
    return {
        apiToken: "",
        mappings: [],
        remoteProjects: [],
        records: [],
        issues: [],
        ignoredWarnings: [],
        lastRun: null
    };
}

export interface SyncSummary {
    mappings: number;
    pulled: number;
    pushed: number;
    createdLocal: number;
    createdRemote: number;
    deletedLocal: number;
    deletedRemote: number;
    renamed: number;
    warnings: number;
    conflicts: number;
    errors: number;
    durationMs: number;
}

export interface ResolveResult {
    message: string;
    needsSync?: boolean;
}

export interface RuntimeStatus {
    phase: "idle" | "syncing";
    message: string;
    tone: "neutral" | "success" | "warning" | "error";
}

export interface SyncStore {
    settings: DidaSyncNotesSettings;
    save(): Promise<void>;
}
