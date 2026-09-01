// Serial Commander 前端逻辑
// @ts-nocheck
(() => {
	'use strict';

	const vscode = acquireVsCodeApi();

	// ---------------- 本地化 ----------------
	// 语言由后端注入（window.__LOCALE__，如 'zh-cn' / 'en'）
	const LOCALE = String(window.__LOCALE__ || 'en').toLowerCase();
	const isZh = LOCALE.startsWith('zh');
	const t = (zh, en) => (isZh ? zh : en);

	const state = {
		ports: [],
		config: { port: '', baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', newline: '' },
		connected: false,
		connectedPath: '',
		templates: [],
		sendMode: 'raw', // raw | 命令包 id
		sendInput: '',
		algorithmLabels: {},
		searchOpen: false,
		searchText: '',
		searchActive: 0, // 当前高亮的匹配序号（全局）
		searchTotal: 0,
		searchMatchCase: false, // 区分大小写
		searchWholeWord: false, // 全字匹配（词边界）
		baudRates: [],
		logs: [],
		logMode: 'ascii', // hex | ascii
		logFilter: 'rx', // all | tx | rx
		autoScroll: true,
		autoScrollTouched: false, // 用户是否手动操作过自动滚动复选框
		editing: null, // { template, isNew }
		garbageDetect: { enabled: false, threshold: 60 },
		logOptions: { showTimestamp: true },
		quickCommands: [], // { id, name, templateId, payload }
	};

	const app = document.getElementById('app');

	// ---------------- 工具函数 ----------------
	const $ = (sel, root = document) => root.querySelector(sel);
	const el = (tag, cls, text) => {
		const node = document.createElement(tag);
		if (cls) {node.className = cls;}
		if (text !== undefined) {node.textContent = text;}
		return node;
	};
	const hexToBytes = (hex) => {
		const cleaned = hex.replace(/0x/gi, '').replace(/[\s,;:_-]/g, '');
		const out = new Uint8Array(cleaned.length / 2);
		for (let i = 0; i < out.length; i++) {out[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);}
		return out;
	};
	const bytesToAscii = (bytes) => {
		let s = '';
		for (const b of bytes) {s += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';}
		return s;
	};
	const fmtTime = (d) => {
		const p = (n, w = 2) => String(n).padStart(w, '0');
		return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
	};
	const post = (msg) => vscode.postMessage(msg);

	// ---------------- 自定义悬停提示（替代原生 title，样式可控） ----------------
	const tipEl = el('div', 'custom-tooltip');
	document.body.appendChild(tipEl);
	let tipTimer = null;
	let tipTarget = null;
	let tipX = 0;
	let tipY = 0;

	function placeTip() {
		const r = tipEl.getBoundingClientRect();
		let x = tipX + 12;
		let y = tipY + 14;
		// 超出视口（面板区域）右/下边缘时翻转
		if (x + r.width > window.innerWidth - 4) {x = tipX - r.width - 12;}
		if (y + r.height > window.innerHeight - 4) {y = tipY - r.height - 10;}
		tipEl.style.left = `${x}px`;
		tipEl.style.top = `${y}px`;
	}
	function hideTip() {
		clearTimeout(tipTimer);
		tipTarget = null;
		tipEl.style.display = 'none';
	}
	document.addEventListener('mouseover', (e) => {
		const target = e.target.closest ? e.target.closest('[data-tip]') : null;
		if (!target) {return;}
		tipTarget = target;
		clearTimeout(tipTimer);
		tipTimer = setTimeout(() => {
			if (tipTarget !== target) {return;}
			tipEl.textContent = target.dataset.tip;
			tipEl.style.display = 'block';
			placeTip();
		}, 300);
	});
	document.addEventListener('mousemove', (e) => {
		tipX = e.clientX;
		tipY = e.clientY;
		if (tipEl.style.display === 'block') {placeTip();}
	});
	document.addEventListener('mouseout', (e) => {
		const rel = e.relatedTarget;
		if (rel && rel.closest && rel.closest('[data-tip]')) {return;}
		hideTip();
	});

	// ---------------- 渲染 ----------------
	function render() {
		app.innerHTML = '';
		app.appendChild(renderTopbar());
		const content = el('div', 'content');
		content.appendChild(renderConnSection());
		content.appendChild(renderLogSection());
		app.appendChild(content);
		// 搜索栏常驻（CSS 控制显隐）：打开/关闭只切 .open 类，绝不触发 render() 重建，
		// 避免接收数据时按 Ctrl+F 导致日志区被重建/闪烁
		app.appendChild(renderSearchBar());
		if (state.editing) {renderEditor();}
	}

	function renderTopbar() {
		const bar = el('div', 'topbar');
		bar.appendChild(el('span', 'status-text status-path', t(`已连接串口：${state.connectedPath}`, `Connected: ${state.connectedPath}`)));

		const status = el('span', 'status-text');
		status.append(el('span', `status-dot ${state.connected ? 'connected' : ''}`), document.createTextNode(state.connected ? t('已连接', 'Connected') : t('未连接', 'Disconnected')));
		bar.appendChild(status);

		const btnNew = newTemplateBtn();
		const btnImport = importBtn();
		const btnExport = el('button', 'secondary', t('导出配置', 'Export Config'));
		btnExport.onclick = () => post({ type: 'exportConfig' });
		bar.appendChild(btnNew);
		bar.appendChild(btnImport);
		bar.appendChild(btnExport);
		return bar;
	}

	function renderConnSection() {
		const section = el('div', 'section');

		const title = el('div', 'section-title', t('串口连接', 'Serial Connection'));
		section.appendChild(title);

		const body = el('div', 'section-body');

		// 连接参数行
		const row = el('div', 'conn-row');

		const portWrap = el('div', 'field');
		portWrap.appendChild(el('label', '', t('端口', 'Port')));
		const portSel = el('select', 'port-select');
		portSel.appendChild(el('option', '', t('（请选择串口）', '(Select a port)')));
		for (const p of state.ports) {
			const opt = el('option', '', p.manufacturer ? `${p.path} — ${p.manufacturer}` : p.path);
			opt.value = p.path;
			portSel.appendChild(opt);
		}
		portSel.value = state.config.port;
		portSel.onchange = () => { state.config.port = portSel.value; };
		portWrap.appendChild(portSel);

		const btnRefresh = el('button', 'secondary', t('刷新', 'Refresh'));
		btnRefresh.onclick = () => post({ type: 'listPorts' });
		portWrap.appendChild(btnRefresh);
		row.appendChild(portWrap);

		const baudWrap = el('div', 'field');
		baudWrap.appendChild(el('label', '', t('波特率', 'Baud Rate')));
		const baudSel = el('select');
		for (const r of state.baudRates) {
			const opt = el('option', '', String(r));
			opt.value = String(r);
			baudSel.appendChild(opt);
		}
		if (!state.baudRates.includes(state.config.baudRate)) {
			const opt = el('option', '', String(state.config.baudRate));
			opt.value = String(state.config.baudRate);
			baudSel.appendChild(opt);
		}
		baudSel.value = String(state.config.baudRate);
		baudSel.onchange = () => { state.config.baudRate = Number(baudSel.value); };
		baudWrap.appendChild(baudSel);
		row.appendChild(baudWrap);

		const dataBitsWrap = el('div', 'field');
		dataBitsWrap.appendChild(el('label', '', t('数据位', 'Data Bits')));
		const dataBitsSel = el('select');
		for (const v of [8, 7, 6, 5]) {
			const opt = el('option', '', String(v));
			opt.value = String(v);
			dataBitsSel.appendChild(opt);
		}
		dataBitsSel.value = String(state.config.dataBits);
		dataBitsSel.onchange = () => { state.config.dataBits = Number(dataBitsSel.value); };
		dataBitsWrap.appendChild(dataBitsSel);
		row.appendChild(dataBitsWrap);

		const stopWrap = el('div', 'field');
		stopWrap.appendChild(el('label', '', t('停止位', 'Stop Bits')));
		const stopSel = el('select');
		for (const v of [1, 2]) {
			const opt = el('option', '', String(v));
			opt.value = String(v);
			stopSel.appendChild(opt);
		}
		stopSel.value = String(state.config.stopBits);
		stopSel.onchange = () => { state.config.stopBits = Number(stopSel.value); };
		stopWrap.appendChild(stopSel);
		row.appendChild(stopWrap);

		const parityWrap = el('div', 'field');
		parityWrap.appendChild(el('label', '', t('校验位', 'Parity')));
		const paritySel = el('select');
		for (const [v, label] of [['none', t('无', 'None')], ['even', t('偶校验', 'Even')], ['odd', t('奇校验', 'Odd')], ['mark', 'Mark'], ['space', 'Space']]) {
			const opt = el('option', '', label);
			opt.value = v;
			paritySel.appendChild(opt);
		}
		paritySel.value = state.config.parity;
		paritySel.onchange = () => { state.config.parity = paritySel.value; };
		parityWrap.appendChild(paritySel);
		row.appendChild(parityWrap);

		const newlineWrap = el('div', 'field');
		newlineWrap.appendChild(el('label', '', t('行尾', 'Line Ending')));
		const newlineSel = el('select');
		for (const [v, label] of [['', t('无', 'None')], ['\\n', 'LF (\\n)'], ['\\r\\n', 'CRLF (\\r\\n)']]) {
			const opt = el('option', '', label);
			opt.value = v;
			newlineSel.appendChild(opt);
		}
		newlineSel.value = state.config.newline;
		newlineSel.onchange = () => { state.config.newline = newlineSel.value; };
		newlineWrap.appendChild(newlineSel);
		row.appendChild(newlineWrap);

		const btnConnect = el('button', state.connected ? 'danger' : '', state.connected ? t('断开', 'Disconnect') : t('连接', 'Connect'));
		btnConnect.onclick = () => {
			if (state.connected) {
				post({ type: 'close' });
			} else {
				post({ type: 'open', config: { ...state.config } });
			}
		};
		row.appendChild(btnConnect);
		body.appendChild(row);

		// 快捷命令按钮行：点击直接发送固定命令
		const quickRow = el('div', 'quick-row');
		quickRow.id = 'quickRow';
		renderQuickRowInto(quickRow);
		body.appendChild(quickRow);

		// 发送栏：选择原始发送或命令包打包发送
		const sendRow = el('div', 'raw-send-row');
		const targetSel = el('select', 'send-target-select');
		const optRaw = el('option', '', t('原始发送', 'Raw Send'));
		optRaw.value = 'raw';
		targetSel.appendChild(optRaw);
		for (const tpl of state.templates) {
			const opt = el('option', '', tpl.name + (tpl.description ? ` — ${tpl.description}` : ''));
			opt.value = tpl.id;
			targetSel.appendChild(opt);
		}
		if (state.sendMode !== 'raw' && !state.templates.some((tpl) => tpl.id === state.sendMode)) {
			state.sendMode = 'raw';
		}
		targetSel.value = state.sendMode;
		targetSel.onchange = () => { state.sendMode = targetSel.value; render(); };
		sendRow.appendChild(targetSel);

		const sendInput = el('input', 'send-input');
		sendInput.type = 'text';
		sendInput.value = state.sendInput || '';
		sendInput.placeholder = state.sendMode === 'raw'
			? t('原始数据发送（HEX，如 AA 55 01 02）', 'Raw data send (HEX, e.g. AA 55 01 02)')
			: t('输入载荷 HEX（如 01 02 {len:2}），发送时自动附加包头与校验和（包尾）', 'Payload HEX (e.g. 01 02 {len:2}); header and checksum (tail) appended on send');
		sendInput.oninput = () => { state.sendInput = sendInput.value; };
		sendInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') {sendNow();} });
		sendRow.appendChild(sendInput);

		const btnSend = el('button', '', t('发送', 'Send'));
		btnSend.onclick = sendNow;
		sendRow.appendChild(btnSend);

		const btnPin = el('button', 'secondary', t('＋固定', '＋Pin'));
		btnPin.dataset.tip = t('将当前发送模式与内容固定为快捷按钮', 'Pin current send mode & content as a quick button');
		btnPin.onclick = pinCurrent;
		sendRow.appendChild(btnPin);

		if (state.sendMode !== 'raw') {
			sendRow.appendChild(editBtn());
			sendRow.appendChild(deleteBtn());
		}
		body.appendChild(sendRow);

		// 乱码检测
		const garbageRow = el('div', 'conn-row');
		const garbageCheck = el('input');
		garbageCheck.type = 'checkbox';
		garbageCheck.checked = state.garbageDetect.enabled;
		garbageCheck.onchange = () => {
			state.garbageDetect.enabled = garbageCheck.checked;
			thresholdInput.disabled = !garbageCheck.checked;
			postGarbageDetect();
		};
		garbageRow.appendChild(garbageCheck);
		garbageRow.appendChild(el('label', '', t('乱码自动断开', 'Auto-disconnect on garbage')));

		const thresholdInput = el('input');
		thresholdInput.type = 'number';
		thresholdInput.min = '1';
		thresholdInput.max = '99';
		thresholdInput.style.width = '56px';
		thresholdInput.value = String(state.garbageDetect.threshold);
		thresholdInput.disabled = !state.garbageDetect.enabled;
		thresholdInput.dataset.tip = t('可打印字符占比阈值（%）', 'Printable character ratio threshold (%)');
		thresholdInput.oninput = () => {
			let v = Number(thresholdInput.value);
			if (Number.isNaN(v)) {v = 60;}
			v = Math.max(1, Math.min(99, v));
			state.garbageDetect.threshold = v;
			postGarbageDetect();
		};
		garbageRow.appendChild(el('label', '', t('可打印阈值', 'Printable Threshold')));
		garbageRow.appendChild(thresholdInput);
		garbageRow.appendChild(el('span', 'status-text', t('% · 连续收到低于阈值的乱码数据将自动断开', '% · auto-disconnects after sustained garbage below threshold')));
		body.appendChild(garbageRow);

		section.appendChild(body);
		return section;

		function postGarbageDetect() {
			post({ type: 'updateGarbageDetect', config: { ...state.garbageDetect } });
		}

		function sendNow() {
			sendCommand(state.sendMode, state.sendInput);
		}

		function pinCurrent() {
			const text = (state.sendInput || '').trim();
			if (!text) {return;}
			let name;
			if (state.sendMode === 'raw') {
				name = 'RAW ' + (text.length > 18 ? text.slice(0, 18) + '…' : text);
			} else {
				const tpl = state.templates.find((t) => t.id === state.sendMode);
				name = (tpl ? tpl.name : t('命令包', 'Packet'));
				if (text) {name += ' · ' + (text.length > 12 ? text.slice(0, 12) + '…' : text);}
			}
			post({ type: 'addQuickCommand', templateId: state.sendMode, payload: text, name });
		}
	}

	// 通用发送：templateId 为空或 'raw' = 原始发送（附加行尾），否则为命令包打包发送
	function sendCommand(templateId, payloadText) {
		const text = (payloadText || '').trim();
		if (!templateId || templateId === 'raw') {
			const nl = state.config.newline.replace(/\\r/g, '\r').replace(/\\n/g, '\n');
			if (nl) {
				post({ type: 'rawSend', hex: text + ' ' + [...nl].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join(' ') });
			} else {
				post({ type: 'rawSend', hex: text });
			}
		} else {
			// 命令包发送：自动附加包头与校验和（包尾）
			post({ type: 'sendPayload', templateId, payloadText: text });
		}
	}

	// 将快捷命令按钮渲染进指定容器；增删时仅重建该行，避免整个面板刷新
	function renderQuickRowInto(container) {
		container.innerHTML = '';
		container.appendChild(el('span', 'quick-title', t('快捷', 'Quick')));
		if (state.quickCommands.length === 0) {
			container.appendChild(el('span', 'quick-empty', t('（发送栏点 ＋ 固定当前命令）', '(click ＋ in the send row to pin)')));
			return;
		}
		for (const qc of state.quickCommands) {
			const b = el('button', 'quick-btn');
			b.dataset.tip = qc.payload;
			b.appendChild(el('span', 'quick-label', qc.name));
			const edit = el('span', 'quick-edit', '✎');
			edit.dataset.tip = t('重命名', 'Rename');
			edit.onclick = (e) => { e.stopPropagation(); promptRenameQuick(qc); };
			b.appendChild(edit);
			const rm = el('span', 'quick-rm', '×');
			rm.dataset.tip = t('删除', 'Remove');
			rm.onclick = (e) => { e.stopPropagation(); post({ type: 'removeQuickCommand', id: qc.id }); };
			b.appendChild(rm);
			b.onclick = () => sendCommand(qc.templateId, qc.payload);
			container.appendChild(b);
		}
	}

	// 重命名快捷命令：小弹窗输入新名称
	function promptRenameQuick(qc) {
		const mask = el('div', 'modal-mask');
		const modal = el('div', 'modal');
		modal.style.width = 'min(380px, 90vw)';
		let downOnMask = false;

		modal.appendChild(el('div', 'modal-header', t('重命名快捷命令', 'Rename Quick Command')));

		const body = el('div', 'modal-body');
		const row = el('div', 'form-row');
		row.appendChild(el('label', '', t('名称', 'Name')));
		const input = el('input');
		input.type = 'text';
		input.value = qc.name;
		row.appendChild(input);
		body.appendChild(row);
		modal.appendChild(body);

		const footer = el('div', 'modal-footer');
		const btnCancel = el('button', 'secondary', t('取消', 'Cancel'));
		const btnSave = el('button', '', t('保存', 'Save'));
		footer.appendChild(btnCancel);
		footer.appendChild(btnSave);
		modal.appendChild(footer);

		mask.appendChild(modal);
		app.appendChild(mask);

		function close() {
			document.removeEventListener('keydown', onEsc);
			mask.remove();
		}
		function onEsc(e) {
			if (e.key === 'Escape') {close();}
		}
		btnCancel.onclick = close;
		btnSave.onclick = () => {
			const name = input.value.trim();
			if (name) {post({ type: 'renameQuickCommand', id: qc.id, name });}
			close();
		};
		input.addEventListener('keydown', (e) => {
			if (e.key === 'Enter') {btnSave.click();}
		});
		// 按住弹窗拖到遮罩上松开不误关：仅在按下与松开都在遮罩上时关闭
		mask.addEventListener('mousedown', (e) => { downOnMask = e.target === mask; });
		mask.addEventListener('click', (e) => { if (e.target === mask && downOnMask) {close();} });
		document.addEventListener('keydown', onEsc);
		input.focus();
		input.select();
	}

	function renderQuickRow() {
		const row = document.getElementById('quickRow');
		if (row) {renderQuickRowInto(row);}
	}

	function newTemplateBtn() {
		const btn = el('button', 'secondary', t('新建命令包', 'New Package'));
		btn.onclick = () => post({ type: 'newTemplate', name: t(`命令包${state.templates.length + 1}`, `Package ${state.templates.length + 1}`) });
		return btn;
	}
	function editBtn() {
		const btn = el('button', 'secondary', t('编辑', 'Edit'));
		btn.onclick = () => {
			const tpl = state.templates.find((tpl) => tpl.id === state.sendMode);
			if (tpl) {post({ type: 'editTemplate', template: tpl, isNew: false });}
		};
		return btn;
	}
	function deleteBtn() {
		const btn = el('button', 'secondary', t('删除', 'Delete'));
		let armed = false;
		let timer = null;
		btn.onclick = () => {
			if (state.sendMode === 'raw') {return;}
			if (!armed) {
				// 二次点击确认（webview 无原生 confirm）
				armed = true;
				btn.textContent = t('再点一次确认删除', 'Click again to confirm delete');
				btn.classList.add('danger');
				timer = setTimeout(() => {
					armed = false;
					btn.textContent = t('删除', 'Delete');
					btn.classList.remove('danger');
				}, 3000);
				return;
			}
			if (timer) {clearTimeout(timer);}
			post({ type: 'deleteTemplate', templateId: state.sendMode });
			state.sendMode = 'raw';
		};
		return btn;
	}
	function importBtn() {
		const btn = el('button', 'secondary', t('导入配置', 'Import Config'));
		btn.onclick = () => post({ type: 'importConfig' });
		return btn;
	}

	function renderLogSection() {
		const section = el('div', 'section log-section');
		const title = el('div', 'section-title', t('收发日志', 'TX/RX Log'));
		section.appendChild(title);

		const body = el('div', 'section-body');

		const controls = el('div', 'log-controls');
		const filterSel = el('select');
		for (const [v, label] of [['all', t('全部', 'All')], ['tx', t('仅发送', 'TX only')], ['rx', t('仅接收', 'RX only')]]) {
			const opt = el('option', '', label);
			opt.value = v;
			filterSel.appendChild(opt);
		}
		filterSel.value = state.logFilter;
		filterSel.onchange = () => { state.logFilter = filterSel.value; renderLog(); };
		controls.appendChild(el('label', '', t('过滤', 'Filter')));
		controls.appendChild(filterSel);

		const modeSel = el('select');
		for (const [v, label] of [['hex', 'HEX'], ['ascii', 'ASCII']]) {
			const opt = el('option', '', label);
			opt.value = v;
			modeSel.appendChild(opt);
		}
		modeSel.value = state.logMode;
		modeSel.onchange = () => { state.logMode = modeSel.value; renderLog(); };
		controls.appendChild(el('label', '', t('显示', 'Display')));
		controls.appendChild(modeSel);

		const tsLabel = el('label', '');
		const tsCheck = el('input');
		tsCheck.type = 'checkbox';
		tsCheck.checked = state.logOptions.showTimestamp;
		tsCheck.onchange = () => {
			state.logOptions.showTimestamp = tsCheck.checked;
			post({ type: 'updateLogOptions', config: { ...state.logOptions } });
			renderLog();
		};
		tsLabel.appendChild(tsCheck);
		tsLabel.appendChild(document.createTextNode(t('时间戳', 'Timestamp')));
		controls.appendChild(tsLabel);

		const autoScrollLabel = el('label', '');
		const autoScrollCheck = el('input');
		autoScrollCheck.type = 'checkbox';
		autoScrollCheck.checked = state.autoScroll;
		autoScrollCheck.onchange = () => {
			state.autoScroll = autoScrollCheck.checked;
			state.autoScrollTouched = true;
		};
		autoScrollLabel.appendChild(autoScrollCheck);
		autoScrollLabel.appendChild(document.createTextNode(t('自动滚动', 'Auto-scroll')));
		controls.appendChild(autoScrollLabel);

		controls.appendChild(el('span', 'spacer'));
		const btnClear = el('button', 'secondary', t('清空', 'Clear'));
		btnClear.onclick = () => { state.logs = []; renderLog(); };
		controls.appendChild(btnClear);
		body.appendChild(controls);

		const logList = el('div', 'log-list');
		logList.id = 'logList';
		logList.addEventListener('scroll', () => {
			const nearBottom = logList.scrollTop + logList.clientHeight >= logList.scrollHeight - 4;
			if (!nearBottom && state.autoScroll) {
				// 手动上滚：自动取消自动滚动，并同步复选框
				state.autoScroll = false;
				autoScrollCheck.checked = false;
			} else if (nearBottom && !state.autoScroll && !state.autoScrollTouched) {
				// 滚回底部且用户未手动干预过：自动恢复自动滚动
				state.autoScroll = true;
				autoScrollCheck.checked = true;
			}
		});
		body.appendChild(logList);

		section.appendChild(body);
		renderLog();
		return section;
	}

	// 构建单条日志行：返回 { row, match }，match 为该行新增的搜索匹配数
	function createLogRow(l, mode, term, startGlobal) {
		const row = el('div', `log-entry ${l.dir}`);
		if (state.logOptions.showTimestamp) {
			row.appendChild(el('span', 'time', l.time));
		}
		row.appendChild(el('span', 'dir', l.dir.toUpperCase()));
		const payload = el('span', 'payload');
		const text = mode === 'hex' ? l.hex : bytesToAscii(hexToBytes(l.hex));
		const match = renderPayload(payload, text, term, startGlobal);
		row.appendChild(payload);
		return { row, match };
	}

	// 增量追加单条日志（无搜索词时的高频路径），避免全量重建列表导致的卡顿
	function appendLog(l) {
		const list = document.getElementById('logList');
		if (!list) {return;}
		if (state.logFilter !== 'all' && l.dir !== state.logFilter) {return;}
		const emptyTip = list.querySelector('.empty-tip');
		if (emptyTip) {emptyTip.remove();}
		const { row } = createLogRow(l, state.logMode, '', 0);
		list.appendChild(row);
		if (state.autoScroll) {list.scrollTop = list.scrollHeight;}
	}

	function renderLog() {
		const list = document.getElementById('logList');
		if (!list) {return;}
		const prevScrollTop = list.scrollTop;
		list.innerHTML = '';
		const visible = state.logs.filter((l) => state.logFilter === 'all' || l.dir === state.logFilter);
		// 仅搜索框打开时应用高亮；关闭搜索后日志恢复原始显示
		const term = state.searchOpen ? state.searchText.trim() : '';
		if (visible.length === 0) {
			list.appendChild(el('div', 'empty-tip', t('暂无日志', 'No logs yet')));
			state.searchTotal = 0;
			updateSearchCount();
			return;
		}
		let globalMatch = 0;
		for (const l of visible) {
			const { row, match } = createLogRow(l, state.logMode, term, globalMatch);
			globalMatch = match;
			list.appendChild(row);
		}
		state.searchTotal = term ? globalMatch : 0;
		updateSearchCount();
		if (term) {
			// 滚动到当前高亮的匹配
			const active = list.querySelector('.search-hit.active');
			if (active) {active.scrollIntoView({ block: 'center' });}
		} else if (state.autoScroll) {
			list.scrollTop = list.scrollHeight;
		} else {
			// 未启用自动滚动时保留用户浏览位置，避免新日志导致跳动
			list.scrollTop = prevScrollTop;
		}
	}

	// 将文本按关键词分段渲染：匹配段用 <mark> 高亮，返回累计的全局匹配数
	// 支持区分大小写（searchMatchCase）与全字匹配（searchWholeWord，词边界）
	function renderPayload(container, text, term, startGlobal) {
		if (!term) {
			container.textContent = text;
			return startGlobal;
		}
		const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		const flags = state.searchMatchCase ? 'g' : 'gi';
		const pattern = state.searchWholeWord ? `\\b${esc}\\b` : esc;
		let re;
		try {
			re = new RegExp(pattern, flags);
		} catch {
			re = new RegExp(esc, flags);
		}
		let m;
		let g = startGlobal;
		let i = 0;
		while ((m = re.exec(text)) !== null) {
			if (m.index > i) {container.appendChild(document.createTextNode(text.slice(i, m.index)));}
			const isActive = g === state.searchActive;
			const mark = el('mark', 'search-hit' + (isActive ? ' active' : ''), m[0]);
			container.appendChild(mark);
			g++;
			i = m.index + m[0].length;
			if (m[0].length === 0) {re.lastIndex++;} // 防御空匹配死循环
		}
		if (i < text.length) {container.appendChild(document.createTextNode(text.slice(i)));}
		return g;
	}

	function updateSearchCount() {
		const countEl = document.getElementById('searchCount');
		if (!countEl) {return;}
		if (!state.searchText.trim()) {
			countEl.textContent = '';
		} else if (state.searchTotal > 0) {
			countEl.textContent = `${state.searchActive + 1}/${state.searchTotal}`;
		} else {
			countEl.textContent = '0/0';
		}
	}

	function renderSearchBar() {
		const bar = el('div', 'search-bar' + (state.searchOpen ? ' open' : ''));
		const input = el('input', 'search-input');
		input.id = 'searchInput';
		input.type = 'text';
		input.value = state.searchText;
		input.placeholder = t('搜索日志…（Ctrl+F）', 'Search logs… (Ctrl+F)');
		const count = el('span', 'search-count');
		count.id = 'searchCount';
		// 区分大小写 / 全字匹配切换
		const btnCase = el('button', 'search-toggle' + (state.searchMatchCase ? ' active' : ''), 'Aa');
		btnCase.dataset.tip = t('区分大小写', 'Match Case');
		const btnWord = el('button', 'search-toggle' + (state.searchWholeWord ? ' active' : ''), 'Ab');
		btnWord.dataset.tip = t('全字匹配', 'Match Whole Word');
		const btnUp = el('button', 'secondary', '↑');
		btnUp.dataset.tip = t('上一个', 'Previous');
		const btnDown = el('button', 'secondary', '↓');
		btnDown.dataset.tip = t('下一个', 'Next');
		const btnClose = el('button', 'secondary', '✕');
		btnClose.dataset.tip = t('关闭', 'Close');

		input.oninput = () => {
			state.searchText = input.value;
			state.searchActive = 0;
			renderLog();
		};
		input.onkeydown = (e) => {
			if (e.key === 'Enter') {
				e.preventDefault();
				navSearch(e.shiftKey ? -1 : 1);
			} else if (e.key === 'Escape') {
				closeSearch();
			}
		};
		btnCase.onclick = () => {
			state.searchMatchCase = !state.searchMatchCase;
			btnCase.classList.toggle('active', state.searchMatchCase);
			state.searchActive = 0;
			renderLog();
		};
		btnWord.onclick = () => {
			state.searchWholeWord = !state.searchWholeWord;
			btnWord.classList.toggle('active', state.searchWholeWord);
			state.searchActive = 0;
			renderLog();
		};
		btnUp.onclick = () => navSearch(-1);
		btnDown.onclick = () => navSearch(1);
		btnClose.onclick = closeSearch;

		bar.appendChild(input);
		bar.appendChild(btnCase);
		bar.appendChild(btnWord);
		bar.appendChild(count);
		bar.appendChild(btnUp);
		bar.appendChild(btnDown);
		bar.appendChild(btnClose);
		updateSearchCount();
		return bar;
	}

	function navSearch(dir) {
		if (state.searchTotal <= 0) {return;}
		state.searchActive = (state.searchActive + dir + state.searchTotal) % state.searchTotal;
		renderLog();
	}

	function closeSearch() {
		state.searchOpen = false;
		// 保留搜索文本：下次 Ctrl+F 重新打开时内容仍在
		state.searchActive = 0;
		state.searchTotal = 0;
		const bar = document.querySelector('.search-bar');
		if (bar) {bar.classList.remove('open');}
		renderLog(); // 仅恢复日志无高亮显示，不重建界面
	}

	// 打开搜索栏：只切换 .open 类并聚焦，不触发 render() 重建，保证接收中的日志不受影响
	function openSearchBar() {
		state.searchOpen = true;
		const bar = document.querySelector('.search-bar');
		if (bar) {bar.classList.add('open');}
		requestAnimationFrame(() => {
			const input = document.getElementById('searchInput');
			if (input) {
				input.focus();
				const len = input.value.length;
				input.setSelectionRange(len, len);
			}
		});
	}

	// ---------------- 模板编辑器 ----------------
	function renderEditor() {
		const editing = state.editing;
		const tpl = editing.template;

		const mask = el('div', 'modal-mask');
		const modal = el('div', 'modal');
		let downOnMask = false;

		const header = el('div', 'modal-header', editing.isNew ? t('新建命令包', 'New Command Package') : t('编辑命令包', 'Edit Command Package'));
		modal.appendChild(header);

		const body = el('div', 'modal-body');

		// 基本信息
		const rowName = el('div', 'form-row');
		rowName.appendChild(el('label', '', t('名称 *', 'Name *')));
		const inpName = el('input');
		inpName.type = 'text';
		inpName.value = tpl.name;
		rowName.appendChild(inpName);
		body.appendChild(rowName);

		const rowDesc = el('div', 'form-row');
		rowDesc.appendChild(el('label', '', t('描述', 'Description')));
		const inpDesc = el('input');
		inpDesc.type = 'text';
		inpDesc.value = tpl.description || '';
		rowDesc.appendChild(inpDesc);
		body.appendChild(rowDesc);

		// 包头
		const grid = el('div', 'form-grid');
		const rowHeader = el('div', 'form-row');
		rowHeader.appendChild(el('label', '', t('包头 (HEX)', 'Header (HEX)')));
		const inpHeader = el('input');
		inpHeader.type = 'text';
		inpHeader.value = tpl.header;
		inpHeader.placeholder = t('如 AA 55 {len:2}', 'e.g. AA 55 {len:2}');
		rowHeader.appendChild(inpHeader);
		grid.appendChild(rowHeader);
		body.appendChild(grid);
		const headerHint = el('div', 'helper-text',
			t(
				'自动长度：{len:N}/{lenle:N} 整字节（N=1/2/4），{len:1:hiN}/{len:1:loN} 只占高/低 N 位（N=1~7，缺省 4）；固定位域用 {0x?:hiN}/{0x?:loN}（1~2 位十六进制，N 缺省 4）可与长度位域合并到同一字节（如 {len:1:hi3}{0x15:lo5}）。长度计算范围：缺省=该字段后载荷；{len:N:cs}=再加校验和；{len:N:frame}=整包总长。定值 {len:N=V}：长度字段固定填 V（整包总长），发送内容不足时中间自动补 0。',
				'Auto length: {len:N}/{lenle:N} full bytes (N=1/2/4), {len:1:hiN}/{len:1:loN} for high/low N bits only (N=1-7, default 4); fixed bitfield {0x?:hiN}/{0x?:loN} (1-2 hex digits, N default 4) merges with the length bitfield in one byte (e.g. {len:1:hi3}{0x15:lo5}). Length scope: default=payload after the field; {len:N:cs}=plus checksum; {len:N:frame}=total frame length. Fixed {len:N=V}: fills V (total frame length) and pads zeros when payload is shorter.'
			));
		body.appendChild(headerHint);

		// 校验和配置
		const checksumLabel = el('div', 'form-row');
		checksumLabel.appendChild(el('label', '', t('校验和 (Checksum)', 'Checksum')));
		body.appendChild(checksumLabel);

		const csGrid = el('div', 'form-grid');
		const csAlgo = el('div', 'form-row');
		csAlgo.appendChild(el('label', '', t('算法', 'Algorithm')));
		const selAlgo = el('select');
		for (const [v, label] of Object.entries(state.algorithmLabels)) {
			const opt = el('option', '', label);
			opt.value = v;
			selAlgo.appendChild(opt);
		}
		selAlgo.value = tpl.checksum.algorithm;
		selAlgo.onchange = () => { tpl.checksum.algorithm = selAlgo.value; };
		csAlgo.appendChild(selAlgo);
		csGrid.appendChild(csAlgo);

		const csStart = el('div', 'form-row');
		csStart.appendChild(el('label', '', t('计算起始偏移（相对命令首字节）', 'Start offset (from first byte of command)')));
		const inpStart = el('input');
		inpStart.type = 'number';
		inpStart.value = String(tpl.checksum.startOffset);
		inpStart.oninput = () => { tpl.checksum.startOffset = Number(inpStart.value) || 0; };
		csStart.appendChild(inpStart);
		csGrid.appendChild(csStart);

		const csEnd = el('div', 'form-row');
		csEnd.appendChild(el('label', '', t('计算结束偏移（-1 表示到末尾）', 'End offset (-1 = to the end)')));
		const inpEnd = el('input');
		inpEnd.type = 'number';
		inpEnd.value = String(tpl.checksum.endOffset);
		inpEnd.oninput = () => { tpl.checksum.endOffset = Number(inpEnd.value) || -1; };
		csEnd.appendChild(inpEnd);
		csGrid.appendChild(csEnd);

		const csOrder = el('div', 'form-row');
		csOrder.appendChild(el('label', '', t('字节序（多字节校验结果）', 'Byte order (multi-byte checksum result)')));
		const selOrder = el('select');
		for (const [v, label] of [['big', t('大端 (高字节在前)', 'Big-endian (MSB first)')], ['little', t('小端 (低字节在前)', 'Little-endian (LSB first)')]]) {
			const opt = el('option', '', label);
			opt.value = v;
			selOrder.appendChild(opt);
		}
		selOrder.value = tpl.checksum.byteOrder;
		selOrder.onchange = () => { tpl.checksum.byteOrder = selOrder.value; };
		csOrder.appendChild(selOrder);
		csGrid.appendChild(csOrder);
		body.appendChild(csGrid);
		modal.appendChild(body);

		// 底部按钮
		const footer = el('div', 'modal-footer');
		const btnCancel = el('button', 'secondary', t('取消', 'Cancel'));
		btnCancel.onclick = closeEditor;
		const btnSave = el('button', '', t('保存', 'Save'));
		btnSave.onclick = () => {
			tpl.name = inpName.value.trim() || tpl.name;
			tpl.description = inpDesc.value.trim();
			tpl.header = inpHeader.value.trim();
			post({ type: 'saveTemplate', template: tpl });
		};
		footer.appendChild(btnCancel);
		footer.appendChild(btnSave);
		modal.appendChild(footer);

		mask.appendChild(modal);
		app.appendChild(mask);

		mask.addEventListener('mousedown', (e) => { downOnMask = e.target === mask; });
		mask.addEventListener('click', (e) => { if (e.target === mask && downOnMask) {closeEditor();} });
		document.addEventListener('keydown', onEsc);

		function onEsc(e) {
			if (e.key === 'Escape') {closeEditor();}
		}
		function closeEditor() {
			document.removeEventListener('keydown', onEsc);
			state.editing = null;
			render();
		}
	}

	// ---------------- 全局快捷键：Ctrl+F 呼出日志搜索 ----------------
	// 用捕获阶段监听并 preventDefault，尽早拦截，避免 VS Code 内置查找框（编辑栏搜索框）同步弹出
	document.addEventListener('keydown', (e) => {
		if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) {
			e.preventDefault();
			// 打开搜索栏（不重建界面）；已打开时仅聚焦并光标置于末尾而非全选
			openSearchBar();
		}
	}, true); // 捕获阶段

	// ---------------- 焦点同步（供 Ctrl+F 键绑定 when 使用） ----------------
	// 参照终端 terminalFocus：webview 内获得/失去焦点时通知后端 setContext('serialCommander.focused')
	// 注意：不用 focusin/focusout（元素级事件，点击按钮/切换输入框都会触发，且此时
	// document.hasFocus() 可能已为 false，导致误报失焦）；改用下述稳健策略：
	//   1. pointerdown 捕获阶段：webview 内任何按下即视为聚焦（用户正在与面板交互）
	//   2. window blur 后延迟 50ms 再报失焦：若期间重新聚焦（focus/pointerdown）则取消，避免时序竞争
	function reportFocused(focused) {
		post({ type: 'webviewFocus', focused });
	}
	let blurTimer = null;
	window.addEventListener('focus', () => {
		clearTimeout(blurTimer);
		reportFocused(true);
	});
	window.addEventListener('blur', () => {
		clearTimeout(blurTimer);
		blurTimer = setTimeout(() => reportFocused(false), 50);
	});
	document.addEventListener('pointerdown', () => {
		clearTimeout(blurTimer);
		reportFocused(true);
	}, true); // 捕获阶段：任何点击都视为聚焦
	reportFocused(document.hasFocus()); // 初始化时同步一次

	// ---------------- 消息处理 ----------------
	window.addEventListener('message', (event) => {
		const msg = event.data;
		switch (msg.type) {
			case 'ports':
				state.ports = msg.ports;
				if (state.config.port && !state.ports.some((p) => p.path === state.config.port)) {
					state.config.port = state.ports[0]?.path || '';
				}
				render();
				break;
			case 'baudRates':
				state.baudRates = msg.rates;
				render();
				break;
			case 'algorithmLabels':
				state.algorithmLabels = msg.labels;
				render();
				break;
			case 'templates':
				state.templates = msg.templates;
				if (state.sendMode !== 'raw' && !state.templates.some((tpl) => tpl.id === state.sendMode)) {
					state.sendMode = 'raw';
				}
				render();
				break;
			case 'config':
				state.config = { ...state.config, ...msg.config };
				render();
				break;
			case 'garbageDetect':
				state.garbageDetect = { ...state.garbageDetect, ...msg.config };
				render();
				break;
			case 'logOptions':
				state.logOptions = { ...state.logOptions, ...msg.config };
				render();
				break;
			case 'quickCommands':
				state.quickCommands = msg.commands || [];
				renderQuickRow();
				break;
			case 'openSearch':
				// Ctrl+F 命令入口：打开搜索栏（不重建界面，不影响接收中的日志）
				openSearchBar();
				break;
			case 'status':
				state.connected = msg.connected;
				if (msg.path) {state.connectedPath = msg.path;}
				render();
				break;
			case 'log': {
				state.logs.push({ time: fmtTime(new Date(msg.time)), dir: msg.direction, hex: msg.data });
				const trimmed = state.logs.length > 5000;
				if (trimmed) {state.logs.splice(0, state.logs.length - 5000);}
				// 仅搜索框打开且有关键词时才全量重建（用于高亮）；关闭搜索后一律增量追加，避免高频数据下全量重建列表
				if (trimmed || (state.searchOpen && state.searchText.trim())) {
					renderLog();
				} else {
					appendLog(state.logs[state.logs.length - 1]);
				}
				break;
			}
			case 'logCleared':
				state.logs = [];
				renderLog();
				break;
			case 'editTemplate':
				state.editing = { template: msg.template, isNew: msg.isNew };
				render();
				break;
			case 'templateSaved': {
				state.editing = null;
				state.sendMode = msg.template.id;
				const idx = state.templates.findIndex((tpl) => tpl.id === msg.template.id);
				if (idx >= 0) {state.templates[idx] = msg.template;}
				else {state.templates.push(msg.template);}
				render();
				break;
			}
		}
	});

	// 初始化：请求数据
	post({ type: 'init' });
})();
