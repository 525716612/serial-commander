// 串口管理器：封装 serialport，负责端口枚举、连接与数据收发

import type { PortInfo } from '@serialport/bindings-interface';
import type { SerialConfig } from '../command/types.js';
import { BridgePort, listWindowsPorts, shouldUseBridge, type PortTransport } from './WslBridge.js';

/**
 * 延迟加载 serialport 原生模块。
 * 该模块在 VS Code 扩展宿主的 Electron 环境下可能因 ABI/编译问题加载失败，
 * 因此不放在模块顶层 require，改为首次使用时再加载，失败时抛出明确错误。
 */
async function loadSerialPort(): Promise<typeof import('serialport').SerialPort> {
	try {
		const mod = await import('serialport');
		return mod.SerialPort;
	} catch (e) {
		throw new Error(
			`无法加载串口原生模块 serialport，请确认 node_modules 依赖完整（可在终端运行 npm install）：${e instanceof Error ? e.message : String(e)}`
		);
	}
}

export interface SerialDataHandler {
	(data: Buffer): void;
}
export interface SerialErrorHandler {
	(err: Error): void;
}
export interface SerialCloseHandler {
	(): void;
}

/** 乱码检测配置 */
export interface GarbageDetectOptions {
	/** 可打印字符占比阈值（0-1），一窗口低于该值视为乱码窗口 */
	threshold: number;
	/** 统计窗口大小（字节数） */
	windowBytes: number;
	/** 连续出现多少个乱码窗口后判定为乱码 */
	minWindows: number;
}

