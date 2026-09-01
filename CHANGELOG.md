# Change Log

All notable changes to the "serial-commander" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [0.1.0] - 2026-09-01

### Added

- 串口通信：端口枚举、连接/断开、实时收发与 HEX/ASCII 日志
- 命令模板引擎：自定义包头、尾部、载荷模板（参数占位符）、长度字段 `{len:N}` / `{lenle:N}`
- 多种校验和算法：SUM8、SUM8 取反、XOR、CRC-8、CRC16-Modbus、CRC16-CCITT、CRC16-XMODEM、CRC32（支持范围与字节序配置）
- 参数化命令：hex / uint8 / uint16 / uint32 / int8 / int16 / ascii（含小端变体）
- 配置导入/导出（JSON）
- 命令 HEX 预览
- 位域长度字段：`{len:1:hiN}` / `{len:1:loN}`（长度只占字节的高/低 N 位），可与固定位域 `{0x?:hiN}` / `{0x?:loN}` 合并为同一字节
- 长度计算范围：`{len:N:cs}`（含校验和）、`{len:N:frame}`（整包总长）；定值长度 `{len:N=V}`
- 快捷命令按钮：发送栏 **＋固定** 生成一键发送按钮，悬停可重命名/删除（持久化）
- 日志时间戳开关（持久化）
- 自定义悬停提示（替代原生 title，主题自适应）
- 日志搜索：Ctrl+F 呼出（覆盖 VS Code 内建查找），支持区分大小写、全字匹配、上下跳转
- 乱码自动断开：按可打印字符占比检测串口参数不匹配

### Changed

- 重命名弹窗、搜索栏等界面交互细节优化
