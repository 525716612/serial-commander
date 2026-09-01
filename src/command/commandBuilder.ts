// 命令构建引擎：根据模板 + 参数值生成实际字节流

import type { ChecksumConfig, CommandParam, CommandTemplate, ParamType } from './types.js';
import { computeChecksum, checksumToBytes } from './checksum.js';

export class CommandBuildError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'CommandBuildError';
	}
}

/** 解析 hex 字符串（支持 0x 前缀、空格、逗号、分号、冒号、下划线、短横线分隔）为字节数组 */
export function parseHex(hex: string, fieldName: string): Uint8Array {
	const cleaned = hex.replace(/0x/gi, '').replace(/[\s,;:_-]/g, '');
	if (cleaned.length === 0) {return new Uint8Array(0);}
	if (cleaned.length % 2 !== 0) {
		throw new CommandBuildError(`${fieldName}: HEX 长度必须为偶数（当前 "${hex}"）`);
	}
	const out = new Uint8Array(cleaned.length / 2);
	for (let i = 0; i < out.length; i++) {
		const byte = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
		if (Number.isNaN(byte)) {
			throw new CommandBuildError(`${fieldName}: 无效的 HEX 字符 "${cleaned.slice(i * 2, i * 2 + 2)}"`);
		}
		out[i] = byte;
	}
	return out;
}

/** 将字节数组格式化为 hex 显示字符串 */
export function bytesToHex(data: Uint8Array, sep = ' '): string {
	return Array.from(data).map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(sep);
}

/** 位域：'hi'=从字节高位对齐的 N 位（如 hi3 = bit7~bit5），'lo'=从字节低位对齐的 N 位（如 lo3 = bit2~bit0） */
type Nibble = { side: 'hi' | 'lo'; bits: number };

type Token =
	| { type: 'literal'; bytes: Uint8Array }
	| { type: 'param'; name: string }
	| {
			type: 'len';
			width: number;
			littleEndian: boolean;
			/** 位域长度：仅 width=1 时有效；如 {len:1:hi3} = 高 3 位（最大 7） */
			nibble: Nibble | null;
			/** 与长度同字节的固定位域（{0x?:hiN}/{0x?:loN} 合并而来） */
			fixedHalf?: Nibble;
			fixedValue?: number;
			/** 定值长度（整包固定总长）：{len:N=V}；null 表示自动计算 */
			fixed: number | null;
			/** 长度计算范围：'cs' = 该字段之后的载荷 + 校验和；'frame' = 整包总长（包头+载荷+校验和）；缺省 = 该字段之后的载荷 */
			scope?: 'cs' | 'frame';
	  }
	| { type: 'nibble'; value: number; nib: Nibble };

