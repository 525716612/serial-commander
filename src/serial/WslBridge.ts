// WSL 环境下通过 Windows interop 访问串口。
//
// WSL1 无法透传 USB 设备，且 sysfs 残缺导致 `udevadm info -e` 报错，
// 于是 serialport 的 Linux 枚举恒返回空表、也没有任何 /dev/tty* 可用。
// 唯一可行的路子是借 WSL 的 interop 调起 Windows 侧的 powershell.exe：
// 枚举走 .NET 的 GetPortNames()，打开走内嵌的 Win32 桥接进程，
// 再由桥接把串口字节泵到 WSL2 网关或 loopback 监听端口。

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import type { PortInfo } from '@serialport/bindings-interface';

const PS = 'powershell.exe';

/** 等待桥接进程就绪的上限：Add-Type 编译内嵌 C# 需要 1~2 秒 */
const START_TIMEOUT_MS = 20000;

/** Windows 串口名，WSL 侧端口列表只有这一类才走桥接 */
const COM_PORT_RE = /^COM\d+$/i;

/**
 * 生成桥接脚本：PowerShell 负责装配，C# 负责 Win32 串口与 TCP 泵。
 * 参数直接写成字面量——WSL1 的 interop 不会把自定义环境变量传给 Windows 进程，
 * 所以不能走 env；调用方已用白名单校验，此处不存在拼接风险。
 * 监听端口传 0 让系统分配，避免扩展与别的程序抢端口。
 */
