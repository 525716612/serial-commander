// 模板存储：基于扩展 globalState 持久化，支持导入/导出 JSON 配置

import * as vscode from 'vscode';
import * as fs from 'fs';
import type { ChecksumConfig, CommandTemplate, ExportConfigFile, QuickCommand } from './types.js';
import { validateTemplate } from './commandBuilder.js';

function newId(): string {
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 导入结果：templates 数量 + 快捷命令（文件里没有则为 null） */
export interface ImportResult {
	templatesImported: number;
	quickCommands: QuickCommand[] | null;
}

export class TemplateStore {
	private static readonly key = 'serialCommander.templates.v1';

	constructor(private readonly context: vscode.ExtensionContext) {}

	getAll(): CommandTemplate[] {
		return this.context.globalState.get<CommandTemplate[]>(TemplateStore.key, []);
	}

	save(template: CommandTemplate): CommandTemplate {
		const err = validateTemplate(template);
		if (err) {throw new Error(err);}
		const list = this.getAll();
		const t: CommandTemplate = { ...template, id: template.id || newId() };
		const idx = list.findIndex((x) => x.id === t.id);
		if (idx >= 0) {
			list[idx] = t;
		} else {
			list.push(t);
		}
		void this.context.globalState.update(TemplateStore.key, list);
		return t;
	}

	delete(id: string): void {
		const list = this.getAll().filter((x) => x.id !== id);
		void this.context.globalState.update(TemplateStore.key, list);
	}

	async exportToFile(quickCommands?: QuickCommand[]): Promise<boolean> {
		const templates = this.getAll();
		const content: ExportConfigFile = {
			version: 1,
			exportedAt: new Date().toISOString(),
			templates,
			...(quickCommands !== undefined ? { quickCommands } : {}),
		};
		const uri = await vscode.window.showSaveDialog({
			defaultUri: vscode.Uri.joinPath(vscode.workspace.workspaceFolders?.[0]?.uri ?? this.context.extensionUri, 'serial-commands.json'),
			filters: { 'JSON 配置': ['json'] },
			saveLabel: '导出配置',
		});
		if (!uri) {return false;}
		await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(content, null, 2), 'utf8'));
		return true;
	}

	async importFromFile(): Promise<ImportResult> {
		const uri = await vscode.window.showOpenDialog({
			canSelectMany: false,
			filters: { 'JSON 配置': ['json'] },
			openLabel: '导入配置',
		});
		if (!uri || uri.length === 0) {return { templatesImported: 0, quickCommands: null };}

		const raw = await vscode.workspace.fs.readFile(uri[0]);
		let parsed: unknown;
		try {
			parsed = JSON.parse(Buffer.from(raw).toString('utf8'));
		} catch {
			throw new Error('配置文件不是有效的 JSON');
		}

		let incoming: CommandTemplate[];
		let quickCommands: QuickCommand[] | null = null;
		if (parsed && typeof parsed === 'object' && Array.isArray((parsed as ExportConfigFile).templates)) {
			incoming = (parsed as ExportConfigFile).templates;
			const qc = (parsed as ExportConfigFile).quickCommands;
			if (Array.isArray(qc)) {quickCommands = qc;}
		} else if (Array.isArray(parsed)) {
			incoming = parsed as CommandTemplate[];
		} else {
			throw new Error('配置文件格式不正确：缺少 templates 数组');
		}

		// 逐个校验并合并（同 id 覆盖，无 id 生成新 id）
		const list = this.getAll();
		let imported = 0;
		for (const t of incoming) {
			const incomingChecksum: Partial<ChecksumConfig> = t.checksum ?? {};
			const normalized: CommandTemplate = {
				...t,
				checksum: {
					algorithm: 'none',
					startOffset: 0,
					endOffset: -1,
					byteOrder: 'big',
					...incomingChecksum,
				},
				params: Array.isArray(t.params) ? t.params : [],
			};
			const err = validateTemplate(normalized);
			if (err) {
				void vscode.window.showWarningMessage(`跳过无效模板 "${t.name || '(未命名)'}"：${err}`);
				continue;
			}
			const tpl = { ...normalized, id: normalized.id || newId() };
			const 		idx = list.findIndex((x) => x.id === tpl.id);
			if (idx >= 0) {list[idx] = tpl;}
			else {list.push(tpl);}
			imported++;
			}
			void this.context.globalState.update(TemplateStore.key, list);
			return { templatesImported: imported, quickCommands };
			}
}

/** 工具：将 Buffer 写入文件（兼容导出场景） */
export function writeTextFile(uri: vscode.Uri, content: string): Promise<void> {
	return fs.promises.writeFile(uri.fsPath, content, 'utf8');
}