/** 将载荷模板解析为 token 序列 */
function tokenize(template: string, params: CommandParam[], payloadField: string): Token[] {
	const tokens: Token[] = [];
	const re = /\{([^{}]+)\}/g;
	let pos = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(template)) !== null) {
		if (m.index > pos) {
			tokens.push({ type: 'literal', bytes: parseHex(template.slice(pos, m.index), payloadField) });
		}
		const inner = m[1].trim();
		const lenMatch = /^len(le)?\s*:\s*([124])(?:\s*:\s*(hi|lo)([1-7])?)?(?:\s*:\s*(frame|cs))?\s*(?:=\s*(\d+|0x[0-9a-fA-F]+))?$/.exec(inner);
		if (lenMatch) {
			const width = Number(lenMatch[2]);
			const nibble: Nibble | null = lenMatch[3]
				? { side: lenMatch[3] as 'hi' | 'lo', bits: lenMatch[4] ? Number(lenMatch[4]) : 4 }
				: null;
			const scope = lenMatch[5] as 'cs' | 'frame' | undefined;
			const fixed = lenMatch[6] !== undefined ? parseFixedValue(lenMatch[6], payloadField) : null;
			if (lenMatch[1] && nibble) {
				throw new CommandBuildError(`${payloadField}: "{${inner}}" 小端(lenle)不支持位域(hi/lo)`);
			}
			if (nibble && width !== 1) {
				throw new CommandBuildError(`${payloadField}: "{${inner}}" 位域(hi/lo)仅支持 1 字节宽度`);
			}
			if (fixed !== null) {
				const max = width === 1 ? 0xff : width === 2 ? 0xffff : 0xffffffff;
				if (fixed > max) {
					throw new CommandBuildError(`${payloadField}: 定值长度 ${fixed} 超出 ${width} 字节可表示范围`);
				}
			}
			tokens.push({ type: 'len', width, littleEndian: !!lenMatch[1], nibble, fixed, scope });
		} else if (inner.startsWith('len')) {
			// 用户把帮助文本里的语法变量 N 当字面量输入（如 {len:N}、{lenle:N}、{len:1:hiN}）
			if (/^len(le)?\s*:\s*N\b|^len(le)?\s*:\s*[124]\s*:\s*(hi|lo)N/i.test(inner)) {
				throw new CommandBuildError(
					`${payloadField}: "{${inner}}" 中的 N 是语法变量，请替换为实际数字（如 {len:2}、{lenle:1}、{len:1:hi3}）`
				);
			}
			throw new CommandBuildError(
				`${payloadField}: 无效的长度占位符 "{${inner}}"，应为 {len:N}、{lenle:N}（N=1/2/4）、{len:1:hiN}/{len:1:loN}（N=1~7，缺省 4）、{len:N:cs}（含校验和）、{len:N:frame}（整包总长）或定值 {len:N=V}`
			);
		} else {
			// 固定位域字面量 {0x?:hiN} / {0x?:loN}（? 为 1~2 位十六进制，N 为 1~7 位，缺省 4）
			const nibMatch = /^0x([0-9a-fA-F]{1,2})\s*:\s*(hi|lo)([1-7])?$/.exec(inner);
			if (nibMatch) {
				const nib: Nibble = { side: nibMatch[2] as 'hi' | 'lo', bits: nibMatch[3] ? Number(nibMatch[3]) : 4 };
				const nibValue = parseInt(nibMatch[1], 16);
				const max = (1 << nib.bits) - 1;
				if (nibValue > max) {
					throw new CommandBuildError(`${payloadField}: "{${inner}}" 固定位域超出范围（0x0~0x${max.toString(16).toUpperCase()}）`);
				}
				tokens.push({ type: 'nibble', value: nibValue, nib });
			} else if (inner.includes(':')) {
				throw new CommandBuildError(
					`${payloadField}: 占位符 "{${inner}}" 格式无效。参数类型请在下方参数列表中定义，模板中只需写 {${inner.split(':')[0]}}`
				);
			} else if (!params.some((p) => p.name === inner)) {
				throw new CommandBuildError(`${payloadField}: 占位符 "{${inner}}" 引用的参数未在参数列表中定义`);
			} else {
				tokens.push({ type: 'param', name: inner });
			}
		}
		pos = m.index + m[0].length;
	}
	if (pos < template.length) {
		tokens.push({ type: 'literal', bytes: parseHex(template.slice(pos), payloadField) });
	}
	return tokens;
}

/** 解析定值长度（十进制或 0x 前缀十六进制） */
function parseFixedValue(raw: string, payloadField: string): number {
	const v = /^0x/i.test(raw) ? Number.parseInt(raw, 16) : Number.parseInt(raw, 10);
	if (Number.isNaN(v) || v < 0) {
		throw new CommandBuildError(`${payloadField}: 无效的定值长度 "{${raw}}"`);
	}
	return v;
}

/** 判断 token 是否为位域类（固定位域或位域长度占位） */
function isNibbleLike(t: Token): t is Extract<Token, { type: 'nibble' }> | Extract<Token, { type: 'len' }> {
	return t.type === 'nibble' || (t.type === 'len' && t.nibble !== null);
}

function nibOf(t: Extract<Token, { type: 'nibble' }> | Extract<Token, { type: 'len' }>): Nibble {
	return t.type === 'nibble' ? t.nib : t.nibble as Nibble;
}

/** 将值写入字节的指定位域（保留其他位） */
function writeBits(byte: number, value: number, nib: Nibble): number {
	const mask = (1 << nib.bits) - 1;
	const shift = nib.side === 'hi' ? 8 - nib.bits : 0;
	return (byte & ~(mask << shift)) | ((value & mask) << shift);
}

