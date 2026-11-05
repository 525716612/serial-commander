// 命令模板与串口相关的类型定义

export type ChecksumAlgorithm =
	| 'none'
	| 'sum8'
	| 'sum8-neg'
	| 'xor'
	| 'crc8'
	| 'crc16-modbus'
	| 'crc16-ccitt'
	| 'crc16-xmodem'
	| 'crc32';

export type ParamType =
	| 'hex'
	| 'uint8'
	| 'uint16'
	| 'uint16le'
	| 'uint32'
	| 'uint32le'
	| 'int8'
	| 'int16'
	| 'int16le'
	| 'ascii';

export interface CommandParam {
	/** 占位符名称，模板中使用 {name} 引用 */
	name: string;
	/** 界面显示标签，缺省用 name */
	label?: string;
	type: ParamType;
	description?: string;
}

export interface ChecksumConfig {
	/** 校验算法，none 表示不附加 */
	algorithm: ChecksumAlgorithm;
	/** 计算范围起始偏移（相对整条命令的第一个字节），默认 0 */
	startOffset: number;
	/** 计算范围结束偏移（相对命令开头，不含自动追加的校验字节），-1 表示到命令末尾 */
	endOffset: number;
	/** 多字节校验结果写入命令时的字节序 */
	byteOrder: 'big' | 'little';
}

export interface CommandTemplate {
	id: string;
	name: string;
	description?: string;
	/** 包头，hex 字符串，如 "AA 55" */
	header: string;
	/**
	 * 载荷模板：由 hex 字节与占位符组成，例如 "01 {addr:uint8} {data:hex} {len:2}"。
	 * 占位符语法：
	 *   {paramName}    引用下方 params 中定义的参数
	 *   {len:N}        自动填充长度字段（N 为 1/2/4 字节，大端）
	 *   {lenle:N}      自动填充长度字段（小端）
	 *   {len:1:hiN}/{len:1:loN}  只占一个字节的高/低 N 位（N=1~7，缺省 4）
	 *   {0x?:hiN}/{0x?:loN}      固定位域，可与相邻长度位域合并到同一字节
	 *   {len:N:cs}      长度 = 该字段之后的载荷字节数 + 校验和字节数
	 *   {len:N:frame}   长度 = 整包总长（包头 + 载荷 + 校验和）
	 *   {len:N=V}       定值长度（整包总长），不足时载荷区自动补 0
	 * 长度字段缺省值 = 该占位符之后的载荷字节数（不含校验和）。
	 */
	payload: string;
	params: CommandParam[];
	/** 包尾即校验和：按算法自动计算并附加在命令末尾 */
	checksum: ChecksumConfig;
}

export interface SerialConfig {
	port: string;
	baudRate: number;
	dataBits: 5 | 6 | 7 | 8;
	stopBits: 1 | 1.5 | 2;
	parity: 'none' | 'even' | 'odd' | 'mark' | 'space';
	/** 发送时自动追加的行尾（如 "\n"、"\\r\\n"），可为空 */
	newline: string;
}

/** 快捷命令按钮：一键发送固定命令 */
export interface QuickCommand {
	id: string;
	/** 按钮显示名称 */
	name: string;
	/** '' = 原始发送；否则为命令包 id */
	templateId: string;
	/** 载荷文本（原始 hex 或命令包输入载荷） */
	payload: string;
	/** 原始发送编码：hex | text（仅 templateId 为 raw 时有效；缺省 hex，兼容旧数据） */
	mode?: RawSendMode;
}

/** 原始发送的输入编码：hex = 按十六进制字节解析；text = 按 UTF-8 文本编码 */
export type RawSendMode = 'hex' | 'text';

/** 日志高亮规则：匹配日志内容并用指定颜色高亮 */
export interface HighlightRule {
	id: string;
	/** 规则显示名称 */
	name: string;
	/** 匹配内容：普通文本或正则表达式 */
	pattern: string;
	/** pattern 是否按正则解析 */
	isRegex: boolean;
	/** 是否区分大小写 */
	matchCase: boolean;
	/** 高亮颜色（#rrggbb），匹配文本用该色文字 + 半透明背景 */
	color: string;
	/** 规则是否启用 */
	enabled: boolean;
}

