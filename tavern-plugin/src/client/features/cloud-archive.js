// 设置 → 云端存档（命令行版）：入口嵌在酒馆里，上传/恢复时酒馆会短暂停止并自动重启。
// This client uses plain same-origin fetches so it keeps polling a small helper endpoint while
// the tavern server is stopped, then observes the final job from the restarted server.

async function cloudArchiveRpc(method, args, options) {
    const opts = options || {};
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 120000;
    const controller = new AbortController();
    const timer = window.setTimeout(function () { controller.abort(); }, timeoutMs);
    try {
        const response = await fetch("/api/dsh-tavern/" + method, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(args || {}),
            signal: controller.signal,
        });
        let body = null;
        try { body = await response.json(); } catch (_error) {}
        if (!body || body.ok !== true) {
            const detail = body && body.error;
            const message = detail && typeof detail === "object"
                ? String(detail.message || "操作失败")
                : (typeof detail === "string" && detail ? detail : "操作失败（HTTP " + response.status + "）");
            const error = new Error(message);
            error.code = detail && typeof detail === "object" ? detail.code : undefined;
            error.status = response.status;
            throw error;
        }
        return body;
    } catch (error) {
        if (error && error.name === "AbortError") throw new Error("操作超时，请重试。");
        throw error;
    } finally {
        window.clearTimeout(timer);
    }
}

function cloudArchivePad(value) {
    return String(value).padStart(2, "0");
}

function cloudArchiveTime(value) {
    const time = value ? Date.parse(String(value)) : NaN;
    if (!Number.isFinite(time)) return String(value || "时间未知");
    const date = new Date(time);
    return date.getFullYear() + "-" + cloudArchivePad(date.getMonth() + 1) + "-" + cloudArchivePad(date.getDate())
        + " " + cloudArchivePad(date.getHours()) + ":" + cloudArchivePad(date.getMinutes());
}

function cloudArchiveBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    if (bytes >= 1024 * 1024 * 1024) return (bytes / 1024 / 1024 / 1024).toFixed(1) + " GB";
    if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + " KB";
    return Math.round(bytes) + " B";
}

function cloudArchiveSource(source) {
    if (source === "initial_import" || source === "vps_initial") return "初始导入";
    if (source === "local_backup") return "本机备份";
    if (source === "phone_upload" || source === "pc_upload" || source === "local_upload") return "本地上传";
    return source ? String(source) : "本地上传";
}

function cloudArchiveSummary(summary) {
    const data = summary && typeof summary === "object" ? summary : {};
    const parts = [];
    if (Number(data.chats) > 0) parts.push("对局 " + data.chats);
    if (Number(data.cards) > 0) parts.push("人物卡 " + data.cards);
    if (Number(data.worldbooks) > 0) parts.push("世界书 " + data.worldbooks);
    if (Number(data.presets) > 0) parts.push("预设 " + data.presets);
    if (Number(data.plugins) > 0) parts.push("插件 " + data.plugins);
    if (!parts.length && Number(data.files) > 0) parts.push("文件 " + data.files);
    return parts.join(" · ") || "没有可统计的条目";
}

function cloudArchiveJobPhaseText(job) {
    if (!job) return "";
    if (job.phase === "cancelling") return "正在取消…";
    if (job.phase === "stopping") return "正在停止酒馆…";
    if (job.phase === "starting") return "正在重新启动酒馆…";
    if (job.phase === "restart-failed") return "酒馆未能自动重新启动";
    const progress = job.progress && typeof job.progress === "object" ? job.progress : null;
    const phase = progress && progress.phase;
    if (phase === "scan") return "正在读取酒馆数据…";
    if (phase === "upload") {
        const done = Number(progress.done), total = Number(progress.total);
        return Number.isFinite(total) && total > 0 ? "正在上传存档（" + done + " / " + total + " 块）…" : "正在上传存档…";
    }
    if (phase === "manifest") return "正在写入存档清单…";
    if (phase === "local-backup") return "正在备份当前酒馆数据…";
    if (phase === "staged") return "正在校验并准备恢复的数据…";
    if (phase === "apply") return "正在替换酒馆数据…";
    return job.op === "restore" ? "正在恢复所选存档…" : "正在准备上传…";
}