/** 取位域能表示的最大值 */
function nibMax(nib: Nibble): number {
	return (1 << nib.bits) - 1;
}

/**
 * 将相邻的 hi/lo 位域合并为同一字节（总宽 ≤ 8 且不重叠，其余位补 0）：
 * - {0x2:hi}{len:1:lo} / {len:1:lo}{0x2:hi} → 一个字节，高 4 位固定 0x2、低 4 位为长度
 * - {len:1:hi3}{0x15:lo5} → 高 3 位为长度、低 5 位固定 0x15
 * - {0x2:hi}{0x3:lo} → 字面量字节 0x23
 * - 单独出现的位域不合并（固定位域补 0，长度位域其余位为 0）
 */
function mergeNibbleTokens(tokens: Token[]): Token[] {
	const out: Token[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		// 跳过空字面量（如 {0x2:hi} 与 {len:1:lo} 之间的空格），使配对不受分隔影响
		if (t.type === 'literal' && t.bytes.length === 0) {continue;}
		if (isNibbleLike(t)) {
			let next = tokens[i + 1];
			// 跳过中间的空字面量
			while (next && next.type === 'literal' && next.bytes.length === 0) {next = tokens[++i + 1];}
			if (next && isNibbleLike(next)) {
				const tNib = nibOf(t);
				const nNib = nibOf(next);
				// 两个位域分居高低两侧且总宽 ≤ 8（不重叠）才能合并
				if (tNib.side !== nNib.side && tNib.bits + nNib.bits <= 8) {
					const hiTok = tNib.side === 'hi' ? t : next;
					const loTok = tNib.side === 'lo' ? t : next;
					const lenTok = hiTok.type === 'len' ? hiTok : loTok.type === 'len' ? loTok : null;
					if (lenTok) {
						const fixedTok = hiTok.type === 'nibble' ? hiTok : loTok as Extract<Token, { type: 'nibble' }>;
						out.push({
							type: 'len',
							width: 1,
							littleEndian: false,
							nibble: nibOf(lenTok),
							fixedHalf: nibOf(fixedTok),
							fixedValue: fixedTok.value,
							fixed: lenTok.type === 'len' ? lenTok.fixed : null,
							scope: lenTok.type === 'len' ? lenTok.scope : undefined,
						});
					} else {
						const hi = hiTok as Extract<Token, { type: 'nibble' }>;
						const lo = loTok as Extract<Token, { type: 'nibble' }>;
						out.push({
							type: 'literal',
							bytes: new Uint8Array([(hi.value & nibMax(hi.nib)) << (8 - hi.nib.bits) | (lo.value & nibMax(lo.nib))]),
						});
					}
					i++;
					continue;
				}
			}
		}
		out.push(t);
	}
	return out;
}

/** 将参数值编码为字节 */
function encodeParamValue(value: string, param: CommandParam): Uint8Array {
	const type = param.type;
	const raw = value.trim();

	const parseIntChecked = (label: string, min: number, max: number, radix = 10): number => {
		if (raw === '') {throw new CommandBuildError(`参数 "${param.name}" (${label}) 不能为空`);}
		const n = Number.parseInt(raw, radix);
		if (Number.isNaN(n) || String(n) !== String(Number.parseInt(raw.replace(/^0x/i, ''), radix)) && !/^-?\d+$/.test(raw)) {
			// 允许 0x 前缀
			const v = /^0x/i.test(raw) ? Number.parseInt(raw, 16) : Number.parseInt(raw, radix);
			if (Number.isNaN(v)) {throw new CommandBuildError(`参数 "${param.name}" (${label}) 不是有效数字: "${raw}"`);}
			if (v < min || v > max) {throw new CommandBuildError(`参数 "${param.name}" (${label}) 超出范围 [${min}, ${max}]`);}
			return v;
		}
		if (n < min || n > max) {throw new CommandBuildError(`参数 "${param.name}" (${label}) 超出范围 [${min}, ${max}]`);}
		return n;
	};

	const asHex = (label: string, bytes: number): Uint8Array => {
		const v = parseIntChecked(label, 0, Math.pow(2, bytes * 8) - 1);
		const out = new Uint8Array(bytes);
		for (let i = 0; i < bytes; i++) {out[i] = (v >>> ((bytes - 1 - i) * 8)) & 0xff;}
		return out;
	};

	switch (type) {
		case 'hex':
			return parseHex(raw, `参数 "${param.name}"`);
		case 'uint8':
			return asHex('uint8', 1);
		case 'uint16':
			return asHex('uint16', 2);
		case 'uint16le': {
			const v = parseIntChecked('uint16le', 0, 0xffff);
			return new Uint8Array([v & 0xff, (v >>> 8) & 0xff]);
		}
		case 'uint32':
			return asHex('uint32', 4);
		case 'uint32le': {
			const v = parseIntChecked('uint32le', 0, 0xffffffff);
			return new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
		}
		case 'int8': {
			const v = parseIntChecked('int8', -128, 127);
			return new Uint8Array([v & 0xff]);
		}
		case 'int16': {
			const v = parseIntChecked('int16', -32768, 32767);
			return new Uint8Array([(v >> 8) & 0xff, v & 0xff]);
		}
		case 'int16le': {
			const v = parseIntChecked('int16le', -32768, 32767);
			return new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
		}
		case 'ascii': {
			const bytes = new TextEncoder().encode(raw);
			if (bytes.length === 0) {throw new CommandBuildError(`参数 "${param.name}" (ASCII) 不能为空`);}
			return bytes;
		}
	}
}

