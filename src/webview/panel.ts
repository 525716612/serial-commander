// Webview 视图控制器：串口工具主界面
// - SerialViewProvider：注册在底部面板（panel 容器，与终端同区域），视图可被用户拖到侧边栏
// - createSerialEditorPanel：在编辑器区（Editor）打开同一界面
// 两者共享 SerialViewController 中的串口/模板/配置/消息处理逻辑。

import * as vscode from 'vscode';
import * as os from 'os';
import { SerialManager, type GarbageDetectOptions } from '../serial/SerialManager.js';
import { TemplateStore } from '../command/templateStore.js';
import { buildCommand, buildCommandFromInput, bytesToHex, CommandBuildError } from '../command/commandBuilder.js';
import { newTemplate, getChecksumAlgorithmLabels, getParamTypeLabels, type CommandTemplate, type SerialConfig, type QuickCommand, type RawSendMode, type LogOptions, type HighlightRule } from '../command/types.js';

// webview 侧脚本错误诊断输出（extension.ts 注入 OutputChannel 写入函数，避免循环依赖）
let diagnostic: (msg: string) => void = (msg) => console.error('[Serial Commander]', msg);

/** 注入诊断日志函数（extension.ts 的 log），webview 脚本错误将写入输出面板 */
export function setDiagnosticLogger(fn: (msg: string) => void): void {
	diagnostic = fn;
}

interface PanelMessage {
	type: string;
	[key: string]: unknown;
}

const BAUD_RATES = [1200, 2400, 4800, 9600, 14400, 19200, 38400, 57600, 115200, 230400, 460800, 921600];