function buildBridgeScript(hostAddress: string, port: string, baud: number, dataBits: number, parity: number, stop: number): string {
	return String.raw`$ErrorActionPreference = 'Stop'
$BindAddress = '${hostAddress}'
$Port = '${port}'
$Baud = ${baud}
$DataBits = ${dataBits}
$Parity = ${parity}
$Stop = ${stop}

$src = @'
using System;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Threading;

public static class SerialBridge
{
    const uint GENERIC_READ = 0x80000000;
    const uint GENERIC_WRITE = 0x40000000;
    const uint OPEN_EXISTING = 3;
    const uint EV_RXCHAR = 0x0001;
    const uint PURGE_RXCLEAR = 0x0008;
    const uint PURGE_TXCLEAR = 0x0004;

    [StructLayout(LayoutKind.Sequential)]
    public struct DCB
    {
        public uint DCBlength;
        public uint BaudRate;
        public uint Flags;
        public ushort wReserved;
        public ushort XonLim;
        public ushort XoffLim;
        public byte ByteSize;
        public byte Parity;
        public byte StopBits;
        public sbyte XonChar;
        public sbyte XoffChar;
        public sbyte ErrorChar;
        public sbyte EofChar;
        public sbyte EvtChar;
        public ushort wReserved1;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct COMMTIMEOUTS
    {
        public int ReadIntervalTimeout;
        public int ReadTotalTimeoutMultiplier;
        public int ReadTotalTimeoutConstant;
        public int WriteTotalTimeoutMultiplier;
        public int WriteTotalTimeoutConstant;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateFile(string lpFileName, uint dwDesiredAccess, uint dwShareMode,
        IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetCommState(IntPtr hFile, ref DCB lpDCB);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetCommState(IntPtr hFile, ref DCB lpDCB);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetCommTimeouts(IntPtr hFile, ref COMMTIMEOUTS lpCommTimeouts);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetCommMask(IntPtr hFile, uint dwEvtMask);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool WaitCommEvent(IntPtr hFile, out uint lpEvtMask, IntPtr lpOverlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool ReadFile(IntPtr hFile, byte[] lpBuffer, int nNumberOfBytesToRead,
        out int lpNumberOfBytesRead, IntPtr lpOverlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool WriteFile(IntPtr hFile, byte[] lpBuffer, int nNumberOfBytesToWrite,
        out int lpNumberOfBytesWritten, IntPtr lpOverlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool PurgeComm(IntPtr hFile, uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    static IntPtr handle = IntPtr.Zero;
    static volatile bool running = true;
    static ManualResetEvent accepted = new ManualResetEvent(false);

	public static int Run(string hostAddress, string port, int baud, int dataBits, int parity, int stopBits)
    {
        string path = "\\\\.\\" + port;
        handle = CreateFile(path, GENERIC_READ | GENERIC_WRITE, 0, IntPtr.Zero,
            OPEN_EXISTING, 0, IntPtr.Zero);
        if (handle == new IntPtr(-1))
        {
            return Fail(Marshal.GetLastWin32Error(), "打开 " + port);
        }

        DCB dcb = new DCB();
        dcb.DCBlength = (uint)Marshal.SizeOf(typeof(DCB));
        if (!GetCommState(handle, ref dcb))
        {
            return Fail(Marshal.GetLastWin32Error(), "GetCommState");
        }

        dcb.BaudRate = (uint)baud;
        dcb.ByteSize = (byte)dataBits;
        dcb.Parity = (byte)parity;
        dcb.StopBits = (byte)stopBits;
        // fBinary | fAbortOnError=0 | DTR/RTS 关闭 | 无收发流控
        dcb.Flags = 0x00000001;

        if (!SetCommState(handle, ref dcb))
        {
            return Fail(Marshal.GetLastWin32Error(), "SetCommState");
        }

        COMMTIMEOUTS t = new COMMTIMEOUTS();
        t.ReadIntervalTimeout = unchecked((int)0xFFFFFFFF);
        t.ReadTotalTimeoutMultiplier = 0;
        t.ReadTotalTimeoutConstant = 0;
        t.WriteTotalTimeoutMultiplier = 0;
        t.WriteTotalTimeoutConstant = 0;
        SetCommTimeouts(handle, ref t);

        PurgeComm(handle, PURGE_RXCLEAR | PURGE_TXCLEAR);
        SetCommMask(handle, EV_RXCHAR);
        Console.WriteLine("BRIDGE-OPENED " + port + " " + baud);
        Console.Out.Flush();

		IPAddress bindAddress = IPAddress.Parse(hostAddress);
		TcpListener listener = new TcpListener(bindAddress, 0);
		try
		{
			listener.Start();
		}
		catch (SocketException)
		{
			if (bindAddress.Equals(IPAddress.Loopback)) { throw; }
			try { listener.Stop(); } catch {}
			bindAddress = IPAddress.Loopback;
			listener = new TcpListener(bindAddress, 0);
			listener.Start();
		}
        int tcpPort = ((IPEndPoint)listener.LocalEndpoint).Port;
		TcpListener loopbackListener = null;
		if (!bindAddress.Equals(IPAddress.Loopback))
		{
			loopbackListener = new TcpListener(IPAddress.Loopback, tcpPort);
			try { loopbackListener.Start(); }
			catch (SocketException) { loopbackListener = null; }
		}
		string listenMessage = "BRIDGE-LISTENING " + tcpPort + " " + ((IPEndPoint)listener.LocalEndpoint).Address;
		if (loopbackListener != null) { listenMessage += " 127.0.0.1"; }
		Console.WriteLine(listenMessage);
        Console.Out.Flush();

        Thread watchdog = new Thread(delegate()
        {
            if (!accepted.WaitOne(60000))
            {
                Console.WriteLine("BRIDGE-TIMEOUT 等待扩展连入超时");
                Console.Out.Flush();
                Environment.Exit(3);
            }
        });
        watchdog.IsBackground = true;
        watchdog.Start();

        TcpClient client;
		while (true)
        {
			if (listener.Pending())
			{
				client = listener.AcceptTcpClient();
				break;
			}
			if (loopbackListener != null && loopbackListener.Pending())
			{
				client = loopbackListener.AcceptTcpClient();
				break;
			}
			Thread.Sleep(10);
        }
        accepted.Set();

        Console.WriteLine("BRIDGE-READY");
        Console.Out.Flush();

        NetworkStream ns = client.GetStream();
        Thread t1 = new Thread(delegate() { SerialToNet(ns); });
        Thread t2 = new Thread(delegate() { NetToSerial(ns); });
        t1.IsBackground = true;
        t2.IsBackground = true;
        t1.Start();
        t2.Start();
        t1.Join();
        t2.Join();

        Console.WriteLine("BRIDGE-DONE");
        Console.Out.Flush();

        try { CloseHandle(handle); } catch {}
        try { listener.Stop(); } catch {}
		try { if (loopbackListener != null) loopbackListener.Stop(); } catch {}
        try { client.Close(); } catch {}
        return 0;
    }

    static int Fail(int code, string what)
    {
        Console.WriteLine("BRIDGE-ERROR " + code + " " + what);
        Console.Out.Flush();
        return 2;
    }

    static void SerialToNet(NetworkStream ns)
    {
        byte[] buf = new byte[4096];
        try
        {
            while (running)
            {
                uint mask;
                if (!WaitCommEvent(handle, out mask, IntPtr.Zero)) { break; }
                while (running)
                {
                    int n;
                    if (!ReadFile(handle, buf, buf.Length, out n, IntPtr.Zero)) { return; }
                    if (n <= 0) { break; }
                    ns.Write(buf, 0, n);
                    ns.Flush();
                }
            }
        }
        catch (Exception)
        {
        }
        finally
        {
            // 串口侧任何退出路径都要连带收尾：否则 NetToSerial 会一直阻塞在 ns.Read，
            // Run 的 t2.Join 永不返回，桥接进程挂住且扩展收不到断开通知
            running = false;
            SetCommMask(handle, 0);
            try { ns.Close(); } catch { }
        }
    }

    static void NetToSerial(NetworkStream ns)
    {
        byte[] buf = new byte[4096];
        try
        {
            while (running)
            {
                int n = ns.Read(buf, 0, buf.Length);
                if (n <= 0) { break; }
                byte[] slice = new byte[n];
                Array.Copy(buf, slice, n);
                int written;
                if (!WriteFile(handle, slice, n, out written, IntPtr.Zero)) { break; }
            }
        }
        catch (Exception)
        {
        }
        running = false;
        SetCommMask(handle, 0);
    }
}
'@

Add-Type -TypeDefinition $src -Language CSharp
[void][SerialBridge]::Run($BindAddress, $Port, $Baud, $DataBits, $Parity, $Stop)
`;
}