interface BuiltPayload {
	bytes: Uint8Array;
	/** 长度占位符位置信息：{ 字节偏移, 宽度, 小端, 位域位置, 定值, 计算范围 }，用于回填 */
	lenFields: { offset: number; width: number; littleEndian: boolean; nibble: Nibble | null; fixed: number | null; scope?: 'cs' | 'frame' }[];
}

function buildPayload(tokens: Token[], params: CommandParam[], paramValues: Record<string, string>): BuiltPayload {
	const chunks: Uint8Array[] = [];
	const lenFields: BuiltPayload['lenFields'] = [];
	let offset = 0;

	for (const token of tokens) {
		switch (token.type) {
			case 'literal':
				chunks.push(token.bytes);
				offset += token.bytes.length;
				break;
			case 'param': {
				const param = params.find((p) => p.name === token.name);
				if (!param) {throw new CommandBuildError(`缺少参数定义: ${token.name}`);}
				const encoded = encodeParamValue(paramValues[token.name] ?? '', param);
				chunks.push(encoded);
				offset += encoded.length;
				break;
			}
			case 'len': {
				const fixed = token.fixed ?? null;
				if (token.nibble) {
					// 位域长度：占 1 字节，固定位域（若有）预置，长度位域先置 0
					let placeholder = 0;
					if (token.fixedHalf && token.fixedValue !== undefined) {
						placeholder = writeBits(placeholder, token.fixedValue, token.fixedHalf);
					}
					if (fixed !== null) {
						// 定值位域：fixed 直接作为该位域上的定值写入（{len:1:hi3=7} → 高 3 位 = 7），
						// fixed 同时仍作为整包定值总长参与自动补 0
						const max = nibMax(token.nibble);
						if (fixed > max) {
							throw new CommandBuildError(
								`定值位域 "{len:1:${token.nibble.side}${token.nibble.bits}=${fixed}}" 超出 ${token.nibble.bits} 位可表示范围（0~${max}）`
							);
						}
						placeholder = writeBits(placeholder, fixed, token.nibble);
					}
					chunks.push(new Uint8Array([placeholder]));
					lenFields.push({ offset, width: 1, littleEndian: false, nibble: token.nibble, fixed, scope: token.scope });
					offset += 1;
				} else if (fixed !== null) {
					// 整字节定值：直接写入固定值（按字节序）
					const max = token.width === 1 ? 0xff : token.width === 2 ? 0xffff : 0xffffffff;
					if (fixed > max) {
						throw new CommandBuildError(`定值长度 ${fixed} 超出 ${token.width} 字节可表示范围`);
					}
					const placeholder = new Uint8Array(token.width);
					for (let i = 0; i < token.width; i++) {
						const shift = token.littleEndian ? i * 8 : (token.width - 1 - i) * 8;
						placeholder[i] = (fixed >>> shift) & 0xff;
					}
					chunks.push(placeholder);
					lenFields.push({ offset, width: token.width, littleEndian: token.littleEndian, nibble: null, fixed, scope: token.scope });
					offset += token.width;
				} else {
					// 整字节自动长度：先以 0 占位，稍后回填
					const placeholder = new Uint8Array(token.width);
					chunks.push(placeholder);
					lenFields.push({ offset, width: token.width, littleEndian: token.littleEndian, nibble: null, fixed: null, scope: token.scope });
					offset += token.width;
				}
				break;
			}
			case 'nibble': {
				// 未配对的固定位域：其余位补 0 成为完整字节
				chunks.push(new Uint8Array([writeBits(0, token.value, token.nib)]));
				offset += 1;
				break;
			}
		}
	}

	const bytes = new Uint8Array(offset);
	let pos = 0;
	for (const c of chunks) {
		bytes.set(c, pos);
		pos += c.length;
	}
	return { bytes, lenFields };
}

