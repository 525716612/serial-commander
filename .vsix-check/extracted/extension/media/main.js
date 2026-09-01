// Serial Commander 前端逻辑
// @ts-nocheck
(() => {
	'use strict';

	const vscode = acquireVsCodeApi();

	const state = {
		ports: [],
		config: { port: '', baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', newline: '' },
		connected: false,
		connectedPath: '',
		templates: [],
		selectedTemplateId: '',
		paramValues: {},
		algorithmLabels: {},
		paramTypeLabels: {},
		baudRates: [],
		logs: [],
		logMode: 'hex', // hex | ascii
		logFilter: 'all', // all | tx | rx
		autoScroll: true,
		editing: null, // { template, isNew }
		garbageDetect: { enabled: false, threshold: 60 },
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

	// ---------------- 渲染 ----------------
	function render() {
		app.innerHTML = '';
		app.appendChild(renderTopbar());
		const content = el('div', 'content');
		content.appendChild(renderConnSection());
		content.appendChild(renderCmdSection());
		content.appendChild(renderLogSection());
		app.appendChild(content);
		if (state.editing) {renderEditor();}
	}

	function renderTopbar() {
		const bar = el('div', 'topbar');
		bar.appendChild(el('span', 'title', 'Serial Commander'));
		bar.appendChild(el('span', 'status-text', `已连接串口：${state.connectedPath}`));

		const status = el('span', 'status-text');
		status.append(el('span', `status-dot ${state.connected ? 'connected' : ''}`), document.createTextNode(state.connected ? '已连接' : '未连接'));
		bar.appendChild(status);

		const btnExport = el('button', 'secondary', '导出配置');
		btnExport.onclick = () => post({ type: 'exportConfig' });
		const btnImport = el('button', 'secondary', '导入配置');
		btnImport.onclick = () => post({ type: 'importConfig' });
		bar.appendChild(btnExport);
		bar.appendChild(btnImport);
		return bar;
	}

	function renderConnSection() {
		const section = el('div', 'section');

		const title = el('div', 'section-title', '串口连接');
		section.appendChild(title);

		const body = el('div', 'section-body');

		// 连接参数行
		const row = el('div', 'conn-row');

		const portWrap = el('div', 'field');
		portWrap.appendChild(el('label', '', '端口'));
		const portSel = el('select', 'port-select');
		portSel.appendChild(el('option', '', '（请选择串口）'));
		for (const p of state.ports) {
			const opt = el('option', '', p.manufacturer ? `${p.path} — ${p.manufacturer}` : p.path);
			opt.value = p.path;
			portSel.appendChild(opt);
		}
		portSel.value = state.config.port;
		portSel.onchange = () => { state.config.port = portSel.value; };
		portWrap.appendChild(portSel);

		const btnRefresh = el('button', 'secondary', '刷新');
		btnRefresh.onclick = () => post({ type: 'listPorts' });
		portWrap.appendChild(btnRefresh);
		row.appendChild(portWrap);

		const baudWrap = el('div', 'field');
		baudWrap.appendChild(el('label', '', '波特率'));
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
		dataBitsWrap.appendChild(el('label', '', '数据位'));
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
		stopWrap.appendChild(el('label', '', '停止位'));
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
		parityWrap.appendChild(el('label', '', '校验位'));
		const paritySel = el('select');
		for (const [v, label] of [['none', '无'], ['even', '偶校验'], ['odd', '奇校验'], ['mark', 'Mark'], ['space', 'Space']]) {
			const opt = el('option', '', label);
			opt.value = v;
			paritySel.appendChild(opt);
		}
		paritySel.value = state.config.parity;
		paritySel.onchange = () => { state.config.parity = paritySel.value; };
		parityWrap.appendChild(paritySel);
		row.appendChild(parityWrap);

		const newlineWrap = el('div', 'field');
		newlineWrap.appendChild(el('label', '', '行尾'));
		const newlineSel = el('select');
		for (const [v, label] of [['', '无'], ['\\n', 'LF (\\n)'], ['\\r\\n', 'CRLF (\\r\\n)']]) {
			const opt = el('option', '', label);
			opt.value = v;
			newlineSel.appendChild(opt);
		}
		newlineSel.value = state.config.newline;
		newlineSel.onchange = () => { state.config.newline = newlineSel.value; };
		newlineWrap.appendChild(newlineSel);
		row.appendChild(newlineWrap);

		const btnConnect = el('button', state.connected ? 'danger' : '', state.connected ? '断开' : '连接');
		btnConnect.onclick = () => {
			if (state.connected) {
				post({ type: 'close' });
			} else {
				post({ type: 'open', config: { ...state.config } });
			}
		};
		row.appendChild(btnConnect);
		body.appendChild(row);

		// 原始 HEX 发送
		const rawRow = el('div', 'raw-send-row');
		const rawInput = el('input');
		rawInput.type = 'text';
		rawInput.placeholder = '原始数据发送（HEX，如 AA 55 01 02）';
		rawInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') {sendRaw();} });
		const btnRawSend = el('button', '', '发送原始数据');
		btnRawSend.onclick = sendRaw;
		rawRow.appendChild(el('label', '', '原始'));
		rawRow.appendChild(rawInput);
		rawRow.appendChild(btnRawSend);
		body.appendChild(rawRow);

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
		garbageRow.appendChild(el('label', '', '乱码自动断开'));

		const thresholdInput = el('input');
		thresholdInput.type = 'number';
		thresholdInput.min = '1';
		thresholdInput.max = '99';
		thresholdInput.style.width = '56px';
		thresholdInput.value = String(state.garbageDetect.threshold);
		thresholdInput.disabled = !state.garbageDetect.enabled;
		thresholdInput.title = '可打印字符占比阈值（%）';
		thresholdInput.oninput = () => {
			let v = Number(thresholdInput.value);
			if (Number.isNaN(v)) {v = 60;}
			v = Math.max(1, Math.min(99, v));
			state.garbageDetect.threshold = v;
			postGarbageDetect();
		};
		garbageRow.appendChild(el('label', '', '可打印阈值'));
		garbageRow.appendChild(thresholdInput);
		garbageRow.appendChild(el('span', 'status-text', '% · 连续收到低于阈值的乱码数据将自动断开'));
		body.appendChild(garbageRow);

		section.appendChild(body);
		return section;

		function postGarbageDetect() {
			post({ type: 'updateGarbageDetect', config: { ...state.garbageDetect } });
		}

		function sendRaw() {
			const hex = rawInput.value.trim();
			const nl = state.config.newline.replace(/\\r/g, '\r').replace(/\\n/g, '\n');
			if (nl) {
				post({ type: 'rawSend', hex: hex + ' ' + [...nl].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join(' ') });
			} else {
				post({ type: 'rawSend', hex });
			}
		}
	}

	function renderCmdSection() {
		const section = el('div', 'section');
		const title = el('div', 'section-title', '命令发送');
		section.appendChild(title);

		const body = el('div', 'section-body');

		if (state.templates.length === 0) {
			body.appendChild(el('div', 'empty-tip', '暂无命令模板。点击「新建命令」创建，或「导入配置」加载已有配置。'));
			const row = el('div', 'cmd-row');
			row.appendChild(newTemplateBtn());
			row.appendChild(importBtn());
			body.appendChild(row);
			section.appendChild(body);
			return section;
		}

		// 命令选择行
		const row = el('div', 'cmd-row');
		const cmdSel = el('select', 'cmd-select');
		for (const t of state.templates) {
			const opt = el('option', '', t.name + (t.description ? ` — ${t.description}` : ''));
			opt.value = t.id;
			cmdSel.appendChild(opt);
		}
		if (!state.templates.some((t) => t.id === state.selectedTemplateId)) {
			state.selectedTemplateId = state.templates[0].id;
		}
		cmdSel.value = state.selectedTemplateId;
		cmdSel.onchange = () => {
			state.selectedTemplateId = cmdSel.value;
			state.paramValues = {};
			render();
		};
		row.appendChild(el('label', '', '命令'));
		row.appendChild(cmdSel);

		const btnSend = el('button', '', '发送');
		btnSend.onclick = () => sendSelected();
		const btnPreview = el('button', 'secondary', '预览');
		btnPreview.onclick = () => previewSelected();
		row.appendChild(btnSend);
		row.appendChild(btnPreview);
		row.appendChild(newTemplateBtn());
		row.appendChild(editBtn());
		row.appendChild(deleteBtn());
		row.appendChild(importBtn());
		body.appendChild(row);

		// 参数输入
		const tpl = state.templates.find((t) => t.id === state.selectedTemplateId);
		if (tpl && tpl.params.length > 0) {
			const paramsBox = el('div', 'params-box');
			for (const p of tpl.params) {
				const prow = el('div', 'param-row');
				prow.appendChild(el('span', 'p-label', p.label || p.name));
				const input = el('input');
				input.type = 'text';
				input.placeholder = paramTypeHint(p.type);
				input.value = state.paramValues[p.name] ?? '';
				input.oninput = () => { state.paramValues[p.name] = input.value; };
				input.addEventListener('keydown', (e) => { if (e.key === 'Enter') {sendSelected();} });
				prow.appendChild(input);
				paramsBox.appendChild(prow);
			}
			body.appendChild(paramsBox);
		}

		// 预览
		const preview = el('div', 'preview-box', '');
		preview.id = 'previewBox';
		body.appendChild(preview);
		body.appendChild(el('div', 'preview-hint', '点击「预览」查看构建后的 HEX 字节。支持占位符：{参数名}、{len:N}（自动长度，N=1/2/4）、{lenle:N}（小端）。'));

		section.appendChild(body);
		return section;

		function sendSelected() {
			post({ type: 'send', templateId: state.selectedTemplateId, paramValues: { ...state.paramValues } });
		}
		function previewSelected() {
			post({ type: 'preview', templateId: state.selectedTemplateId, paramValues: { ...state.paramValues } });
		}
	}

	function newTemplateBtn() {
		const btn = el('button', 'secondary', '新建命令');
		btn.onclick = () => post({ type: 'newTemplate', name: `命令${state.templates.length + 1}` });
		return btn;
	}
	function editBtn() {
		const btn = el('button', 'secondary', '编辑');
		btn.onclick = () => {
			const tpl = state.templates.find((t) => t.id === state.selectedTemplateId);
			if (tpl) {post({ type: 'editTemplate', template: tpl, isNew: false });}
		};
		return btn;
	}
	function deleteBtn() {
		const btn = el('button', 'secondary', '删除');
		let armed = false;
		let timer = null;
		btn.onclick = () => {
			if (!state.selectedTemplateId) {return;}
			if (!armed) {
				// 二次点击确认（webview 无原生 confirm）
				armed = true;
				btn.textContent = '再点一次确认删除';
				btn.classList.add('danger');
				timer = setTimeout(() => {
					armed = false;
					btn.textContent = '删除';
					btn.classList.remove('danger');
				}, 3000);
				return;
			}
			if (timer) {clearTimeout(timer);}
			post({ type: 'deleteTemplate', templateId: state.selectedTemplateId });
			state.selectedTemplateId = '';
		};
		return btn;
	}
	function importBtn() {
		const btn = el('button', 'secondary', '导入配置');
		btn.onclick = () => post({ type: 'importConfig' });
		return btn;
	}

	function renderLogSection() {
		const section = el('div', 'section');
		const title = el('div', 'section-title', '收发日志');
		section.appendChild(title);

		const body = el('div', 'section-body');

		const controls = el('div', 'log-controls');
		const filterSel = el('select');
		for (const [v, label] of [['all', '全部'], ['tx', '仅发送'], ['rx', '仅接收']]) {
			const opt = el('option', '', label);
			opt.value = v;
			filterSel.appendChild(opt);
		}
		filterSel.value = state.logFilter;
		filterSel.onchange = () => { state.logFilter = filterSel.value; renderLog(); };
		controls.appendChild(el('label', '', '过滤'));
		controls.appendChild(filterSel);

		const modeSel = el('select');
		for (const [v, label] of [['hex', 'HEX'], ['ascii', 'ASCII']]) {
			const opt = el('option', '', label);
			opt.value = v;
			modeSel.appendChild(opt);
		}
		modeSel.value = state.logMode;
		modeSel.onchange = () => { state.logMode = modeSel.value; renderLog(); };
		controls.appendChild(el('label', '', '显示'));
		controls.appendChild(modeSel);

		const autoScrollLabel = el('label', '');
		const autoScrollCheck = el('input');
		autoScrollCheck.type = 'checkbox';
		autoScrollCheck.checked = state.autoScroll;
		autoScrollCheck.onchange = () => { state.autoScroll = autoScrollCheck.checked; };
		autoScrollLabel.appendChild(autoScrollCheck);
		autoScrollLabel.appendChild(document.createTextNode('自动滚动'));
		controls.appendChild(autoScrollLabel);

		controls.appendChild(el('span', 'spacer'));
		const btnClear = el('button', 'secondary', '清空');
		btnClear.onclick = () => { state.logs = []; renderLog(); };
		controls.appendChild(btnClear);
		body.appendChild(controls);

		const logList = el('div', 'log-list');
		logList.id = 'logList';
		body.appendChild(logList);

		section.appendChild(body);
		renderLog();
		return section;
	}

	function renderLog() {
		const list = document.getElementById('logList');
		if (!list) {return;}
		list.innerHTML = '';
		const visible = state.logs.filter((l) => state.logFilter === 'all' || l.dir === state.logFilter);
		if (visible.length === 0) {
			list.appendChild(el('div', 'empty-tip', '暂无日志'));
			return;
		}
		for (const l of visible) {
			const row = el('div', `log-entry ${l.dir}`);
			row.appendChild(el('span', 'time', l.time));
			row.appendChild(el('span', 'dir', l.dir.toUpperCase()));
			const payload = el('span', 'payload');
			payload.textContent = state.logMode === 'hex' ? l.hex : bytesToAscii(hexToBytes(l.hex));
			row.appendChild(payload);
			list.appendChild(row);
		}
		if (state.autoScroll) {list.scrollTop = list.scrollHeight;}
	}

	// ---------------- 模板编辑器 ----------------
	function renderEditor() {
		const editing = state.editing;
		const tpl = editing.template;

		const mask = el('div', 'modal-mask');
		const modal = el('div', 'modal');

		const header = el('div', 'modal-header', editing.isNew ? '新建命令模板' : '编辑命令模板');
		modal.appendChild(header);

		const body = el('div', 'modal-body');

		// 基本信息
		const rowName = el('div', 'form-row');
		rowName.appendChild(el('label', '', '名称 *'));
		const inpName = el('input');
		inpName.type = 'text';
		inpName.value = tpl.name;
		rowName.appendChild(inpName);
		body.appendChild(rowName);

		const rowDesc = el('div', 'form-row');
		rowDesc.appendChild(el('label', '', '描述'));
		const inpDesc = el('input');
		inpDesc.type = 'text';
		inpDesc.value = tpl.description || '';
		rowDesc.appendChild(inpDesc);
		body.appendChild(rowDesc);

		// 包头 / 尾部
		const grid = el('div', 'form-grid');
		const rowHeader = el('div', 'form-row');
		rowHeader.appendChild(el('label', '', '包头 (HEX)'));
		const inpHeader = el('input');
		inpHeader.type = 'text';
		inpHeader.value = tpl.header;
		inpHeader.placeholder = '如 AA 55';
		rowHeader.appendChild(inpHeader);
		grid.appendChild(rowHeader);

		const rowTail = el('div', 'form-row');
		rowTail.appendChild(el('label', '', '尾部 (HEX)'));
		const inpTail = el('input');
		inpTail.type = 'text';
		inpTail.value = tpl.tail;
		inpTail.placeholder = '如 0D 0A，可留空';
		rowTail.appendChild(inpTail);
		grid.appendChild(rowTail);
		body.appendChild(grid);

		// 载荷模板
		const rowPayload = el('div', 'form-row');
		rowPayload.appendChild(el('label', '', '载荷模板（HEX + 占位符）'));
		const inpPayload = el('textarea');
		inpPayload.value = tpl.payload;
		inpPayload.placeholder = '如 01 02 {addr:uint16} {data:hex} {len:2}';
		rowPayload.appendChild(inpPayload);
		body.appendChild(rowPayload);
		const helper = el('div', 'helper-text',
			'支持：<code>{参数名}</code> 引用下方参数；<code>{len:N}</code> / <code>{lenle:N}</code> 自动填充长度（N=1/2/4 字节，值 = 其后载荷字节数）；其余为十六进制字面量。');
		body.appendChild(helper);

		// 参数列表
		const paramsLabel = el('div', 'form-row');
		paramsLabel.appendChild(el('label', '', '参数列表（中间内容自定义填充）'));
		body.appendChild(paramsLabel);

		const table = el('table', 'param-table');
		const thead = el('thead');
		const headRow = el('tr');
		headRow.appendChild(el('th', '', '参数名'));
		headRow.appendChild(el('th', '', '显示名'));
		headRow.appendChild(el('th', '', '类型'));
		headRow.appendChild(el('th', '', '说明'));
		headRow.appendChild(el('th', '', ''));
		thead.appendChild(headRow);
		table.appendChild(thead);

		const tbody = el('tbody');
		function refreshParamRows() {
			tbody.innerHTML = '';
			tpl.params.forEach((p, idx) => {
				const tr = el('tr');
				const tdName = el('td');
				const inp = el('input');
				inp.type = 'text';
				inp.value = p.name;
				inp.placeholder = '如 addr';
				inp.oninput = () => { p.name = inp.value.trim(); };
				tdName.appendChild(inp);
				tr.appendChild(tdName);

				const tdLabel = el('td');
				const inpL = el('input');
				inpL.type = 'text';
				inpL.value = p.label || '';
				inpL.oninput = () => { p.label = inpL.value.trim(); };
				tdLabel.appendChild(inpL);
				tr.appendChild(tdLabel);

				const tdType = el('td');
				const sel = el('select');
				for (const [v, label] of Object.entries(state.paramTypeLabels)) {
					const opt = el('option', '', label);
					opt.value = v;
					sel.appendChild(opt);
				}
				sel.value = p.type;
				sel.onchange = () => { p.type = sel.value; };
				tdType.appendChild(sel);
				tr.appendChild(tdType);

				const tdDesc = el('td');
				const inpD = el('input');
				inpD.type = 'text';
				inpD.value = p.description || '';
				inpD.oninput = () => { p.description = inpD.value; };
				tdDesc.appendChild(inpD);
				tr.appendChild(tdDesc);

				const tdDel = el('td');
				const delBtn = el('span', 'del-btn', '✕');
				delBtn.onclick = () => {
					tpl.params.splice(idx, 1);
					refreshParamRows();
				};
				tdDel.appendChild(delBtn);
				tr.appendChild(tdDel);

				tbody.appendChild(tr);
			});
		}
		refreshParamRows();
		table.appendChild(tbody);
		body.appendChild(table);

		const btnAddParam = el('button', 'secondary', '+ 添加参数');
		btnAddParam.onclick = () => {
			tpl.params.push({ name: `param${tpl.params.length + 1}`, label: '', type: 'uint8', description: '' });
			refreshParamRows();
		};
		body.appendChild(btnAddParam);

		// 校验和配置
		const checksumLabel = el('div', 'form-row');
		checksumLabel.appendChild(el('label', '', '校验和 (Checksum)'));
		body.appendChild(checksumLabel);

		const csGrid = el('div', 'form-grid');
		const csAlgo = el('div', 'form-row');
		csAlgo.appendChild(el('label', '', '算法'));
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
		csStart.appendChild(el('label', '', '计算起始偏移（相对命令首字节）'));
		const inpStart = el('input');
		inpStart.type = 'number';
		inpStart.value = String(tpl.checksum.startOffset);
		inpStart.oninput = () => { tpl.checksum.startOffset = Number(inpStart.value) || 0; };
		csStart.appendChild(inpStart);
		csGrid.appendChild(csStart);

		const csEnd = el('div', 'form-row');
		csEnd.appendChild(el('label', '', '计算结束偏移（-1 表示到末尾）'));
		const inpEnd = el('input');
		inpEnd.type = 'number';
		inpEnd.value = String(tpl.checksum.endOffset);
		inpEnd.oninput = () => { tpl.checksum.endOffset = Number(inpEnd.value) || -1; };
		csEnd.appendChild(inpEnd);
		csGrid.appendChild(csEnd);

		const csOrder = el('div', 'form-row');
		csOrder.appendChild(el('label', '', '字节序（多字节校验结果）'));
		const selOrder = el('select');
		for (const [v, label] of [['big', '大端 (高字节在前)'], ['little', '小端 (低字节在前)']]) {
			const opt = el('option', '', label);
			opt.value = v;
			selOrder.appendChild(opt);
		}
		selOrder.value = tpl.checksum.byteOrder;
		selOrder.onchange = () => { tpl.checksum.byteOrder = selOrder.value; };
		csOrder.appendChild(selOrder);
		csGrid.appendChild(csOrder);
		body.appendChild(csGrid);

		// 底部按钮
		const footer = el('div', 'modal-footer');
		const btnCancel = el('button', 'secondary', '取消');
		btnCancel.onclick = closeEditor;
		const btnSave = el('button', '', '保存');
		btnSave.onclick = () => {
			tpl.name = inpName.value.trim() || tpl.name;
			tpl.description = inpDesc.value.trim();
			tpl.header = inpHeader.value.trim();
			tpl.tail = inpTail.value.trim();
			tpl.payload = inpPayload.value.trim();
			post({ type: 'saveTemplate', template: tpl });
		};
		footer.appendChild(btnCancel);
		footer.appendChild(btnSave);
		modal.appendChild(footer);

		mask.appendChild(modal);
		app.appendChild(mask);

		mask.addEventListener('click', (e) => { if (e.target === mask) {closeEditor();} });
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

	function paramTypeHint(type) {
		const hints = {
			hex: 'HEX，如 01 0A',
			uint8: '0~255',
			uint16: '0~65535',
			uint16le: '0~65535',
			uint32: '0~4294967295',
			uint32le: '0~4294967295',
			int8: '-128~127',
			int16: '-32768~32767',
			int16le: '-32768~32767',
			ascii: '文本，UTF-8',
		};
		return hints[type] || '';
	}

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
			case 'paramTypeLabels':
				state.paramTypeLabels = msg.labels;
				render();
				break;
			case 'templates':
				state.templates = msg.templates;
				if (!state.templates.some((t) => t.id === state.selectedTemplateId)) {
					state.selectedTemplateId = state.templates[0]?.id || '';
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
			case 'status':
				state.connected = msg.connected;
				if (msg.path) {state.connectedPath = msg.path;}
				render();
				break;
			case 'log':
				state.logs.push({ time: fmtTime(new Date(msg.time)), dir: msg.direction, hex: msg.data });
				if (state.logs.length > 5000) {state.logs.splice(0, state.logs.length - 5000);}
				renderLog();
				break;
			case 'logCleared':
				state.logs = [];
				renderLog();
				break;
			case 'previewResult': {
				const box = document.getElementById('previewBox');
				if (box) {
					box.textContent = msg.error ? `错误：${msg.error}` : `共 ${msg.bytes} 字节: ${msg.hex}`;
					box.classList.toggle('error', !!msg.error);
				}
				break;
			}
			case 'editTemplate':
				state.editing = { template: msg.template, isNew: msg.isNew };
				render();
				break;
			case 'templateSaved': {
				state.editing = null;
				state.selectedTemplateId = msg.template.id;
				state.paramValues = {};
				const idx = state.templates.findIndex((t) => t.id === msg.template.id);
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