/** SerialManager 需要的最小传输面，原生 SerialPort 与 BridgePort 都能满足 */
export interface PortTransport {
	readonly isOpen: boolean;
	readonly path: string;
	write(chunk: unknown, cb?: (error?: Error | null) => void): void;
	close(callback?: (error?: Error | null) => void): void;
}

let interopProbe: Promise<boolean> | undefined;

async function getBridgeHostAddress(): Promise<string> {
	let release: string;
	try {
		release = await readFile('/proc/sys/kernel/osrelease', 'utf8');
	} catch (e) {
		throw new Error(`无法读取 WSL 内核版本：${e instanceof Error ? e.message : String(e)}`);
	}
	if (!/microsoft.*(?:standard|wsl2)/i.test(release)) {return '127.0.0.1';}

	let routes: string;
	try {
		routes = await readFile('/proc/net/route', 'utf8');
	} catch (e) {
		throw new Error(`无法读取 /proc/net/route：${e instanceof Error ? e.message : String(e)}`);
	}
	for (const line of routes.split(/\r?\n/).slice(1)) {
		const [, destination, gateway, flags] = line.trim().split(/\s+/);
		if (destination !== '00000000' || !flags || !/^[0-9a-f]+$/i.test(flags) || !(Number.parseInt(flags, 16) & 1)) {continue;}
		if (gateway === '00000000') {return '127.0.0.1';}
		const match = /^([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(gateway ?? '');
		if (!match) {throw new Error(`WSL2 默认网关格式无效：${gateway ?? ''}`);}
		const octets = match.slice(1).map((octet) => Number.parseInt(octet, 16)).reverse();
		if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
			throw new Error(`WSL2 默认网关数值无效：${gateway}`);
		}
		return octets.join('.');
	}
	return '127.0.0.1';
}

/** 当前 Linux 进程能否执行 Windows 的 powershell.exe（仅 WSL 具备该能力） */
export function isWindowsInteropAvailable(): Promise<boolean> {
	if (process.platform !== 'linux') {
		return Promise.resolve(false);
	}
	if (!interopProbe) {
		interopProbe = new Promise((resolve) => {
			execFile(PS, ['-NoProfile', '-Command', 'echo ok'], { timeout: 10000 }, (err) => {
				if (err) {
					// 探测失败不缓存，让后续调用有机会重试（PATH 可能暂时异常）
					interopProbe = undefined;
				}
				resolve(!err);
			});
		});
	}
	return interopProbe;
}

function toPortInfo(path: string): PortInfo {
	return {
		path,
		manufacturer: undefined,
		serialNumber: undefined,
		pnpId: undefined,
		locationId: undefined,
		productId: undefined,
		vendorId: undefined,
	};
}

/** 枚举 Windows 侧的 COM 口；非 WSL 环境直接返回空表 */
export async function listWindowsPorts(): Promise<PortInfo[]> {
	if (!await isWindowsInteropAvailable()) {return [];}
	return new Promise((resolve) => {
		execFile(
			PS,
			['-NoProfile', '-Command', '[System.IO.Ports.SerialPort]::GetPortNames()'],
			{ timeout: 15000 },
			(err, stdout) => {
				if (err) {resolve([]); return;}
				const paths = [...new Set(
					stdout.split(/\r?\n/).map((s) => s.trim()).filter((s) => COM_PORT_RE.test(s))
				)];
				resolve(paths.map(toPortInfo));
			}
		);
	});
}

/** 该串口是否要走 WSL 桥接：必须是 Windows 的 COM 口，且 interop 可用 */
export function shouldUseBridge(port: string): Promise<boolean> {
	if (!COM_PORT_RE.test(port)) {return Promise.resolve(false);}
	return isWindowsInteropAvailable();
}

const PARITY_MAP: Record<string, number> = { none: 0, odd: 1, even: 2, mark: 3, space: 4 };
const STOP_MAP: Record<string, number> = { '1': 0, '1.5': 1, '2': 2 };

/** Win32 错误码中与"串口被占用/不存在"最相关的几类，转成可执行的提示 */
function explainWin32(code: number, what: string): string {
	switch (code) {
		case 5:
			return `拒绝访问 ${what}：串口已被其他程序独占，请先关闭该程序再试`;
		case 2:
			return `${what}失败：设备不存在（错误码 ${code}）`;
		case 123:
			return `${what}失败：串口名无效（错误码 ${code}）`;
		case 32:
			return `拒绝访问 ${what}：串口被其他程序占用（错误码 ${code}）`;
		default:
			return `${what}失败（Win32 错误码 ${code}）`;
	}
}

/**
 * PowerShell 的 stderr 被重定向时会序列化成 CLIXML（模块加载等进度记录），
 * 原样展示对用户是噪音，这里只摘出真正标记为 Error 的文本。
 */
function cleanStderr(text: string): string {
	const out: string[] = [];
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line === '#< CLIXML') {continue;}
		if (line.startsWith('<Objs ')) {
			for (const m of line.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)) {
				const v = m[1].trim();
				if (v) {out.push(v);}
			}
			continue;
		}
		out.push(raw);
	}
	return out.join('\n').trim();
}