function cloudArchiveJobText(job) {
    if (!job) return "";
    const result = job.result && typeof job.result === "object" ? job.result : {};
    let text = "";
    if (job.status === "failed") {
        text = String(job.error && job.error.message || "操作失败") + "\n\n"
            + (job.op === "upload" ? "云端存档未改变。" : "酒馆数据未改变。");
    } else if (job.status === "cancelled") {
        text = job.op === "upload" ? "已取消上传，云端存档未改变。" : "已取消恢复，酒馆数据未改变。";
    } else if (job.status === "succeeded") {
        if (job.op === "upload") {
            text = result.status === "identical" ? "当前数据与云端已有存档相同，未新建存档。" : "上传完成，已保存到云端。";
        } else {
            text = result.status === "identical" ? "当前数据与所选存档一致，无需恢复。" : "恢复完成，酒馆数据已替换。";
        }
    } else {
        text = cloudArchiveJobPhaseText(job);
    }
    if (job.restartError) text += "\n" + String(job.restartError);
    if (job.stateWarning) text += "\n" + String(job.stateWarning);
    return text;
}

function cloudArchiveConfirmText(fields) {
    const lines = [];
    if (fields && fields.message) lines.push(String(fields.message));
    if (fields && fields.kind === "evict" && fields.oldest && fields.oldest.committedAt) {
        lines.push("将自动淘汰最旧的一份：" + cloudArchiveTime(fields.oldest.committedAt));
    }
    if (fields && Array.isArray(fields.warnings)) {
        fields.warnings.forEach(function (warning) {
            if (!warning) return;
            if (warning.message) lines.push(String(warning.message));
            if (Array.isArray(warning.reasons)) warning.reasons.forEach(function (reason) { lines.push("· " + String(reason)); });
        });
    }
    return lines.filter(Boolean).join("\n");
}

function cloudArchiveSortCloud(snapshots) {
    return (Array.isArray(snapshots) ? snapshots.slice() : []).sort(function (a, b) {
        return String(b && b.committedAt || "").localeCompare(String(a && a.committedAt || ""));
    });
}

function cloudArchivePickSelection(data, previous) {
    const clouds = cloudArchiveSortCloud(data && data.snapshots);
    const locals = data && Array.isArray(data.localBackups) ? data.localBackups : [];
    const has = function (kind, id) {
        if (!id) return false;
        return kind === "cloud" ? clouds.some(function (item) { return item && item.id === id; })
            : kind === "local" ? locals.some(function (item) { return item && item.id === id; }) : false;
    };
    if (previous && has(previous.kind, previous.id)) return previous;
    const baseline = data && data.baseline;
    if (baseline && has(baseline.kind, baseline.id)) return { kind: baseline.kind, id: baseline.id };
    if (clouds.length) return { kind: "cloud", id: clouds[0].id };
    if (locals.length) return { kind: "local", id: locals[0].id };
    return null;
}

function cloudArchiveJobBusy(job) {
    if (!job) return false;
    return job.status === "queued" || job.status === "running" || job.phase === "starting";
}

function releasePointerFocus(event) {
    if (event && event.detail > 0 && event.currentTarget && typeof event.currentTarget.blur === "function") event.currentTarget.blur();
}