function fillLength(
	bytes: Uint8Array,
	lenFields: BuiltPayload['lenFields'],
	ctx: { headerLen: number; csLen: number }
): void {
	for (const field of lenFields) {
		if (field.fixed !== null) {continue;} // 定值字段已在构建时写入
		// 长度值按计算范围：
		//   缺省 = 该长度字段之后的载荷字节数
		//   cs   = 该字段之后的载荷字节数 + 校验和字节数
		//   frame = 整包总长（包头 + 载荷 + 校验和）
		const start = field.offset + field.width;
		const after = bytes.length - start;
		let len: number;
		if (field.scope === 'frame') {
			len = ctx.headerLen + bytes.length + ctx.csLen;
		} else if (field.scope === 'cs') {
			len = after + ctx.csLen;
		} else {
			len = after;
		}
		if (field.nibble) {
			// 位域长度：只写指定位域，保留其他位（固定位域或 0）
			const max = nibMax(field.nibble);
			if (len > max) {
				throw new CommandBuildError(`长度超出 ${field.nibble.bits} 位可表示范围（最大 ${max}）`);
			}
			bytes[field.offset] = writeBits(bytes[field.offset], len, field.nibble);
		} else {
			if (field.width === 1 && len > 0xff) {
				throw new CommandBuildError('长度超出 1 字节可表示范围');
			}
			if (field.width === 2 && len > 0xffff) {
				throw new CommandBuildError('长度超出 2 字节可表示范围');
			}
			for (let i = 0; i < field.width; i++) {
				const shift = field.littleEndian ? i * 8 : (field.width - 1 - i) * 8;
				bytes[field.offset + i] = (len >>> shift) & 0xff;
			}
		}
	}
}

/**
 * 将 header + payload 组包，按校验和配置在命令末尾附加校验字节（包尾即校验和）。
 * 校验和计算范围基于「header + payload」整体（startOffset/endOffset 相对该整体）。
 */
function assemble(header: Uint8Array, payload: Uint8Array, checksum: ChecksumConfig): Uint8Array {
	const command = new Uint8Array(header.length + payload.length);
	command.set(header, 0);
	command.set(payload, header.length);

	// 校验和（包尾）
	if (checksum.algorithm !== 'none') {
		const { startOffset, endOffset, byteOrder } = checksum;
		const start = Math.max(0, Math.min(startOffset, command.length));
		const end = endOffset < 0 ? command.length : Math.max(start, Math.min(endOffset, command.length));
		const range = command.slice(start, end);
		const result = computeChecksum(checksum.algorithm, range);
		const csBytes = checksumToBytes(result.value, result.width, byteOrder);
		const out = new Uint8Array(command.length + csBytes.length);
		out.set(command, 0);
		out.set(csBytes, command.length);
		return out;
	}

	return command;
}

/**
 * 组包公共流程：
 * - header 支持 {len:N}/{lenle:N} 与 {len:1:hiN}/{len:1:loN} 位域：缺省值 = 该长度字段之后的全部字节数（含载荷、校验和）
 * - payload 支持参数占位符与 {len:N}：长度值按范围计算（缺省 = 该字段之后的载荷；:cs 加校验和；:frame = 整包总长）
 * - 定值长度 {len:N=V}：长度字段固定填 V（整包总长），实际 包头+载荷+校验和 不足 V 时在载荷区（发送窗口内容之后、校验和之前）补 0
 * - 校验和基于「已回填长度的 header + payload」计算，附加在命令末尾
 */