/** 与容器无关的共享控制器：串口管理、模板、配置与消息处理。 */
export class SerialViewController {
	private serial = new SerialManager();
	private readonly templates: TemplateStore;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly webview: vscode.Webview,
		private readonly post: (msg: Record<string, unknown>) => void
	) {
		this.templates = new TemplateStore(context);
	}

	/** 每次视图创建时重建串口管理器：关闭视图即断开串口 */
	/** 呼出日志搜索（Ctrl+F 命令入口） */
	focusSearch(): void {
		this.post({ type: 'openSearch' });
	}

	/**
	 * 统一提示通道：全部走「会自动消失」的提示，不用 showErrorMessage/showWarningMessage——
	 * 不带按钮的弹窗不会自动关闭，会一直挂在右下角。
	 * webview 内 toast 按级别 2~6 秒自动隐藏；状态栏消息 8 秒后自动清除。
	 */
	notify(level: 'info' | 'ok' | 'warn' | 'error', text: string): void {
		this.post({ type: 'toast', level, text });
		const icon = level === 'error' ? '$(error)' : level === 'warn' ? '$(warning)' : level === 'ok' ? '$(check)' : '$(info)';
		vscode.window.setStatusBarMessage(`${icon} ${text}`, 8000);
	}

	init(): void {
		this.serial.dispose();
		this.serial = new SerialManager();
		this.serial.onData = (data) => {
			this.post({ type: 'log', direction: 'rx', data: bytesToHex(data), time: new Date() });
		};
		this.serial.onError = (err) => {
			this.notify('error', vscode.l10n.t('Serial error: {0}', err.message));
		};
		this.serial.onClose = () => {
			this.post({ type: 'status', connected: false });
		};
		// 链路丢失（设备拔出/被其他程序抢占导致 COM 口从系统消失）：自动断开并提示
		this.serial.onLinkLost = (path) => {
			void this.serial.close();
			this.post({ type: 'status', connected: false });
			this.notify('warn', vscode.l10n.t('Serial port {0} disappeared from the system (device unplugged or channel taken over by another program). Disconnected automatically.', path));
		};
		this.serial.onGarbageDetected = () => {
			void this.serial.close();
			this.post({ type: 'status', connected: false });
			this.notify(
				'warn',
				vscode.l10n.t(
					'Garbage data detected on serial port (printable character ratio too low). Connection closed automatically. Please check baud rate, data bits, stop bits and parity settings.'
				)
			);
		};
	}

	dispose(): void {
		this.serial.dispose();
	}

	async handleMessage(msg: PanelMessage): Promise<void> {
		switch (msg.type) {
			case 'webviewFocus':
				// 同步 webview 聚焦状态到 when 上下文（参照终端 terminalFocus 机制），
				// 使 ctrl+f 键绑定仅在焦点位于插件界面内时命中，避免误触发/拦截编辑器查找
				void vscode.commands.executeCommand('setContext', 'serialCommander.focused', !!msg.focused);
				break;

			case 'scriptError':
				// webview 内脚本错误：写入诊断日志（输出面板），便于定位界面异常
				diagnostic(`webview script error: ${String(msg.message ?? 'unknown')}`);
				break;

			case 'perfLog':
				// webview 性能探针汇总（接收负载期间每 5 秒一行），写入输出面板供定位卡顿来源
				diagnostic(`[perf] ${String(msg.text ?? '')}`);
				break;

			case 'init':
				// 先下发轻量数据；端口枚举（首次需加载串口原生模块，较慢）最后执行，不阻塞界面初始化
				this.post({ type: 'baudRates', rates: BAUD_RATES });
				this.post({ type: 'algorithmLabels', labels: getChecksumAlgorithmLabels(vscode.env.language) });
				this.post({ type: 'paramTypeLabels', labels: getParamTypeLabels(vscode.env.language) });
				this.post({ type: 'templates', templates: this.templates.getAll() });
				this.post({ type: 'config', config: this.loadConfig() });
				this.post({ type: 'garbageDetect', config: this.loadGarbageConfig() });
				this.post({ type: 'logOptions', config: this.loadLogOptions() });
				this.post({ type: 'highlightRules', rules: this.loadHighlightRules() });
				this.post({ type: 'quickCommands', commands: this.loadQuickCommands() });
				this.post({ type: 'status', connected: this.serial.isOpen, path: this.serial.currentPath });
				await this.refreshPorts();
				break;

			case 'listPorts':
				await this.refreshPorts();
				break;

			case 'open': {
				const config = msg.config as SerialConfig;
				try {
					await this.serial.open(config);
					this.saveConfig(config);
					this.applyGarbageDetection();
					this.post({ type: 'status', connected: true, path: config.port });
				} catch (e) {
					this.notify('error', e instanceof Error ? e.message : String(e));
				}
				break;
			}

			case 'close':
				await this.serial.close();
				this.post({ type: 'status', connected: false });
				break;

			case 'send': {
				const templateId = msg.templateId as string;
				const paramValues = (msg.paramValues ?? {}) as Record<string, string>;
				const template = this.templates.getAll().find((t) => t.id === templateId);
				if (!template) {
					this.notify('error', vscode.l10n.t('Command template not found'));
					return;
				}
				try {
					const bytes = buildCommand(template, paramValues);
					this.serial.send(bytes);
					this.post({ type: 'log', direction: 'tx', data: bytesToHex(bytes), time: new Date() });
				} catch (e) {
					this.notify('error', e instanceof Error ? e.message : String(e));
				}
				break;
			}

			case 'sendPayload': {
				// 用户实时输入载荷发送：命令包定义头部/校验和/尾部，输入内容作为载荷
				const templateId = msg.templateId as string;
				const payloadText = (msg.payloadText as string) ?? '';
				const template = this.templates.getAll().find((t) => t.id === templateId);
				if (!template) {
					this.notify('error', vscode.l10n.t('Command template not found'));
					return;
				}
				try {
					const bytes = buildCommandFromInput(template, payloadText);
					if (bytes.length === 0) {
						this.notify('warn', vscode.l10n.t('Nothing to send: header and payload are both empty'));
						return;
					}
					this.serial.send(bytes);
					this.post({ type: 'log', direction: 'tx', data: bytesToHex(bytes), time: new Date() });
				} catch (e) {
					this.notify('error', e instanceof Error ? e.message : String(e));
				}
				break;
			}

			case 'preview': {
				const templateId = msg.templateId as string;
				const paramValues = (msg.paramValues ?? {}) as Record<string, string>;
				const template = this.templates.getAll().find((t) => t.id === templateId);
				if (!template) {
					this.post({ type: 'previewResult', error: vscode.l10n.t('Command template not found') });
					return;
				}
				try {
					const bytes = buildCommand(template, paramValues);
					this.post({ type: 'previewResult', hex: bytesToHex(bytes), bytes: bytes.length });
				} catch (e) {
					this.post({ type: 'previewResult', error: e instanceof Error ? e.message : String(e) });
				}
				break;
			}

			case 'saveTemplate': {
				const t = msg.template as CommandTemplate;
				try {
					const saved = this.templates.save(t);
					this.post({ type: 'templateSaved', template: saved });
				} catch (e) {
					this.notify('error', e instanceof Error ? e.message : String(e));
				}
				break;
			}

			case 'deleteTemplate': {
				const id = msg.templateId as string;
				this.templates.delete(id);
				this.post({ type: 'templates', templates: this.templates.getAll() });
				// 顺带清理引用该模板的快捷命令
				const cmds = this.loadQuickCommands().filter((c) => c.templateId !== id);
				this.saveQuickCommands(cmds);
				this.post({ type: 'quickCommands', commands: cmds });
				break;
			}

			case 'exportConfig':
				try {
					await this.templates.exportToFile(this.loadQuickCommands());
				} catch (e) {
					this.notify('error', vscode.l10n.t('Export failed: {0}', e instanceof Error ? e.message : String(e)));
				}
				break;

			case 'importConfig':
				try {
					const result = await this.templates.importFromFile();
					if (result.templatesImported > 0) {
						this.post({ type: 'templates', templates: this.templates.getAll() });
						void vscode.window.showInformationMessage(
							vscode.l10n.t('Successfully imported {0} command(s)', result.templatesImported)
						);
					}
					if (result.quickCommands && result.quickCommands.length > 0) {
						// 合并快捷命令：同 id 覆盖，无 id 生成新 id
						const map = new Map(this.loadQuickCommands().map((c) => [c.id, c]));
						for (const c of result.quickCommands) {
							if (!c || !c.name) {continue;}
							map.set(c.id || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, c);
						}
						this.saveQuickCommands([...map.values()]);
						this.post({ type: 'quickCommands', commands: this.loadQuickCommands() });
						this.notify('ok', vscode.l10n.t('Successfully imported {0} quick command(s)', result.quickCommands.length));
					}
				} catch (e) {
					this.notify('error', vscode.l10n.t('Import failed: {0}', e instanceof Error ? e.message : String(e)));
				}
				break;

			case 'newTemplate': {
				const name = msg.name as string;
				this.post({ type: 'editTemplate', template: newTemplate(name || '新命令'), isNew: true });
				break;
			}

			case 'editTemplate': {
				const t = msg.template as CommandTemplate;
				if (!t) {return;}
				this.post({ type: 'editTemplate', template: t, isNew: !!msg.isNew });
				break;
			}

			case 'updateGarbageDetect': {
				const cfg = msg.config as { enabled: boolean; threshold: number };
				if (!cfg) {return;}
				this.saveGarbageConfig({ enabled: !!cfg.enabled, threshold: Number(cfg.threshold) || 60 });
				this.applyGarbageDetection();
				break;
			}

			case 'rawSend': {
				// mode: 'hex' = 按 HEX 解析（缺省，兼容旧消息）；'text' = 按 UTF-8 文本编码发送
				const mode: RawSendMode = msg.mode === 'text' ? 'text' : 'hex';
				try {
					let bytes: Uint8Array;
					if (mode === 'text') {
						const text = (msg.text as string) ?? '';
						bytes = new TextEncoder().encode(text);
						if (bytes.length === 0) {
							this.notify('warn', vscode.l10n.t('Please enter data to send'));
							return;
						}
					} else {
						const hex = (msg.hex as string) ?? '';
						bytes = bytesFromHexInput(hex);
						if (bytes.length === 0) {
							this.notify('warn', vscode.l10n.t('Please enter HEX data to send'));
							return;
						}
					}
					this.serial.send(bytes);
					this.post({ type: 'log', direction: 'tx', data: bytesToHex(bytes), time: new Date() });
				} catch (e) {
					this.notify('error', e instanceof CommandBuildError ? e.message : vscode.l10n.t('Invalid HEX data format'));
				}
				break;
			}

			case 'clearLog':
				this.post({ type: 'logCleared' });
				break;

			case 'saveLog': {
				const text = (msg.text as string) ?? '';
				if (!text) {
					this.notify('warn', vscode.l10n.t('No logs to save'));
					return;
				}
				const now = new Date();
				const pad = (n: number, w = 2) => String(n).padStart(w, '0');
				const stamp =
					`${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
					`${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
				const baseUri = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir());
				const uri = await vscode.window.showSaveDialog({
					defaultUri: vscode.Uri.joinPath(baseUri, `serial-log-${stamp}.txt`),
					filters: { 'Text': ['txt'], 'All files': ['*'] },
					saveLabel: vscode.l10n.t('Save Log'),
				});
				if (!uri) {return;}
				await vscode.workspace.fs.writeFile(uri, Buffer.from(text, 'utf8'));
				this.notify('ok', vscode.l10n.t('Log saved to: {0}', uri.fsPath));
				break;
			}

			case 'updateLogOptions': {
				const cfg = msg.config as Partial<LogOptions>;
				if (!cfg) {return;}
				const cur = this.loadLogOptions();
				this.saveLogOptions({
					showTimestamp: cfg.showTimestamp !== false,
					showDir: cfg.showDir !== false,
					txMode: cfg.txMode === 'hex' ? 'hex' : 'ascii',
					rxMode: cfg.rxMode === 'hex' ? 'hex' : 'ascii',
					txColor: SerialViewController.isValidColor(cfg.txColor) ? cfg.txColor! : cur.txColor,
					rxColor: SerialViewController.isValidColor(cfg.rxColor) ? cfg.rxColor! : cur.rxColor,
					fontSize: SerialViewController.clampFontSize(cfg.fontSize, cur.fontSize),
				});
				break;
			}

			case 'addQuickCommand': {
				const templateId = (msg.templateId as string) ?? '';
				const payload = (msg.payload as string) ?? '';
				const name = (msg.name as string) || 'Quick';
				const isRaw = !templateId || templateId === 'raw';
				const mode: RawSendMode = isRaw && msg.mode === 'text' ? 'text' : 'hex';
				const cmds = this.loadQuickCommands();
				if (!cmds.some((c) => c.templateId === templateId && c.payload === payload && (c.mode ?? 'hex') === mode)) {
					cmds.push({
						id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
						name,
						templateId,
						payload,
						...(isRaw && mode === 'text' ? { mode } : {}),
					});
					this.saveQuickCommands(cmds);
				}
				this.post({ type: 'quickCommands', commands: this.loadQuickCommands() });
				break;
			}

			case 'renameQuickCommand': {
				const id = msg.id as string;
				const name = ((msg.name as string) || '').trim();
				if (!id || !name) {return;}
				const cmds = this.loadQuickCommands().map((c) => (c.id === id ? { ...c, name } : c));
				this.saveQuickCommands(cmds);
				this.post({ type: 'quickCommands', commands: this.loadQuickCommands() });
				break;
			}

			case 'updateQuickCommand': {
				const id = msg.id as string;
				const templateId = (msg.templateId as string) ?? '';
				const payload = (msg.payload as string) ?? '';
				if (!id) {return;}
				const isRaw = !templateId || templateId === 'raw';
				const cmds = this.loadQuickCommands().map((c) => {
					if (c.id !== id) {return c;}
					const updated = { ...c, templateId, payload };
					if (!isRaw || msg.mode === 'hex') {delete updated.mode;}
					else if (msg.mode === 'text') {updated.mode = 'text';}
					return updated;
				});
				this.saveQuickCommands(cmds);
				this.post({ type: 'quickCommands', commands: this.loadQuickCommands() });
				break;
			}

			case 'removeQuickCommand': {
				const id = msg.id as string;
				this.saveQuickCommands(this.loadQuickCommands().filter((c) => c.id !== id));
				this.post({ type: 'quickCommands', commands: this.loadQuickCommands() });
				break;
			}

			case 'saveHighlightRules': {
				const rules = Array.isArray(msg.rules) ? msg.rules as HighlightRule[] : [];
				this.saveHighlightRules(
					rules
						.filter((r) => r && typeof r === 'object' && typeof r.pattern === 'string' && r.pattern.length > 0)
						.slice(0, 20)
						.map((r) => ({
							id: typeof r.id === 'string' ? r.id : '',
							name: typeof r.name === 'string' ? r.name : r.pattern,
							pattern: r.pattern,
							isRegex: !!r.isRegex,
							matchCase: !!r.matchCase,
							color: SerialViewController.isValidColor(r.color) ? r.color : '#ffd60a',
							enabled: r.enabled !== false,
						}))
				);
				break;
			}
		}
	}

	private async refreshPorts(): Promise<void> {
		try {
			const ports = await this.serial.listPorts();
			this.post({
				type: 'ports',
				ports: ports.map((p) => ({ path: p.path, manufacturer: p.manufacturer || '' })),
			});
		} catch (e) {
			this.notify('error', vscode.l10n.t('Failed to enumerate serial ports: {0}', e instanceof Error ? e.message : String(e)));
		}
	}

	private static readonly configKey = 'serialCommander.serialConfig.v1';

	private loadConfig(): SerialConfig {
		return this.context.globalState.get<SerialConfig>(SerialViewController.configKey, {
			port: '',
			baudRate: 115200,
			dataBits: 8,
			stopBits: 1,
			parity: 'none',
			newline: '',
		});
	}

	private saveConfig(config: SerialConfig): void {
		void this.context.globalState.update(SerialViewController.configKey, config);
	}

	private static readonly garbageKey = 'serialCommander.garbageDetect.v1';

	private loadGarbageConfig(): { enabled: boolean; threshold: number } {
		return this.context.globalState.get<{ enabled: boolean; threshold: number }>(SerialViewController.garbageKey, {
			enabled: false,
			threshold: 60,
		});
	}

	private saveGarbageConfig(cfg: { enabled: boolean; threshold: number }): void {
		void this.context.globalState.update(SerialViewController.garbageKey, cfg);
	}

	private static readonly logOptionsKey = 'serialCommander.logOptions.v1';

	private loadLogOptions(): LogOptions {
		const stored = this.context.globalState.get<Partial<LogOptions> | undefined>(SerialViewController.logOptionsKey);
		return {
			showTimestamp: stored?.showTimestamp !== false,
			showDir: stored?.showDir !== false,
			txMode: stored?.txMode === 'hex' ? 'hex' : 'ascii',
			rxMode: stored?.rxMode === 'hex' ? 'hex' : 'ascii',
			txColor: SerialViewController.isValidColor(stored?.txColor) ? stored!.txColor : '#4fc1ff',
			rxColor: SerialViewController.isValidColor(stored?.rxColor) ? stored!.rxColor : '#6ee7c8',
			fontSize: SerialViewController.clampFontSize(stored?.fontSize, 13),
		};
	}

	/** 校验 #rrggbb 颜色字符串 */
	private static isValidColor(v: unknown): v is string {
		return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
	}

	/** 字号限制在 10~24px 之间 */
	private static clampFontSize(v: unknown, def: number): number {
		const n = typeof v === 'number' ? v : Number(v);
		if (!Number.isFinite(n)) {return def;}
		return Math.min(24, Math.max(10, Math.round(n)));
	}

	private saveLogOptions(cfg: LogOptions): void {
		void this.context.globalState.update(SerialViewController.logOptionsKey, cfg);
	}

	private static readonly quickKey = 'serialCommander.quickCommands.v1';

	private loadQuickCommands(): QuickCommand[] {
		return this.context.globalState.get<QuickCommand[]>(SerialViewController.quickKey, []).map((command) => {
			if (!command.templateId || command.templateId === 'raw' || command.mode === undefined) {return command;}
			const normalized = { ...command };
			delete normalized.mode;
			return normalized;
		});
	}

	private static readonly highlightKey = 'serialCommander.highlightRules.v1';

	private loadHighlightRules(): HighlightRule[] {
		const rules = this.context.globalState.get<HighlightRule[]>(SerialViewController.highlightKey, []);
		return rules.filter((r) => r && typeof r.pattern === 'string' && r.pattern.length > 0).slice(0, 20);
	}

	private saveHighlightRules(rules: HighlightRule[]): void {
		void this.context.globalState.update(SerialViewController.highlightKey, rules);
	}

	private saveQuickCommands(cmds: QuickCommand[]): void {
		void this.context.globalState.update(SerialViewController.quickKey, cmds);
	}

	/** 根据配置启用/停用乱码检测（窗口 64 字节、连续 3 个乱码窗口触发） */
	private applyGarbageDetection(): void {
		const cfg = this.loadGarbageConfig();
		if (!cfg.enabled) {
			this.serial.setGarbageDetection(null);
			return;
		}
		const threshold = Math.min(0.99, Math.max(0.01, (cfg.threshold || 60) / 100));
		this.serial.setGarbageDetection({ threshold, windowBytes: 64, minWindows: 3 });
	}
}

