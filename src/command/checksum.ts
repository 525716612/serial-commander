// 多种校验和算法实现

import type { ChecksumAlgorithm } from './types.js';

export interface ChecksumResult {
	/** 校验字节宽度 */
	width: number;
	/** 计算结果数值（无符号） */
	value: number;
}

export function computeChecksum(algorithm: ChecksumAlgorithm, data: Uint8Array): ChecksumResult {
	switch (algorithm) {
		case 'none':
			return { width: 0, value: 0 };
		case 'sum8': {
			let sum = 0;
			for (const b of data) {sum = (sum + b) & 0xff;}
			return { width: 1, value: sum };
		}
		case 'sum8-neg': {
			let sum = 0;
			for (const b of data) {sum = (sum + b) & 0xff;}
			return { width: 1, value: (~sum) & 0xff };
		}
		case 'xor': {
			let x = 0;
			for (const b of data) {x ^= b;}
			return { width: 1, value: x };
		}
		case 'crc8':
			return { width: 1, value: crc8(data) };
		case 'crc16-modbus':
			return { width: 2, value: crc16Modbus(data) };
		case 'crc16-ccitt':
			return { width: 2, value: crc16Ccitt(data) };
		case 'crc16-xmodem':
			return { width: 2, value: crc16Xmodem(data) };
		case 'crc32':
			return { width: 4, value: crc32(data) };
	}
}

/** CRC-8 (poly 0x07, init 0x00) */
function crc8(data: Uint8Array): number {
	let crc = 0;
	for (const b of data) {
		crc ^= b;
		for (let i = 0; i < 8; i++) {
			crc = (crc & 0x80) ? ((crc << 1) ^ 0x07) : (crc << 1);
			crc &= 0xff;
		}
	}
	return crc & 0xff;
}

/** CRC-16/MODBUS (poly 0xA001, init 0xFFFF) */
function crc16Modbus(data: Uint8Array): number {
	let crc = 0xffff;
	for (const b of data) {
		crc ^= b;
		for (let i = 0; i < 8; i++) {
			crc = (crc & 1) ? ((crc >>> 1) ^ 0xa001) : (crc >>> 1);
		}
	}
	return crc & 0xffff;
}

/** CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF) */
function crc16Ccitt(data: Uint8Array): number {
	let crc = 0xffff;
	for (const b of data) {
		crc ^= b << 8;
		for (let i = 0; i < 8; i++) {
			crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
			crc &= 0xffff;
		}
	}
	return crc & 0xffff;
}

/** CRC-16/XMODEM (poly 0x1021, init 0x0000) */
function crc16Xmodem(data: Uint8Array): number {
	let crc = 0x0000;
	for (const b of data) {
		crc ^= b << 8;
		for (let i = 0; i < 8; i++) {
			crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
			crc &= 0xffff;
		}
	}
	return crc & 0xffff;
}

/** CRC-32 (poly 0xEDB88320, init 0xFFFFFFFF, xorout 0xFFFFFFFF) */
function crc32(data: Uint8Array): number {
	let crc = 0xffffffff;
	for (const b of data) {
		crc ^= b;
		for (let i = 0; i < 8; i++) {
			crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

/** 将无符号数值按指定字节序写入宽度为 width 的字节 */
export function checksumToBytes(value: number, width: number, byteOrder: 'big' | 'little'): Uint8Array {
	const out = new Uint8Array(width);
	for (let i = 0; i < width; i++) {
		const shift = byteOrder === 'big' ? (width - 1 - i) * 8 : i * 8;
		out[i] = (value >>> shift) & 0xff;
	}
	return out;
}
