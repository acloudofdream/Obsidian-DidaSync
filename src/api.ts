import { requestUrl } from "obsidian";
import { DidaApi, RemoteNote, RemoteProject } from "./types";

const DIDA_API_BASE = "https://api.dida365.com/open/v1";

export class DidaApiError extends Error {
    constructor(message: string, public status?: number) {
        super(message);
        this.name = "DidaApiError";
    }
}

function localTimeZone(): string {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
    } catch (_error) {
        return "Asia/Shanghai";
    }
}

function errorDetail(response: any): string {
    const text = String(response?.text ?? "").trim();
    if (!text) return "";
    try {
        const data = JSON.parse(text);
        const detail = data?.error_description
            || data?.errorDescription
            || data?.errorMessage
            || data?.message
            || data?.error;
        if (typeof detail === "string" && detail.trim()) {
            return detail.trim().slice(0, 180);
        }
    } catch (_error) {
        // Not JSON.
    }
    return text.replace(/\s+/g, " ").slice(0, 180);
}

export function normalizeProject(raw: any): RemoteProject {
    const kind = typeof raw?.kind === "string"
        ? raw.kind
        : (raw?.viewMode === "note" ? "NOTE" : "");
    return {
        id: String(raw?.id ?? ""),
        name: String(raw?.name ?? raw?.id ?? ""),
        kind,
        viewMode: typeof raw?.viewMode === "string" ? raw.viewMode : undefined
    };
}

export function normalizeNote(raw: any, projectId: string): RemoteNote {
    return {
        id: String(raw?.id ?? ""),
        projectId: String(raw?.projectId || projectId || ""),
        title: typeof raw?.title === "string" ? raw.title : "",
        content: typeof raw?.content === "string"
            ? raw.content
            : (typeof raw?.desc === "string" ? raw.desc : ""),
        etag: String(raw?.etag ?? ""),
        modifiedTime: String(raw?.modifiedTime ?? raw?.updatedAt ?? ""),
        createdTime: String(raw?.createdTime ?? raw?.etimestamp ?? "")
    };
}

export class DidaApiClient implements DidaApi {
    constructor(private token: string, private baseUrl: string = DIDA_API_BASE) {}

    private async request(path: string, method: string = "GET", body?: unknown): Promise<any> {
        if (!this.token.trim()) {
            throw new DidaApiError("请先填写滴答清单 API 口令");
        }
        const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
        let response: any;
        try {
            response = await requestUrl({
                url,
                method,
                contentType: "application/json",
                headers: {
                    Authorization: `Bearer ${this.token.trim()}`
                },
                body: body === undefined ? undefined : JSON.stringify(body),
                throw: false
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error ?? "");
            throw new DidaApiError(`无法连接滴答 API：${message || "网络错误"}`);
        }

        if (response.status === 401 || response.status === 403) {
            throw new DidaApiError(`滴答 API 口令无效或已过期（HTTP ${response.status}）`, response.status);
        }
        if (response.status < 200 || response.status >= 300) {
            const detail = errorDetail(response);
            throw new DidaApiError(
                `滴答 API 请求失败（HTTP ${response.status}）${detail ? `：${detail}` : ""}`,
                response.status
            );
        }
        if (!response.text) return undefined;
        try {
            return response.json;
        } catch (_error) {
            return response.text;
        }
    }

    async listProjects(): Promise<RemoteProject[]> {
        const data = await this.request("/project");
        if (!Array.isArray(data)) {
            throw new DidaApiError("滴答 API 返回的清单列表格式不正确");
        }
        return data.map(normalizeProject).filter((project) => project.id);
    }

    async listNotes(projectId: string): Promise<RemoteNote[]> {
        const data = await this.request(`/project/${encodeURIComponent(projectId)}/data`);
        const tasks = Array.isArray(data)
            ? data
            : (Array.isArray(data?.tasks) ? data.tasks : (Array.isArray(data?.data) ? data.data : []));
        return tasks
            .filter((task: any) => !task?.kind || String(task.kind).toUpperCase() === "NOTE")
            .map((task: any) => normalizeNote(task, projectId))
            .filter((note) => note.id);
    }

    async createNote(projectId: string, title: string, content: string): Promise<RemoteNote> {
        const data = await this.request("/task", "POST", {
            projectId,
            title,
            content,
            desc: content,
            kind: "NOTE",
            status: 0
        });
        const note = normalizeNote(data, projectId);
        if (!note.id) {
            throw new DidaApiError("滴答 API 创建笔记后没有返回 id");
        }
        return note;
    }

    async updateNote(note: RemoteNote, title: string, content: string): Promise<RemoteNote> {
        const data = await this.request(`/task/${encodeURIComponent(note.id)}`, "POST", {
            id: note.id,
            projectId: note.projectId,
            title,
            content,
            desc: content,
            kind: "NOTE",
            status: 0,
            isAllDay: false,
            timeZone: localTimeZone()
        });
        return {
            ...note,
            ...normalizeNote(data, note.projectId),
            etag: String(data?.etag ?? note.etag ?? ""),
            modifiedTime: String(data?.modifiedTime ?? data?.updatedAt ?? note.modifiedTime ?? ""),
            createdTime: String(data?.createdTime ?? note.createdTime ?? ""),
            id: note.id,
            projectId: note.projectId,
            title,
            content
        };
    }

    async deleteNote(projectId: string, noteId: string): Promise<void> {
        try {
            await this.request(
                `/project/${encodeURIComponent(projectId)}/task/${encodeURIComponent(noteId)}`,
                "DELETE"
            );
        } catch (error) {
            if (error instanceof DidaApiError && error.status === 404) {
                return;
            }
            throw error;
        }
    }
}
