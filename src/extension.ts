// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import { SerialViewProvider, createSerialEditorPanel, focusSearchInActiveView, setDiagnosticLogger } from './webview/panel.js';

let output: vscode.OutputChannel | undefined;

// This method is called when your extension is activated
export function activate(context: vscode.ExtensionContext) {
	output = vscode.window.createOutputChannel('Serial Commander');
	// webview 内脚本错误写入输出面板，便于诊断界面异常
	setDiagnosticLogger((msg) => output?.appendLine(msg));
	output.appendLine('[activate] Serial Commander 扩展已激活');
	console.log('[Serial Commander] activated');

	// 后台预热串口原生模块：与 webview 渲染并行加载，首次打开面板枚举端口更快（失败静默，后续会自动重试）
	void import('serialport').catch(() => {});

	const provider = new SerialViewProvider(context);

	context.subscriptions.push(
		output,
		// 注册到底部面板（panel 容器），与终端同区域
		vscode.window.registerWebviewViewProvider(SerialViewProvider.viewType, provider, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
		vscode.commands.registerCommand('serial-commander.openPanel', () => {
			log('执行命令 serial-commander.openPanel');
			try {
				// 聚焦底部面板中的 Serial Commander 视图
				void vscode.commands.executeCommand('serialCommander.view.focus');
			} catch (e) {
				log(`打开面板失败: ${e instanceof Error ? e.stack || e.message : String(e)}`);
				console.error('[Serial Commander] open panel error', e);
				void vscode.window.showErrorMessage(
					vscode.l10n.t('Failed to open panel: {0}', e instanceof Error ? e.message : String(e))
				);
			}
		}),
		vscode.commands.registerCommand('serial-commander.openEditor', () => {
			log('执行命令 serial-commander.openEditor');
			try {
				// 在编辑器区（Editor）打开同一串口界面
				createSerialEditorPanel(context);
			} catch (e) {
				log(`在编辑器区打开失败: ${e instanceof Error ? e.stack || e.message : String(e)}`);
				console.error('[Serial Commander] open editor error', e);
				void vscode.window.showErrorMessage(
					vscode.l10n.t('Failed to open in editor: {0}', e instanceof Error ? e.message : String(e))
				);
			}
		}),
		// Ctrl+F：仅当 Serial Commander 视图活跃时触发（键绑定 when 已限定），覆盖 VS Code 内建 webview 查找框
		vscode.commands.registerCommand('serial-commander.searchInLog', () => {
			log('执行命令 serial-commander.searchInLog');
			focusSearchInActiveView();
		})
	);

	// 导出 provider 供测试/诊断使用
	return { provider };
}

export function log(message: string): void {
	output?.appendLine(message);
	console.log(`[Serial Commander] ${message}`);
}

// This method is called when your extension is deactivated
export function deactivate() {}
