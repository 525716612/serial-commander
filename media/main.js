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
		rawSendMode: 'hex', // 原始发送编码：hex | text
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
		lastRenderedLog: null, // 最近一次渲染/追加的日志（供合并视觉行判断）
		logFilter: 'rx', // all | tx | rx
		autoScroll: true,
		autoScrollTouched: false, // 用户是否手动操作过自动滚动复选框
		editing: null, // { template, isNew }
		garbageDetect: { enabled: false, threshold: 60 },
		logOptions: { showTimestamp: true, showDir: true, txMode: 'ascii', rxMode: 'ascii', txColor: '#4fc1ff', rxColor: '#6ee7c8', fontSize: 13 }, // txMode/rxMode: hex | ascii（TX/RX 各自独立）
		highlightRules: [], // 日志高亮规则：匹配日志内容用指定颜色高亮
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
	// 字节转可读 ASCII：可打印字符原样保留；\r / \n 归一化为换行（日志区 pre-wrap 渲染换行）；
	// 其余不可打印字节显示为 '.'
	const bytesToAscii = (bytes) => {
		let s = '';
		for (let i = 0; i < bytes.length; i++) {
			const b = bytes[i];
			if (b === 0x0a || b === 0x0d) {
				s += '\n';
				// \r\n 连续出现只算一次换行，避免产生空行
				if (b === 0x0d && bytes[i + 1] === 0x0a) {i++;}
			} else {
				s += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
			}
		}
		return s;
	};
	const fmtTime = (d) => {
		const p = (n, w = 2) => String(n).padStart(w, '0');
		return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
	};
	const post = (msg) => vscode.postMessage(msg);

	// 临时提示（toast）：短暂显示后自动消失，type 控制配色（info/ok/warn/error）。
	// 级别越高停留越久，但都会自动消失——扩展侧已废弃「一直挂着」的右下角弹窗，统一走这里
	let toastEl = null;
	let toastTimer = null;
	const TOAST_MS = { info: 2000, ok: 2000, warn: 4000, error: 6000 };
	function showTip(text, type = 'info') {
		if (!toastEl) {
			toastEl = el('div', 'toast');
			document.body.appendChild(toastEl);
		}
		toastEl.textContent = text;
		toastEl.className = 'toast ' + type;
		toastEl.style.display = 'block';
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => {toastEl.style.display = 'none';}, TOAST_MS[type] || 2000);
	}

	// ---------------- 自定义下拉组件（替代原生 select，展开/收起带淡入+滑动动画） ----------------
	// 原生 select 的选项列表由系统渲染，无法用 CSS/JS 控制展开动画，故自绘实现。
	let openCustomSelect = null; // 当前展开的下拉（保证同时只开一个）

	class CustomSelect {
		constructor({ id = '', className = '', options = [], value = '', onChange = null } = {}) {
			this.id = id;
			this.onchange = onChange;
			this._options = [];
			this._value = '';
			this._open = false;
			this._highlight = -1;

			this.el = el('div', 'cs-select' + (className ? ' ' + className : ''));
			this.el.id = id;

			this.trigger = el('button', 'cs-trigger');
			this.trigger.type = 'button';
			this.labelEl = el('span', 'cs-label', '');
			this.arrow = el('span', 'cs-arrow', '▾');
			this.trigger.appendChild(this.labelEl);
			this.trigger.appendChild(this.arrow);
			this.list = el('div', 'cs-list');
			this.list.setAttribute('role', 'listbox');
			this.el.appendChild(this.trigger);
			this.el.appendChild(this.list);

			this.trigger.addEventListener('click', (e) => {
				e.stopPropagation();
				if (this._open) {this.close();} else {this.open();}
			});
			// 保持焦点在 trigger 上，避免 mousedown 触发 blur 导致 focusout 提前收起
			this.list.addEventListener('mousedown', (e) => e.preventDefault());
			this.list.addEventListener('click', (e) => {
				const item = e.target.closest('.cs-item');
				if (!item) {return;}
				this.setValue(item.dataset.value, true);
				this.close();
			});
			this.trigger.addEventListener('keydown', (e) => {
				if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
					e.preventDefault();
					if (!this._open) {this.open();}
					this.move(e.key === 'ArrowDown' ? 1 : -1);
				} else if (e.key === 'Enter' || e.key === ' ') {
					if (this._open) {e.preventDefault(); this.choose();}
				} else if (e.key === 'Escape') {
					// 下拉展开时 Esc 只收起下拉（阻止冒泡，避免误关弹窗/搜索栏）
					if (this._open) {e.stopPropagation(); this.close();}
				}
			});
			// 焦点移出组件整体时收起
			this.el.addEventListener('focusout', (e) => {
				if (!this.el.contains(e.relatedTarget)) {this.close();}
			});

			this.setOptions(options);
			if (value) {this.value = value;}
		}

		get options() { return this._options; }
		get value() { return this._value; }
		set value(v) {
			this._value = String(v);
			const opt = this._options.find((o) => o.value === this._value);
			this.labelEl.textContent = opt ? opt.label : this._value;
			this.labelEl.title = opt ? opt.label : '';
			this._highlight = this._options.findIndex((o) => o.value === this._value);
			this.list.querySelectorAll('.cs-item').forEach((it) => {
				it.classList.toggle('active', it.dataset.value === this._value);
			});
		}

		// 整体替换选项：options: [{value,label}, ...]
		setOptions(options) {
			this._options = (options || []).map((o) => ({ value: String(o.value), label: String(o.label) }));
			this.list.innerHTML = '';
			for (const o of this._options) {
				const item = el('div', 'cs-item', o.label);
				item.dataset.value = o.value;
				item.setAttribute('role', 'option');
				this.list.appendChild(item);
			}
			if (!this._options.some((o) => o.value === this._value)) {
				this._value = this._options[0]?.value ?? '';
			}
			this.value = this._value;
		}

		// 编程式选中并可选触发 onchange
		setValue(v, fireChange = false) {
			this.value = v;
			if (fireChange && this.onchange) {this.onchange(v);}
		}

		open() {
			if (openCustomSelect && openCustomSelect !== this) {openCustomSelect.close();}
			this._open = true;
			openCustomSelect = this;
			// 先定位（此时列表仍为隐藏态，测量不受动画影响），再加 .open 触发过渡动画
			this.positionList();
			this.el.classList.add('open');
			this.trigger.setAttribute('aria-expanded', 'true');
			this.updateHighlight();
			// 选项文本溢出（省略号截断）时标记 data-tip，鼠标悬浮显示完整内容
			this.checkOverflow();
		}

		close() {
			if (!this._open) {return;}
			this._open = false;
			if (openCustomSelect === this) {openCustomSelect = null;}
			this.el.classList.remove('open');
			this.trigger.setAttribute('aria-expanded', 'false');
		}

		// fixed 定位到视口内：跟随 trigger 位置，右侧/底部空间不足时贴边或向上展开
		positionList() {
			const list = this.list;
			const prev = { visibility: list.style.visibility, opacity: list.style.opacity, transform: list.style.transform };
			// 临时强制可见以测量实际尺寸（visibility 隐藏，不产生过渡）
			list.style.visibility = 'hidden';
			list.style.opacity = '1';
			list.style.transform = 'none';
			const tr = this.trigger.getBoundingClientRect();
			const lr = list.getBoundingClientRect();
			const listW = Math.max(tr.width, Math.min(lr.width, 340));
			list.style.width = listW + 'px';
			const listH = lr.height;
			// 恢复默认（隐藏）状态，随后由 .open 类触发过渡动画
			list.style.visibility = prev.visibility;
			list.style.opacity = prev.opacity;
			list.style.transform = prev.transform;
			const pad = 8;
			let left = tr.left;
			if (left + listW > window.innerWidth - pad) {left = Math.max(pad, window.innerWidth - listW - pad);}
			let top = tr.bottom + 4;
			let up = false;
			if (top + listH > window.innerHeight - pad) {
				top = Math.max(pad, tr.top - listH - 4);
				up = true;
			}
			list.style.left = left + 'px';
			list.style.top = top + 'px';
			list.classList.toggle('up', up);
		}

		move(dir) {
			if (this._options.length === 0) {return;}
			this._highlight = (this._highlight + dir + this._options.length) % this._options.length;
			this.updateHighlight();
		}

		updateHighlight() {
			const items = this.list.querySelectorAll('.cs-item');
			items.forEach((it, i) => it.classList.toggle('highlight', i === this._highlight));
			const active = items[this._highlight];
			if (active && this._open) {
				// 只滚动列表内部（不用 scrollIntoView：它会滚动祖先容器，
				// 触发 document 捕获期 scroll 监听导致下拉被误关）
				const lr = this.list.getBoundingClientRect();
				const ir = active.getBoundingClientRect();
				if (ir.top < lr.top) {this.list.scrollTop -= lr.top - ir.top;}
				else if (ir.bottom > lr.bottom) {this.list.scrollTop += ir.bottom - lr.bottom;}
			}
		}

		choose() {
			const opt = this._options[this._highlight];
			if (opt) {this.setValue(opt.value, true);}
			this.close();
		}

		// 检测选项文本是否被省略号截断：截断的加 data-tip（完整内容），由全局悬停提示显示
		checkOverflow() {
			this.list.querySelectorAll('.cs-item').forEach((it) => {
				if (it.scrollWidth > it.clientWidth + 1) {
					it.dataset.tip = it.textContent;
				} else {
					delete it.dataset.tip;
				}
			});
		}
	}

	// 便捷工厂：options 支持 [{value,label}] 或 [[v,label]] 两种写法
	function makeSelect(id, className, options, value, onChange) {
		const opts = (options || []).map((o) =>
			Array.isArray(o) ? { value: String(o[0]), label: String(o[1]) } : { value: String(o.value), label: String(o.label) });
		const sel = new CustomSelect({ id, className, options: opts, value, onChange });
		if (id) {selectRegistry[id] = sel;}
		return sel;
	}

	// id -> CustomSelect 实例注册表：getElementById 只能拿到根 div（DOM 元素），
	// 组件方法/属性（setOptions/value）必须通过实例访问
	const selectRegistry = {};
	function getSelect(id) {
		const inst = selectRegistry[id];
		if (inst && inst.el && inst.el.isConnected) {return inst;}
		return null;
	}

	// 点击组件外部任意处：收起当前展开的下拉 / 颜色面板
	document.addEventListener('click', (e) => {
		if (openCustomSelect && !openCustomSelect.el.contains(e.target)) {openCustomSelect.close();}
		if (openColorPicker && !openColorPicker.el.contains(e.target)) {openColorPicker.close();}
	});
	// 窗口尺寸变化时重算展开位置
	window.addEventListener('resize', () => {
		if (openCustomSelect) {openCustomSelect.positionList();}
		if (openColorPicker) {openColorPicker.positionPanel();}
	});
	// 滚动收起：仅当滚动会影响下拉/颜色面板的视口位置时才收起——
	// 即根滚动(document)或滚动容器是组件根节点的祖先(触发器随页移动)或组件内部滚动；
	// 无关容器（如日志区自动滚动跟随）不移动触发器，忽略以免日志持续刷新时下拉刚展开就被误关
	document.addEventListener('scroll', (e) => {
		const target = e.target;
		const affects = (root) =>
			!(target instanceof Element) || target.contains(root) || root.contains(target);
		if (openCustomSelect && !openCustomSelect.list.contains(target) && affects(openCustomSelect.el)) {openCustomSelect.close();}
		if (openColorPicker && !openColorPicker.panel.contains(target) && affects(openColorPicker.el)) {openColorPicker.close();}
	}, true);

	// ---------------- 自定义颜色选择器（替代原生 input[type=color]） ----------------
	// 原生颜色弹层是系统级 UI，在 webview 内无法点击外部关闭也没有关闭按钮，故自绘：
	// 触发按钮 + 弹出面板（预设色板 + hex 输入），点击外部自动收起。
	let openColorPicker = null; // 当前展开的颜色面板（保证同时只开一个）
	const colorRegistry = {};

	// ---------------- 颜色工具（Hex <-> HSV） ----------------
	function hexToRgb(hex) {
		const n = parseInt(hex.slice(1), 16);
		return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
	}
	// 判断颜色明暗：色板浅色块 hover 需用深色描边，深色块用浅色描边（对比色边框，任意主题下可见）
	function isLightColor(hex) {
		const [r, g, b] = hexToRgb(hex);
		return (0.299 * r + 0.587 * g + 0.114 * b) > 140;
	}
	function rgbToHex(r, g, b) {
		const c = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
		return '#' + c(r) + c(g) + c(b);
	}
	function rgbToHsv(r, g, b) {
		r /= 255; g /= 255; b /= 255;
		const max = Math.max(r, g, b), min = Math.min(r, g, b);
		const d = max - min;
		let h = 0;
		if (d !== 0) {
			if (max === r) {h = ((g - b) / d) % 6;}
			else if (max === g) {h = (b - r) / d + 2;}
			else {h = (r - g) / d + 4;}
			h *= 60;
			if (h < 0) {h += 360;}
		}
		const s = max === 0 ? 0 : d / max;
		return [h, s, max];
	}
	function hsvToRgb(h, s, v) {
		const c = v * s;
		const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
		const m = v - c;
		let rgb;
		if (h < 60) {rgb = [c, x, 0];}
		else if (h < 120) {rgb = [x, c, 0];}
		else if (h < 180) {rgb = [0, c, x];}
		else if (h < 240) {rgb = [0, x, c];}
		else if (h < 300) {rgb = [x, 0, c];}
		else {rgb = [c, 0, x];}
		return [(rgb[0] + m) * 255, (rgb[1] + m) * 255, (rgb[2] + m) * 255];
	}

	class ColorPicker {
		constructor({ id = '', value = '#4fc1ff', onChange = null } = {}) {
			this.id = id;
			this.onchange = onChange;
			this._value = value;
			this._open = false;

			this.el = el('div', 'cp-select');
			if (id) {this.el.id = id;}

			this.trigger = el('button', 'cp-trigger');
			this.trigger.type = 'button';
			this.swatch = el('span', 'cp-swatch');
			this.hex = el('span', 'cp-hex', value);
			this.trigger.appendChild(this.swatch);
			this.trigger.appendChild(this.hex);

			this.panel = el('div', 'cp-panel');

			// HSV 取色区：SV 平面（饱和度/亮度）+ 色相条，canvas 绘制、可拖动自由取色
			this._h = 0; this._s = 1; this._v = 1;
			this.svCanvas = el('canvas', 'cp-sv');
			this.svCanvas.width = 168; this.svCanvas.height = 112;
			this.hueCanvas = el('canvas', 'cp-hue');
			this.hueCanvas.width = 168; this.hueCanvas.height = 12;
			this.panel.appendChild(this.svCanvas);
			this.panel.appendChild(this.hueCanvas);

			// 预设色板：与浏览器原生 <input type="color"> 默认色板一致（Chromium/WebKit 统一 17 色）
			const PALETTE = ['#000000', '#404040', '#808080', '#c0c0c0', '#ffffff',
				'#800000', '#ff0000', '#800080', '#ff00ff', '#808000',
				'#ffff00', '#008000', '#00ff00', '#008080', '#00ffff',
				'#000080', '#0000ff'];
			const grid = el('div', 'cp-palette');
			for (const c of PALETTE) {
				const cell = el('span', 'cp-cell');
				cell.style.background = c;
				cell.dataset.color = c;
				cell.title = c;
				if (isLightColor(c)) {cell.classList.add('light');}
				cell.onclick = () => {
					this.setValue(c, true);
					this.close();
				};
				grid.appendChild(cell);
			}
			this.panel.appendChild(grid);

			// 自定义 hex 输入 + 应用
			const row = el('div', 'cp-custom');
			this.input = el('input');
			this.input.type = 'text';
			this.input.value = value;
			this.input.placeholder = '#RRGGBB';
			this.input.spellcheck = false;
			const btnApply = el('button', 'secondary', '✓');
			btnApply.title = t('应用', 'Apply');
			btnApply.onclick = () => this.applyInput();
			this.input.addEventListener('keydown', (e) => {
				if (e.key === 'Enter') {this.applyInput();}
				e.stopPropagation();
			});
			row.appendChild(this.input);
			row.appendChild(btnApply);
			this.panel.appendChild(row);

			this.el.appendChild(this.trigger);
			this.el.appendChild(this.panel);

			// 事件
			this.trigger.addEventListener('click', (e) => {
				e.stopPropagation();
				if (this._open) {this.close();} else {this.open();}
			});
			this.panel.addEventListener('mousedown', (e) => {
				// 点击面板非输入区域时不抢输入框焦点；输入框本身可正常聚焦编辑
				if (e.target !== this.input && !this.input.contains(e.target)) {e.preventDefault();}
			});
			// SV 平面拖动：调整饱和度/亮度（实时更新显示，松手触发 onChange）
			this.bindDrag(this.svCanvas, (e) => {
				const rect = this.svCanvas.getBoundingClientRect();
				let x = (e.clientX - rect.left) * (this.svCanvas.width / rect.width);
				let y = (e.clientY - rect.top) * (this.svCanvas.height / rect.height);
				x = Math.max(0, Math.min(this.svCanvas.width, x));
				y = Math.max(0, Math.min(this.svCanvas.height, y));
				this._s = x / this.svCanvas.width;
				this._v = 1 - y / this.svCanvas.height;
				this.updateFromHsv();
			});
			// 色相条拖动：调整色相
			this.bindDrag(this.hueCanvas, (e) => {
				const rect = this.hueCanvas.getBoundingClientRect();
				let x = (e.clientX - rect.left) * (this.hueCanvas.width / rect.width);
				x = Math.max(0, Math.min(this.hueCanvas.width, x));
				this._h = (x / this.hueCanvas.width) * 360;
				this.updateFromHsv();
			});
			this.el.addEventListener('focusout', (e) => {
				if (!this.el.contains(e.relatedTarget)) {this.close();}
			});
			this.input.addEventListener('click', (e) => e.stopPropagation());
			// 手动编辑输入框标记 dirty：打勾应用时以输入框值为准，否则用面板内实时调色结果
			this.input.addEventListener('input', () => {this._inputDirty = true;});
			this._inputDirty = false;

			this.setValue(value);
			if (id) {colorRegistry[id] = this;}
		}

		get value() {return this._value;}
		set value(v) {
			this._value = v;
			this.swatch.style.background = v;
			this.hex.textContent = v.toUpperCase();
			if (this.input && document.activeElement !== this.input) {this.input.value = v;}
			// 同步 HSV 状态并重绘取色区，保证打开面板时点位定位在当前颜色处（与原生调色盘一致）
			const [r, g, b] = hexToRgb(v);
			const [h, s, vv] = rgbToHsv(r, g, b);
			this._h = h; this._s = s; this._v = vv;
			if (this.svCanvas) {this.drawSv();}
			if (this.hueCanvas) {this.drawHue();}
		}

		setValue(v, fireChange = false) {
			this.value = v;
			if (fireChange && this.onchange) {this.onchange(v);}
		}

		// 拖动中用当前 HSV 合成颜色并更新显示（不触发 onChange，松手时统一触发）
		updateFromHsv() {
			const [r, g, b] = hsvToRgb(this._h, this._s, this._v);
			this.value = rgbToHex(r, g, b);
			this.drawSv();
		}

		// 拖动结束：触发一次 onChange
		fireChange() {
			if (this.onchange) {this.onchange(this._value);}
		}

		bindDrag(canvas, handler) {
			canvas.addEventListener('pointerdown', (e) => {
				e.preventDefault();
				canvas.setPointerCapture(e.pointerId);
				canvas.classList.add('grabbing');
				handler(e);
				const move = (ev) => {handler(ev);};
				const up = () => {
					canvas.classList.remove('grabbing');
					canvas.removeEventListener('pointermove', move);
					canvas.removeEventListener('pointerup', up);
					this.fireChange();
				};
				canvas.addEventListener('pointermove', move);
				canvas.addEventListener('pointerup', up);
			});
		}

		// 绘制 SV 平面（白→当前色相、底黑）与当前选择点
		drawSv() {
			const ctx = this.svCanvas.getContext('2d');
			const w = this.svCanvas.width, h = this.svCanvas.height;
			const [hr, hg, hb] = hsvToRgb(this._h, 1, 1);
			const g = ctx.createLinearGradient(0, 0, w, 0);
			g.addColorStop(0, '#fff');
			g.addColorStop(1, `rgb(${Math.round(hr)},${Math.round(hg)},${Math.round(hb)})`);
			ctx.fillStyle = g;
			ctx.fillRect(0, 0, w, h);
			const g2 = ctx.createLinearGradient(0, 0, 0, h);
			g2.addColorStop(0, 'rgba(0,0,0,0)');
			g2.addColorStop(1, '#000');
			ctx.fillStyle = g2;
			ctx.fillRect(0, 0, w, h);
			// 当前选择点标记（半透明填充 + 白圈 + 黑细描边 + 中心点，任何背景色下都清晰可见）
			const px = this._s * w, py = (1 - this._v) * h;
			ctx.beginPath();
			ctx.arc(px, py, 7, 0, Math.PI * 2);
			ctx.fillStyle = 'rgba(255,255,255,0.35)';
			ctx.fill();
			ctx.strokeStyle = '#fff';
			ctx.lineWidth = 2;
			ctx.stroke();
			ctx.beginPath();
			ctx.arc(px, py, 7, 0, Math.PI * 2);
			ctx.strokeStyle = 'rgba(0,0,0,0.6)';
			ctx.lineWidth = 1;
			ctx.stroke();
			ctx.beginPath();
			ctx.arc(px, py, 1.8, 0, Math.PI * 2);
			ctx.fillStyle = '#fff';
			ctx.fill();
		}

		// 绘制色相条（红→黄→绿→青→蓝→品红→红）与当前色相指示
		drawHue() {
			const ctx = this.hueCanvas.getContext('2d');
			const w = this.hueCanvas.width;
			const g = ctx.createLinearGradient(0, 0, w, 0);
			for (let i = 0; i <= 6; i++) {
				const [r, gg, b] = hsvToRgb(i * 60, 1, 1);
				g.addColorStop(i / 6, `rgb(${Math.round(r)},${Math.round(gg)},${Math.round(b)})`);
			}
			ctx.fillStyle = g;
			ctx.fillRect(0, 0, w, this.hueCanvas.height);
			const x = (this._h / 360) * w;
			ctx.beginPath();
			ctx.moveTo(x - 3.5, 0); ctx.lineTo(x + 3.5, 0); ctx.lineTo(x, this.hueCanvas.height);
			ctx.closePath();
			ctx.fillStyle = '#fff';
			ctx.fill();
		}

		open() {
			if (openColorPicker && openColorPicker !== this) {openColorPicker.close();}
			this._open = true;
			openColorPicker = this;
			this.positionPanel();
			this.el.classList.add('open');
			this.drawSv();
			this.drawHue();
			this._inputDirty = false; // 每次打开重新判定输入框是否被手动编辑
			this.input.value = this._value;
			this.input.focus();
			this.input.select();
		}

		close() {
			if (!this._open) {return;}
			this._open = false;
			if (openColorPicker === this) {openColorPicker = null;}
			this.el.classList.remove('open');
		}

		// 面板 fixed 定位：优先展开在下方，空间不足转到上方，并做边界防溢出
		positionPanel() {
			const panel = this.panel;
			panel.style.visibility = 'hidden';
			panel.style.opacity = '1';
			panel.style.transform = 'none';
			const tr = this.trigger.getBoundingClientRect();
			const pr = panel.getBoundingClientRect();
			panel.style.visibility = '';
			panel.style.opacity = '';
			panel.style.transform = '';
			const pad = 8;
			let left = tr.left;
			if (left + pr.width > window.innerWidth - pad) {left = Math.max(pad, window.innerWidth - pr.width - pad);}
			let top = tr.bottom + 4;
			const up = top + pr.height > window.innerHeight - pad;
			if (up) {top = Math.max(pad, tr.top - pr.height - 4);}
			panel.style.left = left + 'px';
			panel.style.top = top + 'px';
			panel.classList.toggle('up', up);
		}

		applyInput() {
			let v = this.input.value.trim();
			if (v && !v.startsWith('#')) {v = '#' + v;}
			if (this._inputDirty && !/^#[0-9a-fA-F]{6}$/.test(v)) {
				this.input.select(); // 手动输入了无效 hex
				return;
			}
			// 未手动改过输入框时，应用面板内实时调色结果（拖 SVG/色相得出的 _value），避免打回旧值
			const target = this._inputDirty ? v : this._value;
			this.setValue(target.toLowerCase(), true);
			this.close();
		}
	}

	// id -> ColorPicker 实例注册表（用于同步显示值）
	function getColorPicker(id) {
		const inst = colorRegistry[id];
		if (inst && inst.el && inst.el.isConnected) {return inst;}
		return null;
	}

	// ---------------- 自定义悬停提示（替代原生 title，样式可控） ----------------
	const tipEl = el('div', 'custom-tooltip');
	document.body.appendChild(tipEl);
	let tipTimer = null;
	let tipTarget = null;
	let hideTimer = null;

	// 固定位置：相对触发元素下方居中显示（下方空间不足时转到上方），不跟随鼠标，
	// 避免内容在鼠标附近被遮挡/显示不全
	function placeTip() {
		const r = tipEl.getBoundingClientRect();
		const t = tipTarget.getBoundingClientRect();
		const pad = 8;
		let x = t.left + t.width / 2 - r.width / 2;
		x = Math.max(pad, Math.min(x, window.innerWidth - r.width - pad));
		let y = t.bottom + 8;
		if (y + r.height > window.innerHeight - pad) {y = t.top - r.height - 8;}
		if (y < pad) {y = Math.max(pad, window.innerHeight - r.height - pad);}
		tipEl.style.left = `${x}px`;
		tipEl.style.top = `${y}px`;
	}
	function hideTip() {
		clearTimeout(tipTimer);
		clearTimeout(hideTimer);
		tipTarget = null;
		tipEl.style.display = 'none';
	}
	// 移出触发元素后立即隐藏（不等待，避免悬浮窗残留）
	function scheduleHide() {
		clearTimeout(tipTimer);
		clearTimeout(hideTimer);
		hideTip();
	}
	document.addEventListener('mouseover', (e) => {
		const target = e.target.closest ? e.target.closest('[data-tip]') : null;
		if (!target) {return;}
		// 在悬浮窗本身（pointer-events:none 不拦截事件）下方重新进入触发元素：取消延迟隐藏
		clearTimeout(hideTimer);
		tipTarget = target;
		clearTimeout(tipTimer);
		tipTimer = setTimeout(() => {
			if (tipTarget !== target) {return;}
			tipEl.textContent = target.dataset.tip;
			tipEl.style.display = 'block';
			placeTip();
		}, 0);
	});
	document.addEventListener('mouseout', (e) => {
		const rel = e.relatedTarget;
		if (rel && rel.closest && rel.closest('[data-tip]')) {return;}
		if (tipEl.style.display === 'block') {
			scheduleHide();
		} else {
			hideTip();
		}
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

	// 首次数据到达后再全量渲染一次；此后各消息只做局部更新，绝不重建界面（避免日志区被重建/清空/闪烁）
	let fullRendered = false;
	function ensureRendered() {
		if (fullRendered) {return;}
		try {
			render();
			fullRendered = true;
		} catch (e) {
			// 渲染中断时不置位标记：下一条消息自动重试重建，避免界面残缺后只能重开面板
			fullRendered = false;
			console.error('[SerialCommander] render failed:', e);
			showFatalHint(e);
		}
	}

	// 渲染失败时在界面顶部显示红字提示（自愈失败的最后防线，便于诊断）
	function showFatalHint(e) {
		const old = document.getElementById('renderErrorHint');
		if (old) {old.remove();}
		const hint = el('div', 'render-error', t('界面渲染失败，正在自动重试：', 'UI render failed, retrying: ') + (e && e.message ? e.message : String(e)));
		hint.id = 'renderErrorHint';
		app.insertBefore(hint, app.firstChild);
	}

	// 界面看门狗：定期检查关键节点是否齐全，残缺（渲染中断/意外清空）时自动整体重建。
	// 日志等数据都在 state 中，重建不丢内容；连续 2 次检查失败才动手，避免误伤
	let unhealthyTicks = 0;
	setInterval(() => {
		if (!fullRendered) {return;}
		const healthy = !!(
			app.querySelector('.content')
			&& document.getElementById('statusPath')
			&& document.getElementById('portSel')
			&& document.getElementById('connectBtn')
			&& document.getElementById('logList')
			&& document.getElementById('searchInput')
		);
		unhealthyTicks = healthy ? 0 : unhealthyTicks + 1;
		if (unhealthyTicks >= 2) {
			unhealthyTicks = 0;
			console.warn('[SerialCommander] UI health check failed, rebuilding interface');
			try {
				render();
			} catch (e) {
				console.error('[SerialCommander] watchdog rebuild failed:', e);
				showFatalHint(e);
			}
		}
	}, 4000);

	// 连接状态：只更新顶栏状态点/文字与连接按钮，不重建界面
	function updateTopStatus() {
		const pathEl = document.getElementById('statusPath');
		if (pathEl) {pathEl.textContent = t(`已连接串口：${state.connectedPath}`, `Connected: ${state.connectedPath}`);}
		const dot = document.getElementById('statusDot');
		if (dot) {dot.className = `status-dot ${state.connected ? 'connected' : ''}`;}
		const txt = document.getElementById('statusText');
		if (txt) {txt.textContent = state.connected ? t('已连接', 'Connected') : t('未连接', 'Disconnected');}
		const btn = document.getElementById('connectBtn');
		if (btn) {
			btn.textContent = state.connected ? t('断开', 'Disconnect') : t('连接', 'Connect');
			btn.className = state.connected ? 'danger' : '';
		}
	}

	// 连接参数：只同步各下拉的选中值
	function updateConfigUI() {
		const set = (id, value) => {
			const sel = getSelect(id);
			if (!sel) {return;}
			// 自定义波特率不在预设列表中时补一个选项
			if (id === 'baudSel' && !sel.options.some((o) => o.value === String(value))) {
				sel.setOptions([...sel.options, { value: String(value), label: String(value) }]);
			}
			if (sel.value !== value) {sel.value = value;}
		};
		set('portSel', state.config.port);
		set('baudSel', String(state.config.baudRate));
		set('dataBitsSel', String(state.config.dataBits));
		set('stopSel', String(state.config.stopBits));
		set('paritySel', state.config.parity);
		set('newlineSel', state.config.newline);
	}

	// 端口列表：只重建端口下拉选项（保留选中值）
	function updatePortsUI() {
		const sel = getSelect('portSel');
		if (!sel) {return;}
		sel.setOptions([
			{ value: '', label: t('（请选择串口）', '(Select a port)') },
			...state.ports.map((p) => ({ value: p.path, label: p.manufacturer ? `${p.path} — ${p.manufacturer}` : p.path })),
		]);
		sel.value = state.config.port && sel.options.some((o) => o.value === state.config.port)
			? state.config.port
			: (state.ports[0]?.path || '');
		sel.onchange = (v) => { state.config.port = v; };
	}

	// 波特率列表：只重建波特率下拉
	function updateBaudUI() {
		const sel = getSelect('baudSel');
		if (!sel) {return;}
		const opts = state.baudRates.map((r) => ({ value: String(r), label: String(r) }));
		if (!state.baudRates.includes(state.config.baudRate)) {
			opts.push({ value: String(state.config.baudRate), label: String(state.config.baudRate) });
		}
		sel.setOptions(opts);
		sel.value = String(state.config.baudRate);
		sel.onchange = (v) => { state.config.baudRate = Number(v); };
	}

	// 发送目标下拉：模板增删/保存后只重建下拉与发送行
	function updateTargetUI() {
		const sel = getSelect('targetSel');
		if (!sel) {return;}
		if (state.sendMode !== 'raw' && !state.templates.some((tpl) => tpl.id === state.sendMode)) {
			state.sendMode = 'raw';
		}
		sel.setOptions([
			{ value: 'raw', label: t('原始发送', 'Raw Send') },
			...state.templates.map((tpl) => ({ value: tpl.id, label: tpl.name + (tpl.description ? ` — ${tpl.description}` : '') })),
		]);
		sel.value = state.sendMode;
		sel.onchange = (v) => { state.sendMode = v; updateSendRow(); };
		updateSendRow();
	}

	// 发送行：切换发送目标时只更新占位提示与按钮组，不重建界面
	function updateSendRow() {
		const input = document.getElementById('sendInput');
		if (input) {input.placeholder = sendPlaceholder();}
		// HEX/文本切换仅在原始发送时显示
		const rawModeSel = getSelect('rawModeSel');
		if (rawModeSel) {rawModeSel.el.style.display = state.sendMode === 'raw' ? '' : 'none';}
		const group = document.getElementById('sendBtnGroup');
		if (!group) {return;}
		group.innerHTML = '';
		const btnSend = el('button', '', t('发送', 'Send'));
		btnSend.onclick = () => sendCommand(state.sendMode, state.sendInput, state.rawSendMode);
		const btnPin = el('button', 'secondary', t('＋固定', '＋Pin'));
		btnPin.dataset.tip = t('将当前发送模式与内容固定为快捷按钮', 'Pin current send mode & content as a quick button');
		btnPin.onclick = pinCurrent;
		group.appendChild(btnSend);
		group.appendChild(btnPin);
		if (state.sendMode !== 'raw') {
			group.appendChild(editBtn());
		}
	}

	// 乱码检测：只同步复选框与阈值
	function updateGarbageUI() {
		const check = document.getElementById('garbageCheck');
		if (check) {check.checked = state.garbageDetect.enabled;}
		const threshold = document.getElementById('garbageThreshold');
		if (threshold) {
			threshold.value = String(state.garbageDetect.threshold);
			threshold.disabled = !state.garbageDetect.enabled;
		}
	}

	// 日志选项：同步时间戳、TX/RX 标识、显示模式、颜色与字号
	function updateLogOptionsUI() {
		const ts = document.getElementById('tsCheck');
		if (ts) {ts.checked = state.logOptions.showTimestamp;}
		const dir = document.getElementById('dirCheck');
		if (dir) {dir.checked = state.logOptions.showDir;}
		const tx = getSelect('txModeSel');
		if (tx) {tx.value = state.logOptions.txMode;}
		const rx = getSelect('rxModeSel');
		if (rx) {rx.value = state.logOptions.rxMode;}
		const txC = getColorPicker('txColorPicker');
		if (txC) {txC.value = state.logOptions.txColor;}
		const rxC = getColorPicker('rxColorPicker');
		if (rxC) {rxC.value = state.logOptions.rxColor;}
		const fs = getSelect('fontSizeSel');
		if (fs) {
			if (!fs.options.some((o) => o.value === String(state.logOptions.fontSize))) {
				fs.setOptions([...fs.options, { value: String(state.logOptions.fontSize), label: `${state.logOptions.fontSize}px` }]);
			}
			fs.value = String(state.logOptions.fontSize);
		}
	}

	// 应用日志颜色与字号：CSS 变量即时生效（log-list 引用，重建也不丢失）
	function applyLogStyle() {
		document.documentElement.style.setProperty('--tx', state.logOptions.txColor);
		document.documentElement.style.setProperty('--rx', state.logOptions.rxColor);
		document.documentElement.style.setProperty('--log-font-size', `${state.logOptions.fontSize}px`);
	}

	function renderTopbar() {
		const bar = el('div', 'topbar');
		const pathEl = el('span', 'status-text status-path', t(`已连接串口：${state.connectedPath}`, `Connected: ${state.connectedPath}`));
		pathEl.id = 'statusPath';
		bar.appendChild(pathEl);

		const status = el('span', 'status-text');
		const dot = el('span', `status-dot ${state.connected ? 'connected' : ''}`);
		dot.id = 'statusDot';
		const txt = el('span', '', state.connected ? t('已连接', 'Connected') : t('未连接', 'Disconnected'));
		txt.id = 'statusText';
		status.append(dot, txt);
		bar.appendChild(status);

		const btnNew = newTemplateBtn();
		const btnDelete = deleteTemplateBtn();
		const btnImport = importBtn();
		const btnExport = el('button', 'secondary', t('导出配置', 'Export Config'));
		btnExport.onclick = () => post({ type: 'exportConfig' });
		// 操作按钮作为一个功能组整体换行，不被拆散
		const actions = el('div', 'topbar-actions');
		actions.appendChild(btnNew);
		actions.appendChild(btnDelete);
		actions.appendChild(btnImport);
		actions.appendChild(btnExport);
		bar.appendChild(actions);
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
		const portSel = makeSelect('portSel', 'port-select',
			[
				{ value: '', label: t('（请选择串口）', '(Select a port)') },
				...state.ports.map((p) => ({ value: p.path, label: p.manufacturer ? `${p.path} — ${p.manufacturer}` : p.path })),
			],
			state.config.port,
			(v) => { state.config.port = v; });
		portWrap.appendChild(portSel.el);

		const btnRefresh = el('button', 'secondary', t('刷新', 'Refresh'));
		btnRefresh.onclick = () => post({ type: 'listPorts' });
		portWrap.appendChild(btnRefresh);
		row.appendChild(portWrap);

		const baudWrap = el('div', 'field');
		baudWrap.appendChild(el('label', '', t('波特率', 'Baud Rate')));
		const baudOpts = state.baudRates.map((r) => ({ value: String(r), label: String(r) }));
		if (!state.baudRates.includes(state.config.baudRate)) {
			baudOpts.push({ value: String(state.config.baudRate), label: String(state.config.baudRate) });
		}
		const baudSel = makeSelect('baudSel', '', baudOpts, String(state.config.baudRate),
			(v) => { state.config.baudRate = Number(v); });
		baudWrap.appendChild(baudSel.el);
		row.appendChild(baudWrap);

		const dataBitsWrap = el('div', 'field');
		dataBitsWrap.appendChild(el('label', '', t('数据位', 'Data Bits')));
		const dataBitsSel = makeSelect('dataBitsSel', '',
			[8, 7, 6, 5].map((v) => ({ value: String(v), label: String(v) })),
			String(state.config.dataBits),
			(v) => { state.config.dataBits = Number(v); });
		dataBitsWrap.appendChild(dataBitsSel.el);
		row.appendChild(dataBitsWrap);

		const stopWrap = el('div', 'field');
		stopWrap.appendChild(el('label', '', t('停止位', 'Stop Bits')));
		const stopSel = makeSelect('stopSel', '',
			[1, 2].map((v) => ({ value: String(v), label: String(v) })),
			String(state.config.stopBits),
			(v) => { state.config.stopBits = Number(v); });
		stopWrap.appendChild(stopSel.el);
		row.appendChild(stopWrap);

		const parityWrap = el('div', 'field');
		parityWrap.appendChild(el('label', '', t('校验位', 'Parity')));
		const paritySel = makeSelect('paritySel', '',
			[['none', t('无', 'None')], ['even', t('偶校验', 'Even')], ['odd', t('奇校验', 'Odd')], ['mark', 'Mark'], ['space', 'Space']],
			state.config.parity,
			(v) => { state.config.parity = v; });
		parityWrap.appendChild(paritySel.el);
		row.appendChild(parityWrap);

		const newlineWrap = el('div', 'field');
		newlineWrap.appendChild(el('label', '', t('行尾', 'Line Ending')));
		const newlineSel = makeSelect('newlineSel', '',
			[['', t('无', 'None')], ['\\n', 'LF (\\n)'], ['\\r\\n', 'CRLF (\\r\\n)']],
			state.config.newline,
			(v) => { state.config.newline = v; });
		newlineWrap.appendChild(newlineSel.el);
		row.appendChild(newlineWrap);

		const btnConnect = el('button', state.connected ? 'danger' : '', state.connected ? t('断开', 'Disconnect') : t('连接', 'Connect'));
		btnConnect.id = 'connectBtn';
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
		if (state.sendMode !== 'raw' && !state.templates.some((tpl) => tpl.id === state.sendMode)) {
			state.sendMode = 'raw';
		}
		const targetSel = makeSelect('targetSel', 'send-target-select',
			[
				{ value: 'raw', label: t('原始发送', 'Raw Send') },
				...state.templates.map((tpl) => ({ value: tpl.id, label: tpl.name + (tpl.description ? ` — ${tpl.description}` : '') })),
			],
			state.sendMode,
			(v) => { state.sendMode = v; updateSendRow(); });
		sendRow.appendChild(targetSel.el);

		// 原始发送编码切换（仅原始发送时显示）：HEX 按十六进制字节解析，文本按 UTF-8 编码
		const rawModeSel = makeSelect('rawModeSel', 'raw-mode-select',
			[['hex', 'HEX'], ['text', t('文本', 'STR')]],
			state.rawSendMode,
			(v) => { state.rawSendMode = v; updateSendRow(); });
		rawModeSel.el.style.display = state.sendMode === 'raw' ? '' : 'none';
		sendRow.appendChild(rawModeSel.el);

		const sendInput = el('input', 'send-input');
		sendInput.id = 'sendInput';
		sendInput.type = 'text';
		sendInput.value = state.sendInput || '';
		sendInput.placeholder = sendPlaceholder();
		sendInput.oninput = () => { state.sendInput = sendInput.value; };
		sendInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') {sendCommand(state.sendMode, state.sendInput, state.rawSendMode);} });
		sendRow.appendChild(sendInput);

		const btnSend = el('button', '', t('发送', 'Send'));
		btnSend.onclick = () => sendCommand(state.sendMode, state.sendInput, state.rawSendMode);
		const btnPin = el('button', 'secondary', t('＋固定', '＋Pin'));
		btnPin.dataset.tip = t('将当前发送模式与内容固定为快捷按钮', 'Pin current send mode & content as a quick button');
		btnPin.onclick = pinCurrent;
		// 操作按钮作为一个功能组整体换行，不被拆散
		const btnGroup = el('div', 'btn-group');
		btnGroup.id = 'sendBtnGroup';
		btnGroup.appendChild(btnSend);
		btnGroup.appendChild(btnPin);
		if (state.sendMode !== 'raw') {
			btnGroup.appendChild(editBtn());
		}
		sendRow.appendChild(btnGroup);
		body.appendChild(sendRow);

		// 乱码检测
		const garbageRow = el('div', 'conn-row');
		const garbageCheck = el('input');
		garbageCheck.id = 'garbageCheck';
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
		thresholdInput.id = 'garbageThreshold';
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
	}

	// 固定当前发送内容为快捷按钮（模块级，供发送行局部更新复用）
	function pinCurrent() {
		const templateId = state.sendMode;
		const isRaw = !templateId || templateId === 'raw';
		const mode = isRaw ? state.rawSendMode : undefined;
		const input = state.sendInput ?? '';
		const text = isRaw && mode === 'text' ? input : input.trim();
		if (!text && !(isRaw && mode === 'text')) {return;}
		let defName;
		if (isRaw) {
			defName = (mode === 'text' ? 'TXT ' : 'RAW ') + (text.length > 18 ? text.slice(0, 18) + '…' : text);
		} else {
			const tpl = state.templates.find((t) => t.id === templateId);
			defName = (tpl ? tpl.name : t('命令包', 'Packet'));
			if (text) {defName += ' · ' + (text.length > 12 ? text.slice(0, 12) + '…' : text);}
		}
		// 弹出命名窗口，确认后固定；取消则不固定
		promptInput(t('固定快捷命令', 'Pin Quick Command'), defName, false, (name) => {
			post({ type: 'addQuickCommand', templateId, payload: text, name, ...(isRaw ? { mode } : {}) });
		});
	}

	// 发送输入框占位提示：随发送目标与原始发送编码变化
	function sendPlaceholder() {
		if (state.sendMode === 'raw') {
			return state.rawSendMode === 'text'
				? t('原始数据发送（字符串，按 UTF-8 编码，如 AT+RST）', 'Raw data send (text, UTF-8 encoded, e.g. AT+RST)')
				: t('原始数据发送（HEX，如 AA 55 01 02）', 'Raw data send (HEX, e.g. AA 55 01 02)');
		}
		return t('输入载荷 HEX（如 01 02 {len:2}），发送时自动附加包头与校验和（包尾）', 'Payload HEX (e.g. 01 02 {len:2}); header and checksum (tail) appended on send');
	}

	// 通用发送：templateId 为空或 'raw' = 原始发送（附加行尾，rawMode 指定 HEX/文本编码），否则为命令包打包发送
	function sendCommand(templateId, payloadText, rawMode) {
		const raw = payloadText ?? '';
		if (!templateId || templateId === 'raw') {
			const nl = state.config.newline.replace(/\\r/g, '\r').replace(/\\n/g, '\n');
			if (rawMode === 'text') {
				// 文本模式：内容按 UTF-8 编码发送（多字节字符由扩展侧 TextEncoder 处理）
				post({ type: 'rawSend', mode: 'text', text: raw ? raw + nl : nl });
			} else {
				const text = raw.trim();
				if (nl) {
					post({ type: 'rawSend', mode: 'hex', hex: text + ' ' + [...nl].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join(' ') });
				} else {
					post({ type: 'rawSend', mode: 'hex', hex: text });
				}
			}
		} else {
			// 命令包发送：自动附加包头与校验和（包尾）
			post({ type: 'sendPayload', templateId, payloadText: raw.trim() });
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
			b.appendChild(el('span', 'quick-label', qc.name));
			b.onclick = () => sendCommand(qc.templateId, qc.payload, qc.mode);
			b.oncontextmenu = (e) => {
				e.preventDefault();
				showContextMenu(e.clientX, e.clientY, [
					{ label: t('重新定义内容', 'Redefine Content'), action: () => promptPayloadQuick(qc) },
					{ label: t('重命名', 'Rename'), action: () => promptRenameQuick(qc) },
					{ label: t('删除', 'Delete'), danger: true, action: () => post({ type: 'removeQuickCommand', id: qc.id }) },
				]);
			};
			container.appendChild(b);
		}
	}

	// 通用右键菜单：点击外部或 Esc 关闭；items = [{ label, danger?, action }]
	let contextMenuClose = null; // 当前打开菜单的监听清理函数
	function showContextMenu(x, y, items) {
		closeContextMenu();
		const menu = el('div', 'context-menu');
		for (const it of items) {
			const mi = el('div', 'context-menu-item' + (it.danger ? ' danger' : ''), it.label);
			mi.onclick = () => {
				closeContextMenu();
				it.action();
			};
			menu.appendChild(mi);
		}
		document.body.appendChild(menu);
		// 位置防溢出：渲染后再校准，保证菜单完整可见
		menu.style.left = Math.max(0, Math.min(x, window.innerWidth - menu.offsetWidth - 4)) + 'px';
		menu.style.top = Math.max(0, Math.min(y, window.innerHeight - menu.offsetHeight - 4)) + 'px';

		function outside(e) {
			if (!menu.contains(e.target)) {closeContextMenu();}
		}
		function onEsc(e) {
			if (e.key === 'Escape') {closeContextMenu();}
		}
		setTimeout(() => {
			document.addEventListener('mousedown', outside, true);
			document.addEventListener('keydown', onEsc);
		}, 0);
		contextMenuClose = () => {
			document.removeEventListener('mousedown', outside, true);
			document.removeEventListener('keydown', onEsc);
		};
	}

	function closeContextMenu() {
		document.querySelectorAll('.context-menu').forEach((m) => m.remove());
		if (contextMenuClose) {contextMenuClose();}
		contextMenuClose = null;
	}

	// 重命名快捷命令：小弹窗输入新名称
	function promptRenameQuick(qc) {
		promptInput(t('重命名快捷命令', 'Rename Quick Command'), qc.name, false, (name) => {
			post({ type: 'renameQuickCommand', id: qc.id, name });
		});
	}

	// 重新定义快捷命令内容：可选择命令包并输入新载荷
	function promptPayloadQuick(qc) {
		const mask = el('div', 'modal-mask');
		const modal = el('div', 'modal');
		modal.style.width = 'min(480px, 92vw)';
		let downOnMask = false;
		// 绑定的命令包可能已被删除，回退为原始发送
		let tplId = state.templates.some((t) => t.id === qc.templateId) ? qc.templateId : 'raw';

		modal.appendChild(el('div', 'modal-header', t('重新定义内容', 'Redefine Content')));

		const body = el('div', 'modal-body');
		const rowTpl = el('div', 'form-row');
		rowTpl.appendChild(el('label', '', t('命令包', 'Command Package')));
		const selTpl = makeSelect('', 'send-target-select',
			[
				{ value: 'raw', label: t('原始发送', 'Raw Send') },
				...state.templates.map((tpl) => ({ value: tpl.id, label: tpl.name + (tpl.description ? ` — ${tpl.description}` : '') })),
			],
			tplId,
			(v) => { tplId = v; });
		rowTpl.appendChild(selTpl.el);
		body.appendChild(rowTpl);

		const rowPayload = el('div', 'form-row');
		rowPayload.appendChild(el('label', '', t('内容', 'Content')));
		const input = el('textarea');
		input.value = qc.payload;
		rowPayload.appendChild(input);
		body.appendChild(rowPayload);
		modal.appendChild(body);

		const footer = el('div', 'modal-footer');
		const btnCancel = el('button', 'secondary', t('取消', 'Cancel'));
		btnCancel.onclick = close;
		const btnSave = el('button', '', t('保存', 'Save'));
		btnSave.onclick = () => {
			const isRaw = tplId === 'raw';
			const isRawText = isRaw && qc.mode === 'text';
			const payload = isRawText ? input.value : input.value.trim();
			if (payload) {
				post({ type: 'updateQuickCommand', id: qc.id, templateId: tplId, payload, ...(isRaw ? { mode: isRawText ? 'text' : 'hex' } : {}) });
			}
			close();
		};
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
		mask.addEventListener('mousedown', (e) => { downOnMask = e.target === mask; });
		mask.addEventListener('click', (e) => { if (e.target === mask && downOnMask) {close();} });
		document.addEventListener('keydown', onEsc);
		input.focus();
		input.select();
	}

	// 通用输入弹窗：输入文本，确认后回调；取消 / Esc / 点遮罩关闭；multiline 时用 textarea
	function promptInput(title, def, multiline, onConfirm) {
		const mask = el('div', 'modal-mask');
		const modal = el('div', 'modal');
		modal.style.width = 'min(420px, 90vw)';
		let downOnMask = false;

		modal.appendChild(el('div', 'modal-header', title));

		const body = el('div', 'modal-body');
		const row = el('div', 'form-row');
		row.appendChild(el('label', '', multiline ? t('内容', 'Content') : t('名称', 'Name')));
		const input = multiline ? el('textarea') : el('input');
		if (!multiline) {input.type = 'text';}
		input.value = def;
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
			const value = input.value.trim();
			if (value && onConfirm) {onConfirm(value);}
			close();
		};
		if (!multiline) {
			input.addEventListener('keydown', (e) => {
				if (e.key === 'Enter') {btnSave.click();}
			});
		}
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
	function deleteTemplateBtn() {
		const btn = el('button', 'secondary danger', t('删除命令包', 'Delete Package'));
		btn.dataset.tip = t('弹出选择框选择要删除的命令包（右键某项可编辑）', 'Pick a package to delete (right-click an item to edit)');
		btn.onclick = () => deleteTemplatePicker();
		return btn;
	}
	// 删除命令包选择弹窗：单击某项删除；右键某项直接编辑内容；Esc / 点遮罩取消
	function deleteTemplatePicker() {
		const mask = el('div', 'modal-mask');
		const modal = el('div', 'modal');
		modal.style.width = 'min(420px, 92vw)';
		let downOnMask = false;

		modal.appendChild(el('div', 'modal-header', t('删除命令包', 'Delete Command Package')));

		const body = el('div', 'modal-body');
		body.appendChild(el('div', 'helper-text',
			t('单击命令包删除；右键命令包可编辑其内容。按 Esc 取消。', 'Click a package to delete; right-click to edit its content. Press Esc to cancel.')));
		const list = el('div', 'tpl-picker-list');
		body.appendChild(list);
		modal.appendChild(body);

		const footer = el('div', 'modal-footer');
		const btnClose = el('button', 'secondary', t('取消', 'Cancel'));
		btnClose.onclick = close;
		footer.appendChild(btnClose);
		modal.appendChild(footer);

		mask.appendChild(modal);
		app.appendChild(mask);

		function renderList() {
			list.innerHTML = '';
			if (state.templates.length === 0) {
				list.appendChild(el('div', 'empty-tip', t('没有命令包了', 'No more command packages')));
				return;
			}
			state.templates.forEach((tpl) => {
				const item = el('div', 'tpl-picker-item');
				const info = el('div', 'tpl-picker-info');
				info.appendChild(el('span', 'tpl-picker-name', tpl.name));
				if (tpl.description) {
					info.appendChild(el('span', 'tpl-picker-desc', tpl.description));
				}
				item.appendChild(info);
				item.appendChild(el('span', 'tpl-picker-del', t('删除', 'Delete')));
				item.title = t('单击删除，右键编辑内容', 'Click to delete, right-click to edit');
				item.onclick = () => {
					post({ type: 'deleteTemplate', templateId: tpl.id });
					state.templates = state.templates.filter((x) => x.id !== tpl.id);
					if (state.sendMode === tpl.id) {state.sendMode = 'raw';}
					renderList();
				};
				item.oncontextmenu = (e) => {
					e.preventDefault();
					e.stopPropagation();
					close();
					post({ type: 'editTemplate', template: tpl, isNew: false });
				};
				list.appendChild(item);
			});
		}
		renderList();

		function close() {
			document.removeEventListener('keydown', onEsc);
			mask.remove();
		}
		function onEsc(e) {
			if (e.key === 'Escape') {close();}
		}
		mask.addEventListener('mousedown', (e) => { downOnMask = e.target === mask; });
		mask.addEventListener('click', (e) => { if (e.target === mask && downOnMask) {close();} });
		document.addEventListener('keydown', onEsc);
	}
	function editBtn() {
		const btn = el('button', 'secondary', t('编辑', 'Edit'));
		btn.onclick = () => {
			const tpl = state.templates.find((tpl) => tpl.id === state.sendMode);
			if (tpl) {post({ type: 'editTemplate', template: tpl, isNew: false });}
		};
		return btn;
	}
	function importBtn() {
		const btn = el('button', 'secondary', t('导入配置', 'Import Config'));
		btn.onclick = () => post({ type: 'importConfig' });
		return btn;
	}

	// 程序化滚动标记：自动跟随/高亮跳转触发的 scroll 事件不视为用户离开底部，不参与自动滚动开关判定
	let programmaticScroll = false;
	function programScroll(fn) {
		programmaticScroll = true;
		fn();
		// scrollIntoView / scrollTop 赋值派发的 scroll 事件发生在渲染帧阶段，
		// 重置延迟到下一帧之后，避免程序滚动被误判为用户手动滚动
		requestAnimationFrame(() => {
			requestAnimationFrame(() => {programmaticScroll = false;});
		});
	}

	function renderLogSection() {
		const section = el('div', 'section log-section');
		const title = el('div', 'section-title', t('收发日志', 'TX/RX Log'));
		section.appendChild(title);

		const body = el('div', 'section-body');

		const controls = el('div', 'log-controls');
		const filterSel = makeSelect('logFilterSel', '',
			[['all', t('全部', 'All')], ['tx', t('仅发送', 'TX only')], ['rx', t('仅接收', 'RX only')]],
			state.logFilter,
			(v) => { state.logFilter = v; renderLog(); });
		// 标签+控件作为一个功能组整体换行，不被拆散
		const filterGroup = el('div', 'ctrl-group');
		filterGroup.appendChild(el('label', '', t('过滤', 'Filter')));
		filterGroup.appendChild(filterSel.el);
		controls.appendChild(filterGroup);

		// TX/RX 显示模式分开设置，各自独立记忆
		const makeModeSel = (id, value, onchange) => {
			return makeSelect(id, '', [['hex', 'HEX'], ['ascii', 'ASCII']], value, onchange);
		};
		// 标签+控件作为一个功能组整体换行，不被拆散
		const txModeGroup = el('div', 'ctrl-group');
		txModeGroup.appendChild(el('label', '', t('TX 显示', 'TX disp.')));
		const txModeSel = makeModeSel('txModeSel', state.logOptions.txMode, (v) => {
			state.logOptions.txMode = v;
			post({ type: 'updateLogOptions', config: { ...state.logOptions } });
			renderLog();
		});
		txModeGroup.appendChild(txModeSel.el);
		controls.appendChild(txModeGroup);

		const rxModeGroup = el('div', 'ctrl-group');
		rxModeGroup.appendChild(el('label', '', t('RX 显示', 'RX disp.')));
		const rxModeSel = makeModeSel('rxModeSel', state.logOptions.rxMode, (v) => {
			state.logOptions.rxMode = v;
			post({ type: 'updateLogOptions', config: { ...state.logOptions } });
			renderLog();
		});
		rxModeGroup.appendChild(rxModeSel.el);
		controls.appendChild(rxModeGroup);

		// TX/RX 颜色与日志字号：可自由调整（持久化）
		const txColorGroup = el('div', 'ctrl-group');
		txColorGroup.appendChild(el('label', '', t('TX 颜色', 'TX color')));
		const txColorPicker = new ColorPicker({
			id: 'txColorPicker',
			value: state.logOptions.txColor,
			onChange: (v) => {
				state.logOptions.txColor = v;
				post({ type: 'updateLogOptions', config: { ...state.logOptions } });
				applyLogStyle();
			},
		});
		txColorPicker.el.title = t('TX 日志颜色', 'TX log color');
		txColorGroup.appendChild(txColorPicker.el);
		controls.appendChild(txColorGroup);

		const rxColorGroup = el('div', 'ctrl-group');
		rxColorGroup.appendChild(el('label', '', t('RX 颜色', 'RX color')));
		const rxColorPicker = new ColorPicker({
			id: 'rxColorPicker',
			value: state.logOptions.rxColor,
			onChange: (v) => {
				state.logOptions.rxColor = v;
				post({ type: 'updateLogOptions', config: { ...state.logOptions } });
				applyLogStyle();
			},
		});
		rxColorPicker.el.title = t('RX 日志颜色', 'RX log color');
		rxColorGroup.appendChild(rxColorPicker.el);
		controls.appendChild(rxColorGroup);

		const fsGroup = el('div', 'ctrl-group');
		fsGroup.appendChild(el('label', '', t('字号', 'Font size')));
		const fontSizeSel = makeSelect('fontSizeSel', '',
			[10, 11, 12, 13, 14, 15, 16, 18, 20].map((n) => [String(n), `${n}px`]),
			String(state.logOptions.fontSize), (v) => {
				state.logOptions.fontSize = Number(v);
				post({ type: 'updateLogOptions', config: { ...state.logOptions } });
				applyLogStyle();
			});
		fsGroup.appendChild(fontSizeSel.el);
		controls.appendChild(fsGroup);

		const tsLabel = el('label', '');
		const tsCheck = el('input');
		tsCheck.id = 'tsCheck';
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

		const dirLabel = el('label', '');
		const dirCheck = el('input');
		dirCheck.id = 'dirCheck';
		dirCheck.type = 'checkbox';
		dirCheck.checked = state.logOptions.showDir;
		dirCheck.onchange = () => {
			state.logOptions.showDir = dirCheck.checked;
			post({ type: 'updateLogOptions', config: { ...state.logOptions } });
			renderLog();
		};
		dirLabel.appendChild(dirCheck);
		dirLabel.appendChild(document.createTextNode(t('TX/RX 标识', 'TX/RX tag')));
		controls.appendChild(dirLabel);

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
		const btnHighlight = el('button', 'secondary', t('高亮规则', 'Highlight'));
		btnHighlight.onclick = () => renderHighlightRulesModal();
		controls.appendChild(btnHighlight);
		const btnClear = el('button', 'secondary', t('清空', 'Clear'));
		btnClear.onclick = () => { state.logs = []; renderLog(); };
		controls.appendChild(btnClear);
		const btnSave = el('button', 'secondary', t('保存', 'Save'));
		btnSave.onclick = () => {
			const text = logsToText();
			if (!text) {
				showTip(t('暂无日志', 'No logs yet'), 'warn');
				return;
			}
			post({ type: 'saveLog', text });
		};
		controls.appendChild(btnSave);
		const btnCopy = el('button', 'secondary', t('复制', 'Copy'));
		btnCopy.onclick = async () => {
			const text = logsToText();
			if (!text) {
				showTip(t('暂无日志', 'No logs yet'), 'warn');
				return;
			}
			try {
				await navigator.clipboard.writeText(text);
				showTip(t('已复制到剪贴板', 'Copied to clipboard'), 'ok');
			} catch {
				showTip(t('复制失败', 'Copy failed'), 'warn');
			}
		};
		controls.appendChild(btnCopy);
		body.appendChild(controls);

		const logList = el('div', 'log-list');
		logList.id = 'logList';
		logList.addEventListener('scroll', () => {
			// 程序主动滚动（自动跟随/高亮跳转）不改变自动滚动状态，仅用户手动滚动参与判定
			if (programmaticScroll) {return;}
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

	// 显示模式按方向取 TX/RX 各自设置
	function logText(l) {
		const mode = l.dir === 'tx' ? state.logOptions.txMode : state.logOptions.rxMode;
		return mode === 'hex' ? l.hex : bytesToAscii(hexToBytes(l.hex));
	}

	// 生成当前视图下日志的纯文本（与界面显示一致）：过滤 + TX/RX 显示模式 + 时间戳/TX 标识 + 行合并
	function logsToText() {
		const lines = [];
		let lastVisible = null;
		for (const l of state.logs) {
			if (state.logFilter !== 'all' && l.dir !== state.logFilter) {continue;}
			if (lastVisible && shouldMerge(l, lastVisible)) {
				// 合并行：hex 模式块间加空格分隔，ASCII 模式按原文连续拼接（与界面渲染一致）
				const idx = lines.length - 1;
				const mode = l.dir === 'tx' ? state.logOptions.txMode : state.logOptions.rxMode;
				lines[idx] += (mode === 'hex' ? ' ' : '') + logText(l);
			} else {
				let prefix = '';
				if (state.logOptions.showTimestamp) {prefix += l.time + ' ';}
				if (state.logOptions.showDir) {prefix += l.dir.toUpperCase() + ' ';}
				lines.push(prefix + logText(l));
			}
			lastVisible = l;
		}
		return lines.join('\n');
	}

	// hex 末尾是否为行尾字节（\n / \r）：行尾之后的下一条数据应另起一行
	function hexEndsWithNewline(hex) {
		const cleaned = (hex || '').replace(/0x/gi, '').replace(/[\s,;:_-]/g, '');
		if (cleaned.length < 2) {return false;}
		const last = parseInt(cleaned.slice(-2), 16);
		return last === 0x0a || last === 0x0d;
	}

	// 相邻同方向数据块且前一块末尾无换行符：合并为同一视觉行（没收到 \n 不换行），\cr 处继承串口字节序
	function shouldMerge(l, prev) {
		return !!prev && prev.dir === l.dir && !hexEndsWithNewline(prev.hex);
	}

	// 追加日志内容到已有视觉行：hex 模式块边界加空格分隔，ASCII 模式按原文连续拼接
	function appendPayload(payload, l, term, startGlobal) {
		if ((l.dir === 'tx' ? state.logOptions.txMode : state.logOptions.rxMode) === 'hex') {
			payload.appendChild(document.createTextNode(' '));
		}
		return renderPayload(payload, logText(l), term, startGlobal);
	}

	// 构建单条日志的视觉行。showHeader=false 表示合并行内非首条：不显示时间戳与 TX/RX 标识
	function createLogRow(l, term, startGlobal, showHeader = true) {
		const row = el('div', `log-entry ${l.dir}`);
		if (showHeader) {
			if (state.logOptions.showTimestamp) {
				row.appendChild(el('span', 'time', l.time));
			}
			if (state.logOptions.showDir) {
				row.appendChild(el('span', 'dir', l.dir.toUpperCase()));
			}
		}
		const payload = el('span', 'payload');
		const match = renderPayload(payload, logText(l), term, startGlobal);
		row.appendChild(payload);
		return { row, payload, match };
	}

	// 单个视觉行合并上限（按解码后的字节数）：
	// 无换行连续流（二进制/乱码）会无限并进同一行，巨型文本块会让排版与头部裁剪代价失控，超限强制另起视觉行
	const MAX_MERGED_BYTES = 4096;

	// 条目解码后的字节数：bytesToHex 以空格分隔字节，hex 串长 = 3*字节数 - 1
	function entryBytes(l) {
		return Math.floor((l.hex.length + 2) / 3);
	}

	// content-visibility:auto 的行占位高度估算（contain-intrinsic-size）：离屏行按估算高度参与排版，
	// 渲染过的行浏览器会用真实高度（auto）。CSS 默认值 21px 只适合单行，多行换行行需按字符数估算，
	// 否则离屏高度被低估，滚回看时 scrollHeight 变化会导致视图跳动
	let rowEst = null; // { width, fs, avail, charW, lineH }
	function refreshRowEstMetrics(list) {
		if (!list) {return;}
		const width = list.clientWidth;
		// 面板隐藏时宽度为 0，不能重算缓存（否则 avail 被压到下限、占位高度被放大数十倍）
		if (width <= 0) {return;}
		const fs = Number(state.logOptions.fontSize) || 13;
		if (rowEst && rowEst.width === width && rowEst.fs === fs) {return;}
		const charW = fs * 0.6; // 等宽字体字符宽约 0.6em
		// 可用文本宽 = 容器宽 - 左右 padding 16 - 时间戳约 12 字符 - RX/TX 标识 22 - 两处 flex gap 16
		const avail = Math.max(60, width - 16 - 22 - 12 * charW - 16);
		rowEst = { width, fs, avail, charW, lineH: fs * 1.5 };
		// 宽度/字号变化：回填已有行的占位高度，避免旧估算在回看时引发跳动
		for (const rec of renderedRows) {applyRowEstimate(rec);}
	}
	// 显示字符数：hex 模式为各行 hex 串加条目间空格，共 3*bytes-1（bytesToHex 字节间带空格，条目间再补一个）；
	// ASCII 模式每个字节解码为一个字符（\r\n 折叠略减）
	function estRowHeight(bytes, isHex) {
		if (!rowEst) {return 21;}
		if (bytes <= 0) {return 21;}
		const displayChars = isHex ? bytes * 3 - 1 : bytes;
		const lines = Math.max(1, Math.ceil((displayChars * rowEst.charW) / rowEst.avail));
		return Math.round(lines * rowEst.lineH + 2); // +2 = 行间 flex gap
	}
	function applyRowEstimate(rec) {
		const dir = rec.entries[0]?.log.dir;
		const isHex = (dir === 'tx' ? state.logOptions.txMode : state.logOptions.rxMode) === 'hex';
		const h = estRowHeight(rec.bytes, isHex);
		if (rec.est === h) {return;}
		rec.est = h;
		rec.el.style.containIntrinsicSize = `auto ${h}px`;
	}

	// 增量追加单条日志（无搜索词时的高频路径），避免全量重建列表导致的卡顿。
	// 自动滚动不在这里逐条触发（读 scrollHeight 会强制同步布局，满缓冲时极慢），统一由批次末尾滚动一次。
	// 返回 false 表示记账与 DOM 失配，需要调用方全量重建（renderLog）
	function appendLog(l) {
		const list = document.getElementById('logList');
		if (!list) {return true;}
		if (state.logFilter !== 'all' && l.dir !== state.logFilter) {return true;}
		const emptyTip = list.querySelector('.empty-tip');
		if (emptyTip) {emptyTip.remove();}
		// DOM 与记账失配（异常路径清空/重建过列表）：交由调用方全量重建
		const lastDomRow = list.lastElementChild;
		const lastRec = renderedRows[renderedRows.length - 1];
		if ((lastDomRow && !lastDomRow.classList.contains('log-entry')) || (lastRec ? lastRec.el !== lastDomRow : !!lastDomRow)) {
			return false;
		}
		// 合并依据“上一次渲染的行所对应的日志”，与列表最后一行保持一致，避免跨方向内容串行
		const prev = state.lastRenderedLog;
		const b = entryBytes(l);
		if (prev && lastDomRow && shouldMerge(l, prev) && lastRec.bytes + b <= MAX_MERGED_BYTES) {
			const payload = lastRec.payload;
			const before = payload.childNodes.length;
			const hasSep = (l.dir === 'tx' ? state.logOptions.txMode : state.logOptions.rxMode) === 'hex';
			appendPayload(payload, l, '', 0);
			lastRec.entries.push({ log: l, count: payload.childNodes.length - before, hasSep });
			lastRec.bytes += b;
			applyRowEstimate(lastRec);
			state.lastRenderedLog = l;
			return true;
		}
		const r = createLogRow(l, '', 0);
		list.appendChild(r.row);
		const rec = { el: r.row, payload: r.payload, bytes: b, entries: [{ log: l, count: r.payload.childNodes.length, hasSep: false }] };
		renderedRows.push(rec);
		applyRowEstimate(rec);
		state.lastRenderedLog = l;
		return true;
	}

	// 已渲染视觉行的记账：与 #logList 中可见行一一对应；
	// entries 逐条记录日志及其追加到 payload 时产生的子节点数，bytes 为行内累计字节数（合并上限与占位高度估算用）。
	// 满条目裁剪时据此定位头部行，并只移除被丢弃条目的 DOM 节点（滚动窗口）
	const renderedRows = []; // [{ el, payload, bytes, entries: [{ log, count, hasSep }] }]

	// 头部裁剪：日志头部被丢弃 dropped 条后，同步移除列表头部对应的视觉行；
	// 跨裁剪边界的视觉行只移除被丢弃条目对应的子节点，不清空整行重绘（合并行可含数千条，重绘会退化回 O(N) 卡顿）。
	// 返回 false 表示记账与 DOM 失配，需要调用方全量重建
	function trimDroppedRows(dropped) {
		const list = document.getElementById('logList');
		if (!list) {return true;}
		if (renderedRows.length === 0) {return true;}
		if (renderedRows[0].el !== list.firstElementChild) {return false;} // 首行失配
		// 非 all 过滤时，被丢弃条目里可能有当前不可见的（没有对应 DOM 行）
		const droppedVisible = state.logFilter === 'all' ? dropped : dropped.filter((l) => l.dir === state.logFilter);
		if (droppedVisible.length === 0) {return true;}
		const droppedSet = new Set(droppedVisible);
		const prevHeight = !state.autoScroll ? list.scrollHeight : 0;
		// 先统计头部需要整行移除的行数，一次性 splice（避免逐行 shift 的 O(n²)）；丢弃的是头部连续段，遇未裁剪行即止
		let removeRows = 0;
		let boundary = null;
		for (let i = 0; i < renderedRows.length; i++) {
			const rec = renderedRows[i];
			let firstKept = 0;
			for (; firstKept < rec.entries.length; firstKept++) {
				if (!droppedSet.has(rec.entries[firstKept].log)) {break;}
			}
			if (firstKept === 0) {break;}
			if (firstKept === rec.entries.length) {removeRows++; continue;}
			boundary = { rec, firstKept };
			break;
		}
		for (let i = 0; i < removeRows; i++) {renderedRows[i].el.remove();}
		if (removeRows > 0) {renderedRows.splice(0, removeRows);}
		if (boundary) {
			const { rec, firstKept } = boundary;
			let removeNodes = 0;
			let removedBytes = 0;
			for (let i = 0; i < firstKept; i++) {
				removeNodes += rec.entries[i].count;
				removedBytes += entryBytes(rec.entries[i].log);
			}
			rec.bytes -= removedBytes;
			const payload = rec.payload;
			for (let i = 0; i < removeNodes; i++) {payload.removeChild(payload.firstChild);}
			const first = rec.entries[firstKept];
			// hex 模式下被合并条目带的前导分隔空格属于被移除的前缀，留在行首会多一个空格；
			// 该节点已不在 DOM 中，同步从条目节点数里扣除，供后续再次裁剪时对齐
			if (first.hasSep && payload.firstChild && payload.firstChild.nodeType === 3 && payload.firstChild.data === ' ') {
				payload.removeChild(payload.firstChild);
				first.count -= 1;
			}
			first.hasSep = false;
			// 行头时间戳归属被丢弃的首条，改为剩余首条的时间
			const timeEl = rec.el.querySelector('.time');
			if (timeEl) {timeEl.textContent = first.log.time;}
			rec.entries = rec.entries.slice(firstKept);
			applyRowEstimate(rec);
		}
		if (!state.autoScroll) {
			// 未开启自动滚动时保持用户当前浏览内容不跳动（.log-list 已禁用 overflow-anchor，补偿量确定）
			programScroll(() => {list.scrollTop = Math.max(0, list.scrollTop - (prevHeight - list.scrollHeight));});
		}
		return true;
	}

	// ---------------- 高频日志合批 ----------------
	// 数据洪流（如通道被抢占后涌入乱码）时逐条插 DOM 会卡死界面：同一帧内的日志合并成一次追加
	const pendingLogs = [];
	let pendingLogRaf = 0;

	// 自动滚动：每批末尾滚动一次（读 scrollHeight 会强制同步布局，逐条滚动在满缓冲时极慢）
	function autoScrollToBottom() {
		const list = document.getElementById('logList');
		if (!list || !state.autoScroll) {return;}
		const tS = performance.now();
		refreshRowEstMetrics(list);
		programScroll(() => {list.scrollTop = list.scrollHeight;});
		perfMax('maxScroll', performance.now() - tS);
	}

	// 立即刷出待追加批次：面板隐藏时 rAF 不跑导致队列增长，这里同步增量追加，不做全量重建
	function flushPendingLogs() {
		if (pendingLogRaf) {
			cancelAnimationFrame(pendingLogRaf);
			pendingLogRaf = 0;
		}
		if (pendingLogs.length === 0) {return;}
		const batch = pendingLogs.splice(0, pendingLogs.length);
		refreshRowEstMetrics(document.getElementById('logList'));
		const tB = performance.now();
		for (const l of batch) {
			// 失配时全量重建：state.logs 已含整批条目，renderLog 后直接返回不会重复
			if (!appendLog(l)) {renderLog(); return;}
		}
		perfMax('maxBatch', performance.now() - tB);
		autoScrollToBottom();
	}

	function scheduleLogAppend(entry) {
		pendingLogs.push(entry);
		perfMax('maxPending', pendingLogs.length);
		// 积压过多（如面板隐藏时 rAF 不跑）直接刷出当前批次，避免队列无限增长；仍走增量追加
		if (pendingLogs.length > 300) {
			flushPendingLogs();
			return;
		}
		if (pendingLogRaf) {return;}
		pendingLogRaf = requestAnimationFrame(() => {
			pendingLogRaf = 0;
			const batch = pendingLogs.splice(0, pendingLogs.length);
			refreshRowEstMetrics(document.getElementById('logList'));
			const tB = performance.now();
			for (const l of batch) {
				if (!appendLog(l)) {renderLog(); return;}
			}
			perfMax('maxBatch', performance.now() - tB);
			autoScrollToBottom();
		});
	}

	function cancelPendingLogAppend() {
		pendingLogs.length = 0;
		if (pendingLogRaf) {
			cancelAnimationFrame(pendingLogRaf);
			pendingLogRaf = 0;
		}
	}

	// 全量重建日志列表。jumpToActive=true 表示用户主动跳转（导航/输入新词/选项切换），
	// 此时即使已手动关闭自动滚动也要定位到当前匹配项；否则尊重 autoScroll，避免搜索把视图锁死在匹配项
	function renderLog(jumpToActive = false) {
		const list = document.getElementById('logList');
		if (!list) {return;}
		// 全量重建会包含 state.logs 里的所有日志，清掉待增量追加的批次防止重复
		cancelPendingLogAppend();
		const prevScrollTop = list.scrollTop;
		list.innerHTML = '';
		renderedRows.length = 0;
		refreshRowEstMetrics(list);
		const visible = state.logs.filter((l) => state.logFilter === 'all' || l.dir === state.logFilter);
		// 仅搜索框打开时应用高亮；关闭搜索后日志恢复原始显示
		const term = state.searchOpen ? state.searchText.trim() : '';
		if (visible.length === 0) {
			list.appendChild(el('div', 'empty-tip', t('暂无日志', 'No logs yet')));
			state.searchTotal = 0;
			updateSearchCount();
			state.lastRenderedLog = null;
			return;
		}
		let globalMatch = 0;
		let lastVisible = null;
		for (const l of visible) {
			const lastRec = renderedRows[renderedRows.length - 1];
			const b = entryBytes(l);
			if (lastVisible && lastRec && shouldMerge(l, lastVisible) && lastRec.bytes + b <= MAX_MERGED_BYTES) {
				// 与上一视觉行合并（同方向且无换行结尾）：内容追加，不再重建行
				const payload = lastRec.payload;
				const before = payload.childNodes.length;
				const hasSep = (l.dir === 'tx' ? state.logOptions.txMode : state.logOptions.rxMode) === 'hex';
				globalMatch = appendPayload(payload, l, term, globalMatch);
				lastRec.entries.push({ log: l, count: payload.childNodes.length - before, hasSep });
				lastRec.bytes += b;
				applyRowEstimate(lastRec);
			} else {
				const r = createLogRow(l, term, globalMatch);
				globalMatch = r.match;
				list.appendChild(r.row);
				const rec = { el: r.row, payload: r.payload, bytes: b, entries: [{ log: l, count: r.payload.childNodes.length, hasSep: false }] };
				renderedRows.push(rec);
				applyRowEstimate(rec);
			}
			lastVisible = l;
		}
		state.searchTotal = term ? globalMatch : 0;
		updateSearchCount();
		if (term) {
			if (jumpToActive) {
				// 用户主动跳转（输入新词/导航/选项切换）：始终定位到当前高亮匹配
				const active = list.querySelector('.search-hit.active');
				if (active) {
					programScroll(() => {active.scrollIntoView({ block: 'center' });});
				} else if (state.autoScroll) {
					programScroll(() => {list.scrollTop = list.scrollHeight;});
				} else {
					programScroll(() => {list.scrollTop = prevScrollTop;});
				}
			} else if (state.autoScroll) {
				// 新日志自动到达且自动滚动开启：跟随底部，不锁定在匹配项
				programScroll(() => {list.scrollTop = list.scrollHeight;});
			} else {
				// 未启用自动滚动时保留用户浏览位置，避免搜索重建导致跳动
				programScroll(() => {list.scrollTop = prevScrollTop;});
			}
		} else if (state.autoScroll) {
			programScroll(() => {list.scrollTop = list.scrollHeight;});
		} else {
			// 未启用自动滚动时保留用户浏览位置，避免新日志导致跳动
			programScroll(() => {list.scrollTop = prevScrollTop;});
		}
		// 记录最后渲染的日志（供 appendLog 判断是否合并视觉行）
		state.lastRenderedLog = visible.length ? visible[visible.length - 1] : null;
	}

	// 将文本按关键词分段渲染：匹配段用 <mark> 高亮，返回累计的全局匹配数
	// 支持区分大小写（searchMatchCase）与全字匹配（searchWholeWord，词边界）
	function renderPayload(container, text, term, startGlobal) {
		// 无启用规则时走快速路径（高频 appendLog 场景）
		const hasRules = state.highlightRules.some((r) => r.enabled && r.pattern);
		if (!hasRules) {
			return renderPayloadInner(container, text, term, startGlobal);
		}
		// 有规则：先按规则切段，再在各段内叠加搜索高亮
		return renderHighlightSegments(container, text, term, startGlobal);
	}

	// 单段渲染（原 renderPayload 逻辑）：term 为空直接输出文本节点
	function renderPayloadInner(container, text, term, startGlobal) {
		if (!term) {
			container.appendChild(document.createTextNode(text));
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

	// 按高亮规则把文本切成片段渲染；term 非空时在片段内做搜索高亮
	function renderHighlightSegments(container, text, term, startGlobal) {
		const segments = splitByHighlightRules(text);
		let g = startGlobal;
		for (const seg of segments) {
			if (seg.rule) {
				const span = el('span', 'hl-rule');
				span.style.color = seg.rule.color;
				span.style.background = seg.rule.color + '33'; // 20% 透明度同色背景
				g = renderPayloadInner(span, seg.text, term, g);
				container.appendChild(span);
			} else {
				g = renderPayloadInner(container, seg.text, term, g);
			}
		}
		return g;
	}

	// 按启用的高亮规则匹配文本，返回 [{ text, rule|null }] 片段；重叠区间并入先匹配的规则
	function splitByHighlightRules(text) {
		const ranges = [];
		for (const rule of state.highlightRules) {
			if (!rule.enabled || !rule.pattern) {continue;}
			const re = buildRuleRegex(rule);
			if (!re) {continue;}
			let m;
			re.lastIndex = 0;
			while ((m = re.exec(text)) !== null) {
				if (m[0].length === 0) {
					re.lastIndex++;
					continue;
				}
				ranges.push({ start: m.index, end: m.index + m[0].length, rule });
			}
		}
		if (ranges.length === 0) {return [{ text, rule: null }];}
		// 按起点排序，同起点区间长的优先（靠前的规则胜出）
		ranges.sort((a, b) => a.start - b.start || b.end - a.end);
		const merged = [];
		for (const r of ranges) {
			const last = merged[merged.length - 1];
			if (last && r.start < last.end) {
				if (r.end > last.end) {last.end = r.end;}
			} else {
				merged.push({ start: r.start, end: r.end, rule: r.rule });
			}
		}
		const segments = [];
		let pos = 0;
		for (const r of merged) {
			if (r.start > pos) {segments.push({ text: text.slice(pos, r.start), rule: null });}
			segments.push({ text: text.slice(r.start, r.end), rule: r.rule });
			pos = r.end;
		}
		if (pos < text.length) {segments.push({ text: text.slice(pos), rule: null });}
		return segments;
	}

	// 构建规则匹配正则；普通文本按字面转义，无效正则由调用方忽略
	function buildRuleRegex(rule) {
		let src = rule.pattern;
		if (!rule.isRegex) {src = src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');}
		const flags = rule.matchCase ? 'g' : 'gi';
		try {
			return new RegExp(src, flags);
		} catch {
			return null;
		}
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
			renderLog(true);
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
			renderLog(true);
		};
		btnWord.onclick = () => {
			state.searchWholeWord = !state.searchWholeWord;
			btnWord.classList.toggle('active', state.searchWholeWord);
			state.searchActive = 0;
			renderLog(true);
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
		renderLog(true);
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

	// 打开搜索栏：自动用当前选中的文本填充搜索词（无选区时保留上次内容）
	// 只切换 .open 类并聚焦，不触发 render() 重建，保证接收中的日志不受影响
	function openSearchBar() {
		const sel = (window.getSelection() || '').toString().trim();
		if (sel) {
			// 跨多行选区只取第一行，避免换行符混入搜索词
			const line = sel.split(/\r?\n/)[0].trim();
			if (line) {
				state.searchText = line;
				state.searchActive = 0;
			}
		}
		state.searchOpen = true;
		const bar = document.querySelector('.search-bar');
		if (bar) {bar.classList.add('open');}
		// 同步输入框并应用新搜索词的高亮（无词时不重建，避免空转）
		const input = document.getElementById('searchInput');
		if (input) {input.value = state.searchText;}
		if (state.searchText) {renderLog(true);}
		requestAnimationFrame(() => {
			const inp = document.getElementById('searchInput');
			if (inp) {
				inp.focus();
				const len = inp.value.length;
				inp.setSelectionRange(len, len);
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
		const selAlgo = makeSelect('', '',
			Object.entries(state.algorithmLabels).map(([v, label]) => ({ value: v, label })),
			tpl.checksum.algorithm,
			(v) => { tpl.checksum.algorithm = v; });
		csAlgo.appendChild(selAlgo.el);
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
		const selOrder = makeSelect('', '',
			[['big', t('大端 (高字节在前)', 'Big-endian (MSB first)')], ['little', t('小端 (低字节在前)', 'Little-endian (LSB first)')]],
			tpl.checksum.byteOrder,
			(v) => { tpl.checksum.byteOrder = v; });
		csOrder.appendChild(selOrder.el);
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
			// 只移除遮罩，不重建主界面，避免日志区被重建/清空/闪烁
			const mask = document.querySelector('.modal-mask');
			if (mask) {mask.remove();}
		}
	}

	// ---------------- 日志高亮规则管理 ----------------
	function postHighlightRules() {
		post({ type: 'saveHighlightRules', rules: state.highlightRules });
	}

	function renderHighlightRulesModal() {
		const mask = el('div', 'modal-mask');
		const modal = el('div', 'modal');
		modal.style.width = 'min(560px, 92vw)';
		let downOnMask = false;

		modal.appendChild(el('div', 'modal-header', t('高亮规则', 'Highlight Rules')));

		const body = el('div', 'modal-body');
		const list = el('div', 'hl-list');
		renderHighlightRuleList(list);
		body.appendChild(list);
		const hint = el('div', 'helper-text', t(
			'规则匹配日志内容并用指定颜色高亮；支持正则（如 \\d+ 匹配数字）。关闭弹窗后实时生效。',
			'Rules highlight matched log text with the chosen color; regular expressions supported (e.g. \\d+). Changes apply immediately.'
		));
		body.appendChild(hint);
		modal.appendChild(body);

		const footer = el('div', 'modal-footer');
		const btnAdd = el('button', '', t('＋新增规则', '＋New Rule'));
		btnAdd.onclick = () => openHighlightRuleEditor(null, () => renderHighlightRuleList(list));
		const btnClose = el('button', 'secondary', t('关闭', 'Close'));
		btnClose.onclick = close;
		footer.appendChild(btnAdd);
		footer.appendChild(btnClose);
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
		mask.addEventListener('mousedown', (e) => {downOnMask = e.target === mask;});
		mask.addEventListener('click', (e) => {if (e.target === mask && downOnMask) {close();}});
		document.addEventListener('keydown', onEsc);
	}

	// 渲染规则列表（含启用开关 / 编辑 / 删除）
	function renderHighlightRuleList(list) {
		list.innerHTML = '';
		if (state.highlightRules.length === 0) {
			list.appendChild(el('div', 'empty-tip', t('暂无规则，点击下方「新增规则」', 'No rules yet, click "New Rule" below')));
			return;
		}
		state.highlightRules.forEach((rule) => {
			const item = el('div', 'hl-item');
			const chk = el('input');
			chk.type = 'checkbox';
			chk.checked = rule.enabled;
			chk.title = t('启用/停用', 'Enable / disable');
			chk.onchange = () => {
				rule.enabled = chk.checked;
				postHighlightRules();
				renderLog();
			};
			item.appendChild(chk);
			const swatch = el('span', 'hl-swatch');
			swatch.style.background = rule.color;
			swatch.title = rule.color;
			item.appendChild(swatch);
			const label = el('span', 'hl-name', rule.name || rule.pattern);
			label.title = (rule.isRegex ? t('正则', 'Regex') : t('文本', 'Text')) + ': ' + rule.pattern;
			label.onclick = () => openHighlightRuleEditor(rule, () => renderHighlightRuleList(list));
			item.appendChild(label);
			const btnEdit = el('button', 'secondary', '✎');
			btnEdit.title = t('编辑', 'Edit');
			btnEdit.onclick = () => openHighlightRuleEditor(rule, () => renderHighlightRuleList(list));
			item.appendChild(btnEdit);
			const btnDel = el('button', 'secondary danger', '×');
			btnDel.title = t('删除', 'Delete');
			btnDel.onclick = () => {
				state.highlightRules = state.highlightRules.filter((r) => r !== rule);
				postHighlightRules();
				renderLog();
				renderHighlightRuleList(list);
			};
			item.appendChild(btnDel);
			list.appendChild(item);
		});
	}

	// 新增/编辑规则弹窗；rule 为 null 表示新增
	function openHighlightRuleEditor(rule, onSaved) {
		const isNew = !rule;
		const editing = isNew
			? { id: '', name: '', pattern: '', isRegex: false, matchCase: false, color: '#ffd60a', enabled: true }
			: { ...rule };

		const mask = el('div', 'modal-mask');
		const modal = el('div', 'modal');
		modal.style.width = 'min(440px, 92vw)';
		let downOnMask = false;

		modal.appendChild(el('div', 'modal-header', isNew ? t('新增高亮规则', 'New Highlight Rule') : t('编辑高亮规则', 'Edit Highlight Rule')));

		const body = el('div', 'modal-body');
		const rowName = el('div', 'form-row');
		rowName.appendChild(el('label', '', t('名称', 'Name')));
		const inpName = el('input');
		inpName.type = 'text';
		inpName.value = editing.name;
		inpName.placeholder = t('可选，默认用匹配内容', 'Optional, defaults to pattern');
		rowName.appendChild(inpName);
		body.appendChild(rowName);

		const rowPattern = el('div', 'form-row');
		rowPattern.appendChild(el('label', '', t('匹配内容', 'Pattern')));
		const inpPattern = el('input');
		inpPattern.type = 'text';
		inpPattern.value = editing.pattern;
		inpPattern.placeholder = t('文本或正则，如 0x[0-9A-F]+', 'Text or regex, e.g. 0x[0-9A-F]+');
		rowPattern.appendChild(inpPattern);
		body.appendChild(rowPattern);

		const rowOpts = el('div', 'form-row');
		rowOpts.classList.add('hl-options');
		const chkRegex = el('input');
		chkRegex.type = 'checkbox';
		chkRegex.checked = editing.isRegex;
		rowOpts.appendChild(chkRegex);
		rowOpts.appendChild(el('label', '', t('正则表达式', 'Regular expression')));
		const chkCase = el('input');
		chkCase.type = 'checkbox';
		chkCase.checked = editing.matchCase;
		rowOpts.appendChild(chkCase);
		rowOpts.appendChild(el('label', '', t('区分大小写', 'Match case')));
		body.appendChild(rowOpts);

		const rowColor = el('div', 'form-row');
		rowColor.appendChild(el('label', '', t('高亮颜色', 'Highlight color')));
		const colorPicker = new ColorPicker({ value: editing.color, onChange: (v) => {editing.color = v;} });
		rowColor.appendChild(colorPicker.el);
		body.appendChild(rowColor);
		modal.appendChild(body);

		const footer = el('div', 'modal-footer');
		const btnCancel = el('button', 'secondary', t('取消', 'Cancel'));
		const btnSave = el('button', '', t('保存', 'Save'));
		footer.appendChild(btnCancel);
		footer.appendChild(btnSave);
		modal.appendChild(footer);

		mask.appendChild(modal);
		app.appendChild(mask);

		inpPattern.focus();

		btnSave.onclick = () => {
			const pattern = inpPattern.value.trim();
			if (!pattern) {return;}
			const saved = {
				...editing,
				id: editing.id || (Date.now().toString(36) + Math.random().toString(36).slice(2, 6)),
				name: inpName.value.trim() || pattern,
				pattern,
				isRegex: chkRegex.checked,
				matchCase: chkCase.checked,
				color: editing.color,
			};
			if (isNew) {
				state.highlightRules.push(saved);
			} else {
				state.highlightRules = state.highlightRules.map((r) => (r.id === saved.id ? saved : r));
			}
			postHighlightRules();
			renderLog();
			close();
			if (onSaved) {onSaved();}
		};

		function close() {
			document.removeEventListener('keydown', onEsc);
			mask.remove();
		}
		function onEsc(e) {
			if (e.key === 'Escape') {close();}
		}
		mask.addEventListener('mousedown', (e) => {downOnMask = e.target === mask;});
		mask.addEventListener('click', (e) => {if (e.target === mask && downOnMask) {close();}});
		document.addEventListener('keydown', onEsc);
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

	// ---------------- 脚本错误上报（扩展侧输出面板诊断用） ----------------
	// 同一错误 5 秒内只报一次，避免异常循环刷屏
	let lastErrKey = '';
	let lastErrAt = 0;
	function reportScriptError(message) {
		const now = Date.now();
		if (message === lastErrKey && now - lastErrAt < 5000) {return;}
		lastErrKey = message;
		lastErrAt = now;
		post({ type: 'scriptError', message });
	}
	window.addEventListener('error', (e) => {
		reportScriptError(`script error: ${e.message || 'unknown'}${e.lineno ? ` @${e.lineno}` : ''}`);
	});
	window.addEventListener('unhandledrejection', (e) => {
		const reason = e.reason;
		reportScriptError(`unhandled rejection: ${reason && reason.message ? reason.message : String(reason)}`);
	});

	// ---------------- 性能探针 ----------------
	// 定位卡顿来源：接收负载期间每 5 秒向扩展输出面板（Serial Commander）输出一行汇总。
	// maxLag = webview 收到消息时刻 - 数据到达扩展宿主的时刻（含 IPC/消息队列积压）；maxHandle = 单条 log 消息处理耗时；
	// maxTrim = 裁剪耗时；maxBatch = 每帧批量追加耗时；maxScroll = 自动滚动/强制布局耗时；
	// maxFrameGap/slowFrames = rAF 帧间隔最大值与 >100ms 帧数（反映渲染/绘制是否被阻塞）
	const perf = { msgs: 0, maxLag: 0, maxHandle: 0, maxTrim: 0, maxBatch: 0, maxScroll: 0, maxFrameGap: 0, slowFrames: 0, maxPending: 0, lastFrame: 0, lastReport: performance.now() };
	function perfMax(key, v) {
		if (v > perf[key]) {perf[key] = v;}
	}
	function perfTick(ts) {
		const now = typeof ts === 'number' ? ts : performance.now();
		if (perf.lastFrame && perf.msgs > 0) {
			const gap = now - perf.lastFrame;
			if (gap > perf.maxFrameGap) {perf.maxFrameGap = gap;}
			if (gap > 100) {perf.slowFrames++;}
		}
		perf.lastFrame = now;
		if (now - perf.lastReport >= 5000) {
			if (perf.msgs > 0) {
				const list = document.getElementById('logList');
				post({
					type: 'perfLog',
					text: `msgs=${perf.msgs} maxLag=${perf.maxLag.toFixed(0)}ms maxHandle=${perf.maxHandle.toFixed(1)}ms maxTrim=${perf.maxTrim.toFixed(1)}ms maxBatch=${perf.maxBatch.toFixed(1)}ms maxScroll=${perf.maxScroll.toFixed(1)}ms maxFrameGap=${perf.maxFrameGap.toFixed(0)}ms slowFrames=${perf.slowFrames} maxPending=${perf.maxPending} rows=${list ? list.children.length : 0} logs=${state.logs.length}`,
				});
			}
			perf.msgs = 0; perf.maxLag = 0; perf.maxHandle = 0; perf.maxTrim = 0; perf.maxBatch = 0; perf.maxScroll = 0; perf.maxFrameGap = 0; perf.slowFrames = 0; perf.maxPending = 0;
			perf.lastReport = now;
		}
		requestAnimationFrame(perfTick);
	}
	requestAnimationFrame(perfTick);

	// ---------------- 消息处理 ----------------
	const MAX_LOG_ENTRIES = 5000;
	const LOG_TRIM_BATCH = 500;
	window.addEventListener('message', (event) => {
		const msg = event.data;
		switch (msg.type) {
			case 'ports':
				state.ports = msg.ports;
				if (state.config.port && !state.ports.some((p) => p.path === state.config.port)) {
					state.config.port = state.ports[0]?.path || '';
				}
				ensureRendered();
				updatePortsUI();
				break;
			case 'baudRates':
				state.baudRates = msg.rates;
				ensureRendered();
				updateBaudUI();
				break;
			case 'algorithmLabels':
				state.algorithmLabels = msg.labels;
				ensureRendered();
				// 算法标签仅在编辑器打开时使用，初始化下发一次；不重建界面
				break;
			case 'templates':
				state.templates = msg.templates;
				if (state.sendMode !== 'raw' && !state.templates.some((tpl) => tpl.id === state.sendMode)) {
					state.sendMode = 'raw';
				}
				ensureRendered();
				updateTargetUI();
				break;
			case 'config':
				state.config = { ...state.config, ...msg.config };
				ensureRendered();
				updateConfigUI();
				break;
			case 'garbageDetect':
				state.garbageDetect = { ...state.garbageDetect, ...msg.config };
				ensureRendered();
				updateGarbageUI();
				break;
			case 'logOptions':
				state.logOptions = { showTimestamp: true, showDir: true, txMode: 'ascii', rxMode: 'ascii', txColor: '#4fc1ff', rxColor: '#6ee7c8', fontSize: 13, ...state.logOptions, ...msg.config };
				ensureRendered();
				updateLogOptionsUI();
				applyLogStyle();
				break;
			case 'highlightRules':
				state.highlightRules = Array.isArray(msg.rules) ? msg.rules : [];
				ensureRendered();
				renderLog(); // 已有日志立即应用新规则高亮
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
				ensureRendered();
				updateTopStatus();
				break;
			case 'toast':
				// 扩展侧统一提示（自动消失）：level 控制 toast 配色与停留时长
				showTip(String(msg.text || ''), String(msg.level || 'info'));
				break;
			case 'log': {
				const tH = performance.now();
				const timeDate = new Date(msg.time);
				perf.msgs++;
				perfMax('maxLag', Math.max(0, tH - timeDate.getTime()));
				const entry = { time: fmtTime(timeDate), dir: msg.direction, hex: msg.data };
				state.logs.push(entry);
				let dropped = null;
				if (state.logs.length > MAX_LOG_ENTRIES + LOG_TRIM_BATCH) {
					dropped = state.logs.splice(0, state.logs.length - MAX_LOG_ENTRIES);
				}
				// 仅搜索框打开且有关键词时才全量重建（用于高亮）；
				// 关闭搜索后一律增量处理：满条目时从列表头部移除旧行（滚动窗口），不做全量重建
				if (state.searchOpen && state.searchText.trim()) {
					const tT = performance.now();
					renderLog();
					perfMax('maxTrim', performance.now() - tT);
				} else {
					// 裁剪时若发现记账与 DOM 失配（返回 false），全量重建兜底；entry 已在 state.logs 中，重建已含该条
					if (dropped) {
						const tT = performance.now();
						const ok = trimDroppedRows(dropped);
						perfMax('maxTrim', performance.now() - tT);
						if (!ok) {
							renderLog();
							perfMax('maxHandle', performance.now() - tH);
							break;
						}
					}
					scheduleLogAppend(entry);
				}
				perfMax('maxHandle', performance.now() - tH);
				break;
			}
			case 'logCleared':
				state.logs = [];
				renderLog();
				break;
			case 'editTemplate':
				state.editing = { template: msg.template, isNew: msg.isNew };
				if (fullRendered) {renderEditor();} else {render();}
				break;
			case 'templateSaved': {
				state.editing = null;
				state.sendMode = msg.template.id;
				const idx = state.templates.findIndex((tpl) => tpl.id === msg.template.id);
				if (idx >= 0) {state.templates[idx] = msg.template;}
				else {state.templates.push(msg.template);}
				ensureRendered();
				updateTargetUI();
				// 移除编辑/重命名遮罩，不重建界面
				const mask = document.querySelector('.modal-mask');
				if (mask) {mask.remove();}
				break;
			}
		}
	});

	// 初始化：请求数据
	post({ type: 'init' });
})();