/** 底部面板视图（panel 容器，与终端同区域）。用户可将该视图直接拖到侧边栏。 */
export class SerialViewProvider implements vscode.WebviewViewProvider {
	static readonly viewType = 'serialCommander.view';
	/** 供测试/诊断统计视图被创建（resolve）的次数 */
	static resolveCount = 0;
	/** 当前 provider 实例（供命令入口向视图发消息） */
	static instance: SerialViewProvider | undefined;

	private view: vscode.WebviewView | undefined;
	private controller: SerialViewController | undefined;

	constructor(private readonly context: vscode.ExtensionContext) {
		SerialViewProvider.instance = this;
	}

	/** 视图是否已创建（供测试/诊断） */
	get isViewResolved(): boolean {
		return !!this.view;
	}

	/** 向当前视图发送打开日志搜索的请求 */
	focusSearch(): void {
		this.controller?.focusSearch();
	}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		SerialViewProvider.resolveCount++;
		this.view = webviewView;
		console.log('[Serial Commander] bottom panel view resolved, count =', SerialViewProvider.resolveCount);

		const wv = webviewView.webview;
		wv.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
		};
		wv.html = getSerialHtml(this.context, wv);

		this.controller?.dispose();
		this.controller = new SerialViewController(this.context, wv, (msg) => void wv.postMessage(msg));
		this.controller.init();

		webviewView.onDidDispose(() => {
			console.log('[Serial Commander] bottom panel view disposed');
			this.controller?.dispose();
			this.controller = undefined;
			this.view = undefined;
		});

		webviewView.webview.onDidReceiveMessage((msg: PanelMessage) => {
			this.controller?.handleMessage(msg).catch((e) => {
				console.error('[Serial Commander] handle panel message failed:', msg?.type, e);
				this.controller?.notify(
					'error',
					vscode.l10n.t('Failed to handle panel message: {0}', e instanceof Error ? e.message : String(e))
				);
			});
		});
	}
}

