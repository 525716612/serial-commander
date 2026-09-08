import * as assert from 'assert';
import * as vscode from 'vscode';

suite('Serial Commander 冒烟测试', function () {
	this.timeout(15000);

	test('openPanel 命令可执行且底部面板视图命令已注册', async () => {
		// 先执行命令（触发懒激活），不应抛异常
		await vscode.commands.executeCommand('serial-commander.openPanel');

		const cmds = await vscode.commands.getCommands(true);
		assert.ok(
			cmds.includes('serial-commander.openPanel'),
			'命令 serial-commander.openPanel 未注册，扩展可能未激活'
		);
		// views.panel 容器视图会自动注册 focus 命令，存在即说明视图贡献生效
		assert.ok(
			cmds.includes('serialCommander.view.focus'),
			'命令 serialCommander.view.focus 未注册，底部面板视图未生效'
		);
	});

	test('serialport native 模块可在扩展宿主中加载并枚举端口', async () => {
		const { SerialPort } = await import('serialport');
		const ports = await SerialPort.list();
		assert.ok(Array.isArray(ports), `SerialPort.list 返回异常: ${String(ports)}`);
	});

	test('扩展已激活', async () => {
		const ext = vscode.extensions.getExtension('serial-commander-pro') ??
			vscode.extensions.all.find((e) => e.packageJSON.name === 'serial-commander-pro');
		assert.ok(ext, '未找到已加载的 serial-commander-pro 扩展');
	});
});