/**
 * 经 Windows 侧桥接进程使用的串口。
 * 打开时拉起 powershell 桥接，随后作为普通 TCP 端点收发字节。
 */
export class BridgePort implements PortTransport {
	readonly path: string;
	private readonly baudRate: number;
	private readonly dataBits: number;
	private readonly parity: number;
	private readonly stopBits: number;

	private child: ChildProcess | null = null;
	private socket: Socket | null = null;
	private open = false;
	private closed = false;

	onData: (data: Buffer) => void = () => {};
	onError: (err: Error) => void = () => {};
	onClose: () => void = () => {};

	constructor(config: { port: string; baudRate: number; dataBits: number; parity: string; stopBits: number }) {
		this.path = config.port;
		this.baudRate = config.baudRate;
		this.dataBits = config.dataBits;
		// 配置来自 webview 消息、无运行时类型约束：查表会顺着原型链，
		// `constructor` 之类会取到函数，必须确认是数字才能插进脚本
		const parity = PARITY_MAP[config.parity];
		const stop = STOP_MAP[String(config.stopBits)];
		this.parity = typeof parity === 'number' ? parity : 0;
		this.stopBits = typeof stop === 'number' ? stop : 0;
	}

	get isOpen(): boolean {
		return this.open;
	}

	/** 启动桥接进程并连上它的本地端口，任一步失败都会清理已启动的资源 */
	async openPort(): Promise<void> {
		// 参数要写进 PowerShell 脚本，先按白名单严格校验再拼接
		if (!COM_PORT_RE.test(this.path)) {throw new Error(`无效的串口名：${this.path}`);}
		if (!Number.isInteger(this.baudRate) || this.baudRate <= 0 || this.baudRate > 40_000_000) {
			throw new Error(`无效的波特率：${this.baudRate}`);
		}
		if (this.dataBits < 5 || this.dataBits > 8) {
			throw new Error(`无效的数据位：${this.dataBits}`);
		}

		const hostAddress = await getBridgeHostAddress();
		const script = buildBridgeScript(hostAddress, this.path, this.baudRate, this.dataBits, this.parity, this.stopBits);
		const encoded = Buffer.from(script, 'utf16le').toString('base64');
		const child = spawn(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		this.child = child;

		let stderr = '';
		child.stderr?.on('data', (c: Buffer) => {
			stderr += c.toString();
		});

		try {
			const endpoint = await this.awaitListening(child);
			let lastError: Error | undefined;
			for (const host of endpoint.hosts) {
				try {
					await this.connectSocket(host, endpoint.port);
					return;
				} catch (e) {
					lastError = e instanceof Error ? e : new Error(String(e));
				}
			}
			throw lastError ?? new Error('无法连接串口桥接监听地址');
		} catch (e) {
			this.stopProcess();
			const detail = cleanStderr(stderr);
			throw new Error(
				`启动串口桥接失败：${e instanceof Error ? e.message : String(e)}${detail ? `\n${detail.slice(0, 400)}` : ''}`
			);
		}
	}

	/** 读取 BRIDGE-LISTENING 的端口和地址列表，同时捕获 BRIDGE-ERROR */
	private awaitListening(child: ChildProcess): Promise<{ hosts: string[]; port: number }> {
		return new Promise((resolve, reject) => {
			let buf = '';
			let settled = false;
			const finish = (err?: Error, endpoint?: { hosts: string[]; port: number }) => {
				if (settled) {return;}
				settled = true;
				clearTimeout(timer);
				if (err) {reject(err);}
				else if (endpoint) {resolve(endpoint);}
				else {reject(new Error('桥接进程未返回有效监听地址'));}
			};
			const timer = setTimeout(() => {
				finish(new Error(`桥接进程 ${START_TIMEOUT_MS / 1000} 秒内未就绪`));
			}, START_TIMEOUT_MS);

			const handleLine = (line: string) => {
				if (line.startsWith('BRIDGE-LISTENING ')) {
					const [portText, ...hosts] = line.slice('BRIDGE-LISTENING '.length).trim().split(/\s+/);
					const port = Number.parseInt(portText, 10);
					const validHosts = hosts.filter((host) => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host));
					if (Number.isFinite(port) && port > 0 && validHosts.length > 0) {
						finish(undefined, { hosts: validHosts, port });
					}
					return;
				}
				if (line.startsWith('BRIDGE-ERROR ')) {
					const rest = line.slice('BRIDGE-ERROR '.length);
					const sp = rest.indexOf(' ');
					const code = Number.parseInt(sp < 0 ? rest : rest.slice(0, sp), 10);
					const what = sp < 0 ? '打开串口' : rest.slice(sp + 1);
					finish(new Error(Number.isFinite(code) ? explainWin32(code, what) : `桥接报错：${rest}`));
				}
			};

			child.stdout?.on('data', (chunk: Buffer) => {
				buf += chunk.toString();
				let nl = buf.indexOf('\n');
				while (nl >= 0) {
					handleLine(buf.slice(0, nl).replace(/\r$/, ''));
					buf = buf.slice(nl + 1);
					nl = buf.indexOf('\n');
				}
			});
			child.on('error', (e) => finish(e instanceof Error ? e : new Error(String(e))));
			child.on('exit', (code) => {
				finish(new Error(`桥接进程已退出（code=${code ?? '未知'}）`));
			});
		});
	}