/** 判断字节是否为可打印字符（可打印 ASCII 与常见文本控制符） */
function isPrintableByte(b: number): boolean {
	return (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d;
}

/**
 * 乱码检测器：按窗口统计可打印字符占比，连续多个低质量窗口判定为乱码。
 * 独立成类便于单元测试。
 */
export class GarbageDetector {
	private buf: number[] = [];
	private badWindows = 0;

	constructor(private readonly options: GarbageDetectOptions) {}

	/** 送入接收字节，返回是否已判定为乱码（判定后自动复位） */
	feed(data: Uint8Array): boolean {
		for (const b of data) {
			this.buf.push(b);
			if (this.buf.length < this.options.windowBytes) {continue;}
			let printable = 0;
			for (const x of this.buf) {
				if (isPrintableByte(x)) {printable++;}
			}
			const ratio = printable / this.buf.length;
			this.buf = [];
			if (ratio < this.options.threshold) {
				this.badWindows++;
				if (this.badWindows >= this.options.minWindows) {
					this.reset();
					return true;
				}
			} else {
				this.badWindows = 0;
			}
		}
		return false;
	}

	reset(): void {
		this.buf = [];
		this.badWindows = 0;
	}
}

export class SerialManager {
	/** 当前传输：WSL 环境下是桥接串口，其余情况是原生 serialport */
	private port: PortTransport | null = null;

	onData: SerialDataHandler = () => {};
	onError: SerialErrorHandler = () => {};
	onClose: SerialCloseHandler = () => {};
	onGarbageDetected: () => void = () => {};

	/** 链路丢失回调：连接期间当前端口从系统枚举中消失（拔出/被其他程序抢占导致重新枚举）时触发 */
	onLinkLost: (path: string) => void = () => {};

	/** 链路看门狗定时器 */
	private linkTimer: ReturnType<typeof setTimeout> | null = null;

	/** 本轮连接是否已上报过链路丢失（避免重复触发） */
	private linkLostReported = false;

	/** 乱码检测器（null 表示关闭） */
	private garbageDetector: GarbageDetector | null = null;

	/** 启用/停用乱码检测（开关状态变化或断开时调用） */
	setGarbageDetection(options: GarbageDetectOptions | null): void {
		this.garbageDetector = options ? new GarbageDetector(options) : null;
	}

	get isOpen(): boolean {
		return this.port?.isOpen ?? false;
	}

	get currentPath(): string {
		return this.port?.path ?? '';
	}

	/**
	 * 枚举可用端口。
	 * WSL 内 sysfs 残缺导致 udev 不可用、原生枚举恒为空，故同时取 Windows 侧 COM 口合并返回。
	 */
	async listPorts(): Promise<PortInfo[]> {
		const SerialPort = await loadSerialPort();
		const [native, win] = await Promise.all([SerialPort.list(), listWindowsPorts()]);
		const seen = new Set(native.map((p) => p.path));
		return [...native, ...win.filter((p) => !seen.has(p.path))];
	}

	async open(config: SerialConfig): Promise<void> {
		if (!config.port) {throw new Error('未选择串口');}
		if (this.port?.isOpen) {
			await this.close();
		}
		if (await shouldUseBridge(config.port)) {
			await this.openBridge(config);
		} else {
			await this.openNative(config);
		}
		// 连接成功后启动链路看门狗：设备被拔出/被其他程序抢占（COM 口从系统消失）时自动上报
		this.startLinkWatch();
	}

	/** 收到新数据时交给乱码检测，超阈值则回调 */
	private feedData(data: Buffer): void {
		this.onData(data);
		if (this.garbageDetector && this.garbageDetector.feed(data)) {
			this.setGarbageDetection(null);
			this.onGarbageDetected();
		}
	}

	/** 断开统一处理：清空状态并通知外部 */
	private handleDisconnect(): void {
		this.stopLinkWatch();
		this.port = null;
		this.setGarbageDetection(null);
		this.onClose();
	}

	/** WSL 环境：经 Windows 侧桥接进程打开 COM 口 */
	private async openBridge(config: SerialConfig): Promise<void> {
		const port = new BridgePort(config);
		port.onData = (data) => this.feedData(data);
		port.onError = (err) => this.onError(err);
		port.onClose = () => this.handleDisconnect();

		await port.openPort();
		if (!port.isOpen) {throw new Error(`打开串口 ${config.port} 失败`);}
		this.port = port;
	}

	/** 常规环境：直接用 serialport 打开设备节点 */
	private async openNative(config: SerialConfig): Promise<void> {
		const SerialPort = await loadSerialPort();
		const port = new SerialPort(
			{
				path: config.port,
				baudRate: config.baudRate,
				dataBits: config.dataBits,
				stopBits: config.stopBits,
				parity: config.parity,
				autoOpen: false,
			},
			(err) => {
				if (err) {this.onError(err);}
			}
		);

		await new Promise<void>((resolve, reject) => {
			port.open((err) => {
				if (err) {
					reject(new Error(`打开串口 ${config.port} 失败: ${err.message}`));
				} else {
					resolve();
				}
			});
		});

		this.port = port;
		port.on('data', (data: Buffer) => this.feedData(data));
		port.on('error', (err: Error) => this.onError(err));
		port.on('close', () => this.handleDisconnect());
	}

	async close(): Promise<void> {
		this.stopLinkWatch();
		if (!this.port) {return;}
		const port = this.port;
		this.port = null;
		if (port.isOpen) {
			await new Promise<void>((resolve) => {
				port.close(() => resolve());
			});
		}
	}

	write(data: Uint8Array | string): void {
		if (!this.port?.isOpen) {throw new Error('串口未连接');}
		this.port.write(data);
	}

	/** 发送原始字节（Buffer） */
	send(bytes: Uint8Array): void {
		if (!this.port?.isOpen) {throw new Error('串口未连接');}
		this.port.write(Buffer.from(bytes), (err: Error | null | undefined) => {
			if (err) {this.onError(err);}
		});
	}

	/** 连接期间轮询系统枚举：当前口消失（拔出/被抢占重枚举）时回调 onLinkLost */
	private startLinkWatch(intervalMs = 2000): void {
		this.stopLinkWatch();
		this.linkLostReported = false;
		this.linkTimer = setInterval(() => { void this.checkLink(); }, intervalMs);
	}

	private stopLinkWatch(): void {
		if (this.linkTimer) {
			clearInterval(this.linkTimer);
			this.linkTimer = null;
		}
	}

	/** 看门狗单次检查。原生口只查系统枚举（无子进程）；桥接口（WSL 内原生枚举恒为空）走合并列表 */
	private async checkLink(): Promise<void> {
		const port = this.port;
		if (!port?.isOpen || this.linkLostReported) {return;}
		const path = port.path;
		try {
			const ports = (await shouldUseBridge(path)) ? await this.listPorts() : await this.listNativePorts();
			if (this.linkLostReported || this.port !== port || !port.isOpen) {return;}
			if (!ports.some((p) => p.path === path)) {
				this.linkLostReported = true;
				this.stopLinkWatch();
				this.onLinkLost(path);
			}
		} catch {
			// 枚举瞬时失败忽略，等下一轮
		}
	}

	/** 仅原生枚举（不经 Windows 互操作补列表，避免周期性派生子进程） */
	private async listNativePorts(): Promise<PortInfo[]> {
		const SerialPort = await loadSerialPort();
		return SerialPort.list();
	}

	dispose(): void {
		this.stopLinkWatch();
		if (this.port) {
			void this.close();
		}
	}
}
