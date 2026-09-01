# Change Log

All notable changes to the "serial-commander" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]

### Added

- 串口通信：端口枚举、连接/断开、实时收发与 HEX/ASCII 日志
- 命令模板引擎：自定义包头、尾部、载荷模板（参数占位符）、长度字段 `{len:N}` / `{lenle:N}`
- 多种校验和算法：SUM8、SUM8 取反、XOR、CRC-8、CRC16-Modbus、CRC16-CCITT、CRC16-XMODEM、CRC32（支持范围与字节序配置）
- 参数化命令：hex / uint8 / uint16 / uint32 / int8 / int16 / ascii（含小端变体）
- 配置导入/导出（JSON）
- 命令 HEX 预览