	private connectSocket(hostAddress: string, tcpPort: number): Promise<void> {
		return new Promise((resolve, reject) => {
			const socket = connect({ host: hostAddress, port: tcpPort });
			this.socket = socket;
			let settled = false;

			socket.on('data', (data: Buffer) => this.onData(data));
			socket.on('close', () => {
				if (this.socket !== socket) {return;}
				this.stopProcess();
				this.notifyClosed();
			});
			socket.on('error', (err: Error) => {
				if (!settled) {
					settled = true;
					if (this.socket === socket) {this.socket = null;}
					socket.destroy();
					reject(err);
					return;
				}
				this.onError(err);
			});
			socket.once('connect', () => {
				if (settled) {return;}
				settled = true;
				this.open = true;
				resolve();
			});
		});
	}

	private stopProcess(): void {
		const socket = this.socket;
		this.socket = null;
		if (socket) {socket.destroy();}

		const child = this.child;
		this.child = null;
		if (child && child.exitCode === null && !child.killed) {
			child.kill();
		}
	}

	private notifyClosed(): void {
		if (this.closed) {return;}
		this.closed = true;
		this.open = false;
		this.onClose();
	}

	write(chunk: unknown, cb?: (error?: Error | null) => void): void {
		const socket = this.socket;
		if (!this.open || !socket) {
			cb?.(new Error('串口未连接'));
			return;
		}
		const buf = Buffer.isBuffer(chunk)
			? chunk
			: typeof chunk === 'string'
				? Buffer.from(chunk, 'utf8')
				: Buffer.from(chunk as Uint8Array);
		socket.write(buf, cb);
	}

	close(callback?: (error?: Error | null) => void): void {
		this.stopProcess();
		this.notifyClosed();
		callback?.();
	}
}