function CloudArchiveSection() {
    const h = React.createElement;
    const [status, setStatus] = React.useState(null);
    const [listData, setListData] = React.useState(null);
    const [selected, setSelected] = React.useState(null);
    const [job, setJob] = React.useState(null);
    const [serverUrlInput, setServerUrlInput] = React.useState("");
    const [tokenInput, setTokenInput] = React.useState("");
    const [changingToken, setChangingToken] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [listLoading, setListLoading] = React.useState(false);
    const [error, setError] = React.useState("");
    const [notice, setNotice] = React.useState("");
    const mountedRef = React.useRef(true);
    const pollTokenRef = React.useRef(0);
    const answeredConfirmRef = React.useRef("");
    const listRequestRef = React.useRef(null);

    function refreshList() {
        if (listRequestRef.current) return listRequestRef.current;
        const request = (async function () {
            setListLoading(true);
            try {
                const data = await cloudArchiveRpc("cloudArchiveList", {}, { timeoutMs: 120000 });
                if (mountedRef.current) {
                    setListData(data);
                    setSelected(function (previous) { return cloudArchivePickSelection(data, previous); });
                }
                return data;
            } finally {
                listRequestRef.current = null;
                if (mountedRef.current) setListLoading(false);
            }
        })();
        listRequestRef.current = request;
        return request;
    }

    async function followJob(jobId) {
        const token = ++pollTokenRef.current;
        const startedAt = Date.now();
        while (mountedRef.current && pollTokenRef.current === token) {
            let response = null;
            try {
                response = await cloudArchiveRpc("cloudArchiveJob", { jobId: jobId }, { timeoutMs: 5000 });
            } catch (_error) {
                if (Date.now() - startedAt > 30 * 60 * 1000) {
                    if (mountedRef.current) setError("等待酒馆恢复超时，请检查酒馆是否已启动。");
                    return;
                }
                await new Promise(function (resolve) { window.setTimeout(resolve, 700); });
                continue;
            }
            const nextJob = response && response.job;
            if (!nextJob || nextJob.jobId !== jobId) {
                await new Promise(function (resolve) { window.setTimeout(resolve, 500); });
                continue;
            }
            if (mountedRef.current) setJob(nextJob);
            if (nextJob.pendingConfirm && answeredConfirmRef.current !== nextJob.pendingConfirm.id) {
                answeredConfirmRef.current = nextJob.pendingConfirm.id;
                const confirmed = await askTavernConfirm(cloudArchiveConfirmText(nextJob.pendingConfirm), {
                    title: "确认上传",
                    confirmText: "继续",
                    cancelText: "取消",
                    danger: nextJob.pendingConfirm.kind === "evict",
                });
                try {
                    await cloudArchiveRpc("cloudArchiveConfirm", { jobId: jobId, id: nextJob.pendingConfirm.id, ok: confirmed }, { timeoutMs: 15000 });
                } catch (confirmError) {
                    answeredConfirmRef.current = "";
                    if (mountedRef.current) setError(String(confirmError && confirmError.message || confirmError));
                }
            }
            if (nextJob.phase === "restart-failed") {
                if (mountedRef.current) setError(cloudArchiveJobText(nextJob));
                return;
            }
            if (["succeeded", "failed", "cancelled"].includes(nextJob.status) && nextJob.phase !== "starting") {
                if (mountedRef.current) {
                    const text = cloudArchiveJobText(nextJob);
                    if (nextJob.status === "failed") setError(text);
                    else setNotice(text);
                }
                if (nextJob.status !== "failed") {
                    await refreshList().catch(function () {});
                }
                return;
            }
            await new Promise(function (resolve) { window.setTimeout(resolve, 500); });
        }
    }

    React.useEffect(function () {
        mountedRef.current = true;
        void (async function boot() {
            try {
                const next = await cloudArchiveRpc("cloudArchiveStatus", {}, { timeoutMs: 30000 });
                if (!mountedRef.current) return;
                setStatus(next);
                setServerUrlInput(next.serverUrl || "");
                if (next.configured) await refreshList().catch(function (listError) { setError(String(listError && listError.message || listError)); });
                if (next.job) {
                    setJob(next.job);
                    if (next.job.status === "queued" || next.job.status === "running" || next.job.phase === "starting") {
                        void followJob(next.job.jobId);
                    }
                }
            } catch (bootError) {
                if (mountedRef.current) setError(String(bootError && bootError.message || bootError));
            }
        })();
        return function () {
            mountedRef.current = false;
            pollTokenRef.current += 1;
        };
    }, []);

    async function connect() {
        setBusy(true); setError(""); setNotice("");
        try {
            await cloudArchiveRpc("cloudArchiveConnect", { serverUrl: serverUrlInput, token: tokenInput }, { timeoutMs: 120000 });
            const next = await cloudArchiveRpc("cloudArchiveStatus", {}, { timeoutMs: 30000 });
            if (!mountedRef.current) return;
            setStatus(next);
            setTokenInput("");
            setChangingToken(false);
            setNotice("已连接云端存档。");
            await refreshList().catch(function (listError) { setError(String(listError && listError.message || listError)); });
        } catch (connectError) {
            if (mountedRef.current) setError(String(connectError && connectError.message || connectError));
        } finally {
            if (mountedRef.current) setBusy(false);
        }
    }

    async function startUpload() {
        if (busy || cloudArchiveJobBusy(job)) return;
        const confirmed = await askTavernConfirm("上传前会先停止酒馆，完成后会自动重新启动酒馆，期间页面可能暂时断开。继续吗？", {
            title: "上传为新存档", confirmText: "停止并上传", cancelText: "取消",
        });
        if (!confirmed) return;
        setBusy(true); setError(""); setNotice(""); answeredConfirmRef.current = "";
        try {
            const result = await cloudArchiveRpc("cloudArchiveStartUpload", {}, { timeoutMs: 30000 });
            if (!mountedRef.current) return;
            setJob(result.job);
            void followJob(result.job.jobId);
        } catch (startError) {
            if (mountedRef.current) setError(String(startError && startError.message || startError));
        } finally {
            if (mountedRef.current) setBusy(false);
        }
    }

    async function startRestore() {
        if (busy || cloudArchiveJobBusy(job) || !selected) return;
        const targetText = selected.kind === "local" ? "本机备份" : "所选云端存档";
        const confirmed = await askTavernConfirm(
            "恢复会用" + targetText + "替换酒馆数据；恢复前会自动在电脑上备份当前数据，完成后酒馆会自动重新启动，期间页面可能暂时断开。继续吗？",
            { title: "用所选存档恢复", confirmText: "开始恢复", cancelText: "取消" }
        );
        if (!confirmed) return;
        setBusy(true); setError(""); setNotice(""); answeredConfirmRef.current = "";
        try {
            const args = selected.kind === "cloud"
                ? { sourceKind: "cloud", snapshotId: selected.id }
                : { sourceKind: "local", localBackupId: selected.id };
            const result = await cloudArchiveRpc("cloudArchiveStartRestore", args, { timeoutMs: 30000 });
            if (!mountedRef.current) return;
            setJob(result.job);
            void followJob(result.job.jobId);
        } catch (startError) {
            if (mountedRef.current) setError(String(startError && startError.message || startError));
        } finally {
            if (mountedRef.current) setBusy(false);
        }
    }

    async function cancelJob() {
        if (!job || !job.cancellable) return;
        try {
            const result = await cloudArchiveRpc("cloudArchiveCancel", { jobId: job.jobId }, { timeoutMs: 15000 });
            if (result && result.cancelled === false) setNotice(String(result.reason || "当前阶段不能取消。"));
            else setNotice("正在取消…");
        } catch (cancelError) {
            setError(String(cancelError && cancelError.message || cancelError));
        }
    }

    const jobActive = cloudArchiveJobBusy(job);
    const clouds = cloudArchiveSortCloud(listData && listData.snapshots);
    const locals = listData && Array.isArray(listData.localBackups) ? listData.localBackups : [];
    const baseline = status && status.baseline ? status.baseline : null;
    const fieldStyle = { width: "100%", boxSizing: "border-box", padding: "6px 8px", borderRadius: 6, border: "1px solid var(--dsh-border, #8884)", background: "transparent", color: "inherit" };
    const rowStyle = { display: "flex", gap: 10, alignItems: "flex-start", padding: "8px 10px", border: "1px solid var(--dsh-border, #8884)", borderRadius: 8, marginBottom: 6, cursor: "pointer", width: "100%", boxSizing: "border-box", textAlign: "left", background: "transparent", color: "inherit" };
    const selectedRowStyle = Object.assign({}, rowStyle, { borderColor: "var(--dsh-ui-accent, #4a7dff)", background: "var(--dsh-ui-accent-soft, rgba(74,125,255,.08))" });

    function renderCloudRow(item) {
        const isSelected = selected && selected.kind === "cloud" && selected.id === item.id;
        const compatible = item.compatible !== false;
        const isBaseline = baseline && baseline.kind === "cloud" && baseline.id === item.id;
        return h("button", {
            key: "cloud:" + item.id, type: "button", className: "dsh-tavern-cloud-archive-row", style: isSelected ? selectedRowStyle : rowStyle,
            "aria-pressed": isSelected, disabled: busy,
            onClick: function (event) { setSelected({ kind: "cloud", id: item.id }); releasePointerFocus(event); },
        },
            h("input", { type: "radio", readOnly: true, checked: !!isSelected, style: { marginTop: 4 }, tabIndex: -1, "aria-hidden": true }),
            h("span", { style: { flex: 1, minWidth: 0, display: "block" } },
                h("span", { style: { display: "block", fontWeight: 600 } },
                    cloudArchiveTime(item.committedAt), " · ", cloudArchiveSource(item.source),
                    isBaseline ? h("span", { style: { marginLeft: 8, fontWeight: 400, opacity: .75 } }, "当前基准") : null),
                h("span", { style: { display: "block", opacity: .8, fontSize: ".92em" } },
                    cloudArchiveBytes(item.cipherBytes), " · ", compatible ? cloudArchiveSummary(item.summary) : "不兼容此版本，无法恢复")));
    }

    function renderLocalRow(item) {
        const isSelected = selected && selected.kind === "local" && selected.id === item.id;
        const isBaseline = baseline && baseline.kind === "local" && baseline.id === item.id;
        return h("button", {
            key: "local:" + item.id, type: "button", className: "dsh-tavern-cloud-archive-row", style: isSelected ? selectedRowStyle : rowStyle,
            "aria-pressed": isSelected, disabled: busy,
            onClick: function (event) { setSelected({ kind: "local", id: item.id }); releasePointerFocus(event); },
        },
            h("input", { type: "radio", readOnly: true, checked: !!isSelected, style: { marginTop: 4 }, tabIndex: -1, "aria-hidden": true }),
            h("span", { style: { flex: 1, minWidth: 0, display: "block" } },
                h("span", { style: { display: "block", fontWeight: 600 } },
                    cloudArchiveTime(item.createdAt || item.id), " · 本机备份",
                    isBaseline ? h("span", { style: { marginLeft: 8, fontWeight: 400, opacity: .75 } }, "当前基准") : null),
                h("span", { style: { display: "block", opacity: .8, fontSize: ".92em" } },
                    cloudArchiveBytes(item.summary && item.summary.bytes), " · ", cloudArchiveSummary(item.summary))));
    }

    if (!status) {
        return h("div", { className: "dsh-tavern-settings-section dsh-tavern-cloud-archive" },
            h("p", { className: "dsh-tavern-settings-desc" }, error || "正在读取云端存档…"));
    }

    if (!status.configured || changingToken) {
        return h("div", { className: "dsh-tavern-settings-section dsh-tavern-cloud-archive" },
            h("h2", { style: { marginTop: 0 } }, "云端存档"),
            h("p", { className: "dsh-tavern-settings-desc" },
                "连接自己的云端存档服务后，可以上传一份新的完整存档，或从云端列表与本机备份中选一份恢复。存档与传输使用访问令牌鉴权，云端与本机备份均为明文。"),
            changingToken ? null : h("label", { style: { display: "block", marginBottom: 10 } },
                h("span", { style: { display: "block", marginBottom: 4 } }, "服务器地址"),
                h("input", {
                    type: "url", value: serverUrlInput, disabled: busy, placeholder: "例如 https://你的服务器:9448/cloud-save",
                    autoComplete: "off", spellCheck: false, style: fieldStyle,
                    onChange: function (event) { setServerUrlInput(event.target.value); },
                })),
            h("label", { style: { display: "block", marginBottom: 10 } },
                h("span", { style: { display: "block", marginBottom: 4 } }, "访问令牌"),
                h("input", {
                    type: "password", value: tokenInput, disabled: busy, placeholder: "填写云端存档访问令牌",
                    autoComplete: "off", spellCheck: false, style: fieldStyle,
                    onChange: function (event) { setTokenInput(event.target.value); },
                })),
            h("div", { style: { display: "flex", gap: 8, flexWrap: "wrap" } },
                h("button", { type: "button", className: "dsh-tavern-btn primary", disabled: busy, onClick: function () { void connect(); } }, busy ? "正在连接…" : "进入云端存档"),
                changingToken ? h("button", { type: "button", className: "dsh-tavern-btn", disabled: busy, onClick: function () { setChangingToken(false); setTokenInput(""); setError(""); } }, "取消") : null),
            error ? h("p", { className: "dsh-tavern-settings-error", role: "alert" }, error) : null,
            notice ? h("p", { className: "dsh-tavern-settings-desc", role: "status" }, notice) : null);
    }

    return h("div", { className: "dsh-tavern-settings-section dsh-tavern-cloud-archive" },
        h("h2", { style: { marginTop: 0 } }, "云端存档"),
        h("p", { className: "dsh-tavern-settings-desc" }, "已连接云端存档服务",
            h("button", { type: "button", className: "dsh-tavern-btn", style: { marginLeft: 8 }, disabled: busy || jobActive, onClick: function () { setChangingToken(true); setServerUrlInput(status.serverUrl || ""); setTokenInput(""); setError(""); setNotice(""); } }, "更换访问令牌")),
        h("div", { style: { display: "flex", gap: 8, flexWrap: "wrap", margin: "12px 0" } },
            h("button", { type: "button", className: "dsh-tavern-btn primary", disabled: busy || jobActive, onClick: function () { void startUpload(); } }, "上传为新存档"),
            h("button", { type: "button", className: "dsh-tavern-btn", disabled: busy || jobActive || listLoading, onClick: function () { setError(""); void refreshList().catch(function (listError) { setError(String(listError && listError.message || listError)); }); } }, listLoading ? "正在读取…" : "查看存档列表"),
            h("button", { type: "button", className: "dsh-tavern-btn", disabled: busy || jobActive || !selected, onClick: function () { void startRestore(); } }, "用所选存档恢复")),
        h("p", { className: "dsh-tavern-settings-desc" }, "上传和恢复前会先停止酒馆，完成后自动重新启动；期间页面可能暂时断开。恢复前会自动在电脑上备份当前数据。"),
        job ? h("div", { role: "status", style: { margin: "10px 0", padding: "8px 10px", border: "1px solid var(--dsh-border, #8884)", borderRadius: 8 } },
            h("div", { style: { whiteSpace: "pre-wrap" } }, jobActive ? cloudArchiveJobPhaseText(job) : cloudArchiveJobText(job)),
            jobActive && job.cancellable ? h("button", { type: "button", className: "dsh-tavern-btn", style: { marginTop: 8 }, onClick: function () { void cancelJob(); } }, "取消") : null) : null,
        error ? h("p", { className: "dsh-tavern-settings-error", role: "alert", style: { whiteSpace: "pre-wrap" } }, error) : null,
        notice ? h("p", { className: "dsh-tavern-settings-desc", role: "status", style: { whiteSpace: "pre-wrap" } }, notice) : null,
        h("div", { style: { marginTop: 12 } },
            h("h3", { style: { marginBottom: 6 } }, "存档列表"),
            listLoading ? h("p", { className: "dsh-tavern-settings-desc", role: "status" }, "正在读取云端存档…") : null,
            listData === null
                ? (listLoading ? null : h("p", { className: "dsh-tavern-settings-desc" }, "点「查看存档列表」读取云端存档。"))
                : clouds.length ? h("div", null, clouds.map(renderCloudRow)) : h("p", { className: "dsh-tavern-settings-desc" }, "还没有云端存档。"),
            locals.length ? h(React.Fragment, null,
                h("h3", { style: { marginTop: 12, marginBottom: 6 } }, "本机备份"),
                locals.map(renderLocalRow)) : null));
}

function registerCloudArchiveSection(ctx, slots) {
    return ctx.effect(function () {
        let cancelled = false;
        let disposeSection = null;
        Promise.resolve().then(function () { return rpc("cloudArchiveStatus"); }).then(function (info) {
            if (cancelled || !info || info.supported !== true) return;
            disposeSection = slots.inject("settings.section", function () {
                return slots.register({
                    name: "settings.section",
                    id: "dsh-tavern-cloud-archive",
                    order: 114,
                    label: function () { return "云端存档"; },
                }, CloudArchiveSection);
            });
        }).catch(function () {});
        return function () {
            cancelled = true;
            if (typeof disposeSection === "function") disposeSection();
        };
    }, "dsh-tavern: cloud archive settings section");
}