let editorPanel: vscode.WebviewPanel | undefined;

/** Ctrl+F 命令入口：向面板视图或编辑器视图发送打开搜索请求 */
export function focusSearchInActiveView(): void {
	SerialViewProvider.instance?.focusSearch();
	if (editorPanel) {
		void editorPanel.webview.postMessage({ type: 'openSearch' });
	}
}

/** 在编辑器区（Editor）打开同一串口界面；已打开时聚焦并复用 */
export function createSerialEditorPanel(context: vscode.ExtensionContext): vscode.WebviewPanel {
	if (editorPanel) {
		editorPanel.reveal(editorPanel.viewColumn ?? vscode.ViewColumn.Beside, true);
		return editorPanel;
	}
	const panel = vscode.window.createWebviewPanel(
		'serialCommander.editor',
		vscode.l10n.t('Serial Commander'),
		vscode.ViewColumn.Beside,
		{
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
		}
	);
	const wv = panel.webview;
	wv.html = getSerialHtml(context, wv);

	const controller = new SerialViewController(context, wv, (msg) => void wv.postMessage(msg));
	controller.init();

	panel.webview.onDidReceiveMessage((msg: PanelMessage) => {
		controller.handleMessage(msg).catch((e) => {
			console.error('[Serial Commander] handle editor panel message failed:', msg?.type, e);
			controller.notify(
				'error',
				vscode.l10n.t('Failed to handle editor panel message: {0}', e instanceof Error ? e.message : String(e))
			);
		});
	});
	panel.onDidDispose(() => {
		controller.dispose();
		if (editorPanel === panel) {editorPanel = undefined;}
	});
	editorPanel = panel;
	return panel;
}