function buildFrame(
	headerText: string,
	checksum: ChecksumConfig,
	payloadTokens: Token[],
	params: CommandParam[],
	paramValues: Record<string, string>
): Uint8Array {
	const header = buildPayload(mergeNibbleTokens(tokenize(headerText, [], '包头')), [], {});
	let payload = buildPayload(mergeNibbleTokens(payloadTokens), params, paramValues);
	const csLen = computeChecksum(checksum.algorithm, new Uint8Array(0)).width;

	// 定值长度：不足定值总长时在载荷区末尾补 0
	const fixedLens = [...header.lenFields, ...payload.lenFields].filter((f) => f.fixed !== null);
	if (fixedLens.length > 0) {
		const target = Math.max(...fixedLens.map((f) => f.fixed as number));
		const actual = header.bytes.length + payload.bytes.length + csLen;
		if (actual < target) {
			const pad = new Uint8Array(target - actual);
			const padded = new Uint8Array(payload.bytes.length + pad.length);
			padded.set(payload.bytes, 0);
			padded.set(pad, payload.bytes.length);
			payload = { bytes: padded, lenFields: payload.lenFields };
		}
	}

	fillLength(payload.bytes, payload.lenFields, { headerLen: header.bytes.length, csLen });

	// 回填包头中的长度字段（缺省值 = 其后所有字节数，含载荷/校验和；frame = 整包总长）；定值字段已在构建时写入
	if (header.lenFields.length > 0) {
		const totalLen = header.bytes.length + payload.bytes.length + csLen;
		for (const field of header.lenFields) {
			if (field.fixed !== null) {continue;}
			const len = field.scope === 'frame' ? totalLen : totalLen - (field.offset + field.width);
			if (field.nibble) {
				// 位域长度：只写指定位域，保留其他位
				const max = nibMax(field.nibble);
				if (len > max) {
					throw new CommandBuildError(`包头位域长度超出可表示范围（最大 ${max}）`);
				}
				header.bytes[field.offset] = writeBits(header.bytes[field.offset], len, field.nibble);
			} else {
				if (field.width === 1 && len > 0xff) {
					throw new CommandBuildError('包头长度超出 1 字节可表示范围');
				}
				if (field.width === 2 && len > 0xffff) {
					throw new CommandBuildError('包头长度超出 2 字节可表示范围');
				}
				for (let i = 0; i < field.width; i++) {
					const shift = field.littleEndian ? i * 8 : (field.width - 1 - i) * 8;
					header.bytes[field.offset + i] = (len >>> shift) & 0xff;
				}
			}
		}
	}

	return assemble(header.bytes, payload.bytes, checksum);
}

/**
 * 根据模板与参数值构建完整命令字节流。
 * @param paramValues 参数名 -> 参数值（字符串形式，hex 参数直接给 hex 串）
 */
export function buildCommand(template: CommandTemplate, paramValues: Record<string, string>): Uint8Array {
	return buildFrame(
		template.header,
		template.checksum,
		tokenize(template.payload, template.params, '载荷模板'),
		template.params,
		paramValues
	);
}

/**
 * 根据命令包 + 用户实时输入的载荷构建命令字节流。
 * 输入载荷按「载荷模板」解析（HEX 字面量 + {len:N}/{lenle:N} 自动长度占位符），
 * 头部与校验和（包尾）由命令包定义自动附加；包头同样支持 {len:N} 自动长度。
 */
export function buildCommandFromInput(template: CommandTemplate, payloadText: string): Uint8Array {
	return buildFrame(
		template.header,
		template.checksum,
		tokenize(payloadText, [], '输入载荷'),
		[],
		{}
	);
}

/** 校验命令包配置是否合法（用于保存前的检查）；载荷为运行时输入，不在此校验 */
export function validateTemplate(template: CommandTemplate): string | null {
	if (!template.name.trim()) {return '命令包名称不能为空';}
	try {
		mergeNibbleTokens(tokenize(template.header, [], '包头'));
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
	return null;
}
