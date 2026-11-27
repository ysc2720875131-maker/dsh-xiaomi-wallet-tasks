window.__ModuleLoader__.load({
	id: "dsh-xiaomi-wallet-tasks",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const react = require("react");
		const h = react.createElement;

		const NAME = "dsh-xiaomi-wallet-tasks";
		const BASE = "/plugins/dsh-xiaomi-wallet-tasks";
		const STYLE_ID = "xmqb-panel-style";
		const SECTION_ID = "xmqb-daily";

		function ensureStyles() {
			if (typeof document === "undefined") return;
			if (document.getElementById(STYLE_ID)) return;
			const style = document.createElement("style");
			style.id = STYLE_ID;
			style.textContent = `
.xmqb-panel { display:flex; flex-direction:column; gap:14px; padding:4px 2px 18px; }
.xmqb-head { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
.xmqb-title { font-size:15px; font-weight:600; }
.xmqb-pills { display:flex; gap:6px; flex-wrap:wrap; }
.xmqb-pill { font-size:12px; padding:2px 8px; border-radius:999px; border:1px solid rgba(127,127,127,.35); opacity:.9; }
.xmqb-pill.ok { border-color:rgba(46,160,67,.55); }
.xmqb-pill.bad { border-color:rgba(215,58,73,.6); }
.xmqb-card { border:1px solid rgba(127,127,127,.28); border-radius:10px; padding:12px; display:flex; flex-direction:column; gap:10px; }
.xmqb-row { display:flex; align-items:center; gap:10px; padding:6px 0; border-top:1px solid rgba(127,127,127,.16); flex-wrap:wrap; }
.xmqb-row:first-of-type { border-top:none; }
.xmqb-row input[type=checkbox] { width:16px; height:16px; }
.xmqb-spacer { flex:1 1 auto; min-width:8px; }
.xmqb-id { font-weight:600; }
.xmqb-meta { font-size:12px; opacity:.65; }
.xmqb-actions { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
.xmqb-btn { font-size:13px; padding:5px 12px; border-radius:8px; border:1px solid rgba(127,127,127,.4); background:transparent; color:inherit; cursor:pointer; line-height:1.4; }
.xmqb-btn:hover:not(:disabled) { background:rgba(127,127,127,.12); }
.xmqb-btn:disabled { opacity:.45; cursor:default; }
.xmqb-btn:focus-visible { outline:2px solid rgba(46,120,220,.6); outline-offset:1px; }
.xmqb-btn.primary { border-color:rgba(46,120,220,.65); }
.xmqb-btn.primary:hover:not(:disabled) { background:rgba(46,120,220,.14); }
.xmqb-btn.danger { border-color:rgba(215,58,73,.7); color:#d73a49; }
.xmqb-btn.danger:hover:not(:disabled) { background:rgba(215,58,73,.12); }
.xmqb-btn.small { font-size:12px; padding:3px 9px; }
.xmqb-form { display:flex; flex-direction:column; gap:8px; border:1px dashed rgba(127,127,127,.4); border-radius:10px; padding:10px; }
.xmqb-field { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.xmqb-field label { font-size:12px; opacity:.8; min-width:52px; }
.xmqb-input { flex:1 1 160px; min-width:120px; font-size:13px; padding:5px 8px; border-radius:8px; border:1px solid rgba(127,127,127,.45); background:transparent; color:inherit; }
.xmqb-input:focus { outline:none; border-color:rgba(46,120,220,.65); }
.xmqb-hint { font-size:12px; opacity:.7; line-height:1.6; }
.xmqb-pre { font-size:12px; line-height:1.5; white-space:pre-wrap; word-break:break-all; max-height:220px; overflow:auto; background:rgba(127,127,127,.08); border-radius:8px; padding:8px; margin:0; }
.xmqb-msg { font-size:12px; }
.xmqb-msg.bad { color:#d73a49; }
.xmqb-note { font-size:12px; opacity:.7; }
`;
			document.head.appendChild(style);
		}

		async function api(pathname, options) {
			const response = await fetch(BASE + pathname, {
				credentials: "same-origin",
				headers: options && options.body ? { "content-type": "application/json" } : undefined,
				...options,
			});
			let payload = null;
			try {
				payload = await response.json();
			} catch {
				payload = null;
			}
			if (!response.ok) throw new Error((payload && payload.error) || `HTTP ${response.status}`);
			return payload;
		}

		function StatusPill(props) {
			return h("span", { className: "xmqb-pill" + (props.tone ? " " + props.tone : "") }, props.text);
		}

		/** 按现有账号里的 accN 编号猜一个没用过的 ID，省得用户每次手填。 */
		function suggestAccountId(accounts) {
			const list = Array.isArray(accounts) ? accounts : [];
			const numbers = list
				.map(account => (/^acc(\d+)$/.exec(String((account && account.id) || "")) || [])[1])
				.map(value => Number(value))
				.filter(value => Number.isFinite(value) && value > 0);
			const next = numbers.length > 0 ? Math.max(...numbers) + 1 : Math.max(2, list.length + 1);
			return `acc${next}`;
		}

		function AccountRow(props) {
			const account = props.account;
			const meta = [account.note || "", account.port ? ` · 端口 ${account.port}` : ""].join("");
			const removing = props.removing;
			const editing = props.editing;
			if (editing) {
				return h("div", { className: "xmqb-row" }, [
					h("span", { key: "id", className: "xmqb-id" }, account.id),
					h("input", {
						key: "note",
						className: "xmqb-input",
						autoFocus: true,
						placeholder: "给这个账号起个名字，例如「张三的号」",
						value: props.noteDraft,
						onChange: event => props.onNoteChange(event.target.value),
						onKeyDown: event => {
							if (event.key === "Enter") props.onNoteSave(account.id);
							if (event.key === "Escape") props.onNoteCancel();
						},
						disabled: props.locked,
					}),
					h("button", {
						key: "save",
						type: "button",
						className: "xmqb-btn small primary",
						disabled: props.locked,
						onClick: () => props.onNoteSave(account.id),
					}, "保存"),
					h("button", {
						key: "cancel",
						type: "button",
						className: "xmqb-btn small",
						onClick: () => props.onNoteCancel(),
					}, "取消"),
				]);
			}
			return h("div", { className: "xmqb-row" }, [
				h("input", {
					key: "box",
					type: "checkbox",
					checked: props.checked,
					disabled: props.locked,
					title: props.checked ? "已勾选：每日任务会跑这个账号" : "未勾选：每日任务不跑这个账号",
					onChange: () => props.onToggle(account.id),
				}),
				h("span", { key: "id", className: "xmqb-id" }, account.id),
				h("span", { key: "meta", className: "xmqb-meta" }, meta),
				props.duplicateOf
					? h(StatusPill, { key: "dup", tone: "bad", text: `与 ${props.duplicateOf} 同一个小米账号` })
					: null,
				props.job ? h(StatusPill, { key: "job", text: "等待扫码登录……" }) : null,
				h("span", { key: "gap", className: "xmqb-spacer" }),
				h("button", {
					key: "rename",
					type: "button",
					className: "xmqb-btn small",
					disabled: props.locked,
					title: "修改这个账号在列表里的显示名（写进 accounts.json 的 note）",
					onClick: () => props.onNoteEdit(account.id),
				}, "改备注"),
				h("button", {
					key: "login",
					type: "button",
					className: "xmqb-btn small",
					disabled: props.locked,
					title: "打开 Chrome 重新扫码，刷新该账号的登录凭证",
					onClick: () => props.onLogin(account.id),
				}, "重新登录"),
				removing
					? h("button", {
						key: "remove",
						type: "button",
						className: "xmqb-btn small danger",
						disabled: props.locked,
						title: "确认从 accounts.json 里删除该账号",
						onClick: () => props.onRemove(account.id),
					}, "确认删除")
					: h("button", {
						key: "ask",
						type: "button",
						className: "xmqb-btn small danger",
						disabled: props.locked,
						title: "从 accounts.json 里删除该账号（可再点一次确认）",
						onClick: () => props.onAskRemove(account.id),
					}, "删除"),
				removing
					? h("button", {
						key: "cancel",
						type: "button",
						className: "xmqb-btn small",
						onClick: () => props.onCancelRemove(),
					}, "取消")
					: null,
			]);
		}

		function WalletPanel() {
			const [state, setState] = react.useState(null);
			const [selected, setSelected] = react.useState([]);
			const [busy, setBusy] = react.useState(false);
			const [message, setMessage] = react.useState("");
			const [failed, setFailed] = react.useState(false);
			const [logText, setLogText] = react.useState("");
			const [showLog, setShowLog] = react.useState(false);
			const [showAdd, setShowAdd] = react.useState(false);
			const [addId, setAddId] = react.useState("");
			const [addNote, setAddNote] = react.useState("");
			const [formError, setFormError] = react.useState("");
			const [removingId, setRemovingId] = react.useState("");
			const [purge, setPurge] = react.useState(false);
			const [accountBusy, setAccountBusy] = react.useState(false);
			const [editingId, setEditingId] = react.useState("");
			const [noteDraft, setNoteDraft] = react.useState("");
			const [cancelBusy, setCancelBusy] = react.useState(false);

			const savingRef = react.useRef(false);
			/** 最近一次想保存的勾选，串行写入用。 */
			const pendingSelectionRef = react.useRef(null);
			const savingSelectionRef = react.useRef(false);

			const applyState = react.useCallback(next => {
				if (!next || next.ok !== true) return;
				setState(next);
				// 勾选保存请求还没回来时，别让轮询到的旧值把刚刚点出来的勾选覆盖掉。
				if (!savingRef.current) {
					setSelected(Array.isArray(next.selection) ? next.selection.slice() : []);
				}
			}, []);

			const reload = react.useCallback(async () => {
				try {
					applyState(await api("/state", { method: "GET" }));
					setFailed(false);
					// 注意：这里故意不清 message —— 轮询每 15 秒一次，清掉会让「已删除账号」这类结果一闪就没。
					// message 会在用户下一次操作时被新文案替换。
				} catch (error) {
					setFailed(true);
					setMessage(String((error && error.message) || error));
				}
			}, [applyState]);

			const jobRunning = !!(state && state.accountJob && state.accountJob.status === "running");
			react.useEffect(() => {
				void reload();
				const timer = setInterval(() => void reload(), jobRunning ? 2500 : 15000);
				return () => clearInterval(timer);
			}, [reload, jobRunning]);

			const saveSelection = react.useCallback(ids => {
				// 连续快速勾选时不能并发 POST：两次写文件互相覆盖会丢掉一次勾选。
				// 这里记下“最新想要的勾选”，由单个循环串行发出，最后一次请求一定带上最终状态。
				pendingSelectionRef.current = ids;
				if (savingSelectionRef.current) return;
				savingSelectionRef.current = true;
				savingRef.current = true;
				void (async () => {
					try {
						while (pendingSelectionRef.current) {
							const next = pendingSelectionRef.current;
							pendingSelectionRef.current = null;
							applyState(await api("/selection", {
								method: "POST",
								body: JSON.stringify({ selected: next }),
							}));
						}
						setFailed(false);
						setMessage("勾选已保存");
					} catch (error) {
						pendingSelectionRef.current = null;
						setFailed(true);
						setMessage(String((error && error.message) || error));
					} finally {
						savingSelectionRef.current = false;
						savingRef.current = false;
					}
				})();
			}, [applyState]);

			const toggle = react.useCallback(id => {
				const next = selected.includes(id) ? selected.filter(item => item !== id) : selected.concat([id]);
				setSelected(next);
				void saveSelection(next);
			}, [selected, saveSelection]);

			const selectAll = react.useCallback(() => {
				const all = (state && state.accounts ? state.accounts : []).map(account => account.id);
				setSelected(all);
				void saveSelection(all);
			}, [state, saveSelection]);

			const selectNone = react.useCallback(() => {
				setSelected([]);
				void saveSelection([]);
			}, [saveSelection]);

			const triggerRun = react.useCallback(async statusOnly => {
				setBusy(true);
				setMessage(statusOnly ? "正在只查状态……" : "正在执行任务，可能需要几分钟……");
				setFailed(false);
				try {
					const result = await api("/run", {
						method: "POST",
						body: JSON.stringify({
							status_only: statusOnly,
							account_ids: selected.slice(),
						}),
					});
					const label = result && result.code ? result.code : "unknown";
					setMessage(`执行结束：${label}` + (result && result.message ? `（${result.message}）` : ""));
					await reload();
					if (result && result.outputTail) setLogText(result.outputTail);
				} catch (error) {
					setFailed(true);
					setMessage(String((error && error.message) || error));
				} finally {
					setBusy(false);
				}
			}, [selected, reload]);

			const loadLog = react.useCallback(async () => {
				try {
					const payload = await api("/log", { method: "GET" });
					setLogText(payload && (payload.logTail || payload.message || payload.error) || "");
					setShowLog(true);
					setFailed(false);
				} catch (error) {
					setFailed(true);
					setMessage(String((error && error.message) || error));
				}
			}, []);

			const submitAdd = react.useCallback(async () => {
				const id = String(addId || "").trim();
				if (!id) {
					setFormError("请先填账号 ID（字母、数字、下划线或连字符，1–64 位）");
					return;
				}
				setAccountBusy(true);
				setFormError("");
				setFailed(false);
				setMessage("正在启动浏览器，请稍候……");
				try {
					await api("/accounts/add", {
						method: "POST",
						body: JSON.stringify({ id, note: String(addNote || "").trim() }),
					});
					setMessage("已启动新增流程：请在弹出的 Chrome 窗口用要添加的小米账号扫码登录。");
					setShowAdd(false);
					setAddId("");
					setAddNote("");
					await reload();
				} catch (error) {
					setFailed(true);
					setFormError(String((error && error.message) || error));
					setMessage("");
				} finally {
					setAccountBusy(false);
				}
			}, [addId, addNote, reload]);

			const loginAccount = react.useCallback(async id => {
				setAccountBusy(true);
				setFailed(false);
				setMessage(`正在为 ${id} 打开 Chrome 重新扫码……`);
				try {
					await api("/accounts/login", { method: "POST", body: JSON.stringify({ id }) });
					setMessage(`已启动 ${id} 的重新登录：请在弹出的 Chrome 窗口扫码。`);
					await reload();
				} catch (error) {
					setFailed(true);
					setMessage(String((error && error.message) || error));
				} finally {
					setAccountBusy(false);
				}
			}, [reload]);

			const renaming = react.useCallback(async (id, note) => {
				setAccountBusy(true);
				setFailed(false);
				try {
					const result = await api("/accounts/note", {
						method: "POST",
						body: JSON.stringify({ id, note }),
					});
					if (result && result.panel) applyState(result.panel);
					setMessage(`已把 ${id} 的备注改成「${note || "（空）"}」`);
					setEditingId("");
					setNoteDraft("");
					await reload();
				} catch (error) {
					setFailed(true);
					setMessage(String((error && error.message) || error));
				} finally {
					setAccountBusy(false);
				}
			}, [applyState, reload]);

			const cancelJob = react.useCallback(async () => {
				setCancelBusy(true);
				setFailed(false);
				try {
					const result = await api("/accounts/cancel", { method: "POST", body: "{}" });
					if (result && result.panel) applyState(result.panel);
					setMessage("已取消这次扫码，并关掉了对应的浏览器窗口。需要的话可以重新点「新增账号」或「重新登录」。");
					await reload();
				} catch (error) {
					setFailed(true);
					setMessage(String((error && error.message) || error));
				} finally {
					setCancelBusy(false);
				}
			}, [applyState, reload]);

			const removeAccount = react.useCallback(async id => {
				setAccountBusy(true);
				setFailed(false);
				try {
					const result = await api("/accounts/remove", {
						method: "POST",
						body: JSON.stringify({ id, confirm: true, purge: purge === true }),
					});
					if (result && result.panel) applyState(result.panel);
					const purged = result && Array.isArray(result.purged) ? result.purged : [];
					setMessage(`已删除账号 ${id}`
						+ (purged.length > 0 ? `，同时清理了 ${purged.length} 个本地凭证文件` : "")
						+ (result && result.purgeError
							? `（凭证没删干净：${result.purgeError}${result.purgeHint ? "。" + result.purgeHint : ""}）`
							: ""));
					if (result && result.purgeError) setFailed(true);
					setRemovingId("");
					setPurge(false);
					await reload();
				} catch (error) {
					setFailed(true);
					setMessage(String((error && error.message) || error));
				} finally {
					setAccountBusy(false);
				}
			}, [purge, applyState, reload]);

			const redetectPython = react.useCallback(async () => {
				try {
					await api("/python", { method: "POST", body: "{}" });
					setFailed(false);
					setMessage("已重新检测解释器");
					await reload();
				} catch (error) {
					setFailed(true);
					setMessage(String((error && error.message) || error));
				}
			}, [reload]);

			if (state === null) {
				return h("div", { className: "xmqb-panel" }, [
					h("div", { key: "t", className: "xmqb-title" }, "小米钱包每日任务"),
					h("div", { key: "m", className: "xmqb-msg" + (failed ? " bad" : "") }, message || "正在读取插件状态……"),
					h("div", { key: "a", className: "xmqb-actions" }, h("button", {
						className: "xmqb-btn",
						type: "button",
						onClick: () => void reload(),
					}, "重试")),
				]);
			}

			const accounts = state.accounts || [];
			const selectedCount = selected.filter(id => accounts.some(account => account.id === id)).length;
			const lastRun = state.lastRun;
			const job = state.accountJob || null;
			const python = state.python || {};
			const pythonText = python.pending
				? "解释器：检测中……"
				: python.resolved === true
					? `解释器：${python.display || python.command}`
					: python.resolved === false
						? `解释器：未找到装有 requests 的 Python，当前退回 ${python.command}`
						: "解释器：未知";
			const pythonTone = python.pending ? "" : python.resolved === true ? "ok" : "bad";
			// 定时任务跑起来了（页面这边看不到 busy）也要锁住按钮，否则点了后端会拒绝。
			const locked = busy || jobRunning || accountBusy || !!(state && state.running);

			return h("div", { className: "xmqb-panel" }, [
				h("div", { key: "head", className: "xmqb-head" }, [
					h("div", { key: "title", className: "xmqb-title" }, "小米钱包每日任务"),
					h("div", { key: "pills", className: "xmqb-pills" }, [
						h(StatusPill, { key: "mgr", tone: state.managerReady ? "ok" : "bad", text: state.managerReady ? "管理器就绪" : "找不到 xmqb_manager.py" }),
						state.registry && state.registry.ok === false
							? h(StatusPill, { key: "reg", tone: "bad", text: "accounts.json 读取异常" })
							: null,
						h(StatusPill, { key: "sched", text: `每天 ${state.schedule ? state.schedule.dailyTime : "08:00"} ${state.schedule ? state.schedule.timeZone : ""}` }),
						h(StatusPill, { key: "run", tone: state.running ? "ok" : "", text: state.running ? "运行中" : "空闲" }),
						h(StatusPill, { key: "att", text: lastRun && lastRun.lastAttemptDate ? `上次 ${lastRun.lastAttemptDate}` : "尚未执行" }),
						h(StatusPill, { key: "py", tone: pythonTone, text: pythonText }),
					]),
				]),

				h("div", { key: "accounts", className: "xmqb-card" }, [
					h("div", { key: "ah", className: "xmqb-actions" }, [
						h("span", { key: "cnt", className: "xmqb-note" }, `已选 ${selectedCount} / ${accounts.length}（不勾选=全部账号）`),
						h("button", { key: "all", type: "button", className: "xmqb-btn", onClick: selectAll, disabled: locked, title: "勾选全部账号" }, "全选"),
						h("button", { key: "none", type: "button", className: "xmqb-btn", onClick: selectNone, disabled: locked, title: "取消全部勾选（等于跑全部账号）" }, "全不选"),
						h("button", { key: "re", type: "button", className: "xmqb-btn", onClick: () => void reload(), disabled: busy }, "刷新"),
						h("button", {
							key: "add",
							type: "button",
							className: "xmqb-btn primary",
							disabled: locked || !state.managerReady,
							title: showAdd
								? "收起新增账号表单"
								: "打开 Chrome 登录页扫码，成功后自动写入 accounts.json",
							onClick: () => {
								setFormError("");
								if (!showAdd && !String(addId || "").trim()) setAddId(suggestAccountId(accounts));
								setShowAdd(!showAdd);
							},
						}, showAdd ? "收起表单" : "+ 添加账号"),
					]),

					showAdd
						? h("div", { key: "form", className: "xmqb-form" }, [
							h("div", { key: "f1", className: "xmqb-field" }, [
								h("label", { key: "l1" }, "账号 ID"),
								h("input", {
									key: "i1",
									className: "xmqb-input",
									placeholder: "例如 acc2（字母、数字、下划线、连字符）",
									value: addId,
									autoFocus: true,
									onChange: event => {
										setAddId(event.target.value);
										if (formError) setFormError("");
									},
									onKeyDown: event => {
										if (event.key === "Enter") void submitAdd();
										if (event.key === "Escape") setShowAdd(false);
									},
									disabled: locked,
								}),
							]),
							h("div", { key: "f2", className: "xmqb-field" }, [
								h("label", { key: "l2" }, "备注"),
								h("input", {
									key: "i2",
									className: "xmqb-input",
									placeholder: "可选，例如「第二个号」，最多 40 字",
									value: addNote,
									onChange: event => setAddNote(event.target.value),
									onKeyDown: event => {
										if (event.key === "Enter") void submitAdd();
										if (event.key === "Escape") setShowAdd(false);
									},
									disabled: locked,
								}),
							]),
							h("div", { key: "f3", className: "xmqb-actions" }, [
								h("button", {
									key: "ok",
									type: "button",
									className: "xmqb-btn primary",
									onClick: () => void submitAdd(),
									disabled: locked,
								}, accountBusy ? "启动中……" : "开始扫码新增"),
								h("button", {
									key: "cancel",
									type: "button",
									className: "xmqb-btn",
									onClick: () => {
										setShowAdd(false);
										setFormError("");
									},
								}, "取消"),
							]),
							h("div", { key: "f4", className: "xmqb-hint" }, "点「开始扫码新增」后会弹出一个 Chrome 窗口，并直接打开小米登录页——用要添加的小米账号扫码即可（管理器最多等 3 分钟）。扫码成功后插件会校验余额、保存凭证，该账号出现在下方列表并自动勾选。"),
							formError
								? h("div", { key: "f5", className: "xmqb-msg bad" }, formError)
								: null,
						])
						: null,

					accounts.length === 0
						? h("div", { key: "empty", className: "xmqb-hint" }, [
							"还没有账号：点右上角「+ 添加账号」扫码新增；也可以在管理器目录执行 ",
							h("code", { key: "c" }, "python xmqb_manager.py add 账号ID"),
							"。",
						])
						: accounts.map(account => h(AccountRow, {
							key: account.id,
							account,
							checked: selected.includes(account.id),
							locked,
							duplicateOf: (state.duplicates || {})[account.id] || null,
							editing: editingId === account.id,
							noteDraft,
							job: job && job.status === "running" && job.id === account.id ? job : null,
							removing: removingId === account.id,
							onToggle: toggle,
							onNoteEdit: id => {
								setEditingId(id);
								setNoteDraft(account.note || "");
							},
							onNoteChange: value => setNoteDraft(value),
							onNoteCancel: () => {
								setEditingId("");
								setNoteDraft("");
							},
							onNoteSave: id => void renaming(id, noteDraft),
							onLogin: id => void loginAccount(id),
							onAskRemove: id => {
								setRemovingId(id);
								setMessage("");
							},
							onCancelRemove: () => setRemovingId(""),
							onRemove: id => void removeAccount(id),
						}))
				]),

				removingId
					? h("div", { key: "confirm", className: "xmqb-card" }, [
						h("div", { key: "t", className: "xmqb-note" }, `即将删除账号 ${removingId}：会从 accounts.json 移除，管理器之后不会再跑它。`),
						h("label", { key: "p", className: "xmqb-field" }, [
							h("input", {
								key: "pbox",
								type: "checkbox",
								checked: purge,
								disabled: locked,
								onChange: () => setPurge(!purge),
							}),
							h("span", { key: "ptext", className: "xmqb-hint" }, "同时删除本地凭证（cookies/<ID>.json 与 profiles/<ID>/），删除后该账号需重新扫码才能恢复"),
						]),
						h("div", { key: "a", className: "xmqb-actions" }, [
							h("button", {
								key: "ok",
								type: "button",
								className: "xmqb-btn danger",
								disabled: locked,
								onClick: () => void removeAccount(removingId),
							}, accountBusy ? "删除中……" : `确认删除 ${removingId}`),
							h("button", {
								key: "cancel",
								type: "button",
								className: "xmqb-btn",
								onClick: () => {
									setRemovingId("");
									setPurge(false);
								},
							}, "取消"),
						]),
					])
					: null,

				state.configAccountIdMissing
					? h("div", { key: "cfgmiss", className: "xmqb-msg bad" },
						`⚠ 插件配置里写死的账号「${state.accountId}」已经不在 accounts.json 里，定时任务会改按勾选/全部账号执行，建议在配置里清空 accountId。`)
					: null,

				h("div", { key: "actions", className: "xmqb-actions" }, [
					h("button", {
						key: "run",
						type: "button",
						className: "xmqb-btn primary",
						onClick: () => void triggerRun(false),
						disabled: locked || !state.managerReady,
					}, busy ? "执行中……" : "执行选中账号"),
					h("button", {
						key: "status",
						type: "button",
						className: "xmqb-btn",
						onClick: () => void triggerRun(true),
						disabled: locked || !state.managerReady,
					}, "只查状态"),
					h("button", {
						key: "log",
						type: "button",
						className: "xmqb-btn",
						onClick: () => void loadLog(),
						disabled: busy,
					}, "查看上次日志"),
					h("button", {
						key: "py",
						type: "button",
						className: "xmqb-btn",
						onClick: () => void redetectPython(),
						disabled: locked,
					}, "重新检测解释器"),
				]),

				message
					? h("div", { key: "msg", className: "xmqb-msg" + (failed ? " bad" : "") }, message)
					: null,

				job
					? h("div", { key: "job", className: "xmqb-card" }, [
						h("div", { key: "jh", className: "xmqb-actions" }, [
							h("span", { key: "jt", className: "xmqb-note" },
								`账号操作：${job.kind === "add" ? "新增" : "重新登录"} ${job.id}`
								+ (job.port ? ` · 端口 ${job.port}` : "")
								+ ` · ${job.status === "running"
									? `等待扫码中（浏览器已打开，已等待 ${Math.max(0, Math.round((Date.now() - Date.parse(job.startedAt || "")) / 1000) || 0)} 秒 / 管理器最多等 180 秒）`
									: (job.ok
										? "成功"
										: job.code === "browser_closed"
											? "浏览器窗口被关掉了"
											: job.code === "browser_not_opened"
												? "扫码浏览器没有正常启动"
												: job.code === "duplicate_account"
													? `与 ${job.duplicateOf || "已有账号"} 是同一个小米账号，已阻止并回滚`
													: job.code === "cancelled"
												? "已取消"
												: `失败（${job.code}）`)}`
								+ (job.autoNote ? ` · 已自动备注「${job.autoNote}」` : ""),
							),
							job.status === "done"
								? h(StatusPill, { key: "jp", tone: job.ok ? "ok" : "bad", text: job.ok ? "完成" : job.code || "失败" })
								: h(StatusPill, { key: "jp", text: "进行中" }),
							job.status === "running"
								? h("button", {
									key: "jcancel",
									type: "button",
									className: "xmqb-btn",
									title: "中断这次扫码并关掉浏览器",
									onClick: () => void cancelJob(),
								}, cancelBusy ? "正在取消……" : "取消扫码")
								: null,
						]),
						job.rolledBack
							? h("div", { key: "jrb", className: "xmqb-msg" },
								job.code === "duplicate_account"
									? `已把这次扫到的 ${job.id} 回滚掉：accounts.json 里那条和刚抓的 cookie 都已删除，不会留下第二个同号账号。`
									: `这次没登录成功，已把 ${job.id} 从 accounts.json 里回滚掉，不会留下没有凭证的空壳账号。`)
							: null,
						(job.closedBrowsers || job.closedBrowserProcesses)
							? h("div", { key: "jbw", className: "xmqb-hint" },
								`本次开跑前关掉了 ${job.closedBrowsers || 0} 个残留浏览器进程`
								+ (job.closedBrowserProcesses ? `，结束后清理了 ${job.closedBrowserProcesses} 个` : "")
								+ `——避免复用上一次那个人的登录态。`)
							: null,
						(job.clearedFiles || []).length > 0
							? h("div", { key: "jcf", className: "xmqb-hint" },
								`已清掉残留的本地会话：${job.clearedFiles.join("、")}`)
							: null,
						(job.purgeErrors || []).length > 0
							? h("div", { key: "jpe", className: "xmqb-msg" },
								`有文件被占用没删净：${job.purgeErrors.join("；")}。关掉对应的 Chrome 窗口后重新新增即可，插件下次开跑前也会再清一次。`)
							: null,
						job.duplicateOf
							? h("div", { key: "jdup", className: "xmqb-msg bad" },
								job.code === "duplicate_account"
									? `⚠ ${job.id} 与 ${job.duplicateOf} 是同一个小米账号（身份指纹相同），已阻止这次新增并回滚，不用再手动删。想刻意保留两个 ID 跑同一个号，把配置项 allowDuplicateAccounts 设为 true。`
									: `⚠ ${job.id} 与 ${job.duplicateOf} 是同一个小米账号（身份指纹相同）。同一个号加两次会被管理器当成两个账号各跑一遍，建议删掉其中一个。`)
							: null,
						job.outputTail
							? h("pre", { key: "jpre", className: "xmqb-pre" }, job.outputTail)
							: null,
					])
					: null,

				lastRun
					? h("div", { key: "last", className: "xmqb-card" }, [
							h("div", { key: "lh", className: "xmqb-note" },
								`上次结果：${lastRun.code || "未知"} · ${lastRun.trigger || "-"} · ${lastRun.finishedAt || lastRun.startedAt || "-"}`),
							(lastRun.accounts || []).length > 1
								? h("div", { key: "la", className: "xmqb-pills" }, (lastRun.accounts || []).map(item =>
										h("span", {
											key: String(item.id),
											className: "xmqb-pill" + (item.ok ? " ok" : " bad"),
										}, `${item.id}：${item.code}`)))
								: null,
							(lastRun.skippedDuplicates || []).length > 0
								? h("div", { key: "lskip", className: "xmqb-msg" },
									`本轮跳过了重复账号：${lastRun.skippedDuplicates.map(item => `${item.id}（与 ${item.duplicateOf} 同一个小米账号）`).join("、")}，避免同一个号被跑两遍。`)
								: null,
							lastRun.outputTail
								? h("pre", { key: "lo", className: "xmqb-pre" }, lastRun.outputTail)
								: null,
						])
					: null,

				showLog && logText
					? h("div", { key: "log", className: "xmqb-card" }, [
							h("div", { key: "lh", className: "xmqb-actions" }, [
								h("span", { key: "t", className: "xmqb-note" }, "日志尾部（已脱敏）"),
								h("button", { key: "c", type: "button", className: "xmqb-btn", onClick: () => setShowLog(false) }, "收起"),
							]),
							h("pre", { key: "body", className: "xmqb-pre" }, logText),
						])
					: null,

				h("div", { key: "hint", className: "xmqb-hint" }, [
					"每日任务只跑勾选的账号；不勾选等于跑全部账号。新增/删除账号直接改管理器目录下的 ",
					h("code", { key: "reg" }, "accounts.json"),
					"，插件不会读取或展示任何 cookie 内容。",
				]),
			]);
		}

		const inject = ["slots"];
		const name = NAME;

		function apply(ctx) {
			try {
				ensureStyles();
			} catch (error) {
				console.error("[dsh-xiaomi-wallet-tasks] styles failed:", error);
			}
			try {
				ctx.slots.inject("settings.section", () => ctx.slots.register({
					name: "settings.section",
					id: SECTION_ID,
					order: 45,
					label: () => "小米钱包",
					inject: () => ({}),
				}, WalletPanel));
			} catch (error) {
				console.error("[dsh-xiaomi-wallet-tasks] settings section failed to register:", error);
			}
		}

		exports.WalletPanel = WalletPanel;
		exports.suggestAccountId = suggestAccountId;
		exports.apply = apply;
		exports.inject = inject;
		exports.name = NAME;
		return module.exports;
	},
});