function getSerialHtml(context: vscode.ExtensionContext, webview: vscode.Webview): string {
	const media = vscode.Uri.joinPath(context.extensionUri, 'media');
	const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'style.css'));
	const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.js'));
	const nonce = getNonce();
	const isZh = vscode.env.language.toLowerCase().startsWith('zh');
	const docTitle = vscode.l10n.t('Serial Commander Pro');
	const htmlLang = isZh ? 'zh-CN' : 'en';

	return /* html */ `<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${styleUri}">
<title>${docTitle}</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}">
	// 界面语言（zh 开头为中文，其余按英文）
	window.__LOCALE__ = ${JSON.stringify(vscode.env.language)};
	// 捕获页面脚本错误并显示，便于诊断加载失败问题
	window.addEventListener('error', function (e) {
		var app = document.getElementById('app');
		if (app && !app.children.length) {
			var div = document.createElement('div');
			div.style.cssText = 'padding:16px;color:#f14c4c;font-family:Consolas,monospace;font-size:12px;white-space:pre-wrap;word-break:break-all;';
			div.textContent = '界面加载失败: ' + (e.message || e.error || '未知错误');
			app.appendChild(div);
		}
	});
</script>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

function getNonce(): string {
	let text = '';
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	for (let i = 0; i < 32; i++) {text += chars.charAt(Math.floor(Math.random() * chars.length));}
	return text;
}

/** 将用户输入的 hex 字符串（含分隔符/0x 前缀）解析为字节 */
function bytesFromHexInput(input: string): Uint8Array {
	const cleaned = input.replace(/0x/gi, '').replace(/[\s,;:_-]/g, '');
	if (cleaned.length % 2 !== 0) {throw new CommandBuildError('HEX 长度必须为偶数');}
	const out = new Uint8Array(cleaned.length / 2);
	for (let i = 0; i < out.length; i++) {
		const b = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
		if (Number.isNaN(b)) {throw new CommandBuildError('无效的 HEX 字符');}
		out[i] = b;
	}
	return out;
}