/** 日志显示选项（持久化） */
export interface LogOptions {
	/** 日志行是否显示时间戳 */
	showTimestamp: boolean;
	/** 日志行是否显示 [TX]/[RX] 标识 */
	showDir: boolean;
	/** TX（发送）日志显示模式：hex | ascii */
	txMode: 'hex' | 'ascii';
	/** RX（接收）日志显示模式：hex | ascii */
	rxMode: 'hex' | 'ascii';
	/** TX 日志颜色（#rrggbb） */
	txColor: string;
	/** RX 日志颜色（#rrggbb） */
	rxColor: string;
	/** 日志字号（px） */
	fontSize: number;
}

/** 导出的配置文件结构 */
export interface ExportConfigFile {
	version: 1;
	exportedAt: string;
	templates: CommandTemplate[];
	/** 快捷命令（v0.1.2+，兼容旧文件可缺省） */
	quickCommands?: QuickCommand[];
}

const CHECKSUM_ALGORITHM_LABELS_EN: Record<ChecksumAlgorithm, string> = {
	'none': 'None',
	'sum8': 'Sum8 (accumulate)',
	'sum8-neg': 'Sum8 (two\'s complement)',
	'xor': 'XOR',
	'crc8': 'CRC-8',
	'crc16-modbus': 'CRC16-Modbus',
	'crc16-ccitt': 'CRC16-CCITT (init FFFF)',
	'crc16-xmodem': 'CRC16-XMODEM (init 0000)',
	'crc32': 'CRC32',
};

const CHECKSUM_ALGORITHM_LABELS_ZH: Record<ChecksumAlgorithm, string> = {
	'none': '无校验',
	'sum8': 'Sum8 (累加和)',
	'sum8-neg': 'Sum8 取反补码',
	'xor': 'XOR 异或',
	'crc8': 'CRC-8',
	'crc16-modbus': 'CRC16-Modbus',
	'crc16-ccitt': 'CRC16-CCITT (初值FFFF)',
	'crc16-xmodem': 'CRC16-XMODEM (初值0000)',
	'crc32': 'CRC32',
};

export function getChecksumAlgorithmLabels(locale: string): Record<ChecksumAlgorithm, string> {
	return locale.toLowerCase().startsWith('zh') ? CHECKSUM_ALGORITHM_LABELS_ZH : CHECKSUM_ALGORITHM_LABELS_EN;
}

const PARAM_TYPE_LABELS_EN: Record<ParamType, string> = {
	'hex': 'HEX (variable)',
	'uint8': 'uint8 (1 byte)',
	'uint16': 'uint16 big-endian (2 bytes)',
	'uint16le': 'uint16 little-endian (2 bytes)',
	'uint32': 'uint32 big-endian (4 bytes)',
	'uint32le': 'uint32 little-endian (4 bytes)',
	'int8': 'int8 (1 byte)',
	'int16': 'int16 big-endian (2 bytes)',
	'int16le': 'int16 little-endian (2 bytes)',
	'ascii': 'ASCII text',
};

const PARAM_TYPE_LABELS_ZH: Record<ParamType, string> = {
	'hex': 'HEX (不定长)',
	'uint8': 'uint8 (1字节)',
	'uint16': 'uint16 大端 (2字节)',
	'uint16le': 'uint16 小端 (2字节)',
	'uint32': 'uint32 大端 (4字节)',
	'uint32le': 'uint32 小端 (4字节)',
	'int8': 'int8 (1字节)',
	'int16': 'int16 大端 (2字节)',
	'int16le': 'int16 小端 (2字节)',
	'ascii': 'ASCII 文本',
};

export function getParamTypeLabels(locale: string): Record<ParamType, string> {
	return locale.toLowerCase().startsWith('zh') ? PARAM_TYPE_LABELS_ZH : PARAM_TYPE_LABELS_EN;
}

export function newTemplate(name: string): CommandTemplate {
	return {
		id: '',
		name,
		description: '',
		header: '',
		payload: '',
		params: [],
		checksum: { algorithm: 'none', startOffset: 0, endOffset: -1, byteOrder: 'big' },
	};
}
